using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace VMForge.Desktop;

/// <summary>
/// VPN-шлюз: маленькая Debian-ВМ без экрана. Один сетевой интерфейс — интернет (user-net QEMU),
/// второй — изолированная сеть ВМ (через коммутатор программы). Наружу шлюз выпускает только
/// соединения xray к VLESS-серверам (nftables kill-switch). Конфигурация лежит на виртуальной
/// FAT-флешке CIDATA (cloud-init + vmforge/*), применяется при каждой загрузке.
/// </summary>
public sealed class Gateway
{
    const string ImageUrl = "https://cloud.debian.org/images/cloud/trixie/latest/";
    const string ImageName = "debian-13-genericcloud-amd64.qcow2";

    readonly Settings S;
    readonly Engine engine;
    readonly Action<string, object> emit;
    Process proc;
    Qmp qmp;
    RunInfo info;
    string wanMac = "52:54:00:76:00:01", lanMac = "52:54:00:76:00:02";
    int memory = 256, cores = 1;
    public string ShareDir { get; private set; } = "";
    public bool ShareOn { get; private set; }
    public string Accel { get; private set; } = "";
    bool downloading, wanted; int crashes; DateTime crashed;
    readonly Uplink uplink = new();
    public int Pid { get { try { return Running ? proc.Id : 0; } catch { return 0; } } }
    public string Problem { get; private set; }
    string lastLogged;

    public Gateway(Settings s, Engine e, Action<string, object> emit) { S = s; engine = e; this.emit = emit; LoadState(); }

    /* последняя конфигурация (MAC, ресурсы, общая папка, изоляция) переживает перезапуск программы */
    sealed class GwState { public string WanMac { get; set; } public string LanMac { get; set; } public int Memory { get; set; } public int Cores { get; set; } public bool ShareOn { get; set; } public string ShareDir { get; set; } public bool Isolate { get; set; } = true; }
    string StateFile => Path.Combine(Dir, "state.json");
    bool isolate = true;

    void LoadState()
    {
        try
        {
            if (!File.Exists(StateFile)) return;
            var st = JsonSerializer.Deserialize<GwState>(File.ReadAllText(StateFile));
            wanMac = st.WanMac ?? wanMac; lanMac = st.LanMac ?? lanMac;
            if (st.Memory > 0) memory = st.Memory;
            if (st.Cores > 0) cores = st.Cores;
            ShareOn = st.ShareOn; ShareDir = st.ShareDir ?? ""; isolate = st.Isolate;
        }
        catch { /* нет или повреждён — умолчания */ }
    }

    void SaveState()
    {
        try
        {
            Directory.CreateDirectory(Dir);
            File.WriteAllText(StateFile, JsonSerializer.Serialize(new GwState { WanMac = wanMac, LanMac = lanMac, Memory = memory, Cores = cores, ShareOn = ShareOn, ShareDir = ShareDir, Isolate = isolate }));
        }
        catch { }
    }

    /// <summary>Применить сохранённые настройки коммутатора и общей папки (при старте программы).</summary>
    public void ApplySaved()
    {
        engine.IsolateGuests = isolate;
        if (ShareOn) { try { engine.EnsureShare(ShareDir); } catch (Exception e) { emit("toast", new { text = e.Message, error = true }); } }
    }

    string Dir => Path.Combine(engine.Root, "gateway");
    public string DirPath => Dir;

    /// <summary>Адреса VPN-серверов — чтобы вычеркнуть их из выгружаемого журнала.</summary>
    public List<string> ServerHosts()
    {
        try { return File.ReadAllLines(Path.Combine(Seed, "vmforge", "servers.list")).Concat(UplinkLines().Select(l => string.Join(' ', l.Split(' ').Skip(1)))).Where(l => !l.StartsWith('#')).Select(l => l.Split(' ')[0].Trim()).Where(x => x.Length > 0).Distinct().ToList(); }
        catch { return new(); }
    }
    string Seed => Path.Combine(Dir, "seed");
    string[] UplinkLines() { try { return File.ReadAllLines(Path.Combine(Dir, "uplink.list")); } catch { return Array.Empty<string>(); } }
    void OpenUplink() { var l = UplinkLines(); uplink.Set(l.Skip(1), l.FirstOrDefault() ?? ""); }
    string DiskFile => Path.Combine(Dir, "gw.qcow2");
    string Serial => Path.Combine(Dir, "serial.log");
    string RunFile => Path.Combine(Dir, "run.json");
    string Image => Path.Combine(engine.ImagesDir, ImageName);
    /// <summary>Образ, который скачал установщик VMForge (в папке программы).</summary>
    static string BundledImage => Path.Combine(AppContext.BaseDirectory, "images", ImageName);
    public bool Running => proc != null && !proc.HasExited;
    public bool Configured => File.Exists(Path.Combine(Seed, "user-data"));

    /* ---------------- состояние для интерфейса ---------------- */

    public object View()
    {
        var (state, msg) = ParseSerial();
        if (Running && msg != lastLogged)
        {
            lastLogged = msg;
            if (state == "error") Log.Error("gateway", msg); else Log.Info("gateway", msg);
        }
        return new
        {
            running = Running, configured = Configured, imageReady = File.Exists(Image) || File.Exists(BundledImage), downloading,
            state = Running ? state : "stopped", message = Running ? msg : "", accel = Running ? Accel : "",
            problem = Problem, direct = UplinkLines().Length > 1, memory, cores,
            shareOn = ShareOn, shareRoot = engine.ShareRoot,
            netRx = Running && info != null ? engine.HubStats(info.NetPort).rx : 0, netTx = Running && info != null ? engine.HubStats(info.NetPort).tx : 0,
        };
    }

    /// <summary>Последнее сообщение VMFORGE: в консоли шлюза → booting | ready | error.</summary>
    (string state, string msg) ParseSerial()
    {
        try
        {
            using var fs = new FileStream(Serial, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (fs.Length > 262144) fs.Seek(-262144, SeekOrigin.End);
            using var rd = new StreamReader(fs, Encoding.UTF8);
            var text = rd.ReadToEnd();
            var last = text.Split('\n').Select(l => l.Trim()).Where(l => l.StartsWith("VMFORGE:")).LastOrDefault();
            if (last == null) return ("booting", "Загрузка…");
            last = last["VMFORGE:".Length..].Trim();
            if (last.StartsWith("READY")) return ("ready", last);
            if (last.StartsWith("ERROR")) return ("error", last[6..].Trim());
            return ("booting", last);
        }
        catch { return ("booting", "Загрузка…"); }
    }

    public string ConsoleText(int maxLines = 200)
    {
        try
        {
            using var fs = new FileStream(Serial, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var rd = new StreamReader(fs, Encoding.UTF8);
            var lines = rd.ReadToEnd().Replace("\r", "").Split('\n');
            // убрать управляющие последовательности терминала
            return string.Join("\n", lines.TakeLast(maxLines).Select(l => System.Text.RegularExpressions.Regex.Replace(l, @"\x1B\[[0-9;?]*[A-Za-z]|\x1B[()][0-9A-Za-z]|[\x00-\x08\x0B-\x1F]", "")));
        }
        catch { return ""; }
    }

    /* ---------------- конфигурация ---------------- */

    static string Hash(string dir)
    {
        if (!Directory.Exists(dir)) return "";
        using var sha = SHA256.Create();
        foreach (var f in Directory.GetFiles(dir, "*", SearchOption.AllDirectories).OrderBy(x => x, StringComparer.Ordinal))
        {
            var name = Encoding.UTF8.GetBytes(Path.GetRelativePath(dir, f));
            sha.TransformBlock(name, 0, name.Length, null, 0);
            var b = File.ReadAllBytes(f);
            sha.TransformBlock(b, 0, b.Length, null, 0);
        }
        sha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
        return Convert.ToHexString(sha.Hash!);
    }

    /// <summary>Записать файлы шлюза из localGwFiles(). Если шлюз запущен и что-то изменилось — перезапустить.</summary>
    public async Task<bool> Configure(JsonElement spec)
    {
        if (spec.TryGetProperty("outbounds", out var ob) && ob.GetInt32() == 0)
            throw new VmfException("Не добавлено ни одного VLESS-сервера: без него у машин не будет интернета. Откройте «Редактор профилей → VPN-шлюз и серверы».");
        wanMac = spec.GetProperty("wanMac").GetString();
        lanMac = spec.GetProperty("lanMac").GetString();
        memory = spec.TryGetProperty("memory", out var m) ? m.GetInt32() : 256;
        cores = spec.TryGetProperty("cores", out var c) ? c.GetInt32() : 1;
        ShareOn = spec.TryGetProperty("shareOn", out var so) && so.ValueKind == JsonValueKind.True;
        ShareDir = spec.TryGetProperty("shareDir", out var sd) ? sd.GetString() ?? "" : "";
        if (spec.TryGetProperty("isolate", out var iso)) isolate = iso.ValueKind != JsonValueKind.False;
        engine.IsolateGuests = isolate;
        SaveState();

        // адреса серверов для прямого выхода нужны самой программе, шлюзу они не передаются
        var up = spec.TryGetProperty("uplink", out var ul) && ul.ValueKind == JsonValueKind.Array ? ul.EnumerateArray().Select(x => x.GetString()).ToArray() : Array.Empty<string>();
        File.WriteAllLines(Path.Combine(Dir, "uplink.list"), up);

        var before = Hash(Seed);
        var tmp = Seed + ".new";
        if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
        Directory.CreateDirectory(tmp);
        foreach (var f in spec.GetProperty("files").EnumerateObject())
        {
            var rel = f.Name.Replace('/', '\\');
            if (rel.Contains("..") || Path.IsPathRooted(rel)) throw new VmfException("Недопустимое имя файла " + f.Name);
            var p = Path.Combine(tmp, rel);
            Directory.CreateDirectory(Path.GetDirectoryName(p)!);
            File.WriteAllText(p, (f.Value.GetString() ?? "").Replace("\r\n", "\n"), new UTF8Encoding(false));
        }
        bool changed = Hash(tmp) != before;
        if (changed)
        {
            if (Running) await Stop();
            if (Directory.Exists(Seed)) Directory.Delete(Seed, true);
            Directory.Move(tmp, Seed);
        }
        else Directory.Delete(tmp, true);
        if (Running) OpenUplink();
        if (ShareOn) engine.EnsureShare(ShareDir);
        return changed;
    }

    /* ---------------- образ Debian ---------------- */

    public async Task EnsureImage()
    {
        if (File.Exists(Image)) return;
        if (downloading) throw new VmfException("Образ шлюза уже скачивается");
        downloading = true;
        try
        {
            Directory.CreateDirectory(engine.ImagesDir);
            if (File.Exists(BundledImage))
            {
                // копия в библиотеку: диск шлюза ссылается на образ, а папка программы меняется при обновлении/удалении
                var tmp = Image + ".part";
                await Task.Run(() =>
                {
                    using var src = File.OpenRead(BundledImage);
                    using var dst = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20);
                    var buf = new byte[1 << 20]; long done = 0, total = src.Length; int n;
                    var sw = Stopwatch.StartNew();
                    while ((n = src.Read(buf)) > 0)
                    {
                        dst.Write(buf, 0, n); done += n;
                        if (sw.ElapsedMilliseconds > 400) { emit("job", new { id = "gwimage", title = "Образ шлюза (копирование)", done, total }); sw.Restart(); }
                    }
                });
                File.Move(tmp, Image, true);
                emit("job", new { id = "gwimage", title = "Образ шлюза (Debian 13)", finished = true });
                return;
            }
            using var http = new HttpClient { Timeout = TimeSpan.FromHours(2) };
            http.DefaultRequestHeaders.UserAgent.ParseAdd("VMForge-Desktop");
            var sums = await http.GetStringAsync(ImageUrl + "SHA512SUMS");
            var want = sums.Split('\n').Select(l => l.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries)).FirstOrDefault(p => p.Length == 2 && p[1] == ImageName)?[0]
                       ?? throw new VmfException("В SHA512SUMS нет " + ImageName);
            var part = Image + ".part";
            await Downloader.Get(http, ImageUrl + ImageName, part, (done, total) => emit("job", new { id = "gwimage", title = "Образ шлюза (Debian 13)", done, total }));
            using (var fs = File.OpenRead(part))
            {
                var got = Convert.ToHexString(await SHA512.HashDataAsync(fs)).ToLowerInvariant();
                if (got != want.ToLowerInvariant()) { fs.Close(); File.Delete(part); throw new VmfException("Контрольная сумма образа Debian не совпала — файл удалён"); }
            }
            File.Move(part, Image, true);
            emit("job", new { id = "gwimage", title = "Образ шлюза (Debian 13)", finished = true });
        }
        catch (Exception e) when (e is not VmfException)
        {
            emit("job", new { id = "gwimage", title = "Образ шлюза", finished = true, error = e.Message });
            throw new VmfException("Не удалось скачать образ шлюза: " + e.Message);
        }
        finally { downloading = false; }
    }

    /* ---------------- запуск ---------------- */

    public async Task EnsureRunning()
    {
        wanted = true;
        if (Running) return;
        if (!Configured) throw new VmfException("Шлюз ещё не настроен");
        await EnsureImage();
        Directory.CreateDirectory(Dir);
        OpenUplink();
        if (!File.Exists(DiskFile)) await Qemu.RunImg(S, "create", "-q", "-f", "qcow2", "-b", Image, "-F", "qcow2", DiskFile, "4G");
        var hub = engine.Hub;
        info = new RunInfo { Started = DateTime.Now, QmpPort = Qemu.FreeTcpPort(), NetPort = Qemu.FreeUdpPort() };
        var args = new List<string> { "-name", "vmforge-gw", "-machine", "q35" };
        args.AddRange(Qemu.AccelArgs(S));
        args.AddRange(new[]
        {
            "-cpu", string.IsNullOrWhiteSpace(S.CpuModel) ? "max" : S.CpuModel.Trim(), "-m", memory.ToString(), "-smp", cores.ToString(),
            "-drive", $"if=virtio,file={Qemu.Opt(DiskFile)},format=qcow2",
            "-drive", $"if=virtio,format=raw,readonly=on,file.driver=vvfat,file.dir={Qemu.Opt(Seed)},file.label=CIDATA",
            "-netdev", "user,id=wan", "-device", $"virtio-net-pci,netdev=wan,mac={wanMac}",
            "-netdev", $"dgram,id=lan,local.type=inet,local.host=127.0.0.1,local.port={info.NetPort},remote.type=inet,remote.host=127.0.0.1,remote.port={hub.ListenPort}",
            "-device", $"virtio-net-pci,netdev=lan,mac={lanMac}",
            "-display", "none", "-serial", $"file:{Serial}",
            "-qmp", $"tcp:127.0.0.1:{info.QmpPort},server=on,wait=off",
        });
        var psi = new ProcessStartInfo(Qemu.System(S)) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true, WorkingDirectory = Dir };
        foreach (var a in args) psi.ArgumentList.Add(a);
        var log = Path.Combine(Dir, "qemu.log");
        File.WriteAllText(log, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] qemu-system-x86_64 {string.Join(' ', args)}\n");
        try { File.Delete(Serial); } catch { }
        Log.Info("gateway", "запуск шлюза");
        hub.Attach(info.NetPort, "gateway", true);
        proc = Process.Start(psi)!;
        info.Pid = proc.Id;
        _ = Task.Run(async () => { try { var e = await proc.StandardError.ReadToEndAsync(); File.AppendAllText(log, e); } catch { } });
        _ = Task.Run(async () => { try { await proc.StandardOutput.ReadToEndAsync(); } catch { } });
        proc.EnableRaisingEvents = true;
        var p = proc;
        p.Exited += (_, _) => OnExit(p);
        try
        {
            qmp = await Qmp.Connect(info.QmpPort, 20000);
            Accel = (await qmp.Exec("query-accelerators"))?["enabled"]?.GetValue<string>() ?? "";
        }
        catch
        {
            try { if (!p.HasExited) p.Kill(); } catch { }
            await Task.Delay(300);
            throw new VmfException("Шлюз не запустился: " + Engine.LastLog(log));
        }
        Problem = null;
        Log.Event("Шлюз запущен");
        Log.Info("gateway", $"QEMU, pid {p.Id}, ускорение {Accel}");
        File.WriteAllText(RunFile, JsonSerializer.Serialize(info));
        emit("gateway", View());
    }

    void OnExit(Process p)
    {
        if (p != proc) return;
        if (info != null) engine.Hub.Detach(info.NetPort);
        qmp?.Dispose(); qmp = null; proc = null;
        Log.Event(wanted ? "Шлюз неожиданно остановился" : "Шлюз остановлен");
        try { File.Delete(RunFile); } catch { }
        emit("gateway", View());
        if (wanted && engine.NeedsGateway) _ = Recover();
    }

    /// <summary>Шлюз упал, пока работают машины: поднять его снова, но не бесконечно.</summary>
    async Task Recover()
    {
        if (crashed < DateTime.Now.AddMinutes(-10)) crashes = 0;
        crashed = DateTime.Now;
        if (++crashes > 4) { Problem = "Шлюз несколько раз остановился сам. Машины без интернета, подробности в журнале."; Log.Error("gateway", Problem); emit("gateway", View()); return; }
        await Task.Delay(2000 * crashes);
        if (!wanted || Running) return;
        try { await EnsureRunning(); }
        catch (Exception e) { Log.Error("gateway", e); Problem = e.Message; emit("gateway", View()); }
    }

    public async Task Restart() { await Stop(); await EnsureRunning(); }

    public async Task Reattach()
    {
        if (!File.Exists(RunFile)) return;
        try
        {
            info = JsonSerializer.Deserialize<RunInfo>(File.ReadAllText(RunFile));
            var p = Process.GetProcessById(info.Pid);
            if (!p.ProcessName.StartsWith("qemu-system", StringComparison.OrdinalIgnoreCase)) throw new Exception();
            proc = p; wanted = true; OpenUplink();
            engine.Hub.Attach(info.NetPort, "gateway", true);
            p.EnableRaisingEvents = true;
            p.Exited += (_, _) => OnExit(p);
            qmp = await Qmp.Connect(info.QmpPort, 5000);
            Accel = (await qmp.Exec("query-accelerators"))?["enabled"]?.GetValue<string>() ?? "";
        }
        catch { proc = null; try { File.Delete(RunFile); } catch { } }
    }

    public async Task Stop()
    {
        wanted = false;
        var p = proc;
        if (p == null || p.HasExited) return;
        try { await qmp.Exec("system_powerdown", null, 3000); } catch { }
        var sw = Stopwatch.StartNew();
        while (!p.HasExited && sw.ElapsedMilliseconds < 15000) await Task.Delay(250);
        try { if (!p.HasExited) { await qmp.Exec("quit", null, 2000); } } catch { }
        await Task.Delay(500);
        try { if (!p.HasExited) p.Kill(); } catch { }
        OnExit(p);
    }

    /// <summary>Сбросить шлюз к исходному состоянию (диск пересоздаётся при следующем запуске).</summary>
    public async Task Reset()
    {
        await Stop();
        try { File.Delete(DiskFile); File.Delete(Serial); } catch (Exception e) { throw new VmfException("Не удалось удалить диск шлюза: " + e.Message); }
        emit("gateway", View());
    }
}

public static class Downloader
{
    public static async Task Get(HttpClient http, string url, string file, Action<long, long> progress)
    {
        // .NET не идёт по редиректу https → http (так делает, например, fedorapeople.org):
        // проходим цепочку сами и возвращаем схему https.
        var uri = new Uri(url);
        HttpResponseMessage resp;
        for (int hop = 0; ; hop++)
        {
            resp = await http.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead);
            int code = (int)resp.StatusCode;
            if (code < 300 || code > 399 || resp.Headers.Location is null) break;
            if (hop >= 10) { resp.Dispose(); throw new HttpRequestException("слишком много перенаправлений: " + url); }
            var next = resp.Headers.Location.IsAbsoluteUri ? resp.Headers.Location : new Uri(uri, resp.Headers.Location);
            if (uri.Scheme == Uri.UriSchemeHttps && next.Scheme == Uri.UriSchemeHttp)
                next = new UriBuilder(next) { Scheme = Uri.UriSchemeHttps, Port = -1 }.Uri;
            resp.Dispose();
            uri = next;
        }
        using var _resp = resp;
        resp.EnsureSuccessStatusCode();
        long total = resp.Content.Headers.ContentLength ?? -1, done = 0;
        await using var src = await resp.Content.ReadAsStreamAsync();
        await using var dst = new FileStream(file, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20, true);
        var buf = new byte[1 << 20];
        var sw = Stopwatch.StartNew();
        int n;
        while ((n = await src.ReadAsync(buf)) > 0)
        {
            await dst.WriteAsync(buf.AsMemory(0, n));
            done += n;
            if (sw.ElapsedMilliseconds > 400) { progress(done, total); sw.Restart(); }
        }
        progress(done, total);
    }
}
