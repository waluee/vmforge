using System.Text.Json;
using System.Text.Json.Serialization;

namespace VMForge.Desktop;

public sealed class LastVm
{
    public string Node { get; set; }
    public int VmId { get; set; }
    public string Name { get; set; }
    public DateTime When { get; set; }
}

/// <summary>Настройки приложения: %APPDATA%\VMForge\settings.json. Пароль хранится зашифрованным DPAPI (только для текущего пользователя Windows).</summary>
public sealed class Settings
{
    public string Host { get; set; } = "";
    public int Port { get; set; } = 8006;
    public string User { get; set; } = "root@pam";
    public string PasswordDpapi { get; set; } = "";
    public bool RememberPassword { get; set; } = true;
    public string CertFingerprint { get; set; } = "";

    public string WindowMode { get; set; } = "window";      // window | fullscreen
    public string ClipboardMode { get; set; } = "both";     // off | toVm | fromVm | both
    public string Scale { get; set; } = "fit";              // fit | real | remote
    public string UploadMethod { get; set; } = "auto";      // auto | agent | smb
    public string GuestFolder { get; set; } = @"C:\Users\Public\Desktop";
    public string SmbPath { get; set; } = "";
    public string SshUser { get; set; } = "root";
    public int SshPort { get; set; } = 22;
    public bool OnlyVmforge { get; set; } = true;

    public LastVm Last { get; set; }
    public int[] Bounds { get; set; }
    public bool Maximized { get; set; }
    public int[] EditorBounds { get; set; }

    [JsonIgnore]
    public string Password
    {
        get => Dpapi.Unprotect(PasswordDpapi);
        set => PasswordDpapi = string.IsNullOrEmpty(value) ? "" : Dpapi.Protect(value);
    }

    public static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "VMForge");
    static string FilePath => Path.Combine(Dir, "settings.json");
    static readonly JsonSerializerOptions Opt = new() { WriteIndented = true };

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
