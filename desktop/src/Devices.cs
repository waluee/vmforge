using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

namespace VMForge.Desktop;

/// <summary>COM-порты и USB этого ПК внутри машин.</summary>
public sealed class Devices : IDisposable
{
    readonly Settings S; readonly Engine engine; readonly Action<string, object> emit;
    readonly HostDevices scan = new();
    readonly Dictionary<string, (string vm, SerialBridge bridge)> com = new();     // устройство → машина
    readonly Dictionary<string, (string vm, string qid)> usb = new();
    readonly SemaphoreSlim gate = new(1, 1);
    List<HostDevice> list = new(); bool first = true;

    public Devices(Settings s, Engine e, Action<string, object> emit)
    {
        S = s; engine = e; this.emit = emit; scan.Keep.Add(e.Root);
        foreach (var r in e.All()) if (!string.IsNullOrWhiteSpace(r.DiskDir)) scan.Keep.Add(r.DiskDir);
    }

    /// <summary>Для USB целиком нужен драйвер UsbDk: без него Windows не отдаёт устройство программам.</summary>
    public static bool UsbDk { get { try { using var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\UsbDk"); return k != null; } catch { return false; } } }

    public object View()
    {
        lock (this)
            return new
            {
                usbDk = UsbDk,
                list = list.Select(d => new
                {
                    d.Id, d.Title, d.Com, d.Usb, d.Kind, d.Block, d.Warn, d.Net, d.Manual,
                    vm = com.TryGetValue(d.Id, out var c) ? c.vm : usb.TryGetValue(d.Id, out var u) ? u.vm : null,
                    baud = S.Baud.TryGetValue(d.Id, out var b) ? b : 115200,
                }).ToList(),
            };
    }

    public async Task Rescan()
    {
        var now = await Task.Run(scan.Scan);
        List<HostDevice> fresh;
        lock (this)
        {
            // порт USB-адаптера и само устройство — одна строка: порт удобнее, драйвер в машине не нужен
            list = now;
            fresh = now.Where(d => d.Com != null && d.Block == null && !S.KnownPorts.Contains(d.Id)).ToList();
            foreach (var d in fresh) S.KnownPorts.Add(d.Id);
            if (fresh.Count > 0) S.Save();
            if (first) { fresh.Clear(); first = false; }
        }
        foreach (var id in com.Keys.Where(id => now.All(d => d.Id != id)).ToList()) await Detach(id, false);
        foreach (var id in usb.Keys.Where(id => now.All(d => d.Id != id)).ToList()) await Detach(id, false);
        foreach (var vm in S.Devices.Keys.ToList()) if (engine.IsRunning(vm)) await Restore(vm);
        emit("devices", null);
        foreach (var d in fresh) emit("newPort", new { id = d.Id, title = d.Title, com = d.Com });
    }

    /// <summary>Сколько COM-портов сделать встроенными при включении: Windows видит их без драйвера.</summary>
    public int Slots(string vm) { lock (this) return Math.Min(2, S.Devices.TryGetValue(vm, out var l) ? l.Count(id => list.Any(d => d.Id == id && d.Com != null)) : 0); }

    /// <summary>Вернуть машине устройства, с которыми она работала раньше. Опасные человек подключает сам.</summary>
    public async Task Restore(string vm)
    {
        if (!S.Devices.TryGetValue(vm, out var ids)) return;
        foreach (var id in ids.ToList())
        {
            HostDevice d; lock (this) d = list.FirstOrDefault(x => x.Id == id);
            if (d == null || d.Block != null || d.Manual || d.Net || com.ContainsKey(id) || usb.ContainsKey(id)) continue;
            try { await Attach(id, vm, false); } catch (Exception e) { Log.Warn("devices", $"{d.Title}: {e.Message}"); }
        }
    }

    /// <summary>Возвращает подсказку, если устройству в машине может понадобиться ещё что-то.</summary>
    public async Task<string> Attach(string id, string vm, bool remember)
    {
        string note = null;
        await gate.WaitAsync();
        try
        {
            HostDevice d; lock (this) d = list.FirstOrDefault(x => x.Id == id);
            if (d == null) throw new VmfException("Устройство отключено от ПК");
            if (d.Block != null) throw new VmfException(d.Block);
            var run = engine.Run(vm) ?? throw new VmfException("Сначала включите машину");
            if (com.ContainsKey(id) || usb.ContainsKey(id)) throw new VmfException("Устройство уже подключено к машине");
            if (d.Com != null)
            {
                var port = d.Com.Split(',')[0].Trim();
                var busy = com.Values.Where(c => c.vm == vm).Select(c => c.bridge.Tcp).ToHashSet();
                var tcp = run.Info.Serial.Select(x => x.Port).FirstOrDefault(p => !busy.Contains(p));
                if (tcp == 0)
                {
                    tcp = Qemu.FreeTcpPort(); var q = "com" + tcp;
                    await run.Qmp.Exec("chardev-add", new { id = q, backend = new { type = "socket", data = new { addr = new { type = "inet", data = new { host = "127.0.0.1", port = tcp.ToString() } }, server = true, wait = false } } });
                    await run.Qmp.Exec("device_add", new { driver = "usb-serial", id = "d" + q, chardev = q, bus = "xhci.0" });
                    run.Info.Serial.Add(new SerialSlot { Port = tcp, Usb = true }); engine.SaveRun(run);
                    note = "Подключённому на ходу порту в Windows нужен драйвер FTDI. Чтобы обойтись без него, выключите машину и запустите снова: порт станет встроенным.";
                }
                var b = new SerialBridge(port, S.Baud.TryGetValue(id, out var bd) ? bd : 115200, tcp, () => _ = Lost(id));
                com[id] = (vm, b);
            }
            else
            {
                if (!UsbDk) throw new VmfException("Для USB-устройств нужен драйвер UsbDk");
                var q = "host" + Guid.NewGuid().ToString("N")[..8];
                await run.Qmp.Exec("device_add", new { driver = "usb-host", id = q, bus = "xhci.0", vendorid = d.Vid, productid = d.Pid });
                usb[id] = (vm, q);
            }
            if (remember) { if (!S.Devices.TryGetValue(vm, out var l)) S.Devices[vm] = l = new(); foreach (var o in S.Devices.Values) o.Remove(id); l.Add(id); S.Save(); }
            Log.Event($"{d.Title}{(d.Com == null ? "" : " (" + d.Com + ")")} → «{run.Rec.Name}»");
        }
        finally { gate.Release(); }
        emit("devices", null); return note;
    }

    async Task Lost(string id) { await Detach(id, false); emit("devices", null); }

    public async Task Detach(string id, bool forget)
    {
        await gate.WaitAsync();
        try
        {
            if (com.Remove(id, out var c)) c.bridge.Dispose();
            if (usb.Remove(id, out var u) && engine.Run(u.vm) is { } run) try { await run.Qmp.Exec("device_del", new { id = u.qid }); } catch (Exception e) { Log.Warn("devices", e.Message); }
            if (forget) { foreach (var l in S.Devices.Values) l.Remove(id); S.Save(); }
        }
        finally { gate.Release(); }
        emit("devices", null);
    }

    public async Task SetBaud(string id, int baud)
    {
        if (baud is < 110 or > 4000000) throw new VmfException("Скорость порта указана неверно");
        S.Baud[id] = baud; S.Save();
        if (com.TryGetValue(id, out var c)) c.bridge.SetBaud(baud);
        await Task.CompletedTask; emit("devices", null);
    }

    public void Stopped(string vm)
    {
        foreach (var id in com.Where(x => x.Value.vm == vm).Select(x => x.Key).ToList()) if (com.Remove(id, out var c)) c.bridge.Dispose();
        foreach (var id in usb.Where(x => x.Value.vm == vm).Select(x => x.Key).ToList()) usb.Remove(id);
        emit("devices", null);
    }
    public void Dispose() { foreach (var c in com.Values) c.bridge.Dispose(); com.Clear(); }
}

/// <summary>Перекладывает байты между COM-портом ПК и последовательным портом машины.</summary>
public sealed class SerialBridge : IDisposable
{
    readonly SafeFileHandle h; readonly FileStream port; readonly TcpClient net = new(); readonly Action lost; bool closed;
    public int Tcp { get; }

    public SerialBridge(string name, int baud, int tcp, Action lost)
    {
        Tcp = tcp; this.lost = lost;
        h = CreateFileW(@"\\.\" + name, 0xC0000000, 0, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);
        if (h.IsInvalid)
        {
            int e = Marshal.GetLastWin32Error();
            throw new VmfException(e == 5 ? $"{name} занят другой программой. Закройте её и попробуйте снова." : $"{name} не открывается, ошибка {e}");
        }
        try { SetBaud(baud); var t = new uint[] { uint.MaxValue, uint.MaxValue, 0xFFFFFFFE, 0, 0 }; SetCommTimeouts(h, t); net.NoDelay = true; net.Connect(IPAddress.Loopback, tcp); }
        catch { h.Dispose(); net.Dispose(); throw; }
        port = new FileStream(h, FileAccess.ReadWrite, 0, true);
        _ = Pump(async b => await port.ReadAsync(b), async b => await net.GetStream().WriteAsync(b), true);
        _ = Pump(async b => await net.GetStream().ReadAsync(b), async b => await port.WriteAsync(b), false);
    }

    public void SetBaud(int baud)
    {
        var d = new Dcb { Length = Marshal.SizeOf<Dcb>() };
        if (!GetCommState(h, ref d)) throw new VmfException("Порт не отвечает");
        d.Baud = (uint)baud; d.Flags = 1 | 1 << 4 | 1 << 12; d.ByteSize = 8; d.Parity = 0; d.StopBits = 0;     // 8N1, DTR и RTS включены
        if (!SetCommState(h, ref d)) throw new VmfException($"Порт не поддерживает скорость {baud}");
    }

    async Task Pump(Func<Memory<byte>, Task<int>> read, Func<ReadOnlyMemory<byte>, Task> write, bool serial)
    {
        var b = new byte[4096];
        try { while (!closed) { int n = await read(b); if (n == 0) { if (serial) continue; break; } await write(b.AsMemory(0, n)); } } catch { }
        if (!closed) { Dispose(); lost(); }
    }

    public void Dispose() { if (closed) return; closed = true; try { net.Dispose(); } catch { } try { CancelIoEx(h, IntPtr.Zero); } catch { } try { port?.Dispose(); } catch { } h.Dispose(); }

    [StructLayout(LayoutKind.Sequential)] struct Dcb { public int Length; public uint Baud, Flags; public ushort Reserved, XonLim, XoffLim; public byte ByteSize, Parity, StopBits, Xon, Xoff, Error, Eof, Evt; public ushort Reserved1; }
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
    [DllImport("kernel32")] static extern bool GetCommState(SafeFileHandle h, ref Dcb d);
    [DllImport("kernel32")] static extern bool SetCommState(SafeFileHandle h, ref Dcb d);
    [DllImport("kernel32")] static extern bool SetCommTimeouts(SafeFileHandle h, uint[] t);
    [DllImport("kernel32")] static extern bool CancelIoEx(SafeFileHandle h, IntPtr o);
}
