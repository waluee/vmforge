using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.RegularExpressions;

namespace VMForge.Desktop;

/// <summary>
/// Выход шлюза мимо VPN, включённого на самом ПК. xray подключается к порту на 127.0.0.1, а программа
/// продолжает соединение прямо через сетевую карту. Содержимое зашифровано xray, адрес сервера жёстко задан.
/// </summary>
public sealed class Uplink : IDisposable
{
    public const int First = 47800;
    readonly List<TcpListener> open = new();
    readonly ConcurrentDictionary<string, (IPAddress ip, DateTime till)> names = new();
    IPAddress dns = IPAddress.Parse("1.1.1.1");
    string sign = "";

    /// <summary>Строки «порт адрес порт», подготовленные вместе с настройками шлюза.</summary>
    public void Set(IEnumerable<string> lines, string dnsServer)
    {
        var l = lines.Select(x => x.Split(' ', StringSplitOptions.RemoveEmptyEntries)).Where(x => x.Length == 3).ToList();
        var now = string.Join('\n', l.Select(x => string.Join(' ', x))) + "|" + dnsServer;
        if (now == sign) return;
        Dispose(); sign = now;
        if (IPAddress.TryParse(dnsServer, out var d)) dns = d;
        foreach (var x in l)
        {
            var t = new TcpListener(IPAddress.Loopback, int.Parse(x[0])) { ExclusiveAddressUse = true };
            try { t.Start(); } catch (SocketException e) { throw new VmfException($"Порт {x[0]} для шлюза занят ({e.Message})"); }
            open.Add(t); _ = Accept(t, x[1], int.Parse(x[2]));
        }
    }

    static readonly Regex Virtual = new("TAP|TUN|Wintun|WireGuard|VPN|Hyper-V|vEthernet|VirtualBox|VMware|Loopback|Npcap|Tailscale|ZeroTier|sing-box|Xray", RegexOptions.IgnoreCase);
    /// <summary>Настоящая сетевая карта с выходом в интернет.</summary>
    public static (int index, string name) Card()
    {
        var all = NetworkInterface.GetAllNetworkInterfaces().Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType is NetworkInterfaceType.Ethernet or NetworkInterfaceType.Wireless80211 or NetworkInterfaceType.GigabitEthernet or NetworkInterfaceType.Wwanpp or NetworkInterfaceType.Wwanpp2)
            .Where(n => n.OperationalStatus == OperationalStatus.Up && !Virtual.IsMatch(n.Description + " " + n.Name) && n.GetIPProperties().GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork && !g.Address.Equals(IPAddress.Any)))
            .OrderByDescending(n => n.NetworkInterfaceType == NetworkInterfaceType.Ethernet).ThenByDescending(n => n.Speed).ToList();
        foreach (var n in all) try { return (n.GetIPProperties().GetIPv4Properties().Index, n.Name); } catch (NetworkInformationException) { }
        throw new VmfException("Не найдена сетевая карта с выходом в интернет");
    }
    static void Bind(Socket s) => s.SetSocketOption(SocketOptionLevel.IP, (SocketOptionName)31, IPAddress.HostToNetworkOrder(Card().index));    // IP_UNICAST_IF

    async Task Accept(TcpListener t, string host, int port)
    {
        while (true)
        {
            Socket a; try { a = await t.AcceptSocketAsync(); } catch { return; }
            _ = Task.Run(async () =>
            {
                using (a)
                    try
                    {
                        using var b = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true }; a.NoDelay = true; Bind(b);
                        using (var stop = new CancellationTokenSource(10000)) await b.ConnectAsync(new IPEndPoint(await Resolve(host), port), stop.Token);
                        await Task.WhenAll(Pump(a, b), Pump(b, a));
                    }
                    catch (Exception e) when (e is SocketException or OperationCanceledException or VmfException or ObjectDisposedException) { if (last.AddMinutes(1) < DateTime.Now) { last = DateTime.Now; Log.Warn("gateway", "прямой выход: " + e.Message); } }
            });
        }
    }
    DateTime last;
    static async Task Pump(Socket a, Socket b)
    {
        var buf = new byte[65536];
        try { int n; while ((n = await a.ReceiveAsync(buf, SocketFlags.None)) > 0) for (int i = 0; i < n;) i += await b.SendAsync(buf.AsMemory(i, n - i), SocketFlags.None); b.Shutdown(SocketShutdown.Send); }
        catch { a.Close(); b.Close(); }
    }

    /// <summary>Адрес сервера спрашивается тоже мимо VPN этого ПК.</summary>
    async Task<IPAddress> Resolve(string host)
    {
        if (IPAddress.TryParse(host, out var ip)) return ip;
        if (names.TryGetValue(host, out var c) && c.till > DateTime.UtcNow) return c.ip;
        using var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp); Bind(s); await s.ConnectAsync(dns, 53);
        var q = new List<byte> { 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0 }; Random.Shared.NextBytes(System.Runtime.InteropServices.CollectionsMarshal.AsSpan(q)[..2]);
        foreach (var l in new System.Globalization.IdnMapping().GetAscii(host.TrimEnd('.')).Split('.')) { q.Add((byte)l.Length); q.AddRange(System.Text.Encoding.ASCII.GetBytes(l)); }
        q.AddRange(new byte[] { 0, 0, 1, 0, 1 }); var ask = q.ToArray(); var r = new byte[1500];
        for (int k = 0; k < 3; k++)
        {
            await s.SendAsync(ask, SocketFlags.None); using var stop = new CancellationTokenSource(2500);
            int n; try { n = await s.ReceiveAsync(r, SocketFlags.None, stop.Token); } catch (OperationCanceledException) { continue; }
            if (n < ask.Length || r[0] != ask[0] || r[1] != ask[1]) continue;
            int o = ask.Length;
            for (int i = BinaryPrimitives.ReadUInt16BigEndian(r.AsSpan(6)); i > 0 && o + 12 <= n; i--)
            {
                while (o < n && r[o] != 0 && r[o] < 0xC0) o += r[o] + 1; o += o < n && r[o] >= 0xC0 ? 2 : 1; if (o + 10 > n) break;
                int type = BinaryPrimitives.ReadUInt16BigEndian(r.AsSpan(o)), len = BinaryPrimitives.ReadUInt16BigEndian(r.AsSpan(o + 8)); o += 10;
                if (type == 1 && len == 4 && o + 4 <= n) { ip = new IPAddress(r.AsSpan(o, 4)); names[host] = (ip, DateTime.UtcNow.AddMinutes(5)); return ip; }
                o += len;
            }
            break;
        }
        throw new VmfException("DNS не нашёл адрес VPN-сервера");
    }

    public void Dispose() { foreach (var t in open) try { t.Stop(); } catch { } open.Clear(); sign = ""; }
}
