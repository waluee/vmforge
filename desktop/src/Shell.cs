using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32;

namespace VMForge.Desktop;

/// <summary>Жизнь программы в Windows: трей, автозапуск, выключение ПК, тема, новые устройства.</summary>
public sealed partial class MainForm
{
    NotifyIcon tray; bool quitting, hidden, ending;
    System.Windows.Forms.Timer deviceTimer;

    bool Dark => S.Theme == "dark" || S.Theme != "light" && WindowsDark;
    static bool WindowsDark { get { try { return Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1) is 0; } catch { return false; } } }

    void SetupShell(bool toTray)
    {
        tray = new NotifyIcon { Icon = Icon ?? SystemIcons.Application, Text = "VMForge", Visible = true, ContextMenuStrip = new ContextMenuStrip() };
        tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) ShowFromTray(); };
        tray.ContextMenuStrip.Opening += (_, e) => { FillTray(); e.Cancel = false; };
        FormClosed += (_, _) => { tray.Visible = false; tray.Dispose(); };
        deviceTimer = new System.Windows.Forms.Timer { Interval = 900 };
        deviceTimer.Tick += (_, _) => { deviceTimer.Stop(); _ = RescanDevices(); };
        SystemEvents.UserPreferenceChanged += (_, e) => { if (e.Category == UserPreferenceCategory.General) try { BeginInvoke(ApplyTheme); } catch { } };
        SetProcessShutdownParameters(0x3FF, 0);       // Windows закрывает нас раньше, чем процессы QEMU
        SetAutoRun(S.AutoRun);
        if (toTray) { hidden = true; WindowState = FormWindowState.Minimized; ShowInTaskbar = false; Shown += (_, _) => Hide(); }
        Shown += async (_, _) => { if (S.AutoVm != "") await StartAuto(); };
    }

    /* ---------------- трей ---------------- */

    void FillTray()
    {
        var m = tray.ContextMenuStrip!.Items; m.Clear();
        m.Add("Открыть VMForge", null, (_, _) => ShowFromTray());
        var vms = engine.All().Where(r => r.Kind == "vm").Take(12).ToList();
        if (vms.Count > 0) m.Add(new ToolStripSeparator());
        foreach (var v in vms)
        {
            var id = v.Id; bool on = engine.IsRunning(id);
            m.Add((on ? "Открыть «" : "Запустить «") + v.Name + "»", null, (_, _) => { ShowFromTray(); if (IsConsole && consoleVm == id) return; if (IsConsole) { consoleVm = null; web.CoreWebView2.Navigate(WebHost.AppOrigin + "/home.html#open=" + Uri.EscapeDataString(id)); } else Event("open", new { id }); });
        }
        m.Add(new ToolStripSeparator());
        m.Add("Выход", null, (_, _) => { ShowFromTray(); quitting = true; Close(); quitting = false; });
    }

    void UpdateTray()
    {
        if (tray == null) return;
        int n = engine.RunningCount; var t = n == 0 ? "VMForge" : $"VMForge: работает машин {n}";
        if (tray.Text != t) tray.Text = t;
    }

    void ToTray()
    {
        SaveBounds(); hidden = true; Hide();
        if (S.TrayHint) return;
        S.TrayHint = true; S.Save();
        tray.ShowBalloonTip(5000, "VMForge", "Программа продолжает работать возле часов.", ToolTipIcon.None);
    }

    public void ShowFromTray()
    {
        hidden = false; ShowInTaskbar = true; Show();
        if (WindowState == FormWindowState.Minimized) WindowState = S.Maximized ? FormWindowState.Maximized : FormWindowState.Normal;
        Activate(); UpdateScreenSize();
    }

    /* ---------------- запуск вместе с Windows ---------------- */

    static void SetAutoRun(bool on)
    {
        try
        {
            using var k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
            var want = $"\"{Application.ExecutablePath}\" --tray";
            if (on) { if (k.GetValue("VMForge") as string != want) k.SetValue("VMForge", want); } else k.DeleteValue("VMForge", false);
        }
        catch (Exception e) { Log.Warn("app", "автозапуск: " + e.Message); }
    }

    /// <summary>Включить выбранную машину. Сразу после входа в Windows сети ещё может не быть, поэтому несколько попыток.</summary>
    async Task StartAuto()
    {
        var id = S.AutoVm;
        for (int i = 0; i < 6 && !quitting; i++)
        {
            try { if (engine.IsRunning(id)) return; engine.Get(id); }
            catch { S.AutoVm = ""; S.Save(); return; }
            if (System.Net.NetworkInformation.NetworkInterface.GetIsNetworkAvailable())
                try { await engine.Start(id, default); Event("library"); return; }
                catch (Exception e) { Log.Warn("vm:" + id, "автозапуск: " + e.Message); if (i == 5) Event("toast", new { text = "Машина не запустилась сама: " + e.Message, error = true }); }
            await Task.Delay(10000 + i * 5000);
        }
    }

    void SaveShellPrefs(JsonElement a)
    {
        if (Settings.In(Arg(a, "theme"), "auto", "light", "dark")) S.Theme = Arg(a, "theme");
        if (Arg(a, "autoRun") != null) { S.AutoRun = ArgBool(a, "autoRun"); SetAutoRun(S.AutoRun); }
        if (Arg(a, "autoVm") != null) S.AutoVm = Arg(a, "autoVm");
        if (Arg(a, "autoSave") != null) S.AutoSave = ArgBool(a, "autoSave");
        if (Arg(a, "direct") != null) S.Direct = ArgBool(a, "direct");
        if (ArgObj(a, "shares") is { ValueKind: JsonValueKind.Array } sh)
        {
            var list = new List<ShareFolder>();
            foreach (var x in sh.EnumerateArray())
            {
                var path = (Arg(x, "path") ?? "").Trim(); if (path == "") continue;
                path = Path.GetFullPath(Environment.ExpandEnvironmentVariables(path));
                if (!Directory.Exists(path)) throw new VmfException("Нет папки " + path);
                var name = (Arg(x, "name") ?? "").Trim(); if (name == "") name = Path.GetFileName(path.TrimEnd('\\')) is { Length: > 0 } n ? n : "Диск " + path[0];
                if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name.Trim('.', ' ') != name || name.Equals("Inbox", StringComparison.OrdinalIgnoreCase)) throw new VmfException("Имя папки не подходит: " + name);
                if (list.Any(y => y.Name.Equals(name, StringComparison.OrdinalIgnoreCase))) throw new VmfException("Две папки с одним именем: " + name);
                list.Add(new ShareFolder { Name = name, Path = path, ReadOnly = ArgBool(x, "readOnly") });
            }
            S.Shares = list; engine.ApplyShares();
        }
        ApplyTheme();
    }

    /* ---------------- тема и размер экрана ---------------- */

    void ApplyTheme()
    {
        bool dark = Dark;
        BackColor = web.DefaultBackgroundColor = dark ? Color.FromArgb(0x18, 0x1B, 0x1C) : Color.FromArgb(0xF4, 0xF6, 0xF6);
        int v = dark ? 1 : 0; try { DwmSetWindowAttribute(Handle, 20, ref v, 4); } catch { }
        if (web.CoreWebView2 != null) web.CoreWebView2.Profile.PreferredColorScheme = dark ? Microsoft.Web.WebView2.Core.CoreWebView2PreferredColorScheme.Dark : Microsoft.Web.WebView2.Core.CoreWebView2PreferredColorScheme.Light;
    }

    /// <summary>Сколько точек монитора достанется экрану машины: с этим размером она и включается.</summary>
    void UpdateScreenSize(string mode = null)
    {
        if (engine == null || WindowState == FormWindowState.Minimized || hidden) return;
        bool full = fullscreen || mode == "fullscreen";
        var c = full ? Screen.FromControl(this).Bounds.Size : ClientSize;
        if (c.Width < 300 || c.Height < 300) return;
        engine.ScreenSize = (c.Width, c.Height - (full ? 0 : 54 * DeviceDpi / 96), DeviceDpi);
    }

    async Task RescanDevices() { try { await engine.Dev.Rescan(); } catch (Exception e) { Log.Warn("devices", e.Message); } }

    /* ---------------- сообщения Windows ---------------- */

    protected override void WndProc(ref Message m)
    {
        const int QueryEnd = 0x11, End = 0x16, DeviceChange = 0x219;
        if (m.Msg == DeviceChange && m.WParam == 7) { deviceTimer?.Stop(); deviceTimer?.Start(); }
        if (m.Msg == QueryEnd && engine.RunningCount > 0)
        {
            // Windows подождёт, пока машины сохранятся, и покажет почему
            ShutdownBlockReasonCreate(Handle, S.AutoSave ? "Сохраняю виртуальные машины" : "Выключаю виртуальные машины");
            m.Result = IntPtr.Zero;
            if (!ending) { ending = true; BeginInvoke(async () => { await EndSession(); }); }
            return;
        }
        if (m.Msg == QueryEnd) { m.Result = 1; return; }
        if (m.Msg == End && m.WParam != 0) { closingConfirmed = true; engine.Dispose(); }
        base.WndProc(ref m);
    }

    async Task EndSession()
    {
        Log.Event("Windows завершает работу, машины сохраняются");
        try { await engine.SaveAll(S.AutoSave, 90000); } catch (Exception e) { Log.Error("app", e); }
        ShutdownBlockReasonDestroy(Handle);
        closingConfirmed = true; Close();
    }

    [DllImport("dwmapi")] static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int n);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern bool ShutdownBlockReasonCreate(IntPtr h, string t);
    [DllImport("user32")] static extern bool ShutdownBlockReasonDestroy(IntPtr h);
    [DllImport("kernel32")] static extern bool SetProcessShutdownParameters(uint level, uint flags);
}
