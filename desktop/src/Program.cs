namespace VMForge.Desktop;

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        // вторая копия только показывает окно первой
        using var show = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\VMForge.Show", out bool mine);
        if (!mine) { show.Set(); return; }
        AppDomain.CurrentDomain.UnhandledException += (_, e) => Log.Error("app", "необработанная ошибка: " + e.ExceptionObject);
        TaskScheduler.UnobservedTaskException += (_, e) => { Log.Error("app", e.Exception); e.SetObserved(); };
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, e) =>
        {
            Log.Error("app", e.Exception);
            MessageBox.Show(e.Exception.Message + "\n\nПодробности — в журнале (Настройки → Журнал).", "VMForge", MessageBoxButtons.OK, MessageBoxIcon.Error);
        };
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var form = new MainForm(args.Contains("--tray"));
        _ = form.Handle;
        ThreadPool.RegisterWaitForSingleObject(show, (_, _) => { try { form.BeginInvoke(form.ShowFromTray); } catch { } }, null, -1, false);
        Application.Run(form);
    }
}
