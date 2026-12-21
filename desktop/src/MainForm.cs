using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace VMForge.Desktop;

/// <summary>
/// Главное окно. Показывает либо список ВМ (https://app.vmforge/home.html), либо экран ВМ —
/// страницу консоли, открытую на адресе самого Proxmox (https://сервер:8006/vmforge-desktop/console.html),
/// чтобы WebSocket консоли шёл с той же «origin», что и у веб-интерфейса Proxmox.
/// </summary>
public sealed class MainForm : Form
{
    readonly Settings S = Settings.Load();
    readonly Pve pve;
    readonly Uploader uploader;
    readonly WebView2 web;
    CoreWebView2Environment env;
    EditorForm editor;

    sealed class ConsoleSession
    {
        public string Node, Name, WsUrl, Password;
        public int VmId;
        public bool VncClipboard, Agent;
    }
    ConsoleSession session;
    readonly HashSet<string> consoleFilters = new();
    bool certWarmedUp;
    bool fullscreen;
    Rectangle normalBounds;
    FormWindowState normalState;
    string lastToVm, lastFromVm;
    bool uploading;

    static readonly JsonSerializerOptions JsonOpt = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public MainForm()
    {
        pve = new Pve(S);
        uploader = new Uploader(pve, S);
        Text = "VMForge";
        BackColor = Color.FromArgb(14, 18, 23);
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
        FormClosing += (_, _) => SaveBounds();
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
        core.WebResourceRequested += ServeConsole;
        core.WebMessageReceived += OnMessage;
        core.ServerCertificateErrorDetected += OnCertError;
        core.DocumentTitleChanged += (_, _) => UpdateTitle();
        core.Navigate(WebHost.AppOrigin + "/home.html");
    }

    void UpdateTitle() => Text = session != null && IsConsole ? $"{session.Name} ({session.VmId}) — VMForge" : "VMForge";

    bool IsConsole => web.CoreWebView2 != null && web.Source != null && web.Source.AbsolutePath.StartsWith("/vmforge-desktop/");

    bool IsPveOrigin(Uri u) => S.Host.Length > 0 && u.Scheme == "https" && string.Equals(u.Host, S.Host.Trim('[', ']'), StringComparison.OrdinalIgnoreCase) && u.Port == S.Port;

    /// <summary>Страница консоли и noVNC отдаются из exe, но «живут» на адресе Proxmox.</summary>
    void ServeConsole(object sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var u = new Uri(e.Request.Uri);
        if (!IsPveOrigin(u) || !u.AbsolutePath.StartsWith("/vmforge-desktop/")) return;
        var rest = Uri.UnescapeDataString(u.AbsolutePath["/vmforge-desktop/".Length..]);
        if (rest.Contains("..")) return;
        WebHost.Serve(env, e, "web/" + rest);
    }

    void OnCertError(object sender, CoreWebView2ServerCertificateErrorDetectedEventArgs e)
    {
        var fp = Pve.Fingerprint(e.ServerCertificate.ToX509Certificate2());
        var ok = S.CertFingerprint.Length > 0 && IsPveOrigin(new Uri(e.RequestUri)) && string.Equals(fp, S.CertFingerprint, StringComparison.OrdinalIgnoreCase);
        e.Action = ok ? CoreWebView2ServerCertificateErrorAction.AlwaysAllow : CoreWebView2ServerCertificateErrorAction.Cancel;
    }

    /* ======================================================== мост страница ⇄ программа */

    void Post(object o)
    {
        if (web.CoreWebView2 == null) return;
        web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(o, JsonOpt));
    }

    void Event(string name, object data = null)
    {
        var dict = data == null ? new Dictionary<string, object>() : JsonSerializer.Deserialize<Dictionary<string, object>>(JsonSerializer.Serialize(data, JsonOpt));
        dict["event"] = name;
        Post(dict);
    }

    async void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        Uri src;
        try { src = new Uri(e.Source); } catch { return; }
        bool fromApp = src.Host == WebHost.AppHost;
        bool fromConsole = IsPveOrigin(src) && src.AbsolutePath.StartsWith("/vmforge-desktop/");
        if (!fromApp && !fromConsole) return;

        int id = 0;
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var msg = doc.RootElement;
            id = msg.TryGetProperty("id", out var i) ? i.GetInt32() : 0;
            var cmd = msg.GetProperty("cmd").GetString();
            var args = msg.TryGetProperty("args", out var a) ? a.Clone() : default;
            var files = new List<string>();
            if (e.AdditionalObjects != null)
                foreach (var o in e.AdditionalObjects)
                    if (o is CoreWebView2File f) files.Add(f.Path);

            var result = await HandleCommand(cmd, args, files, fromConsole);
            Reply(id, true, result, null);
        }
        catch (CertUntrustedException ex) { Reply(id, false, new { needTrust = true, fingerprint = ex.Fingerprint }, ex.Message); }
        catch (PveException ex) { Reply(id, false, new { status = ex.Status, needLogin = ex.Status == -1 }, ex.Message); }
        catch (Exception ex) { Reply(id, false, null, ex.Message); }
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

    object StateView() => new
    {
        settings = new
        {
            S.Host, S.Port, S.User, S.RememberPassword, S.CertFingerprint, S.WindowMode, S.ClipboardMode, S.Scale,
            S.UploadMethod, S.GuestFolder, S.SmbPath, S.SshUser, S.SshPort, S.OnlyVmforge,
        },
        hasSavedPassword = S.PasswordDpapi.Length > 0,
        loggedIn = pve.LoggedIn,
        user = pve.UserName,
        last = S.Last,
        fullscreen,
        version = Application.ProductVersion.Split('+')[0],
    };

    async Task<object> HandleCommand(string cmd, JsonElement a, List<string> files, bool fromConsole)
    {
        switch (cmd)
        {
            /* ---------- общее ---------- */
            case "state": return StateView();

            case "saveSettings":
            {
                string oldHost = S.Host; int oldPort = S.Port; string oldUser = S.User;
                S.Host = (Arg(a, "host") ?? S.Host).Trim();
                S.Port = ArgInt(a, "port") is > 0 and < 65536 and var p ? p : 8006;
                S.User = (Arg(a, "user") ?? S.User).Trim();
                if (S.User.Length > 0 && !S.User.Contains('@')) S.User += "@pam";
                S.RememberPassword = ArgBool(a, "rememberPassword");
                S.WindowMode = Settings.In(Arg(a, "windowMode"), "window", "fullscreen") ? Arg(a, "windowMode") : "window";
                S.ClipboardMode = Settings.In(Arg(a, "clipboardMode"), "off", "toVm", "fromVm", "both") ? Arg(a, "clipboardMode") : "both";
                S.Scale = Settings.In(Arg(a, "scale"), "fit", "real", "remote") ? Arg(a, "scale") : "fit";
                S.UploadMethod = Settings.In(Arg(a, "uploadMethod"), "auto", "agent", "smb") ? Arg(a, "uploadMethod") : "auto";
                S.GuestFolder = string.IsNullOrWhiteSpace(Arg(a, "guestFolder")) ? @"C:\Users\Public\Desktop" : Arg(a, "guestFolder").Trim();
                S.SmbPath = (Arg(a, "smbPath") ?? "").Trim();
                S.SshUser = string.IsNullOrWhiteSpace(Arg(a, "sshUser")) ? "root" : Arg(a, "sshUser").Trim();
                S.SshPort = ArgInt(a, "sshPort") is > 0 and < 65536 and var sp ? sp : 22;
                if (S.Host != oldHost || S.Port != oldPort) S.CertFingerprint = "";
                if (S.Host != oldHost || S.Port != oldPort || S.User != oldUser) { pve.Logout(); S.PasswordDpapi = ""; }
                var pw = Arg(a, "password");
                if (!string.IsNullOrEmpty(pw)) S.Password = S.RememberPassword ? pw : "";
                if (!S.RememberPassword) S.PasswordDpapi = "";
                S.Save();
                if (!string.IsNullOrEmpty(pw)) await pve.Login(pw);
                return StateView();
            }

            case "setPref":
            {
                var key = Arg(a, "key"); var val = Arg(a, "value");
                if (key == "clipboardMode" && Settings.In(val, "off", "toVm", "fromVm", "both")) S.ClipboardMode = val;
                else if (key == "scale" && Settings.In(val, "fit", "real", "remote")) S.Scale = val;
                else if (key == "windowMode" && Settings.In(val, "window", "fullscreen")) S.WindowMode = val;
                else if (key == "onlyVmforge") S.OnlyVmforge = val == "true";
                else throw new ArgumentException("Неизвестная настройка");
                S.Save();
                return null;
            }

            case "login":
            {
                var pw = Arg(a, "password");
                if (string.IsNullOrEmpty(pw)) pw = S.Password;
                await pve.Login(pw);
                if (S.RememberPassword && !string.IsNullOrEmpty(Arg(a, "password"))) { S.Password = pw; S.Save(); }
                return StateView();
            }

            case "logout":
                pve.Logout();
                S.PasswordDpapi = ""; S.Save();
                return StateView();

            case "trustCert":
                S.CertFingerprint = Arg(a, "fingerprint") ?? "";
                S.Save();
                certWarmedUp = false;
                return null;

            case "openExternal": WebHost.OpenExternal(Arg(a, "url")); return null;

            case "openEditor": OpenEditor(Arg(a, "hash")); return null;

            case "deploy":
            {
                var ids = a.TryGetProperty("ids", out var arr) && arr.ValueKind == JsonValueKind.Array ? arr.EnumerateArray().Select(x => x.GetInt32()).ToList() : new List<int>();
                Deploy.Run(S, Arg(a, "script"), Arg(a, "mode"), ids);
                return null;
            }

            /* ---------- Proxmox ---------- */
            case "listVms":
                await EnsureLogin();
                return await pve.Get("/cluster/resources?type=vm");

            case "vmAction":
            {
                await EnsureLogin();
                var action = Arg(a, "action");
                if (!Settings.In(action, "start", "shutdown", "stop", "reboot", "reset", "suspend", "resume")) throw new ArgumentException("Недопустимое действие");
                var node = Arg(a, "node"); var vmid = ArgInt(a, "vmid");
                var upid = (await pve.Post($"{Pve.Vm(node, vmid)}/status/{action}")).GetString();
                if (action is "start" or "stop" or "reset" or "resume") await pve.WaitTask(node, upid, 120);
                return upid;
            }

            case "snapshots":
                await EnsureLogin();
                return await pve.Get(Pve.Vm(Arg(a, "node"), ArgInt(a, "vmid")) + "/snapshot");

            case "snapshot":
            {
                await EnsureLogin();
                var node = Arg(a, "node");
                var upid = (await pve.Post(Pve.Vm(node, ArgInt(a, "vmid")) + "/snapshot", new { snapname = Arg(a, "name"), description = "VMForge Desktop" })).GetString();
                await pve.WaitTask(node, upid, 600);
                return null;
            }

            case "rollback":
            {
                await EnsureLogin();
                var node = Arg(a, "node");
                var upid = (await pve.Post($"{Pve.Vm(node, ArgInt(a, "vmid"))}/snapshot/{Pve.Esc(Arg(a, "name"))}/rollback")).GetString();
                await pve.WaitTask(node, upid, 600);
                return null;
            }

            /* ---------- консоль ---------- */
            case "connect":
                await Connect(Arg(a, "node"), ArgInt(a, "vmid"), Arg(a, "name"), ArgBool(a, "start"));
                return null;

            case "consoleInfo":
                if (!fromConsole || session == null) throw new InvalidOperationException("Нет активного подключения");
                return new
                {
                    session.Node, session.VmId, session.Name, session.WsUrl, session.Password, session.VncClipboard, session.Agent,
                    S.ClipboardMode, S.Scale, fullscreen, S.GuestFolder, S.UploadMethod, smb = S.SmbPath.Length > 0,
                };

            case "vncTicket":
            {
                // Переподключение: новый одноразовый билет VNC.
                if (!fromConsole || session == null) throw new InvalidOperationException("Нет активного подключения");
                await OpenVnc();
                return new { session.WsUrl, session.Password };
            }

            case "disconnect":
                session = null;
                if (fullscreen) SetFullscreen(false);
                web.CoreWebView2.Navigate(WebHost.AppOrigin + "/home.html");
                UpdateTitle();
                return null;

            case "fullscreen":
                SetFullscreen(a.ValueKind == JsonValueKind.Object && a.TryGetProperty("on", out _) ? ArgBool(a, "on") : !fullscreen);
                return fullscreen;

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
                if (!fromConsole || session == null) throw new InvalidOperationException("Нет активного подключения");
                return await UploadFiles(files);

            case "pickFiles":
            {
                if (!fromConsole || session == null) throw new InvalidOperationException("Нет активного подключения");
                using var dlg = new OpenFileDialog { Multiselect = true, Title = "Файлы для передачи в " + session.Name };
                if (dlg.ShowDialog(this) != DialogResult.OK) return null;
                return await UploadFiles(dlg.FileNames.ToList());
            }
        }
        throw new ArgumentException("Неизвестная команда: " + cmd);
    }

    async Task EnsureLogin()
    {
        if (pve.LoggedIn) { await pve.EnsureTicket(); return; }
        var pw = S.Password;
        if (string.IsNullOrEmpty(pw)) throw new PveException("Нужно войти на сервер", -1);
        await pve.Login(pw);
    }

    /* ======================================================== подключение к экрану ВМ */

    async Task Connect(string node, int vmid, string name, bool start)
    {
        await EnsureLogin();
        var vm = Pve.Vm(node, vmid);
        var st = await pve.Get(vm + "/status/current");
        if (Pve.Str(st, "status") != "running")
        {
            if (!start) throw new PveException("Виртуальная машина выключена");
            var upid = (await pve.Post(vm + "/status/start")).GetString();
            await pve.WaitTask(node, upid, 180);
        }
        var cfg = await pve.Get(vm + "/config");
        var vga = Pve.Str(cfg, "vga") ?? "";
        var agent = Pve.Str(cfg, "agent") ?? "";

        session = new ConsoleSession
        {
            Node = node, VmId = vmid, Name = string.IsNullOrEmpty(name) ? Pve.Str(cfg, "name") ?? $"VM {vmid}" : name,
            VncClipboard = vga.Contains("clipboard=vnc"),
            Agent = agent.StartsWith("1") || agent.Contains("enabled=1"),
        };
        await OpenVnc();

        S.Last = new LastVm { Node = node, VmId = vmid, Name = session.Name, When = DateTime.Now };
        S.Save();

        var filter = pve.Origin + "/vmforge-desktop/*";
        if (consoleFilters.Add(filter)) web.CoreWebView2.AddWebResourceRequestedFilter(filter, CoreWebView2WebResourceContext.All);

        // Самоподписанный сертификат: одна настоящая навигация на сервер, чтобы WebView2 запомнил
        // разрешение (по подтверждённому отпечатку) и пустил WebSocket консоли.
        if (pve.SelfSigned && !certWarmedUp)
        {
            await NavigateAndWait(pve.Origin + "/api2/json/version");
            certWarmedUp = true;
        }
        if (S.WindowMode == "fullscreen") SetFullscreen(true);
        lastToVm = null;
        web.CoreWebView2.Navigate(pve.Origin + "/vmforge-desktop/console.html");
        UpdateTitle();
    }

    async Task OpenVnc()
    {
        await EnsureLogin();
        var vp = await pve.Post(Pve.Vm(session.Node, session.VmId) + "/vncproxy", new { websocket = 1 });
        var port = Pve.Str(vp, "port");
        var ticket = Pve.Str(vp, "ticket");
        session.Password = ticket;
        session.WsUrl = pve.Origin.Replace("https://", "wss://") +
            $"/api2/json/nodes/{Pve.Esc(session.Node)}/qemu/{session.VmId}/vncwebsocket?port={port}&vncticket={Uri.EscapeDataString(ticket)}";

        var cm = web.CoreWebView2.CookieManager;
        var cookie = cm.CreateCookie("PVEAuthCookie", pve.Ticket, S.Host.Trim('[', ']'), "/");
        cookie.IsSecure = true;
        cookie.SameSite = CoreWebView2CookieSameSiteKind.Lax;
        cm.AddOrUpdateCookie(cookie);
    }

    Task NavigateAndWait(string url)
    {
        var tcs = new TaskCompletionSource();
        void Done(object s, CoreWebView2NavigationCompletedEventArgs e) { web.CoreWebView2.NavigationCompleted -= Done; tcs.TrySetResult(); }
        web.CoreWebView2.NavigationCompleted += Done;
        web.CoreWebView2.Navigate(url);
        return Task.WhenAny(tcs.Task, Task.Delay(10000));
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
        if (files.Count == 0) throw new PveException("Перетаскивать можно файлы и папки с этого компьютера");
        if (uploading) throw new PveException("Предыдущая передача ещё не закончилась");
        uploading = true;
        var s = session;
        try
        {
            var dest = await uploader.Upload(s.Node, s.VmId, s.Name, files, p => BeginInvoke(() => Event("upload", p)));
            Event("upload", new Uploader.Progress("done", files.Count == 1 ? Path.GetFileName(files[0]) : $"{files.Count} объектов", 1, 1, dest));
            return dest;
        }
        finally { uploading = false; }
    }

    /* ======================================================== редактор пресетов */

    void OpenEditor(string hash)
    {
        hash = string.IsNullOrEmpty(hash) ? "" : (hash.StartsWith('#') ? hash : "#" + hash);
        if (editor == null || editor.IsDisposed)
        {
            editor = new EditorForm(env, S, hash);
            editor.Show();
        }
        else editor.Open(hash);
    }
}
