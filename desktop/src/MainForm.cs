using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace VMForge.Desktop;

/// <summary>
/// Главное окно: список машин (https://app.vmforge/home.html) или экран машины (console.html —
/// noVNC подключается к встроенному VNC QEMU через WebSocket на 127.0.0.1).
/// </summary>
public sealed partial class MainForm : Form
{
    readonly Settings S = Settings.Load();
    readonly Engine engine;
    readonly Uploader uploader;
    readonly WebView2 web;
    CoreWebView2Environment env;

    string consoleVm;
    bool fullscreen;
    Rectangle normalBounds;
    FormWindowState normalState;
    string lastToVm, lastFromVm;
    bool uploading, closingConfirmed;
    readonly HashSet<string> jobs = new();

    static readonly JsonSerializerOptions JsonOpt = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public MainForm(bool toTray = false)
    {
        engine = new Engine(S, (n, d) => { try { BeginInvoke(() => Event(n, d)); } catch { /* окно закрыто */ } });
        uploader = new Uploader(S, engine);
        Text = "VMForge";
        BackColor = Dark ? Color.FromArgb(0x18, 0x1B, 0x1C) : Color.FromArgb(0xF4, 0xF6, 0xF6);
        MinimumSize = new Size(760, 520);
        Size = new Size(1280, 820);
        StartPosition = FormStartPosition.CenterScreen;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { /* без значка */ }

        if (S.Bounds is { Length: 4 })
        {
            var r = new Rectangle(S.Bounds[0], S.Bounds[1], S.Bounds[2], S.Bounds[3]);
            if (Screen.AllScreens.Any(sc => sc.WorkingArea.IntersectsWith(r))) { StartPosition = FormStartPosition.Manual; Bounds = r; }
        }
        if (S.Maximized) WindowState = FormWindowState.Maximized;

        web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
        Controls.Add(web);

        Load += async (_, _) => await InitAsync();
        Activated += (_, _) => OnActivated();
        FormClosing += OnClosing;
        Resize += (_, _) => UpdateScreenSize();
        DpiChanged += (_, _) => UpdateScreenSize();
        SetupShell(toTray);
    }

    async Task InitAsync()
    {
        try
        {
            var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VMForge", "WebView2");
            env = await CoreWebView2Environment.CreateAsync(null, data);
            await web.EnsureCoreWebView2Async(env);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show(this, "Не найден Microsoft Edge WebView2 Runtime. Он есть в Windows 11; для Windows 10 скачайте его с сайта Microsoft:\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703",
                "VMForge", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }

        var core = web.CoreWebView2;
        WebHost.Setup(core, env, this);
        core.WebMessageReceived += OnMessage;
        core.DocumentTitleChanged += (_, _) => UpdateTitle();
        Log.Start(SystemInfo());
        try { await engine.Reattach(); } catch (Exception e) { Log.Warn("app", "переподключение к машинам: " + e.Message); }
        ApplyTheme();
        core.Navigate(WebHost.AppOrigin + "/home.html");
        _ = RescanDevices();
    }

    bool IsConsole => web.CoreWebView2 != null && web.Source != null && web.Source.AbsolutePath.StartsWith("/console.html");

    void UpdateTitle()
    {
        var r = consoleVm != null && IsConsole ? engine.Run(consoleVm)?.Rec : null;
        Text = r != null ? $"{r.Name} — VMForge" : "VMForge";
    }

    /* ======================================================== мост страница ⇄ программа */

    void Post(object o)
    {
        if (web.CoreWebView2 == null) return;
        web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(o, JsonOpt));
    }

    void Event(string name, object data = null)
    {
        if (name is "library" or "vmStatus" or "gateway") UpdateTray();
        if (name == "autoRestart" && data != null)
        {
            // после первичной настройки и снимка — снова включить машину
            var id = JsonSerializer.SerializeToElement(data).GetProperty("id").GetString();
            _ = Task.Run(async () => { try { await engine.Start(id, default); } catch (Exception e) { BeginInvoke(() => Event("toast", new { text = e.Message, error = true })); } });
            return;
        }
        if (name == "job" && data != null)
        {
            var j = JsonSerializer.SerializeToElement(data);
            var id = j.GetProperty("id").GetString();
            if (j.TryGetProperty("finished", out _)) jobs.Remove(id); else jobs.Add(id);
        }
        var dict = data == null ? new Dictionary<string, object>() : JsonSerializer.Deserialize<Dictionary<string, object>>(JsonSerializer.Serialize(data, JsonOpt));
        dict["event"] = name;
        Post(dict);
    }

    async void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        Uri src;
        try { src = new Uri(e.Source); } catch { return; }
        if (src.Host != WebHost.AppHost) return;
        bool fromConsole = src.AbsolutePath.StartsWith("/console.html");

        int id = 0;
        string name = "?";
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var msg = doc.RootElement;
            id = msg.TryGetProperty("id", out var i) ? i.GetInt32() : 0;
            var cmd = name = msg.GetProperty("cmd").GetString();
            if (!Quiet.Contains(cmd)) Log.Info("ui", cmd + (Arg(msg.TryGetProperty("args", out var la) ? la : default, "id") is { } lid ? " " + lid : ""));
            var args = msg.TryGetProperty("args", out var a) ? a.Clone() : default;
            var files = new List<string>();
            if (e.AdditionalObjects != null)
                foreach (var o in e.AdditionalObjects)
                    if (o is CoreWebView2File f) files.Add(f.Path);

            var result = await HandleCommand(cmd, args, files, fromConsole);
            Reply(id, true, result, null);
        }
        catch (Exception ex) { Log.Error("ui:" + name, ex); Reply(id, false, null, ex.Message); }
    }

    // частые и служебные запросы страниц в журнал не пишем
    static readonly HashSet<string> Quiet = new() { "state", "library", "diskSpace", "consoleInfo", "getClipboard", "setClipboard", "setPref", "logText", "logSources", "pageError", "sendKeys", "devices", "mcp" };

    string SystemInfo()
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine($"VMForge {Application.ProductVersion.Split('+')[0]}, .NET {Environment.Version}");
        sb.AppendLine($"{System.Runtime.InteropServices.RuntimeInformation.OSDescription}, {System.Globalization.CultureInfo.CurrentUICulture.Name}");
        sb.AppendLine($"CPU: {Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\HARDWARE\DESCRIPTION\System\CentralProcessor\0", "ProcessorNameString", "?")}, потоков {Environment.ProcessorCount}");
        sb.AppendLine($"Память: {new Microsoft.VisualBasic.Devices.ComputerInfo().TotalPhysicalMemory >> 20} МБ");
        var q = Qemu.Dir(S);
        sb.AppendLine("QEMU: " + (q == null ? "не найден" : q + ", " + (FileVersionInfo.GetVersionInfo(Path.Combine(q, "qemu-system-x86_64.exe")).ProductVersion ?? "версия неизвестна")));
        sb.AppendLine("WinHvPlatform.dll: " + (File.Exists(Path.Combine(Environment.SystemDirectory, "WinHvPlatform.dll")) ? "есть" : "нет (компонент WHPX не включён)"));
        sb.AppendLine($"Библиотека: {engine.Root}, свободно {Storage.Gb(Storage.Free(engine.Root))}");
        sb.Append($"Настройки: ускорение {S.Accel}, CPU {S.CpuModel}, порты {S.HubPort}/{S.DavPort}");
        return sb.ToString();
    }

    void Reply(int id, bool ok, object result, string error)
    {
        if (id != 0) Post(new { id, ok, result, error });
    }

    static string Arg(JsonElement a, string name) =>
        a.ValueKind == JsonValueKind.Object && a.TryGetProperty(name, out var v) && v.ValueKind != JsonValueKind.Null
            ? (v.ValueKind == JsonValueKind.String ? v.GetString() : v.ToString()) : null;
    static int ArgInt(JsonElement a, string name) => int.TryParse(Arg(a, name), out var n) ? n : 0;
    static bool ArgBool(JsonElement a, string name) => Arg(a, name) is "true" or "True" or "1";
    static JsonElement ArgObj(JsonElement a, string name) => a.ValueKind == JsonValueKind.Object && a.TryGetProperty(name, out var v) ? v : default;

    object StateView()
    {
        var qdir = Qemu.Dir(S);
        return new
        {
            settings = new { S.QemuDir, S.LibraryDir, S.Accel, S.CpuModel, S.HubPort, S.DavPort, S.WindowMode, S.ClipboardMode, S.Scale, S.UploadMethod, S.GuestFolder, S.OnClose, S.Theme, S.AutoRun, S.AutoVm, S.AutoSave, S.Direct, S.McpLink },
            shares = S.Shares, dark = Dark,
            qemu = qdir, library = engine.Root, hostCpus = Environment.ProcessorCount,
            hostRamMb = (long)(new Microsoft.VisualBasic.Devices.ComputerInfo().TotalPhysicalMemory / 1048576),
            last = S.LastVm, lastWhen = S.LastWhen, fullscreen,
            virtioIso = engine.VirtioIso,
            bundledIsos = BundledIsos(),
            version = Application.ProductVersion.Split('+')[0],
        };
    }

    // ISO Windows, которые скачал установщик: <папка программы>\images\<префикс>-<язык>.iso
    static readonly (string prefix, string title, string edition)[] KnownIsos =
    {
        ("Win11-Enterprise", "Windows 11 Enterprise 26H2 (ознакомительная)", "Windows 11 Enterprise Evaluation"),
        ("Win11-LTSC2024", "Windows 11 Enterprise LTSC 2024 (ознакомительная)", "Windows 11 Enterprise LTSC 2024 Evaluation"),
        ("WinServer2025", "Windows Server 2025 Standard (ознакомительная)", "Windows Server 2025 SERVERSTANDARD"),
    };

    static List<object> BundledIsos()
    {
        var res = new List<object>();
        var dir = Path.Combine(AppContext.BaseDirectory, "images");
        if (!Directory.Exists(dir)) return res;
        foreach (var (prefix, title, edition) in KnownIsos)
            foreach (var f in Directory.GetFiles(dir, prefix + "-*.iso").OrderBy(x => x))
            {
                var code = Path.GetFileNameWithoutExtension(f)[(prefix.Length + 1)..];
                var parts = code.Split('-');
                var lang = parts.Length == 2 ? parts[0].ToLowerInvariant() + "-" + parts[1].ToUpperInvariant() : code;
                res.Add(new { path = f, title = $"{title}, {lang}", edition, lang, server = prefix.StartsWith("WinServer") });
            }
        return res;
    }

    string VirtioDownloadPath => Path.Combine(engine.ImagesDir, "virtio-win.iso");

    object LibraryView() => new
    {
        items = engine.All().Select(engine.View).ToList(),
        gateway = engine.Gw.View(), events = Log.Events(),
        jobs = jobs.ToList(),
    };

    async Task<object> HandleCommand(string cmd, JsonElement a, List<string> files, bool fromConsole)
    {
        switch (cmd)
        {
            /* ---------- общее ---------- */
            case "state": return StateView();

            case "saveSettings":
            {
                SaveShellPrefs(a);
                S.QemuDir = (Arg(a, "qemuDir") ?? "").Trim();
                var lib = (Arg(a, "libraryDir") ?? "").Trim();
                if (lib != S.LibraryDir && engine.RunningCount > 0) throw new VmfException("Папку библиотеки можно менять, когда все машины выключены");
                S.LibraryDir = lib;
                S.Accel = Settings.In(Arg(a, "accel"), "auto", "whpx", "tcg") ? Arg(a, "accel") : "auto";
                S.CpuModel = string.IsNullOrWhiteSpace(Arg(a, "cpuModel")) ? "max" : Arg(a, "cpuModel").Trim();
                S.WindowMode = Settings.In(Arg(a, "windowMode"), "window", "fullscreen") ? Arg(a, "windowMode") : "window";
                S.ClipboardMode = Settings.In(Arg(a, "clipboardMode"), "off", "toVm", "fromVm", "both") ? Arg(a, "clipboardMode") : "both";
                S.Scale = Settings.In(Arg(a, "scale"), "fit", "real", "remote") ? Arg(a, "scale") : "remote";
                S.UploadMethod = Settings.In(Arg(a, "uploadMethod"), "auto", "share", "agent") ? Arg(a, "uploadMethod") : "auto";
                S.GuestFolder = string.IsNullOrWhiteSpace(Arg(a, "guestFolder")) ? @"C:\Users\Public\Desktop" : Arg(a, "guestFolder").Trim();
                S.OnClose = Settings.In(Arg(a, "onClose"), "tray", "ask", "shutdown", "save", "keep") ? Arg(a, "onClose") : "tray";
                if (ArgInt(a, "hubPort") is > 1024 and < 65536 and var hp) S.HubPort = hp;
                if (ArgInt(a, "davPort") is > 1024 and < 65536 and var dp) S.DavPort = dp;
                S.Save();
                return StateView();
            }

            case "setPref":
            {
                var key = Arg(a, "key"); var val = Arg(a, "value");
                if (key == "clipboardMode" && Settings.In(val, "off", "toVm", "fromVm", "both")) S.ClipboardMode = val;
                else if (key == "scale" && Settings.In(val, "fit", "real", "remote")) S.Scale = val;
                else if (key == "windowMode" && Settings.In(val, "window", "fullscreen")) S.WindowMode = val;
                else throw new ArgumentException("Неизвестная настройка");
                S.Save();
                return null;
            }

            case "openExternal": WebHost.OpenExternal(Arg(a, "url")); return null;
            case "openEditor": OpenEditor(Arg(a, "hash")); return null;
            case "home":
                if (!IsConsole) web.CoreWebView2.Navigate(WebHost.AppOrigin + "/home.html");
                return null;
            case "isoInfo": { var p = Arg(a, "path"); return await Task.Run(() => IsoInfo.Read(p)); }
            case "diskSpace": return Storage.Info(Arg(a, "path"));
            case "newKey": return VmPack.NewKey();
            case "vmExport": return await ExportVm(a);
            case "vmPackInfo":
                try { return VmPack.Info(Arg(a, "file"), Arg(a, "key")).ToJsonString(); }
                catch (VmfException e) when (e.Message == "NEED_KEY") { return "{\"needKey\":true}"; }
            case "vmImport": return await ImportVm(a);

            case "pickFile":
            {
                using var dlg = new OpenFileDialog { Title = Arg(a, "title") ?? "Выберите файл", Filter = Arg(a, "filter") ?? "Все файлы|*.*" };
                return dlg.ShowDialog(this) == DialogResult.OK ? dlg.FileName : null;
            }

            case "pickFolder":
            {
                using var dlg = new FolderBrowserDialog { Description = Arg(a, "title") ?? "Выберите папку", UseDescriptionForTitle = true };
                return dlg.ShowDialog(this) == DialogResult.OK ? dlg.SelectedPath : null;
            }

            case "openFolder":
            {
                var what = Arg(a, "what");
                string path = what switch
                {
                    "library" => engine.Root,
                    "share" => engine.ShareRoot ?? engine.DefaultShare,
                    "vm" => engine.Get(Arg(a, "id")).DirPath,
                    "gateway" => Path.Combine(engine.Root, "gateway"),
                    "logs" => Log.Dir,
                    _ => throw new ArgumentException("Неизвестная папка"),
                };
                Directory.CreateDirectory(path);
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + path + "\"") { UseShellExecute = true });
                return null;
            }

            case "enableWhpx":
                // Компонент Windows «Платформа низкоуровневой оболочки Windows» (нужны права администратора и перезагрузка)
                try
                {
                    Process.Start(new ProcessStartInfo("dism.exe", "/online /enable-feature /featurename:HypervisorPlatform /all /norestart") { UseShellExecute = true, Verb = "runas" });
                }
                catch (System.ComponentModel.Win32Exception) { throw new VmfException("Отменено"); }
                return null;

            /* ---------- библиотека ---------- */
            case "library": return LibraryView();

            case "createTemplate":
            {
                var r = await engine.CreateTemplate(ArgObj(a, "spec"));
                return engine.View(r);
            }

            case "createVm":
            {
                var r = await engine.CreateVm(ArgObj(a, "spec"), Arg(a, "template"));
                return engine.View(r);
            }

            case "rename": engine.Rename(Arg(a, "id"), Arg(a, "name")); return null;
            case "delete": engine.Delete(Arg(a, "id")); return null;
            /* ---------- журнал ---------- */
            case "pageError": Log.Error("page", Arg(a, "text")); return null;
            case "logSources":
                return new[] { new { id = "app", name = "Программа" }, new { id = "gateway", name = "VPN-шлюз" } }
                    .Concat(engine.All().Select(r => new { id = r.Id, name = r.Name })).ToList();
            case "logText":
            {
                var id = Arg(a, "id");
                if (id is null or "app") return Log.AppText();
                if (id == "gateway") return Log.Tail(Path.Combine(engine.Gw.DirPath, "qemu.log")) + Log.Tail(Path.Combine(engine.Gw.DirPath, "serial.log"));
                var r = engine.Get(id);
                return Log.Tail(r.PrevLogFile) + Log.Tail(r.LogFile);
            }
            case "logExport":
            {
                using var dlg = new SaveFileDialog { Title = "Выгрузить журнал", Filter = "Архив (*.zip)|*.zip", FileName = $"vmforge-log-{DateTime.Now:yyyyMMdd-HHmm}.zip" };
                if (dlg.ShowDialog(this) != DialogResult.OK) return null;
                var file = dlg.FileName; var sys = SystemInfo();
                await Task.Run(() => Log.Export(file, engine, sys));
                return file;
            }

            case "log": { var r = engine.Get(Arg(a, "id")); return File.Exists(r.LogFile) ? File.ReadAllText(r.LogFile) : ""; }

            case "start":
            {
                var run = await engine.Start(Arg(a, "id"), ArgObj(a, "gateway"));
                return new { accel = run.Accel };
            }

            case "action":
            {
                var act = Arg(a, "action");
                if (!Settings.In(act, "shutdown", "poweroff", "reset", "restart", "hibernate", "pause", "resume")) throw new ArgumentException("Недопустимое действие");
                await engine.Action(Arg(a, "id") ?? consoleVm, act);
                return null;
            }

            case "snapshots": return await engine.Snapshots(Arg(a, "id"));
            case "snapshot": await engine.Snapshot(Arg(a, "id"), Arg(a, "op"), Arg(a, "name")); return null;

            case "downloadVirtio":
                _ = DownloadVirtio();
                return null;

            case "vmConfig": await engine.Configure(Arg(a, "id"), a); return null;
            case "vmDisk": return await engine.DiskGb(Arg(a, "id"));
            case "offline": engine.SetOffline(Arg(a, "id"), ArgBool(a, "off")); return null;

            /* ---------- устройства ---------- */
            case "devices": if (ArgBool(a, "scan")) await engine.Dev.Rescan(); return engine.Dev.View();
            case "deviceAttach": return await engine.Dev.Attach(Arg(a, "id"), Arg(a, "vm"), true);
            case "deviceDetach": await engine.Dev.Detach(Arg(a, "id"), true); return null;
            case "deviceBaud": await engine.Dev.SetBaud(Arg(a, "id"), ArgInt(a, "baud")); return null;

            /* ---------- MCP ---------- */
            case "mcp":
                if (ArgBool(a, "scan")) await Task.Run(engine.Mcp.Rescan);
                return new
                {
                    link = engine.Mcp.Link.View(),
                    servers = engine.Mcp.All().Select(s => new { s.Id, s.Name, s.Source, s.Kind, s.Remote, s.Manual, s.Url, s.Command, path = McpRelay.PathOf(s), port = engine.Mcp.PortOf(s.Id), error = engine.Mcp.Error(s.Id), vms = S.Mcp.TryGetValue(s.Id, out var l) ? l : new List<string>() }).ToList(),
                };
            case "mcpFind": return await engine.Mcp.Find();
            case "mcpAdd": return (await engine.Mcp.Add(Arg(a, "name"), Arg(a, "address"))).Name;
            case "mcpRemove": engine.Mcp.Remove(Arg(a, "id")); return null;
            case "mcpAllow": engine.Mcp.Allow(Arg(a, "id"), Arg(a, "vm"), ArgBool(a, "on")); return null;
            case "mcpLinkPath":
            {
                using var dlg = new OpenFileDialog { Title = "Где лежит mcp-link.exe", Filter = "mcp-link.exe|mcp-link.exe" };
                if (dlg.ShowDialog(this) != DialogResult.OK) return null;
                S.McpLink = dlg.FileName; S.Save(); engine.Mcp.Link.Start(); return S.McpLink;
            }
            case "mcpLinkWay":
                if (!Settings.In(Arg(a, "way"), "cloud", "vpn")) throw new ArgumentException("Неизвестный способ связи");
                await engine.Mcp.Link.Run(Arg(a, "secret"), null, 60000, Arg(a, "way")); return null;
            case "mcpLinkPair":
            {
                var r = await engine.Mcp.Link.Run(Arg(a, "secret"), j => { if (j?["digits"] is { } d) BeginInvoke(() => Event("mcpDigits", new { digits = d.ToString() })); }, 600000, "pair");
                return r.LastOrDefault()?["name"]?.ToString();
            }
            case "mcpLinkForget": await engine.Mcp.Link.Run(null, null, 30000, "forget", Arg(a, "name")); return null;

            /* ---------- шлюз ---------- */
            case "gwRestart": await engine.Gw.Configure(ArgObj(a, "spec")); await engine.Gw.Restart(); return engine.Gw.View();
            case "gwConfigure": return new { changed = await engine.Gw.Configure(ArgObj(a, "spec")) };
            case "gwStart": await engine.Gw.Configure(ArgObj(a, "spec")); await engine.Gw.EnsureRunning(); return engine.Gw.View();
            case "gwStop": await engine.Gw.Stop(); return engine.Gw.View();
            case "gwReset":
                if (engine.RunningCount > 0) throw new VmfException("Сначала выключите все машины");
                await engine.Gw.Reset(); return engine.Gw.View();
            case "gwLog": return engine.Gw.ConsoleText();

            /* ---------- экран машины ---------- */
            case "connect":
            {
                var id = Arg(a, "id");
                var run = engine.Run(id);
                UpdateScreenSize(Arg(a, "mode") ?? S.WindowMode);
                if (run == null)
                {
                    if (!ArgBool(a, "start")) throw new VmfException("Машина выключена");
                    run = await engine.Start(id, ArgObj(a, "gateway"));
                }
                consoleVm = id;
                if (Arg(a, "mode") is "window" or "fullscreen") S.WindowMode = Arg(a, "mode");
                S.LastVm = id; S.LastWhen = DateTime.Now; S.Save();
                if (S.WindowMode == "fullscreen") SetFullscreen(true);
                lastToVm = null;
                web.CoreWebView2.Navigate(WebHost.AppOrigin + "/console.html?vm=" + Uri.EscapeDataString(id));
                return null;
            }

            case "consoleInfo":
            {
                if (!fromConsole || consoleVm == null) throw new VmfException("Нет активного подключения");
                var run = engine.Run(consoleVm) ?? throw new VmfException("Машина выключена");
                var r = run.Rec;
                return new
                {
                    id = r.Id, name = r.Name, kind = r.Kind, wsUrl = $"ws://127.0.0.1:{run.Info.WsPort}", password = run.Info.VncPassword,
                    vncClipboard = r.Clipboard || r.Kind == "template", agent = true, accel = run.Accel, status = run.Status, video = run.Video,
                    S.ClipboardMode, S.Scale, fullscreen, S.GuestFolder, S.UploadMethod, share = r.Share, shareLetter = r.ShareLetter,
                };
            }

            case "disconnect":
                consoleVm = null;
                if (fullscreen) SetFullscreen(false);
                web.CoreWebView2.Navigate(WebHost.AppOrigin + "/home.html" + (Arg(a, "log") is { Length: > 0 } lg ? "#log=" + Uri.EscapeDataString(lg) : ""));
                UpdateTitle();
                return null;

            case "fullscreen":
                SetFullscreen(a.ValueKind == JsonValueKind.Object && a.TryGetProperty("on", out _) ? ArgBool(a, "on") : !fullscreen);
                return fullscreen;

            case "sendKeys":
            {
                var keys = a.TryGetProperty("keys", out var k) ? k.EnumerateArray().Select(x => x.GetString()).ToArray() : Array.Empty<string>();
                await engine.SendKeys(consoleVm ?? throw new VmfException("Нет подключения"), keys);
                return null;
            }

            case "setClipboard":
            {
                if (!fromConsole || !Settings.In(S.ClipboardMode, "fromVm", "both")) return null;
                var text = Arg(a, "text");
                if (string.IsNullOrEmpty(text)) return null;
                lastFromVm = text; lastToVm = text;
                try { Clipboard.SetText(text); } catch { /* буфер занят другой программой */ }
                return null;
            }

            case "getClipboard":
                try { return Clipboard.ContainsText() ? Clipboard.GetText() : ""; } catch { return ""; }

            case "upload":
                if (!fromConsole || consoleVm == null) throw new VmfException("Нет активного подключения");
                return await UploadFiles(files);

            case "pickFiles":
            {
                if (!fromConsole || consoleVm == null) throw new VmfException("Нет активного подключения");
                using var dlg = new OpenFileDialog { Multiselect = true, Title = "Файлы для передачи в машину" };
                if (dlg.ShowDialog(this) != DialogResult.OK) return null;
                return await UploadFiles(dlg.FileNames.ToList());
            }
        }
        throw new ArgumentException("Неизвестная команда: " + cmd);
    }

    async Task DownloadVirtio()
    {
        const string url = "https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso";
        if (jobs.Contains("virtio")) return;
        try
        {
            Directory.CreateDirectory(engine.ImagesDir);
            using var http = new HttpClient { Timeout = TimeSpan.FromHours(3) };
            http.DefaultRequestHeaders.UserAgent.ParseAdd("VMForge-Desktop");
            var part = VirtioDownloadPath + ".part";
            await Downloader.Get(http, url, part, (d, t) => BeginInvoke(() => Event("job", new { id = "virtio", title = "virtio-win.iso", done = d, total = t })));
            File.Move(part, VirtioDownloadPath, true);
            BeginInvoke(() => { Event("job", new { id = "virtio", title = "virtio-win.iso", finished = true }); Event("library"); });
        }
        catch (Exception e)
        {
            BeginInvoke(() => { Event("job", new { id = "virtio", title = "virtio-win.iso", finished = true, error = e.Message }); Event("toast", new { text = "virtio-win не скачан: " + e.Message, error = true }); });
        }
    }

    /* ======================================================== окно / полный экран */

    void SetFullscreen(bool on)
    {
        if (on == fullscreen) return;
        if (on)
        {
            normalState = WindowState;
            if (WindowState == FormWindowState.Maximized) WindowState = FormWindowState.Normal;
            normalBounds = Bounds;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = Screen.FromControl(this).Bounds;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = normalBounds;
            WindowState = normalState;
        }
        fullscreen = on;
        UpdateScreenSize();
        Event("fullscreen", new { on });
    }

    void SaveBounds()
    {
        if (fullscreen) SetFullscreen(false);
        S.Maximized = WindowState == FormWindowState.Maximized;
        var r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        S.Bounds = new[] { r.X, r.Y, r.Width, r.Height };
        S.Save();
    }

    async void OnClosing(object sender, FormClosingEventArgs e)
    {
        if (closingConfirmed) { SaveBounds(); engine.Dispose(); return; }
        int n = engine.RunningCount;
        if (S.OnClose == "tray" && !quitting && (n > 0 || S.AutoRun)) { e.Cancel = true; ToTray(); return; }
        if (n == 0 && !engine.Gw.Running) { SaveBounds(); engine.Dispose(); return; }
        var mode = S.OnClose;
        if (mode == "tray") mode = "ask";
        if (mode == "ask" && n > 0)
        {
            var res = MessageBox.Show(this,
                $"Работает машин: {n}.\n\nДа: сохранить открытые программы, выключить машины и закрыть VMForge.\nНет: оставить машины работать, но без интернета и общей папки, пока программа закрыта.\nОтмена: не закрывать.",
                "VMForge", MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
            if (res == DialogResult.Cancel) { e.Cancel = true; return; }
            mode = res == DialogResult.Yes ? "save" : "keep";
        }
        if (mode == "keep" && n > 0) { SaveBounds(); engine.Dispose(); return; }
        e.Cancel = true;
        Enabled = false;
        Text = "VMForge — выключение машин…";
        await engine.SaveAll(mode == "save", 90000);
        await engine.ShutdownAll(true, 5000);
        closingConfirmed = true;
        Close();
    }

    /* ======================================================== буфер обмена и файлы */

    void OnActivated()
    {
        if (web.CoreWebView2 == null) return;
        if (!IsConsole) { Event("activated"); return; }
        if (!Settings.In(S.ClipboardMode, "toVm", "both")) return;
        try
        {
            if (!Clipboard.ContainsText()) return;
            var t = Clipboard.GetText();
            if (string.IsNullOrEmpty(t) || t == lastToVm || t == lastFromVm) return;
            lastToVm = t;
            Event("hostClipboard", new { text = t });
        }
        catch { /* буфер занят */ }
    }

    async Task<object> UploadFiles(List<string> files)
    {
        if (files.Count == 0) throw new VmfException("Перетаскивать можно файлы и папки с этого компьютера");
        if (uploading) throw new VmfException("Предыдущая передача ещё не закончилась");
        var run = engine.Run(consoleVm) ?? throw new VmfException("Машина выключена");
        uploading = true;
        try
        {
            var name = files.Count == 1 ? Path.GetFileName(files[0].TrimEnd('\\')) : $"{files.Count} объектов";
            var dest = await uploader.Upload(run, files, p => BeginInvoke(() => Event("upload", p)));
            Event("upload", new Uploader.Progress("done", name, 1, 1, dest));
            return dest;
        }
        finally { uploading = false; }
    }

    /* ======================================================== редактор профилей — в этом же окне */

    void OpenEditor(string hash)
    {
        hash = string.IsNullOrEmpty(hash) ? "" : (hash.StartsWith('#') ? hash : "#" + hash);
        if (IsConsole) throw new VmfException("Сначала вернитесь к списку машин");
        web.CoreWebView2.Navigate(WebHost.AppOrigin + "/editor/index.html" + hash);
    }

    /* ======================================================== перенос машины целиком */

    async Task<object> ExportVm(JsonElement a)
    {
        var r = engine.Get(Arg(a, "id"));
        if (engine.IsRunning(r.Id)) throw new VmfException("Сначала выключите машину");
        var file = Arg(a, "file");
        if (string.IsNullOrEmpty(file))
        using (var dlg = new SaveFileDialog { Title = "Экспорт машины", Filter = "Машина VMForge (*.vmfpack)|*.vmfpack", FileName = string.Concat(r.Name.Split(Path.GetInvalidFileNameChars())) + ".vmfpack" })
        {
            if (dlg.ShowDialog(this) != DialogResult.OK) return null;
            file = dlg.FileName;
        }
        var key = Arg(a, "key");
        var ws = a.TryGetProperty("workspace", out var w) && w.ValueKind == JsonValueKind.Object ? System.Text.Json.Nodes.JsonNode.Parse(w.GetRawText()) : null;
        var jid = "export-" + r.Id;
        var title = $"Экспорт «{r.Name}»";
        Event("job", new { id = jid, title, done = 0L, total = 1L });
        try
        {
            await VmPack.Export(engine, S, r.Id, file, key, ws, (d, t) => BeginInvoke(() => Event("job", new { id = jid, title, done = d, total = t })));
            Event("job", new { id = jid, title, finished = true });
        }
        catch (Exception e)
        {
            Event("job", new { id = jid, title, finished = true, error = e.Message });
            throw;
        }
        return new { file, bytes = new FileInfo(file).Length };
    }

    async Task<object> ImportVm(JsonElement a)
    {
        var file = Arg(a, "file");
        var jid = "import-" + Path.GetFileName(file);
        var title = $"Импорт «{Path.GetFileNameWithoutExtension(file)}»";
        Event("job", new { id = jid, title, done = 0L, total = 1L });
        try
        {
            var r = await VmPack.Import(engine, S, file, Arg(a, "key"), Arg(a, "diskDir"),
                (d, t) => BeginInvoke(() => Event("job", new { id = jid, title, done = d, total = t })), n => BeginInvoke(() => Event(n)));
            Event("job", new { id = jid, title, finished = true });
            return engine.View(r);
        }
        catch (Exception e)
        {
            Event("job", new { id = jid, title, finished = true, error = e.Message });
            throw;
        }
    }
}
