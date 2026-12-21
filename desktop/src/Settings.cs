using System.Text.Json;

namespace VMForge.Desktop;

/// <summary>Настройки программы: %APPDATA%\VMForge\settings.json.</summary>
public sealed class Settings
{
    public string QemuDir { get; set; } = "";              // пусто — искать автоматически
    public string LibraryDir { get; set; } = "";           // пусто — %USERPROFILE%\VMForge
    public string Accel { get; set; } = "auto";            // auto | whpx | tcg
    public string CpuModel { get; set; } = "max";          // базовая модель CPU QEMU ({CPU} в аргументах)
    public int HubPort { get; set; } = 47700;              // UDP-коммутатор изолированной сети
    public int DavPort { get; set; } = 47731;              // WebDAV общей папки (только 127.0.0.1)

    public string WindowMode { get; set; } = "window";      // window | fullscreen
    public string ClipboardMode { get; set; } = "both";     // off | toVm | fromVm | both
    public string Scale { get; set; } = "fit";              // fit | real | remote
    public string UploadMethod { get; set; } = "auto";      // auto | share | agent
    public string GuestFolder { get; set; } = @"C:\Users\Public\Desktop";
    public string OnClose { get; set; } = "ask";            // ask | shutdown | keep

    public string LastVm { get; set; } = "";
    public DateTime LastWhen { get; set; }
    public int[] Bounds { get; set; }
    public bool Maximized { get; set; }
    public int[] EditorBounds { get; set; }

    public static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "VMForge");
    static string FilePath => Path.Combine(Dir, "settings.json");
    static readonly JsonSerializerOptions Opt = new() { WriteIndented = true };

    public string Library => string.IsNullOrWhiteSpace(LibraryDir)
        ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "VMForge")
        : Environment.ExpandEnvironmentVariables(LibraryDir.Trim());

    public static Settings Load()
    {
        try
        {
            if (File.Exists(FilePath))
                return JsonSerializer.Deserialize<Settings>(File.ReadAllText(FilePath), Opt) ?? new Settings();
        }
        catch { /* повреждённый файл — начинаем с умолчаний */ }
        return new Settings();
    }

    public void Save()
    {
        Directory.CreateDirectory(Dir);
        var tmp = FilePath + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(this, Opt));
        File.Move(tmp, FilePath, true);
    }

    public static bool In(string v, params string[] allowed) => allowed.Contains(v);
}
