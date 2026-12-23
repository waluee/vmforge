using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VMForge.Desktop;

/// <summary>Запущенный процесс QEMU одной машины.</summary>
public sealed class Running
{
    public VmRecord Rec;
    public RunInfo Info;
    public Process Proc;
    public Qmp Qmp;
    public string Status = "starting";        // starting | running | paused | stopping
    public string Accel = "";
    public bool GuestShutdown;
    public bool Reboot;                       // гость перезагружается: процесс QEMU нужно запустить заново
    public CancellationTokenSource KeySpam;
}

/// <summary>
/// Библиотека машин и их запуск: золотые образы, связанные клоны, процессы QEMU,
/// коммутатор сети, шлюз и общая папка.
/// </summary>
public sealed class Engine : IDisposable
{
    readonly Settings S;
    readonly Action<string, object> emit;
    readonly Dictionary<string, Running> running = new();
    readonly object sync = new();
    NetHub hub;
    DavServer dav;
    bool stopping;                            // программа закрывается: машины больше не перезапускать
    public Gateway Gw { get; }

    public Engine(Settings s, Action<string, object> emit)
    {
        S = s;
        this.emit = emit;
        Gw = new Gateway(s, this, emit);
    }

    public string Root => S.Library;
    public string VmsDir => Path.Combine(Root, "vms");
    public string ImagesDir => Path.Combine(Root, "images");
    public string DefaultShare => Path.Combine(Root, "Shared");

    /* ================================================================ библиотека */

    public List<VmRecord> All()
    {
        var list = new List<VmRecord>();
        if (!Directory.Exists(VmsDir)) return list;
        foreach (var d in Directory.GetDirectories(VmsDir))
        {
            try { if (File.Exists(Path.Combine(d, "vm.json"))) list.Add(VmRecord.Load(d)); } catch { /* повреждённая запись */ }
        }
        return list.OrderBy(r => r.Kind).ThenBy(r => r.Name, StringComparer.OrdinalIgnoreCase).ToList();
    }

    public VmRecord Get(string id)
    {
        if (string.IsNullOrEmpty(id) || id.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || id.Contains("..")) throw new VmfException("Неверный идентификатор");
        var d = Path.Combine(VmsDir, id);
        if (!File.Exists(Path.Combine(d, "vm.json"))) throw new VmfException("Машина не найдена");
        return VmRecord.Load(d);
    }

    public Running Run(string id) { lock (sync) return running.TryGetValue(id, out var r) ? r : null; }
    public bool IsRunning(string id) => Run(id) != null;
    public int RunningCount { get { lock (sync) return running.Count; } }

    public object View(VmRecord r)
    {
        var run = Run(r.Id);
        long size = 0;
        try { size = new FileInfo(r.Disk).Length; } catch { }
        var (netRx, netTx) = run != null ? HubStats(run.Info.NetPort) : (0L, 0L);
        return new
        {
            r.Id, r.Kind, r.Name, r.Hostname, r.Preset, r.Ip, r.Mac, r.Outbound, r.CpuModel, r.Memory, r.Vcpu, r.Clipboard, r.Share, r.ShareLetter,
            r.Template, r.CloneKind, r.Pending, r.Created, r.LastStart, r.State, r.Edition, r.Iso, r.Net, r.DiskSize, r.ProfileId,
            status = run?.Status ?? "stopped", accel = run?.Accel ?? "", diskBytes = size, netRx, netTx, diskPath = r.Disk,
        };
    }

    static string NewId(string name)
    {
        var slug = new string((name ?? "vm").ToLowerInvariant().Select(c => char.IsAsciiLetterOrDigit(c) || c == '-' ? c : '-').ToArray()).Trim('-');
        if (slug.Length == 0) slug = "vm";
        if (slug.Length > 24) slug = slug[..24];
        return slug + "-" + Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(3)).ToLowerInvariant();
    }

    static void WriteFiles(string dir, JsonElement files)
    {
        if (Directory.Exists(dir)) Directory.Delete(dir, true);
        Directory.CreateDirectory(dir);
        foreach (var f in files.EnumerateObject())
        {
            var rel = f.Name.Replace('/', '\\');
            if (rel.Contains("..") || Path.IsPathRooted(rel)) throw new VmfException("Недопустимое имя файла " + f.Name);
            var p = Path.Combine(dir, rel);
            Directory.CreateDirectory(Path.GetDirectoryName(p)!);
            var text = f.Value.GetString() ?? "";
            // Windows-файлы — CRLF, для Linux-шлюза — как есть (LF)
            if (p.EndsWith(".xml") || p.EndsWith(".ps1")) text = text.Replace("\r\n", "\n").Replace("\n", "\r\n");
            File.WriteAllText(p, text, p.EndsWith(".ps1") ? new System.Text.UTF8Encoding(true) : new System.Text.UTF8Encoding(false));
        }
    }

    /// <summary>Папка для диска из спецификации: пусто — библиотека. Проверяет запись и свободное место.</summary>
    string DiskDirFrom(JsonElement spec, long needBytes)
    {
        var d = Str(spec, "diskDir");
        if (string.IsNullOrWhiteSpace(d)) d = null;
        else
        {
            d = Path.GetFullPath(Environment.ExpandEnvironmentVariables(d.Trim()));
            if (string.Equals(d.TrimEnd('\\'), VmsDir.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) d = null;
        }
        var check = d ?? VmsDir;
        try { Directory.CreateDirectory(check); } catch (Exception e) { throw new VmfException("Нет доступа к папке " + check + ": " + e.Message); }
        var free = Storage.Free(check);
        if (free >= 0 && free < needBytes)
            throw new VmfException($"На диске {Path.GetPathRoot(check)} свободно {Storage.Gb(free)}, а нужно хотя бы {Storage.Gb(needBytes)}. Выберите другую папку.");
        return d;
    }

    static string[] Strings(JsonElement a) => a.ValueKind == JsonValueKind.Array ? a.EnumerateArray().Select(x => x.GetString()).ToArray() : Array.Empty<string>();
    static string Str(JsonElement o, string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : (o.TryGetProperty(k, out v) && v.ValueKind != JsonValueKind.Null ? v.ToString() : null);
    static int Int(JsonElement o, string k) => int.TryParse(Str(o, k), out var n) ? n : 0;
    static bool Bool(JsonElement o, string k) => o.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.True;

    /// <summary>Новый золотой образ из спецификации localTplSpec().</summary>
    public async Task<VmRecord> CreateTemplate(JsonElement spec)
    {
        var iso = Str(spec, "iso");
        if (string.IsNullOrWhiteSpace(iso) || !File.Exists(iso)) throw new VmfException("Не найден ISO Windows: " + iso);
        var r = new VmRecord
        {
            Kind = "template", Name = Str(spec, "name") ?? "win-golden", Edition = Str(spec, "edition"),
            Iso = iso, Virtio = Str(spec, "virtio"), Net = Str(spec, "net") ?? "nat", DiskSize = Math.Max(24, Int(spec, "diskSize")),
            Mac = Str(spec, "mac"), Ip = Str(spec, "ip"), Args = Strings(spec.GetProperty("args")), Clipboard = false, State = "new",
        };
        r.DiskDir = DiskDirFrom(spec, 20L << 30);
        r.Id = NewId(r.Name);
        r.DirPath = Path.Combine(VmsDir, r.Id);
        Directory.CreateDirectory(r.DirPath);
        try
        {
            WriteFiles(r.CfgDir, spec.GetProperty("files"));
            await Qemu.RunImg(S, "create", "-q", "-f", "qcow2", r.Disk, r.DiskSize + "G");
            Qemu.NewUefiVars(S, r.Vars);
            r.Save();
        }
        catch { TryDeleteFile(r.Disk); TryDeleteDir(r.DirPath); throw; }
        emit("library", null);
        return r;
    }

    /// <summary>Новая ВМ из профиля: связанный (или полный) клон готового образа.</summary>
    public async Task<VmRecord> CreateVm(JsonElement spec, string templateId)
    {
        var t = Get(templateId);
        if (t.Kind != "template" || t.State != "ready") throw new VmfException("Образ ещё не готов");
        if (IsRunning(t.Id)) throw new VmfException("Образ сейчас запущен");
        var r = new VmRecord
        {
            Kind = "vm", Name = Str(spec, "name"), Hostname = Str(spec, "hostname"), Preset = Str(spec, "preset"), Ip = Str(spec, "ip"),
            Mac = Str(spec, "mac"), Outbound = Str(spec, "outbound"), CpuModel = Str(spec, "cpuModel"), Memory = Int(spec, "memory"),
            Vcpu = Int(spec, "vcpu"), Clipboard = Bool(spec, "clipboard"), Share = Bool(spec, "share"), ShareLetter = Str(spec, "shareLetter") ?? "S",
            Args = Strings(spec.GetProperty("args")), Template = t.Id, CloneKind = Str(spec, "clone") == "full" ? "full" : "linked",
            Pending = true, WantSnapshot = Bool(spec, "snapshot"), ProfileId = Str(spec, "id"),
            Profile = spec.TryGetProperty("profile", out var pj) ? JsonNode.Parse(pj.GetRawText()) : null,
        };
        long tplBytes = 0; try { tplBytes = new FileInfo(t.Disk).Length; } catch { }
        r.DiskDir = DiskDirFrom(spec, r.CloneKind == "full" ? tplBytes + (2L << 30) : 3L << 30);
        r.Id = NewId(r.Name);
        r.DirPath = Path.Combine(VmsDir, r.Id);
        Directory.CreateDirectory(r.DirPath);
        try
        {
            WriteFiles(r.CfgDir, spec.GetProperty("files"));
            int grow = Int(spec, "diskGrow");
            if (r.CloneKind == "full") await Qemu.RunImg(S, "convert", "-q", "-O", "qcow2", t.Disk, r.Disk);
            else await Qemu.RunImg(S, "create", "-q", "-f", "qcow2", "-b", t.Disk, "-F", "qcow2", r.Disk);
            if (grow > 0) { try { await Qemu.RunImg(S, "resize", "-q", r.Disk, grow + "G"); } catch { /* меньше исходного — оставляем */ } }
            File.Copy(t.Vars, r.Vars, true);
            r.Save();
        }
        catch { TryDeleteFile(r.Disk); TryDeleteDir(r.DirPath); throw; }
        emit("library", null);
        return r;
    }

    public void Rename(string id, string name)
    {
        var r = Get(id);
        if (string.IsNullOrWhiteSpace(name)) throw new VmfException("Пустое имя");
        r.Name = name.Trim();
        r.Save();
        emit("library", null);
    }

    public void Delete(string id)
    {
        var r = Get(id);
        if (IsRunning(id)) throw new VmfException("Сначала выключите машину");
        if (r.Kind == "template")
        {
            var users = All().Where(v => v.Template == id && v.CloneKind == "linked").Select(v => v.Name).ToList();
            if (users.Count > 0) throw new VmfException("Образ используют связанные клоны: " + string.Join(", ", users) + ". Сначала удалите их.");
            try { File.SetAttributes(r.Disk, FileAttributes.Normal); } catch { }
        }
        if (!string.IsNullOrWhiteSpace(r.DiskDir)) TryDeleteFile(r.Disk);
        TryDeleteDir(r.DirPath);
        emit("library", null);
    }

    static void TryDeleteFile(string f)
    {
        try { if (File.Exists(f)) { File.SetAttributes(f, FileAttributes.Normal); File.Delete(f); } } catch { }
    }

    static void TryDeleteDir(string d)
    {
        try { if (Directory.Exists(d)) Directory.Delete(d, true); }
        catch (Exception e) { throw new VmfException("Не удалось удалить папку " + d + ": " + e.Message); }
    }

    /* ================================================================ снимки (qcow2, при выключенной ВМ) */

    public async Task<object> Snapshots(string id)
    {
        var r = Get(id);
        var info = JsonNode.Parse(await Qemu.RunImg(S, "info", "-U", "--output=json", r.Disk));
        var list = new List<object>();
        if (info?["snapshots"] is JsonArray arr)
            foreach (var sn in arr)
                list.Add(new { name = sn?["name"]?.GetValue<string>(), date = DateTimeOffset.FromUnixTimeSeconds(sn?["date-sec"]?.GetValue<long>() ?? 0).LocalDateTime });
        return list;
    }

    public async Task Snapshot(string id, string op, string name)
    {
        var r = Get(id);
        if (IsRunning(id)) throw new VmfException("Снимки делаются при выключенной машине");
        if (string.IsNullOrWhiteSpace(name) || name.Any(c => c is '"' or '\'' or ',' || char.IsControl(c))) throw new VmfException("Недопустимое имя снимка");
        var flag = op switch { "create" => "-c", "revert" => "-a", "delete" => "-d", _ => throw new VmfException("Неизвестная операция") };
        await Qemu.RunImg(S, "snapshot", flag, name, r.Disk);
        emit("library", null);
    }

    /* ================================================================ сеть и общая папка */

    public NetHub Hub
    {
        get
        {
            if (hub == null)
            {
                try { hub = new NetHub(S.HubPort); }
                catch (Exception e) { throw new VmfException($"Порт {S.HubPort}/UDP занят ({e.Message}). Измените его в настройках."); }
            }
            return hub;
        }
    }

    public bool IsolateGuests { set { Hub.Isolate = value; } }
    public (long rx, long tx) HubStats(int port) => hub != null && port > 0 ? hub.Stats(port) : (0, 0);

    public void EnsureShare(string dir)
    {
        var root = string.IsNullOrWhiteSpace(dir) ? DefaultShare : Environment.ExpandEnvironmentVariables(dir.Trim());
        if (dav == null)
        {
            try { dav = new DavServer(S.DavPort, root); }
            catch (Exception e) { throw new VmfException($"Порт {S.DavPort}/TCP для общей папки занят ({e.Message})."); }
        }
        else if (!string.Equals(dav.Root.TrimEnd('\\'), Path.GetFullPath(root).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) dav.SetRoot(root);
    }

    public string ShareRoot => dav?.Root;

    /* ================================================================ запуск */

    List<string> CommonArgs(VmRecord r, RunInfo ri)
    {
        var a = new List<string> { "-name", r.Name.Replace(",", ",,"), "-machine", "q35" };
        a.AddRange(Qemu.AccelArgs(S));
        a.AddRange(new[]
        {
            "-drive", $"if=pflash,format=raw,readonly=on,file={Qemu.Opt(Qemu.UefiCode(S))}",
            "-drive", $"if=pflash,format=raw,file={Qemu.Opt(r.Vars)}",
            "-drive", $"if=none,id=d0,file={Qemu.Opt(r.Disk)},format=qcow2,discard=unmap,detect-zeroes=unmap",
            "-device", "qemu-xhci,id=xhci", "-device", "usb-tablet,bus=xhci.0",
            "-device", "virtio-serial-pci,id=vser0",
            "-chardev", $"socket,id=qga,host=127.0.0.1,port={ri.QgaPort},server=on,wait=off",
            "-device", "virtserialport,bus=vser0.0,chardev=qga,name=org.qemu.guest_agent.0",
            "-qmp", $"tcp:127.0.0.1:{ri.QmpPort},server=on,wait=off",
            "-display", "none",
            "-vnc", $"127.0.0.1:{ri.VncDisplay},websocket=127.0.0.1:{ri.WsPort},password=on",
        });
        if (r.Clipboard || r.Kind == "template")
            a.AddRange(new[] { "-chardev", "qemu-vdagent,id=vdagent,name=vdagent,clipboard=on,mouse=off", "-device", "virtserialport,bus=vser0.0,chardev=vdagent,name=com.redhat.spice.0" });
        return a;
    }

    string[] HwArgs(VmRecord r, bool withNic)
    {
        var a = r.Args.Select(x => x.Replace("{CPU}", string.IsNullOrWhiteSpace(S.CpuModel) ? "max" : S.CpuModel.Trim())).ToList();
        // не больше логических процессоров этого ПК
        int host = Environment.ProcessorCount;
        int i = a.IndexOf("-smp");
        if (i >= 0 && i + 1 < a.Count && int.TryParse(a[i + 1].Split(',')[0], out var vcpu) && vcpu > host)
        {
            int thr = a[i + 1].Contains("threads=2") && host % 2 == 0 ? 2 : 1;
            a[i + 1] = $"{host},sockets=1,cores={host / thr},threads={thr},maxcpus={host}";
        }
        if (!withNic)
        {
            int k = a.FindIndex(x => x.Contains("netdev=n0"));
            if (k > 0) { a.RemoveAt(k); a.RemoveAt(k - 1); }
            a.AddRange(new[] { "-nic", "none" });
        }
        return a.ToArray();
    }

    public async Task<Running> Start(string id, JsonElement gwSpec)
    {
        var r = Get(id);
        if (IsRunning(id)) return Run(id);
        if (!File.Exists(r.Disk)) throw new VmfException("Нет файла диска " + r.Disk);
        if (r.Kind == "vm")
        {
            var t = r.CloneKind == "linked" ? All().FirstOrDefault(x => x.Id == r.Template) : null;
            if (t != null && IsRunning(t.Id)) throw new VmfException("Сейчас запущен образ, на котором основана машина");
        }
        if (r.Kind == "template" && r.State == "ready")
            throw new VmfException("Образ уже готов и обобщён sysprep — запускать его не нужно: создавайте из него машины.");

        if (r.Kind == "template" && r.State != "ready" && !File.Exists(r.Iso))
            throw new VmfException("Не найден ISO Windows: " + r.Iso + ". Укажите его заново: удалите этот образ и подготовьте новый.");
        bool viaGw = r.Kind == "vm" || r.Net == "gw";
        if (viaGw)
        {
            Progress(r.Id, "gw", Gw.Running ? "VPN-шлюз уже работает" : "Запуск VPN-шлюза…");
            if (gwSpec.ValueKind == JsonValueKind.Object) await Gw.Configure(gwSpec);
            await Gw.EnsureRunning();
            if (r.Share) EnsureShare(Gw.ShareDir);
        }

        var ri = new RunInfo
        {
            Started = DateTime.Now, QmpPort = Qemu.FreeTcpPort(), QgaPort = Qemu.FreeTcpPort(), VncDisplay = Qemu.FreeVncDisplay(),
            WsPort = Qemu.FreeTcpPort(), NetPort = viaGw ? Qemu.FreeUdpPort() : 0, VncPassword = Qemu.RandomPassword(8), Template = r.Kind == "template",
        };
        Progress(r.Id, "qemu", "Запуск машины в QEMU…");
        Qemu.RepairUefiVars(S, r.Vars);
        var args = CommonArgs(r, ri);
        bool nic = r.Kind == "vm" || r.Net != "none";
        args.AddRange(HwArgs(r, nic));
        if (viaGw) args.AddRange(new[] { "-netdev", $"dgram,id=n0,local.type=inet,local.host=127.0.0.1,local.port={ri.NetPort},remote.type=inet,remote.host=127.0.0.1,remote.port={Hub.ListenPort}" });
        else if (nic) args.AddRange(new[] { "-netdev", "user,id=n0" });

        if (r.Kind == "template")
        {
            if (r.State != "ready")
            {
                args.AddRange(new[] { "-drive", $"if=none,id=cd0,media=cdrom,readonly=on,file={Qemu.Opt(r.Iso)}", "-device", "ide-cd,drive=cd0,bus=ide.1,bootindex=0" });
                if (!string.IsNullOrWhiteSpace(r.Virtio) && File.Exists(r.Virtio))
                    args.AddRange(new[] { "-drive", $"if=none,id=cd1,media=cdrom,readonly=on,file={Qemu.Opt(r.Virtio)}", "-device", "ide-cd,drive=cd1,bus=ide.2" });
                args.AddRange(UsbFat(r.CfgDir, "VMFTOOLS"));
            }
        }
        else if (r.Pending && Directory.Exists(r.CfgDir)) args.AddRange(UsbFat(r.CfgDir, "VMFORGE"));

        var psi = new ProcessStartInfo(Qemu.System(S)) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true, WorkingDirectory = r.DirPath };
        foreach (var x in args) psi.ArgumentList.Add(x);
        try { if (File.Exists(r.LogFile)) File.Move(r.LogFile, r.PrevLogFile, true); } catch { }
        File.WriteAllText(r.LogFile, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] qemu-system-x86_64 {string.Join(' ', args.Select(Quote))}\n");
        if (viaGw) Hub.Attach(ri.NetPort, r.Id, false);
        Process p;
        try { p = Process.Start(psi)!; }
        catch (Exception e) { if (viaGw) Hub.Detach(ri.NetPort); throw new VmfException("Не удалось запустить QEMU: " + e.Message); }
        ri.Pid = p.Id;
        var run = new Running { Rec = r, Info = ri, Proc = p };
        lock (sync) running[r.Id] = run;
        PipeLog(p, r.LogFile);
        p.EnableRaisingEvents = true;
        p.Exited += (_, _) => _ = OnExit(run);

        try
        {
            await Attach(run);
        }
        catch
        {
            try { if (!p.HasExited) p.Kill(); } catch { }
            await Task.Delay(300);
            throw new VmfException("QEMU не запустился: " + LastLog(r.LogFile));
        }
        Log.Info("vm:" + r.Id, $"QEMU запущен, pid {p.Id}, ускорение {run.Accel}");
        if (run.Accel == "tcg" && S.Accel == "auto") Log.Warn("vm:" + r.Id, "WHPX недоступен, машина работает без ускорения: " + LastLog(r.LogFile));
        File.WriteAllText(r.RunFile, JsonSerializer.Serialize(ri));
        r.LastStart = DateTime.Now;
        r.Save();
        if (r.Kind == "template")
        {
            if (r.State == "new") { r.State = "installing"; r.Save(); }
            BeginInstall(run);
        }
        emit("library", null);
        return run;
    }

    void Progress(string id, string step, string text) { Log.Info("vm:" + id, text); EmitProgress(id, step, text); }
    void EmitProgress(string id, string step, string text) => emit("progress", new { id, step, text });

    static string Quote(string s) => s.Contains(' ') ? "\"" + s + "\"" : s;

    static string[] UsbFat(string dir, string label) => new[]
    {
        "-drive", $"if=none,id=cfg,format=raw,readonly=on,file.driver=vvfat,file.dir={Qemu.Opt(dir)},file.label={label}",
        "-device", "usb-storage,bus=xhci.0,drive=cfg,removable=on",
    };

    static void PipeLog(Process p, string file)
    {
        async Task Pump(StreamReader rd)
        {
            try
            {
                string line;
                while ((line = await rd.ReadLineAsync()) != null)
                    lock (file) File.AppendAllText(file, line + "\n");
            }
            catch { }
        }
        _ = Pump(p.StandardError);
        _ = Pump(p.StandardOutput);
    }

    public static string LastLog(string file)
    {
        try
        {
            var lines = File.ReadAllLines(file).Skip(1).Where(l => l.Trim().Length > 0).TakeLast(3).ToList();
            return lines.Count == 0 ? "(нет сообщений)" : string.Join(" / ", lines.Select(l => l.Replace(Path.GetDirectoryName(file) ?? "", "…")));
        }
        catch { return "(нет журнала)"; }
    }

    async Task Attach(Running run)
    {
        run.Qmp = await Qmp.Connect(run.Info.QmpPort, 20000);
        run.Qmp.OnEvent += (ev, data) => OnQmpEvent(run, ev, data);
        await run.Qmp.Exec("set_password", new { protocol = "vnc", password = run.Info.VncPassword });
        // Перезагрузка внутри процесса QEMU под WHPX может повесить машину на чёрном экране,
        // поэтому QEMU при перезагрузке завершается, а программа сразу запускает его заново.
        try { await run.Qmp.Exec("set-action", new { reboot = "shutdown" }); }
        catch (Exception e) { Log.Warn("vm:" + run.Rec.Id, "set-action: " + e.Message); }
        try
        {
            var acc = await run.Qmp.Exec("query-accelerators");
            run.Accel = acc?["enabled"]?.GetValue<string>() ?? "";
        }
        catch { run.Accel = ""; }
        var st = await run.Qmp.Exec("query-status");
        run.Status = st?["status"]?.GetValue<string>() == "paused" ? "paused" : "running";
    }

    void OnQmpEvent(Running run, string ev, JsonNode data)
    {
        if (ev is not ("RTC_CHANGE" or "NIC_RX_FILTER_CHANGED") && !ev.StartsWith("VNC_")) Log.Info("vm:" + run.Rec.Id, "QEMU: " + ev + (data == null ? "" : " " + data.ToJsonString()));
        switch (ev)
        {
            case "SHUTDOWN":
                var reason = data?["reason"]?.GetValue<string>() ?? "";
                run.Reboot = reason is "guest-reset" or "host-qmp-system-reset";
                run.GuestShutdown = !run.Reboot && data?["guest"]?.GetValue<bool>() == true;
                run.Status = run.Reboot ? "starting" : "stopping";
                if (!run.Reboot) break;
                emit("vmStatus", new { id = run.Rec.Id, status = run.Status, reboot = true });
                return;
            case "STOP": run.Status = "paused"; break;
            case "RESUME": run.Status = "running"; break;
            default: return;
        }
        emit("vmStatus", new { id = run.Rec.Id, status = run.Status });
    }

    /// <summary>На диск образа ещё ничего не записано — загружаться нужно с ISO.</summary>
    /// <summary>Файлы Windows ещё не скопированы: такую установку можно только начать заново с ISO.</summary>
    static bool DiskEmpty(VmRecord r)
    {
        try { return new FileInfo(r.Disk).Length < 3L << 30; } catch { return true; }
    }

    /// <summary>
    /// Начало установки: «Press any key to boot from CD or DVD…» нажимаем за пользователя (и при повторном
    /// запуске, пока диск пуст) и следим, что установщик действительно работает.
    /// </summary>
    void BeginInstall(Running run)
    {
        run.KeySpam?.Cancel();
        run.KeySpam = new CancellationTokenSource();
        if (!DiskEmpty(run.Rec)) return;
        try { File.Delete(run.Rec.StallShot); } catch { }
        _ = SpamKeys(run, run.KeySpam.Token);
        _ = WatchInstall(run, run.KeySpam.Token);
    }

    /// <summary>Нет обмена с дисками несколько минут, а Windows ещё не копируется — установка зависла.</summary>
    async Task WatchInstall(Running run, CancellationToken ct)
    {
        var limit = TimeSpan.FromMinutes(run.Accel == "tcg" ? 12 : 3);
        var id = run.Rec.Id;
        long last = -1;
        var quiet = Stopwatch.StartNew();
        while (!ct.IsCancellationRequested && IsRunning(id) && DiskEmpty(run.Rec))
        {
            try { await Task.Delay(10000, ct); } catch { return; }
            if (run.Status != "running") { quiet.Restart(); continue; }
            long io;
            try { io = await DiskIo(run); } catch { continue; }
            if (io != last) { last = io; quiet.Restart(); continue; }
            if (quiet.Elapsed < limit) continue;
            Log.Error("vm:" + id, $"Установка Windows не двигается {(int)quiet.Elapsed.TotalMinutes} мин: обмен с дисками {io >> 20} МБ, Windows не скопирована. Ускорение: {run.Accel}. {LastLog(run.Rec.LogFile)}");
            try { await run.Qmp.Exec("screendump", new { filename = run.Rec.StallShot, format = "png" }); } catch (Exception e) { Log.Warn("vm:" + id, "Снимок экрана не сделан: " + e.Message); }
            emit("installStall", new { id, minutes = (int)quiet.Elapsed.TotalMinutes });
            return;
        }
    }

    static async Task<long> DiskIo(Running run)
    {
        long io = 0;
        foreach (var b in (await run.Qmp.Exec("query-blockstats")) as JsonArray)
            io += (b?["stats"]?["rd_bytes"]?.GetValue<long>() ?? 0) + (b?["stats"]?["wr_bytes"]?.GetValue<long>() ?? 0);
        return io;
    }

    /// <summary>Нажимаем пробел, пока не пошла загрузка с ISO: дальше он попал бы в кнопку Cancel установщика.</summary>
    async Task SpamKeys(Running run, CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        var limit = TimeSpan.FromSeconds(run.Accel == "tcg" ? 300 : 120);
        long start = -1;
        while (!ct.IsCancellationRequested && sw.Elapsed < limit && IsRunning(run.Rec.Id))
        {
            try
            {
                var io = await DiskIo(run);
                if (start < 0) start = io;
                if (io - start > 24L << 20) { Log.Info("vm:" + run.Rec.Id, $"Загрузка с ISO началась через {(int)sw.Elapsed.TotalSeconds} с"); return; }
            }
            catch { }
            try { await run.Qmp.Exec("send-key", new { keys = new[] { new { type = "qcode", data = "spc" } } }); } catch { }
            await Task.Delay(700, CancellationToken.None);
        }
    }

    async Task OnExit(Running run)
    {
        run.KeySpam?.Cancel();
        // причина выключения приходит по QMP и может прочитаться чуть позже выхода процесса
        for (int i = 0; i < 10 && !run.Reboot && !run.GuestShutdown; i++) await Task.Delay(100);
        lock (sync) running.Remove(run.Rec.Id);
        if (run.Info.NetPort > 0) hub?.Detach(run.Info.NetPort);
        run.Qmp?.Dispose();
        int code = 0; try { code = run.Proc.ExitCode; } catch { }
        if (run.Reboot && !stopping)
        {
            Log.Info("vm:" + run.Rec.Id, "перезагрузка: QEMU запускается заново");
            try { File.Delete(run.Rec.RunFile); } catch { }
            try
            {
                await Start(run.Rec.Id, default);
                emit("vmStatus", new { id = run.Rec.Id, status = "running" });
            }
            catch (Exception e)
            {
                Log.Error("vm:" + run.Rec.Id, "после перезагрузки не запустилась: " + e.Message);
                emit("toast", new { text = "Машина не запустилась после перезагрузки: " + e.Message, error = true });
                emit("vmStatus", new { id = run.Rec.Id, status = "stopped" });
                emit("library", null);
            }
            return;
        }
        if (code != 0) Log.Error("vm:" + run.Rec.Id, $"QEMU завершился с кодом {code}: {LastLog(run.Rec.LogFile)}");
        else Log.Info("vm:" + run.Rec.Id, "машина выключена" + (run.GuestShutdown ? " (из самой Windows)" : ""));
        try { File.Delete(run.Rec.RunFile); } catch { }
        VmRecord r;
        try { r = Get(run.Rec.Id); } catch { emit("library", null); return; }
        bool restart = false;
        if (r.Kind == "template" && r.State == "installing" && run.GuestShutdown)
        {
            // sysprep выключил машину — образ готов
            r.State = "ready";
            r.Save();
            try { File.SetAttributes(r.Disk, File.GetAttributes(r.Disk) | FileAttributes.ReadOnly); } catch { }
            emit("toast", new { text = $"Образ «{r.Name}» готов. Теперь из него можно создавать машины." });
        }
        else if (r.Kind == "vm" && r.Pending && run.GuestShutdown)
        {
            r.Pending = false;
            r.Save();
            if (r.WantSnapshot)
            {
                try { await Qemu.RunImg(S, "snapshot", "-c", "clean", r.Disk); emit("toast", new { text = $"«{r.Name}»: первичная настройка завершена, сделан снимок clean." }); }
                catch (Exception e) { emit("toast", new { text = "Снимок clean не создан: " + e.Message, error = true }); }
                restart = true;
            }
        }
        emit("vmStatus", new { id = r.Id, status = "stopped" });
        emit("library", null);
        if (restart) emit("autoRestart", new { id = r.Id });
    }

    /// <summary>После перезапуска программы — найти машины, которые продолжают работать.</summary>
    public async Task Reattach()
    {
        foreach (var r in All())
        {
            if (!File.Exists(r.RunFile)) continue;
            RunInfo ri;
            try { ri = JsonSerializer.Deserialize<RunInfo>(File.ReadAllText(r.RunFile)); } catch { continue; }
            Process p = null;
            try { p = Process.GetProcessById(ri.Pid); if (!p.ProcessName.StartsWith("qemu-system", StringComparison.OrdinalIgnoreCase)) p = null; } catch { }
            if (p == null) { try { File.Delete(r.RunFile); } catch { } continue; }
            var run = new Running { Rec = r, Info = ri, Proc = p };
            lock (sync) running[r.Id] = run;
            if (ri.NetPort > 0) { try { Hub.Attach(ri.NetPort, r.Id, false); } catch { } }
            p.EnableRaisingEvents = true;
            p.Exited += (_, _) => _ = OnExit(run);
            try { await Attach(run); } catch { lock (sync) running.Remove(r.Id); }
        }
        await Gw.Reattach();
        // общая папка и изоляция нужны работающим машинам сразу, без ожидания следующего запуска
        if (Gw.Running || RunningCount > 0) Gw.ApplySaved();
    }

    public async Task Action(string id, string action)
    {
        var run = Run(id) ?? throw new VmfException("Машина выключена");
        switch (action)
        {
            case "shutdown": await run.Qmp.Exec("system_powerdown"); break;
            case "reset":
                await run.Qmp.Exec("system_reset");   // дальше сработает перезапуск в OnExit
                break;
            case "pause": await run.Qmp.Exec("stop"); break;
            case "resume": await run.Qmp.Exec("cont"); break;
            case "poweroff":
                run.GuestShutdown = run.Reboot = false;
                try { await run.Qmp.Exec("quit", null, 3000); } catch { }
                await Task.Delay(1500);
                try { if (!run.Proc.HasExited) run.Proc.Kill(); } catch { }
                break;
            default: throw new VmfException("Неизвестное действие");
        }
    }

    public async Task SendKeys(string id, string[] keys)
    {
        var run = Run(id) ?? throw new VmfException("Машина выключена");
        // каждая строка — одно сочетание: "ctrl-alt-delete", "meta_l-r"
        foreach (var combo in keys)
        {
            var parts = combo.Split('-', StringSplitOptions.RemoveEmptyEntries);
            await run.Qmp.Exec("send-key", new { keys = parts.Select(k => new { type = "qcode", data = k }).ToArray() });
        }
    }

    /// <summary>Выключить всё (при выходе из программы). Возвращает, когда процессы завершились или вышло время.</summary>
    public async Task ShutdownAll(bool hard, int timeoutMs)
    {
        stopping = true;
        List<Running> list;
        lock (sync) list = running.Values.ToList();
        foreach (var r in list)
        {
            try { await r.Qmp.Exec(hard ? "quit" : "system_powerdown", null, 3000); } catch { }
        }
        var sw = Stopwatch.StartNew();
        while (RunningCount > 0 && sw.ElapsedMilliseconds < timeoutMs) await Task.Delay(300);
        lock (sync) list = running.Values.ToList();
        foreach (var r in list) { try { r.Proc.Kill(); } catch { } }
        await Gw.Stop();
    }

    public void Dispose()
    {
        // машины остаются работать без программы: перезагружаться они должны сами
        stopping = true;
        List<Running> list;
        lock (sync) list = running.Values.ToList();
        try { Task.Run(() => Task.WhenAll(list.Select(r => r.Qmp?.Exec("set-action", new { reboot = "reset" }, 2000) ?? Task.FromResult<JsonNode>(null)))).Wait(2500); } catch { }
        hub?.Dispose();
        dav?.Dispose();
    }
}
