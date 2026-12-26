using System.IO.Compression;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace VMForge.Desktop;

/// <summary>
/// Журнал программы: %LOCALAPPDATA%\VMForge\logs\vmforge-ГГГГММДД.log. Хранится 14 дней, не больше 5 МБ в день.
/// Отсюда же собирается архив для разбора ошибок — без ключей VPN, паролей и серийных номеров.
/// </summary>
public static class Log
{
    const long MaxBytes = 5 << 20;
    const int KeepDays = 14;
    static readonly object gate = new();

    public static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VMForge", "logs");
    static string Today => Path.Combine(Dir, $"vmforge-{DateTime.Now:yyyyMMdd}.log");

    public static void Info(string src, string text) => Write("INFO ", src, text);
    public static void Warn(string src, string text) => Write("WARN ", src, text);
    public static void Error(string src, string text) => Write("ERROR", src, text);
    public static void Error(string src, Exception e) => Write("ERROR", src, e is VmfException ? e.Message : e.ToString());

    /// <summary>Событие для человека: журнал и список на вкладке «Обзор».</summary>
    public static void Event(string text)
    {
        lock (events) { events.Add((DateTime.Now, text)); if (events.Count > 60) events.RemoveAt(0); }
        Info("event", text);
    }
    static readonly List<(DateTime at, string text)> events = new();
    public static object Events() { lock (events) return events.AsEnumerable().Reverse().Take(30).Select(e => new { at = e.at, text = e.text }).ToList(); }

    static void Write(string level, string src, string text)
    {
        try
        {
            lock (gate)
            {
                Directory.CreateDirectory(Dir);
                var f = Today;
                if (File.Exists(f) && new FileInfo(f).Length > MaxBytes) File.Move(f, Path.ChangeExtension(f, ".old.log"), true);
                var body = (text ?? "").TrimEnd().Replace("\r", "").Replace("\n", "\n    ");
                File.AppendAllText(f, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {level} [{src}] {body}\n", new UTF8Encoding(false));
            }
        }
        catch { /* журнал не должен мешать работе */ }
    }

    public static void Start(string system)
    {
        try
        {
            if (Directory.Exists(Dir))
                foreach (var f in Directory.GetFiles(Dir, "vmforge-*.log"))
                    if (File.GetLastWriteTime(f) < DateTime.Now.AddDays(-KeepDays)) File.Delete(f);
        }
        catch { }
        Info("app", "──── запуск ────\n" + system);
    }

    /// <summary>Конец файла, который может быть открыт другим процессом.</summary>
    public static string Tail(string file, int maxBytes = 512 * 1024)
    {
        try
        {
            using var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            bool cut = fs.Length > maxBytes;
            if (cut) fs.Seek(-maxBytes, SeekOrigin.End);
            using var rd = new StreamReader(fs, Encoding.UTF8);
            var t = rd.ReadToEnd();
            if (cut) t = t[(t.IndexOf('\n') + 1)..];
            return Regex.Replace(t.Replace("\r", ""), @"\x1B\[[0-9;?]*[A-Za-z]|\x1B[()][0-9A-Za-z]|[\x00-\x08\x0B-\x1F]", "");
        }
        catch { return ""; }
    }

    /// <summary>Журнал программы за последние дни, старые строки сверху.</summary>
    public static string AppText()
    {
        try
        {
            var sb = new StringBuilder();
            foreach (var f in Directory.GetFiles(Dir, "vmforge-*.log").OrderBy(File.GetLastWriteTime).TakeLast(3)) sb.Append(Tail(f, 300 * 1024));
            return sb.ToString();
        }
        catch { return ""; }
    }

    /* ---------------- архив для разбора ---------------- */

    static readonly Regex Uuid = new(@"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b");
    static readonly Regex Link = new(@"vless://\S+", RegexOptions.IgnoreCase);
    static readonly Regex Secret = new("(\"?(?:password|vncPassword|publicKey|shortId|pbk|sid|key)\"?\\s*[:=]\\s*\"?)[^\",\\s&]+", RegexOptions.IgnoreCase);
    static readonly Regex Serial = new(@"\b(serial|asset|sku|mac)=[^,\s""]+", RegexOptions.IgnoreCase);

    /// <summary>Убирает из текста ключи, серийные номера, адреса VPN-серверов и имя пользователя Windows.</summary>
    public static string Redact(string text, IEnumerable<string> hosts)
    {
        text = Link.Replace(text, "vless://<скрыто>");
        text = Uuid.Replace(text, "<uuid>");
        text = Secret.Replace(text, "$1<скрыто>");
        text = Serial.Replace(text, "$1=<скрыто>");
        foreach (var h in hosts) if (h.Length > 3) text = text.Replace(h, "<vpn-сервер>", StringComparison.OrdinalIgnoreCase);
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (home.Length > 3)
            text = text.Replace(home, "%USERPROFILE%", StringComparison.OrdinalIgnoreCase)
                       .Replace(home.Replace("\\", "\\\\"), "%USERPROFILE%", StringComparison.OrdinalIgnoreCase);
        if (Environment.UserName.Length > 2) text = Regex.Replace(text, $@"(?<![\w-]){Regex.Escape(Environment.UserName)}(?![\w-])", "<пользователь>", RegexOptions.IgnoreCase);
        return Regex.Replace(text, $@"(?<![\w-]){Regex.Escape(Environment.MachineName)}(?![\w-])", "<компьютер>", RegexOptions.IgnoreCase);
    }

    public static void Export(string zip, Engine engine, string system)
    {
        var hosts = engine.Gw.ServerHosts();
        var tmp = zip + ".part";
        using (var z = new ZipArchive(new FileStream(tmp, FileMode.Create), ZipArchiveMode.Create))
        {
            void Add(string name, string text)
            {
                if (string.IsNullOrEmpty(text)) return;
                using var w = new StreamWriter(z.CreateEntry(name, CompressionLevel.Optimal).Open(), new UTF8Encoding(true));
                w.Write(Redact(text, hosts));
            }
            Add("система.txt", system);
            if (Directory.Exists(Dir)) foreach (var f in Directory.GetFiles(Dir, "vmforge-*.log")) Add("программа/" + Path.GetFileName(f), Tail(f, 2 << 20));
            Add("шлюз/qemu.log", Tail(Path.Combine(engine.Gw.DirPath, "qemu.log")));
            Add("шлюз/консоль.log", Tail(Path.Combine(engine.Gw.DirPath, "serial.log"), 2 << 20));
            foreach (var r in engine.All())
            {
                var d = "машины/" + r.Id + "/";
                Add(d + "qemu.log", Tail(r.LogFile));
                Add(d + "qemu.prev.log", Tail(r.PrevLogFile));
                try
                {
                    var j = JsonNode.Parse(File.ReadAllText(Path.Combine(r.DirPath, "vm.json"))) as JsonObject;
                    foreach (var k in new[] { "Profile", "Args", "Mac", "Name", "Hostname" }) j.Remove(k);
                    Add(d + "vm.json", j.ToJsonString(new() { WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
                }
                catch { }
                if (File.Exists(r.StallShot)) z.CreateEntryFromFile(r.StallShot, d + "экран-при-зависании.png");
            }
        }
        File.Move(tmp, zip, true);
    }
}
