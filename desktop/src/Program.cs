namespace VMForge.Desktop;

static class Program
{
    [STAThread]
    static void Main()
    {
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
        Application.Run(new MainForm());
    }
}
