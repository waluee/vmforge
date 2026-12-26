using System.Text.Json;

namespace VMForge.Desktop;

public sealed class ShareFolder { public string Name { get; set; } public string Path { get; set; } public bool ReadOnly { get; set; } }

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
    public string Scale { get; set; } = "remote";           // remote | fit | real
    public string UploadMethod { get; set; } = "auto";      // auto | share | agent
    public string GuestFolder { get; set; } = @"C:\Users\Public\Desktop";
    public string OnClose { get; set; } = "tray";           // tray | ask | shutdown | save | keep

    public string Theme { get; set; } = "auto";             // auto | light | dark
    public bool AutoRun { get; set; }                       // запуск вместе с Windows (сразу в трей)
    public string AutoVm { get; set; } = "";                // эту машину включать при запуске программы
    public bool AutoSave { get; set; } = true;              // при выключении ПК сохранять машины, а не выключать
    public bool TrayHint { get; set; }                      // подсказка про трей уже показана
    public bool Direct { get; set; }                        // шлюз выходит через сетевую карту мимо VPN этого ПК
    public Dictionary<string, List<string>> Devices { get; set; } = new();   // машина → подключённые к ней устройства
    public Dictionary<string, int> Baud { get; set; } = new();               // COM-порт → скорость
    public List<string> KnownPorts { get; set; } = new();   // COM-порты, про которые уже спрашивали
    public Dictionary<string, List<string>> Mcp { get; set; } = new();       // MCP-сервер → машины, которым он разрешён
    public List<McpManual> McpExtra { get; set; } = new();  // добавлены вручную
    public Dictionary<string, int> McpPorts { get; set; } = new();           // сервер → его постоянный порт
    public string McpLink { get; set; } = "";               // путь к mcp-link.exe
    public List<ShareFolder> Shares { get; set; } = new();  // дополнительные папки ПК на общем диске
    public int Rev { get; set; }

    public string LastVm { get; set; } = "";
    public DateTime LastWhen { get; set; }
    public int[] Bounds { get; set; }
    public bool Maximized { get; set; }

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
            {
                var s = JsonSerializer.Deserialize<Settings>(File.ReadAllText(FilePath), Opt) ?? new Settings();
                // до версии 3 экран растягивался по умолчанию, отсюда размытие
                if (s.Rev < 1 && s.Scale == "fit") s.Scale = "remote";
                s.Rev = 1; s.Devices ??= new(); s.Baud ??= new(); s.KnownPorts ??= new(); s.Mcp ??= new(); s.McpExtra ??= new(); s.McpPorts ??= new(); s.Shares ??= new();
                return s;
            }
        }
        catch { /* повреждённый файл — начинаем с умолчаний */ }
        return new Settings { Rev = 1 };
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
