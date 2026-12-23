using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VMForge.Desktop;

public sealed class VmfException(string message) : Exception(message);

/// <summary>Где лежит QEMU и вспомогательные команды (qemu-img, свободные порты).</summary>
public static class Qemu
{
    public static string Dir(Settings s)
    {
        var cands = new List<string>();
        if (!string.IsNullOrWhiteSpace(s.QemuDir)) cands.Add(Environment.ExpandEnvironmentVariables(s.QemuDir.Trim()));
        cands.Add(Path.Combine(AppContext.BaseDirectory, "qemu"));
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "qemu"));
        cands.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "qemu"));
        foreach (var p in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries)) cands.Add(p.Trim());
        return cands.FirstOrDefault(d => File.Exists(Path.Combine(d, "qemu-system-x86_64.exe")) && File.Exists(Path.Combine(d, "qemu-img.exe")));
    }

    public static string System(Settings s) => Path.Combine(Need(s), "qemu-system-x86_64.exe");
    public static string Img(Settings s) => Path.Combine(Need(s), "qemu-img.exe");
    static string Need(Settings s) => Dir(s) ?? throw new VmfException("QEMU не найден. Установите QEMU для Windows или укажите его папку в настройках.");

    /// <summary>
    /// Ускоритель. kernel-irqchip вручную не задаём: с kernel-irqchip=off Windows при нескольких ядрах
    /// зависает на логотипе загрузки, а нужный режим QEMU 11 выбирает сам по версии Windows этого ПК.
    /// </summary>
    public static string[] AccelArgs(Settings s) => s.Accel switch
    {
        "whpx" => new[] { "-accel", "whpx" },
        "tcg" => new[] { "-accel", "tcg,thread=multi" },
        _ => new[] { "-accel", "whpx", "-accel", "tcg,thread=multi" },
    };

    /// <summary>Прошивка UEFI (код). Файл переменных создаётся пустым: OVMF сам его инициализирует.</summary>
    public static string UefiCode(Settings s)
    {
        var share = Path.Combine(Need(s), "share");
        var f = Path.Combine(share, "edk2-x86_64-code.fd");
        if (!File.Exists(f)) throw new VmfException("В папке QEMU нет share\\edk2-x86_64-code.fd (прошивка UEFI).");
        return f;
    }

    public static void NewUefiVars(Settings s, string path)
    {
        var share = Path.Combine(Need(s), "share");
        var tpl = new[] { "edk2-i386-vars.fd", "edk2-x86_64-vars.fd" }.Select(n => Path.Combine(share, n)).FirstOrDefault(File.Exists);
        if (tpl != null) { File.Copy(tpl, path, true); return; }
        // В сборке QEMU для Windows шаблона переменных нет. Пустой (нулевой или 0xFF) файл OVMF не принимает,
        // поэтому собираем отформатированное хранилище сами: заголовок FV, заголовок хранилища переменных, рабочий блок FTW.
        long size = 4 * 1024 * 1024 - new FileInfo(UefiCode(s)).Length;
        if (size != 0x84000) size = 0x84000;            // OVMF 4M: 0x37C000 кода + 0x84000 переменных
        File.WriteAllBytes(path, OvmfVarStore((int)size));
    }

    /// <summary>Файл переменных UEFI повреждён или пуст (нет сигнатуры _FVH) — создать заново.</summary>
    public static void RepairUefiVars(Settings s, string path)
    {
        try
        {
            if (File.Exists(path))
            {
                using var fs = File.OpenRead(path);
                var h = new byte[0x2C];
                if (fs.Read(h, 0, h.Length) == h.Length && h[0x28] == '_' && h[0x29] == 'F' && h[0x2A] == 'V' && h[0x2B] == 'H') return;
            }
        }
        catch { }
        NewUefiVars(s, path);
    }

    /// <summary>Пустое хранилище переменных OVMF (раскладка OvmfPkg/VarStore.fdf.inc для 4 МБ прошивки).</summary>
    public static byte[] OvmfVarStore(int size)
    {
        const int nv = 0x40000, ftwWork = 0x41000;
        var b = Enumerable.Repeat((byte)0xFF, size).ToArray();
        var w = new BinaryWriter(new MemoryStream(b));
        // EFI_FIRMWARE_VOLUME_HEADER
        w.Write(new byte[16]);                                                    // ZeroVector
        w.Write(new Guid("fff12b8d-7696-4c8b-a985-2747075b4f50").ToByteArray());  // gEfiSystemNvDataFvGuid
        w.Write((ulong)size); w.Write("_FVH"u8.ToArray()); w.Write(0x0004FEFFu);   // FvLength, Signature, Attributes
        w.Write((ushort)0x48); w.Write((ushort)0); w.Write((ushort)0); w.Write((byte)0); w.Write((byte)2); // HeaderLength, Checksum, ExtHeaderOffset, Reserved, Revision
        w.Write((uint)(size / 0x1000)); w.Write(0x1000u); w.Write(0u); w.Write(0u);  // BlockMap + терминатор
        ushort sum = 0;
        for (int i = 0; i < 0x48; i += 2) sum += BitConverter.ToUInt16(b, i);
        BitConverter.GetBytes((ushort)(0x10000 - sum)).CopyTo(b, 0x32);
        // VARIABLE_STORE_HEADER (аутентифицированные переменные)
        w.Write(new Guid("aaf32c78-947b-439a-a180-2e144ec37792").ToByteArray());
        w.Write((uint)(nv - 0x48)); w.Write((byte)0x5A); w.Write((byte)0xFE); w.Write((ushort)0); w.Write(0u);
        // EFI_FAULT_TOLERANT_WORKING_BLOCK_HEADER
        w.Seek(ftwWork, SeekOrigin.Begin);
        w.Write(new Guid("9e58292b-7c68-497d-a0ce-6500fd9f1b95").ToByteArray());
        w.Write(new byte[] { 0x2c, 0xaf, 0x2c, 0x64, 0xfe, 0xff, 0xff, 0xff });   // Crc, WorkingBlockValid
        w.Write((ulong)(0x1000 - 0x20));                                          // WriteQueueSize
        w.Flush();
        return b;
    }

    public static async Task<string> RunImg(Settings s, params string[] args)
    {
        var psi = new ProcessStartInfo(Img(s)) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi)!;
        var outT = p.StandardOutput.ReadToEndAsync();
        var errT = p.StandardError.ReadToEndAsync();
        await p.WaitForExitAsync();
        var err = (await errT).Trim();
        if (p.ExitCode != 0) throw new VmfException("qemu-img: " + (err.Length > 0 ? err : "код " + p.ExitCode));
        return await outT;
    }

    public static int FreeTcpPort()
    {
        var l = new TcpListener(IPAddress.Loopback, 0);
        l.Start();
        int port = ((IPEndPoint)l.LocalEndpoint).Port;
        l.Stop();
        return port;
    }

    public static int FreeUdpPort()
    {
        using var u = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        return ((IPEndPoint)u.Client.LocalEndPoint!).Port;
    }

    /// <summary>Свободный номер дисплея VNC (порт 5900+N).</summary>
    public static int FreeVncDisplay()
    {
        for (int n = 10; n < 200; n++)
        {
            try { var l = new TcpListener(IPAddress.Loopback, 5900 + n); l.Start(); l.Stop(); return n; }
            catch (SocketException) { }
        }
        throw new VmfException("Нет свободного порта для экрана ВМ (5910–6099)");
    }

    public static string RandomPassword(int len)
    {
        const string abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
        var b = global::System.Security.Cryptography.RandomNumberGenerator.GetBytes(len);
        return new string(b.Select(x => abc[x % abc.Length]).ToArray());
    }

    /// <summary>Аргумент-путь для QEMU: запятая в значении опции удваивается.</summary>
    public static string Opt(string path) => path.Replace(",", ",,");
}

/// <summary>Клиент QMP (JSON по TCP 127.0.0.1). Команды по очереди, события — через OnEvent.</summary>
public sealed class Qmp : IDisposable
{
    readonly TcpClient tcp = new();
    StreamReader reader;
    StreamWriter writer;
    readonly SemaphoreSlim gate = new(1, 1);
    readonly Dictionary<string, TaskCompletionSource<JsonNode>> pending = new();
    int seq;
    public event Action<string, JsonNode> OnEvent;
    public event Action OnClosed;
    public bool Connected => tcp.Connected;

    public static async Task<Qmp> Connect(int port, int timeoutMs = 15000)
    {
        var sw = Stopwatch.StartNew();
        while (true)
        {
            var q = new Qmp();
            try
            {
                await q.tcp.ConnectAsync(IPAddress.Loopback, port);
                var s = q.tcp.GetStream();
                q.reader = new StreamReader(s, new UTF8Encoding(false));
                q.writer = new StreamWriter(s, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
                var greet = await q.reader.ReadLineAsync();
                if (greet == null || !greet.Contains("QMP")) throw new IOException("нет приветствия QMP");
                _ = q.ReadLoop();
                await q.Exec("qmp_capabilities");
                return q;
            }
            catch when (sw.ElapsedMilliseconds < timeoutMs)
            {
                q.Dispose();
                await Task.Delay(250);
            }
            catch (Exception e)
            {
                q.Dispose();
                throw new VmfException("Не удалось подключиться к QEMU (QMP): " + e.Message);
            }
        }
    }

    async Task ReadLoop()
    {
        try
        {
            while (true)
            {
                var line = await reader.ReadLineAsync();
                if (line == null) break;
                JsonNode n;
                try { n = JsonNode.Parse(line); } catch { continue; }
                if (n?["event"] is JsonNode ev) { try { OnEvent?.Invoke(ev.GetValue<string>(), n["data"]); } catch { } continue; }
                var id = n?["id"]?.GetValue<string>();
                if (id != null && pending.Remove(id, out var tcs))
                {
                    if (n["error"] is JsonNode err) tcs.TrySetException(new VmfException(err["desc"]?.GetValue<string>() ?? "ошибка QMP"));
                    else tcs.TrySetResult(n["return"]);
                }
            }
        }
        catch { /* соединение закрыто */ }
        foreach (var t in pending.Values) t.TrySetException(new VmfException("QEMU закрыл соединение"));
        pending.Clear();
        OnClosed?.Invoke();
    }

    public async Task<JsonNode> Exec(string cmd, object args = null, int timeoutMs = 15000)
    {
        await gate.WaitAsync();
        TaskCompletionSource<JsonNode> tcs;
        try
        {
            var id = "c" + Interlocked.Increment(ref seq);
            tcs = new TaskCompletionSource<JsonNode>(TaskCreationOptions.RunContinuationsAsynchronously);
            pending[id] = tcs;
            var msg = new Dictionary<string, object> { ["execute"] = cmd, ["id"] = id };
            if (args != null) msg["arguments"] = args;
            await writer.WriteLineAsync(JsonSerializer.Serialize(msg));
        }
        catch (Exception e) { throw new VmfException("QMP: " + e.Message); }
        finally { gate.Release(); }
        var done = await Task.WhenAny(tcs.Task, Task.Delay(timeoutMs));
        if (done != tcs.Task) throw new VmfException("QEMU не ответил на " + cmd);
        return await tcs.Task;
    }

    public void Dispose() { try { tcp.Dispose(); } catch { } }
}
