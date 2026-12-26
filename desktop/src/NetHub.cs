using System.Net;
using System.Net.Sockets;

namespace VMForge.Desktop;

/// <summary>
/// Виртуальный коммутатор изолированной сети. Каждая ВМ и шлюз подключены к нему через
/// QEMU -netdev dgram (UDP на 127.0.0.1). Принимаются кадры только от зарегистрированных портов.
/// При изоляции ВМ видят только шлюз, но не друг друга.
/// </summary>
public sealed class NetHub : IDisposable
{
    sealed class Port { public string Owner; public bool Gateway; public IPEndPoint Ep; public long RxFrames, TxFrames; public bool Offline; public HashSet<int> Mcp = new(); }

    /// <summary>Порты шлюза, за которыми стоят MCP-серверы этого ПК. По умолчанию закрыты для всех машин.</summary>
    public const int McpFrom = 47781, McpTo = 47796;
    const int SharePort = 8080;

    readonly UdpClient udp;
    readonly Dictionary<int, Port> ports = new();          // UDP-порт ВМ → участник
    readonly Dictionary<long, int> macTable = new();       // MAC → UDP-порт
    readonly object sync = new();
    public bool Isolate { get; set; } = true;
    public int ListenPort { get; }

    // Отладка: VMFORGE_HUBDUMP=путь.pcap — записывать все кадры, проходящие через коммутатор (Wireshark).
    readonly FileStream dump;

    void Dump(byte[] frame)
    {
        if (dump == null) return;
        var ts = DateTimeOffset.UtcNow;
        var h = new byte[16];
        BitConverter.GetBytes((uint)ts.ToUnixTimeSeconds()).CopyTo(h, 0);
        BitConverter.GetBytes((uint)(ts.ToUnixTimeMilliseconds() % 1000 * 1000)).CopyTo(h, 4);
        BitConverter.GetBytes((uint)frame.Length).CopyTo(h, 8);
        BitConverter.GetBytes((uint)frame.Length).CopyTo(h, 12);
        lock (dump) { dump.Write(h); dump.Write(frame); dump.Flush(); }
    }

    public NetHub(int port)
    {
        var dumpPath = Environment.GetEnvironmentVariable("VMFORGE_HUBDUMP");
        if (!string.IsNullOrWhiteSpace(dumpPath))
        {
            try
            {
                dump = new FileStream(dumpPath, FileMode.Create, FileAccess.Write, FileShare.Read);
                dump.Write(new byte[] { 0xd4, 0xc3, 0xb2, 0xa1, 2, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 1, 0, 0, 0 });
            }
            catch { dump = null; }
        }
        udp = new UdpClient(new IPEndPoint(IPAddress.Loopback, port));
        try { udp.Client.IOControl(-1744830452 /* SIO_UDP_CONNRESET */, new byte[] { 0 }, null); } catch { }
        ListenPort = port;
        _ = Loop();
    }

    public void Attach(int vmPort, string owner, bool gateway)
    {
        lock (sync) ports[vmPort] = new Port { Owner = owner, Gateway = gateway, Ep = new IPEndPoint(IPAddress.Loopback, vmPort) };
    }

    /// <summary>Что можно машине: интернет и какие порты MCP.</summary>
    public void Policy(int vmPort, bool offline, IEnumerable<int> mcp)
    {
        lock (sync) if (ports.TryGetValue(vmPort, out var p)) { p.Offline = offline; p.Mcp = mcp.ToHashSet(); }
    }

    /// <summary>Пропустить ли кадр, который отправила машина.</summary>
    static bool Allowed(Port src, byte[] f)
    {
        int type = f[12] << 8 | f[13];
        if (type == 0x0806) return true;                                             // ARP
        if (type != 0x0800 || f.Length < 34) return !src.Offline && type != 0x8100;
        int ihl = (f[14] & 15) * 4, l4 = 14 + ihl, proto = f[23];
        if (ihl < 20) return false;
        bool frag = ((f[20] << 8 | f[21]) & 0x3fff) != 0;
        if (proto == 17 && !frag && f.Length >= l4 + 4 && (f[l4 + 2] << 8 | f[l4 + 3]) == 67) return true;     // DHCP
        // порты MCP проверяются в каждом пакете, поэтому обрывки TCP не пропускаем: в них порта не видно
        if (proto == 6)
        {
            if (frag || f.Length < l4 + 4) return false;
            int port = f[l4 + 2] << 8 | f[l4 + 3];
            if (port is >= McpFrom and <= McpTo) return src.Mcp.Contains(port);
            if (port == SharePort) return true;
        }
        return !src.Offline;
    }

    public void Detach(int vmPort)
    {
        lock (sync)
        {
            ports.Remove(vmPort);
            foreach (var k in macTable.Where(kv => kv.Value == vmPort).Select(kv => kv.Key).ToList()) macTable.Remove(k);
        }
    }

    public (long rx, long tx) Stats(int vmPort) { lock (sync) return ports.TryGetValue(vmPort, out var p) ? (p.RxFrames, p.TxFrames) : (0, 0); }

    static long Mac(byte[] b, int off) => ((long)b[off] << 40) | ((long)b[off + 1] << 32) | ((long)b[off + 2] << 24) | ((long)b[off + 3] << 16) | ((long)b[off + 4] << 8) | b[off + 5];

    async Task Loop()
    {
        while (true)
        {
            UdpReceiveResult r;
            try { r = await udp.ReceiveAsync(); }
            catch (ObjectDisposedException) { return; }
            catch (SocketException) { continue; }
            var buf = r.Buffer;
            if (buf.Length < 14 || !r.RemoteEndPoint.Address.Equals(IPAddress.Loopback)) continue;
            List<IPEndPoint> to = new();
            lock (sync)
            {
                if (!ports.TryGetValue(r.RemoteEndPoint.Port, out var src)) continue;   // чужой отправитель
                src.RxFrames++;
                if (!src.Gateway && !Allowed(src, buf)) continue;
                Dump(buf);
                long dst = Mac(buf, 0), from = Mac(buf, 6);
                if ((buf[6] & 1) == 0) macTable[from] = r.RemoteEndPoint.Port;
                bool flood = (buf[0] & 1) != 0 || !macTable.ContainsKey(dst);
                foreach (var (port, p) in ports)
                {
                    if (port == r.RemoteEndPoint.Port) continue;
                    if (Isolate && !src.Gateway && !p.Gateway) continue;      // ВМ ↔ ВМ запрещено
                    if (!flood && macTable[dst] != port) continue;
                    p.TxFrames++;
                    to.Add(p.Ep);
                }
            }
            foreach (var ep in to)
            {
                try { await udp.SendAsync(buf, buf.Length, ep); } catch { /* ВМ выключилась */ }
            }
        }
    }

    public void Dispose() { udp.Dispose(); dump?.Dispose(); }
}
