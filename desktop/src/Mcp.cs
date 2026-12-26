using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VMForge.Desktop;

public sealed class McpManual { public string Name { get; set; } public string Url { get; set; } }

/// <summary>MCP-сервер, который можно открыть машинам.</summary>
public sealed class McpServer
{
    public string Id, Name, Source, Kind;              // Kind: http | sse | stdio
    public string Url;
    public string Command; public string[] Args = Array.Empty<string>(); public Dictionary<string, string> Env = new(); public string Cwd;
    public bool Remote, Manual, Online = true;
}

/// <summary>
/// MCP-серверы для машин. Сервер из настроек Claude или Cursor, добавленный вручную или открытый на другом ПК через
/// MCP-хост (mcp-link) получает порт на 127.0.0.1. Машина видит его как http://шлюз:порт, и только если ей разрешили:
/// остальным кадры на эти порты не пропускает коммутатор.
/// </summary>
public sealed class McpHub : IDisposable
{
    readonly Settings S;
    readonly Action changed;
    readonly Dictionary<string, McpRelay> relays = new();
    readonly object sync = new();
    List<McpServer> local = new();
    public McpLink Link { get; }
    /// <summary>Процесс QEMU шлюза: другие программы ПК через эти порты к серверам не пройдут.</summary>
    public Func<int> GatewayPid = () => 0;

    public McpHub(Settings s, Action changed) { S = s; this.changed = changed; Link = new McpLink(s, () => { Apply(); changed(); }); Rescan(); }

    /* ---------------- поиск ---------------- */

    public List<McpServer> All()
    {
        lock (sync) return local.Concat(Link.Servers()).ToList();
    }

    public void Rescan()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var res = new List<McpServer>();
        void File_(string file, string source)
        {
            try
            {
                if (!File.Exists(file)) return;
                var j = JsonNode.Parse(File.ReadAllText(file), null, new JsonDocumentOptions { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true });
                Take(j?["mcpServers"], source, null);
                if (j?["projects"] is JsonObject pr) foreach (var (dir, p) in pr) Take(p?["mcpServers"], source + ", " + Path.GetFileName(dir.TrimEnd('/', '\\')), dir);
            }
            catch (Exception e) { Log.Warn("mcp", $"{source}: {e.Message}"); }
        }
        void Take(JsonNode list, string source, string cwd)
        {
            if (list is not JsonObject o) return;
            foreach (var (name, v) in o)
            {
                try
                {
                    var s = new McpServer { Name = name, Source = source, Cwd = cwd != null && Directory.Exists(cwd) ? cwd : home };
                    if (v?["url"]?.GetValue<string>() is { Length: > 0 } url) { if (!Loopback(url)) continue; s.Url = url; s.Kind = v["type"]?.GetValue<string>() == "sse" || url.TrimEnd('/').EndsWith("/sse") ? "sse" : "http"; }
                    else if (v?["command"]?.GetValue<string>() is { Length: > 0 } cmd)
                    {
                        s.Kind = "stdio"; s.Command = cmd; s.Args = (v["args"] as JsonArray)?.Select(x => x?.ToString() ?? "").ToArray() ?? s.Args;
                        if (v["env"] is JsonObject env) foreach (var (k, x) in env) s.Env[k] = x?.ToString() ?? "";
                    }
                    else continue;
                    // в команде бывают ключи, поэтому в настройки идёт только её отпечаток: другая команда — новое разрешение
                    s.Id = s.Kind + ":" + (s.Url ?? name + ":" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(Sign(s))))[..16]);
                    if (res.All(x => x.Id != s.Id)) res.Add(s);
                }
                catch { /* чужой формат записи */ }
            }
        }
        File_(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Claude", "claude_desktop_config.json"), "Claude");
        File_(Path.Combine(home, ".claude.json"), "Claude Code");
        File_(Path.Combine(home, ".cursor", "mcp.json"), "Cursor");
        foreach (var m in S.McpExtra) if (res.All(x => x.Url != m.Url)) res.Add(new McpServer { Id = "http:" + m.Url, Name = m.Name, Url = m.Url, Kind = m.Url.TrimEnd('/').EndsWith("/sse") ? "sse" : "http", Source = "добавлен вручную", Manual = true });
        lock (sync) local = res;
        Apply();
    }

    static bool Loopback(string url) => Uri.TryCreate(url, UriKind.Absolute, out var u) && u.Scheme == "http" && u.IsLoopback;

    /// <summary>Адрес, введённый человеком: 127.0.0.1:3845, порт или полный http-адрес.</summary>
    public async Task<McpServer> Add(string name, string address)
    {
        var a = (address ?? "").Trim();
        if (int.TryParse(a, out var port)) a = "127.0.0.1:" + port;
        if (!a.Contains("://")) a = "http://" + a;
        if (!Uri.TryCreate(a, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https") || u.UserInfo != "") throw new VmfException("Адрес не подходит. Пример: 127.0.0.1:3845");
        var tries = u.AbsolutePath.Length > 1 ? new[] { u.ToString() } : new[] { new Uri(u, "/mcp").ToString(), new Uri(u, "/").ToString() };
        string found = null, title = null;
        foreach (var t in tries) if ((title = await Probe(t, 4000)) != null) { found = t; break; }
        if (found == null) throw new VmfException("По этому адресу нет MCP-сервера. Проверьте, что он запущен.");
        var m = new McpManual { Name = string.IsNullOrWhiteSpace(name) ? title : name.Trim(), Url = found };
        S.McpExtra.RemoveAll(x => x.Url == found); S.McpExtra.Add(m); S.Save(); Rescan();
        return All().First(x => x.Url == found);
    }

    public void Remove(string id)
    {
        S.McpExtra.RemoveAll(x => "http:" + x.Url == id); S.Mcp.Remove(id); S.Save(); Rescan();
    }

    /// <summary>Спросить у программ, которые слушают порты этого ПК, не MCP-серверы ли они.</summary>
    public async Task<int> Find()
    {
        var known = All().Where(x => x.Url != null).Select(x => new Uri(x.Url).Port).ToHashSet();
        var ports = System.Net.NetworkInformation.IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()
            .Where(e => e.Port >= 1024 && e.AddressFamily == AddressFamily.InterNetwork && (IPAddress.IsLoopback(e.Address) || e.Address.Equals(IPAddress.Any)))
            .Select(e => e.Port).Distinct().Where(p => !known.Contains(p) && p != S.DavPort && p is < NetHub.McpFrom or > NetHub.McpTo && p is < 5900 or > 5999).Take(150).ToList();
        int n = 0;
        await Parallel.ForEachAsync(ports, new ParallelOptions { MaxDegreeOfParallelism = 8 }, async (p, _) =>
        {
            var url = $"http://127.0.0.1:{p}/mcp"; var title = await Probe(url, 900);
            if (title == null) return;
            lock (S.McpExtra) S.McpExtra.Add(new McpManual { Name = title, Url = url });
            Interlocked.Increment(ref n);
        });
        if (n > 0) S.Save();
        Rescan();
        return n;
    }

    internal static readonly HttpClient Http = new(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false, UseCookies = false, ConnectTimeout = TimeSpan.FromSeconds(5) }) { Timeout = Timeout.InfiniteTimeSpan };

    /// <summary>Имя сервера, если по адресу отвечает MCP.</summary>
    static async Task<string> Probe(string url, int ms)
    {
        try
        {
            using var stop = new CancellationTokenSource(ms);
            bool sse = url.TrimEnd('/').EndsWith("/sse");
            using var q = new HttpRequestMessage(sse ? HttpMethod.Get : HttpMethod.Post, url);
            q.Headers.TryAddWithoutValidation("Accept", "application/json, text/event-stream");
            if (!sse) q.Content = new StringContent("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"VMForge\",\"version\":\"1\"}}}", Encoding.UTF8, "application/json");
            using var r = await Http.SendAsync(q, HttpCompletionOption.ResponseHeadersRead, stop.Token);
            var type = r.Content.Headers.ContentType?.MediaType;
            if (sse) return r.IsSuccessStatusCode && type == "text/event-stream" ? new Uri(url).Authority : null;
            if (!r.IsSuccessStatusCode || type is not ("application/json" or "text/event-stream")) return null;
            using var rd = new StreamReader(await r.Content.ReadAsStreamAsync(stop.Token));
            var sb = new StringBuilder();
            while (sb.Length < 200000 && await rd.ReadLineAsync(stop.Token) is { } line)
            {
                sb.Append(line.StartsWith("data:") ? line[5..] : line.StartsWith("event:") || line.StartsWith("id:") || line.StartsWith(':') ? "" : line);
                try { var j = JsonNode.Parse(sb.ToString()); if (j?["result"]?["serverInfo"] == null) return null; var id = r.Headers.TryGetValues("Mcp-Session-Id", out var v) ? v.First() : null; if (id != null) _ = Forget(url, id); return j["result"]["serverInfo"]["name"]?.ToString() ?? new Uri(url).Authority; } catch (JsonException) { }
            }
        }
        catch { }
        return null;
    }
    static async Task Forget(string url, string session) { try { using var q = new HttpRequestMessage(HttpMethod.Delete, url); q.Headers.TryAddWithoutValidation("Mcp-Session-Id", session); (await Http.SendAsync(q)).Dispose(); } catch { } }

    /* ---------------- доступ ---------------- */

    public void Allow(string id, string vm, bool on)
    {
        if (All().All(x => x.Id != id)) throw new VmfException("Сервер не найден");
        if (!S.Mcp.TryGetValue(id, out var l)) S.Mcp[id] = l = new();
        l.Remove(vm); if (on) l.Add(vm); if (l.Count == 0) S.Mcp.Remove(id);
        S.Save(); Apply();
    }

    public List<int> PortsFor(string vm) { lock (sync) return relays.Where(r => S.Mcp.TryGetValue(r.Key, out var l) && l.Contains(vm)).Select(r => r.Value.Port).ToList(); }
    public int PortOf(string id) { lock (sync) return relays.TryGetValue(id, out var r) ? r.Port : 0; }
    public string Error(string id) => errors.TryGetValue(id, out var e) ? e : null;
    readonly ConcurrentDictionary<string, string> errors = new();
    public event Action Applied;

    /// <summary>Открыть порты разрешённых серверов и закрыть остальные.</summary>
    void Apply()
    {
        lock (sync)
        {
            var want = local.Concat(Link.Servers()).Where(s => S.Mcp.TryGetValue(s.Id, out var l) && l.Count > 0).ToDictionary(s => s.Id);
            foreach (var id in relays.Keys.Where(k => !want.TryGetValue(k, out var s) || relays[k].Target != Sign(s)).ToList()) { relays[id].Dispose(); relays.Remove(id); }
            foreach (var (id, s) in want)
            {
                if (relays.ContainsKey(id)) continue;
                errors.TryRemove(id, out _);
                // порт сервера постоянный: он записан в настройках клиента внутри машины
                var order = S.McpPorts.TryGetValue(id, out var was) ? new[] { was } : Enumerable.Range(NetHub.McpFrom, NetHub.McpTo - NetHub.McpFrom + 1).Except(S.McpPorts.Values).ToArray();
                if (order.Length == 0) { var old = S.McpPorts.Keys.FirstOrDefault(k => !S.Mcp.ContainsKey(k)); if (old != null) { order = new[] { S.McpPorts[old] }; S.McpPorts.Remove(old); } }
                foreach (var p in order)
                    try { relays[id] = new McpRelay(s, p, Sign(s), () => GatewayPid()); if (!S.McpPorts.ContainsKey(id)) { S.McpPorts[id] = p; S.Save(); } break; }
                    catch (SocketException) { }
                if (!relays.ContainsKey(id)) errors[id] = order.Length == 0 ? "Открыто слишком много серверов" : $"Порт {order[0]} занят другой программой";
            }
        }
        Applied?.Invoke();
    }
    static string Sign(McpServer s) => s.Url ?? s.Command + "\n" + string.Join('\n', s.Args) + "\n" + string.Join('\n', s.Env.Select(e => e.Key + "=" + e.Value));

    public void Dispose() { lock (sync) { foreach (var r in relays.Values) r.Dispose(); relays.Clear(); } Link.Dispose(); }
}

/// <summary>Порт одного сервера. Отвечает только шлюзу, только на точный путь и только не браузеру.</summary>
sealed class McpRelay : IDisposable
{
    const int MaxBody = 32 << 20;
    readonly McpServer srv; readonly TcpListener listener; readonly Func<int> gatewayPid;
    readonly ConcurrentDictionary<string, StdioSession> sessions = new();
    readonly CancellationTokenSource end = new();
    readonly string path; volatile string message;       // message — путь для отправки у старых SSE-серверов
    public int Port { get; } public string Target { get; }

    public McpRelay(McpServer s, int port, string target, Func<int> gatewayPid)
    {
        srv = s; Port = port; Target = target; this.gatewayPid = gatewayPid;
        path = PathOf(s);
        listener = new TcpListener(IPAddress.Loopback, port) { ExclusiveAddressUse = true };
        listener.Start(); _ = Accept();
        Log.Info("mcp", $"порт {port} открыт для «{s.Name}»");
    }
    public static string PathOf(McpServer s) => s.Url == null ? "/mcp" : new Uri(s.Url).AbsolutePath;

    async Task Accept()
    {
        while (true)
        {
            TcpClient c; try { c = await listener.AcceptTcpClientAsync(end.Token); } catch { return; }
            _ = Task.Run(async () => { using (c) try { await Serve(c); } catch (Exception e) when (e is IOException or SocketException or OperationCanceledException or HttpRequestException or ObjectDisposedException or FormatException) { } catch (Exception e) { Log.Warn("mcp", e.Message); } });
        }
    }

    static async Task<string> Line(Stream s, CancellationToken ct)
    {
        var sb = new StringBuilder(); var b = new byte[1];
        while (await s.ReadAsync(b, ct) > 0) { if (b[0] == '\n') return sb.ToString().TrimEnd('\r'); sb.Append((char)b[0]); if (sb.Length > 16384) throw new IOException("длинная строка"); }
        return sb.Length == 0 ? null : sb.ToString();
    }

    async Task Serve(TcpClient c)
    {
        int pid = gatewayPid(); var from = (IPEndPoint)c.Client.RemoteEndPoint!;
        if (pid == 0 || TcpOwner.Of(from.Port, Port) != pid) return;
        c.NoDelay = true; var net = c.GetStream(); await using var s = new BufferedStream(net, 65536);
        while (!end.IsCancellationRequested)
        {
            var first = await Line(s, end.Token); if (first == null) return; if (first == "") continue;
            var p = first.Split(' '); if (p.Length != 3) return;
            var h = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase); string line;
            while (!string.IsNullOrEmpty(line = await Line(s, end.Token))) { int i = line.IndexOf(':'); if (i > 0) h[line[..i].Trim()] = line[(i + 1)..].Trim(); if (h.Count > 100) return; }
            if (h.TryGetValue("Expect", out var ex) && ex.StartsWith("100")) { await s.WriteAsync("HTTP/1.1 100 Continue\r\n\r\n"u8.ToArray()); await s.FlushAsync(); }
            var body = await Body(s, h);
            var at = p[1].Split('?')[0];
            // Origin есть у запросов браузера; Host проверяется, чтобы сайт не дошёл сюда через подмену DNS
            if (h.ContainsKey("Origin") || !h.TryGetValue("Host", out var host) || !IPEndPoint.TryParse(host, out var he) || he.Port != Port) { await Reply(s, 403, "Forbidden", "запрос отклонён"); return; }
            if (at != path && (message == null || at != message)) { await Reply(s, 404, "Not Found", "нет такого адреса"); continue; }
            if (srv.Url == null) await Stdio(s, p[0], h, body); else await Proxy(s, p[0], p[1], h, body);
            await s.FlushAsync();
            if (h.TryGetValue("Connection", out var cn) && cn.Equals("close", StringComparison.OrdinalIgnoreCase)) return;
        }
    }

    async Task<byte[]> Body(Stream s, Dictionary<string, string> h)
    {
        var ms = new MemoryStream();
        async Task Take(int n) { if (n < 0 || ms.Length + n > MaxBody) throw new IOException("слишком большой запрос"); var b = new byte[n]; await s.ReadExactlyAsync(b, end.Token); ms.Write(b); }
        if (h.TryGetValue("Transfer-Encoding", out var te)) { if (!te.Equals("chunked", StringComparison.OrdinalIgnoreCase)) throw new IOException(te); while (true) { int n = Convert.ToInt32((await Line(s, end.Token) ?? "0").Split(';')[0].Trim(), 16); if (n == 0) { while (!string.IsNullOrEmpty(await Line(s, end.Token))) { } break; } await Take(n); await Line(s, end.Token); } }
        else if (h.TryGetValue("Content-Length", out var l)) await Take(int.Parse(l));
        return ms.ToArray();
    }

    static async Task Reply(Stream s, int code, string reason, string text, string type = "text/plain; charset=utf-8", string extra = "")
    {
        var b = Encoding.UTF8.GetBytes(text);
        await s.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {code} {reason}\r\nContent-Type: {type}\r\nContent-Length: {b.Length}\r\n{extra}\r\n")); await s.WriteAsync(b); await s.FlushAsync();
    }
    static async Task Chunk(Stream s, ReadOnlyMemory<byte> b) { await s.WriteAsync(Encoding.ASCII.GetBytes(b.Length.ToString("x") + "\r\n")); await s.WriteAsync(b); await s.WriteAsync("\r\n"u8.ToArray()); await s.FlushAsync(); }

    static readonly HashSet<string> Skip = new(StringComparer.OrdinalIgnoreCase) { "Host", "Connection", "Content-Length", "Transfer-Encoding", "Expect", "Keep-Alive", "Proxy-Connection", "Upgrade", "TE", "Trailer", "Cookie", "Accept-Encoding", "Content-Encoding" };

    async Task Proxy(Stream s, string method, string target, Dictionary<string, string> h, byte[] body)
    {
        var to = new Uri(srv.Url); var query = target.Contains('?') ? target[target.IndexOf('?')..] : to.Query; var url = new Uri(to.GetLeftPart(UriPartial.Authority) + target.Split('?')[0] + query);
        using var q = new HttpRequestMessage(new HttpMethod(method), url);
        if (body.Length > 0) q.Content = new ByteArrayContent(body);
        foreach (var (k, v) in h) if (!Skip.Contains(k) && !q.Headers.TryAddWithoutValidation(k, v)) q.Content?.Headers.TryAddWithoutValidation(k, v);
        HttpResponseMessage r;
        try { r = await McpHub.Http.SendAsync(q, HttpCompletionOption.ResponseHeadersRead, end.Token); }
        catch (HttpRequestException) { await Reply(s, 502, "Bad Gateway", "MCP-сервер на ПК не отвечает"); return; }
        using (r)
        {
            var sb = new StringBuilder($"HTTP/1.1 {(int)r.StatusCode} {r.ReasonPhrase}\r\nTransfer-Encoding: chunked\r\n");
            foreach (var (k, v) in r.Headers.Concat(r.Content.Headers)) if (!Skip.Contains(k) && !k.StartsWith("Access-Control", StringComparison.OrdinalIgnoreCase)) sb.Append(k).Append(": ").Append(string.Join(", ", v)).Append("\r\n");
            await s.WriteAsync(Encoding.UTF8.GetBytes(sb + "\r\n")); await s.FlushAsync();
            await using var src = await r.Content.ReadAsStreamAsync(end.Token);
            if (srv.Kind == "sse" && method == "GET") { using var rd = new StreamReader(src); while (await rd.ReadLineAsync(end.Token) is { } line) { if (message == null && line.StartsWith("data:")) line = "data: " + Endpoint(line[5..].Trim(), url); await Chunk(s, Encoding.UTF8.GetBytes(line + "\n")); } }
            else { var b = new byte[65536]; int n; while ((n = await src.ReadAsync(b, end.Token)) > 0) await Chunk(s, b.AsMemory(0, n)); }
            await s.WriteAsync("0\r\n\r\n"u8.ToArray());
        }
    }
    /// <summary>Первое сообщение SSE — адрес для запросов. Машине он нужен без адреса ПК.</summary>
    string Endpoint(string data, Uri at) { if (!Uri.TryCreate(at, data, out var u) || u.Authority != at.Authority) return data; message = u.AbsolutePath; return u.PathAndQuery; }

    /* ---------------- серверы-команды (stdio) ---------------- */

    async Task Stdio(Stream s, string method, Dictionary<string, string> h, byte[] body)
    {
        h.TryGetValue("Mcp-Session-Id", out var sid);
        if (method == "DELETE") { if (sid != null && sessions.TryRemove(sid, out var gone)) gone.Dispose(); await Reply(s, 200, "OK", ""); return; }
        if (method != "POST") { await Reply(s, 405, "Method Not Allowed", "", extra: "Allow: POST, DELETE\r\n"); return; }
        JsonObject m; try { m = JsonNode.Parse(body) as JsonObject; } catch (JsonException) { m = null; }
        if (m == null) { await Reply(s, 400, "Bad Request", "нужен один запрос JSON-RPC"); return; }
        StdioSession ses;
        if (m["method"]?.ToString() == "initialize")
        {
            foreach (var (k, old) in sessions) if (old.Dead || sessions.Count >= 8 && old.Idle > TimeSpan.FromMinutes(1)) if (sessions.TryRemove(k, out var x)) x.Dispose();
            if (sessions.Count >= 8) { await Reply(s, 503, "Service Unavailable", "слишком много подключений"); return; }
            try { ses = new StdioSession(srv); } catch (Exception e) { Log.Warn("mcp", $"«{srv.Name}» не запустился: {e.Message}"); await Reply(s, 502, "Bad Gateway", "MCP-сервер не запустился"); return; }
            sid = Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(16)); sessions[sid] = ses;
        }
        else if (sid == null || !sessions.TryGetValue(sid, out ses) || ses.Dead) { if (sid != null) sessions.TryRemove(sid, out _); await Reply(s, 404, "Not Found", "сеанс закончился"); return; }
        var extra = $"Mcp-Session-Id: {sid}\r\n";
        var id = m["id"]?.ToJsonString();
        if (id == null || m["method"] == null) { await ses.Send(m); await Reply(s, 202, "Accepted", "", extra: extra); return; }
        await s.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nTransfer-Encoding: chunked\r\n{extra}\r\n")); await s.FlushAsync();
        await ses.Ask(m, id, text => Chunk(s, Encoding.UTF8.GetBytes("event: message\ndata: " + text + "\n\n")), end.Token);
        await s.WriteAsync("0\r\n\r\n"u8.ToArray());
    }

    public void Dispose() { end.Cancel(); try { listener.Stop(); } catch { } foreach (var s in sessions.Values) s.Dispose(); sessions.Clear(); }
}

/// <summary>Запущенная команда MCP: строка JSON на вход, строка JSON на выход.</summary>
sealed class StdioSession : IDisposable
{
    readonly Process p; readonly SemaphoreSlim write = new(1, 1); readonly object sync = new();
    readonly Dictionary<string, (Func<string, Task> send, TaskCompletionSource done)> waits = new();
    readonly SemaphoreSlim order = new(1, 1); DateTime used = DateTime.UtcNow;
    public bool Dead { get { try { return p.HasExited; } catch { return true; } } }
    public TimeSpan Idle { get { lock (sync) return waits.Count > 0 ? TimeSpan.Zero : DateTime.UtcNow - used; } }

    public StdioSession(McpServer s)
    {
        var exe = Find(s.Command); bool script = Path.GetExtension(exe).ToLowerInvariant() is ".cmd" or ".bat";
        var i = new ProcessStartInfo { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = s.Cwd ?? "", StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
        if (script) { i.FileName = Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe"; i.Arguments = "/d /s /c \"" + string.Join(' ', new[] { exe }.Concat(s.Args).Select(a => "\"" + a.Replace("\"", "\"\"") + "\"")) + "\""; }
        else { i.FileName = exe; foreach (var a in s.Args) i.ArgumentList.Add(a); }
        foreach (var (k, v) in s.Env) i.Environment[k] = v;
        p = Process.Start(i)!; ChildJob.Add(p);
        _ = Read(); _ = Task.Run(async () => { try { while (await p.StandardError.ReadLineAsync() != null) { } } catch { } });
    }

    static string Find(string cmd)
    {
        cmd = Environment.ExpandEnvironmentVariables(cmd); if (Path.IsPathRooted(cmd) && Path.HasExtension(cmd)) return cmd;
        var ext = Path.HasExtension(cmd) ? new[] { "" } : new[] { ".exe", ".cmd", ".bat" };
        var dirs = Path.IsPathRooted(cmd) ? new[] { "" } : (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries);
        foreach (var d in dirs) foreach (var e in ext) { try { var f = Path.Combine(d.Trim('"'), cmd + e); if (File.Exists(f)) return f; } catch (ArgumentException) { } }
        return cmd;
    }

    async Task Read()
    {
        try
        {
            while (await p.StandardOutput.ReadLineAsync() is { } line)
            {
                JsonNode m; try { m = JsonNode.Parse(line); } catch (JsonException) { continue; }
                if (m is not JsonObject o) continue;
                var id = o["id"]?.ToJsonString(); (Func<string, Task> send, TaskCompletionSource done) w = default; bool answer = o["method"] == null;
                lock (sync) { if (answer) { if (id == null || !waits.Remove(id, out w)) continue; } else if (waits.Count > 0) w = waits.Values.First(); else continue; }
                await order.WaitAsync(); try { await w.send(o.ToJsonString()); } catch { } finally { order.Release(); }
                if (answer) w.done.TrySetResult();
            }
        }
        catch { }
        lock (sync) { foreach (var w in waits.Values) w.done.TrySetException(new IOException("сервер завершился")); waits.Clear(); }
    }

    public async Task Send(JsonObject m) { used = DateTime.UtcNow; await write.WaitAsync(); try { await p.StandardInput.WriteLineAsync(m.ToJsonString()); await p.StandardInput.FlushAsync(); } finally { write.Release(); } }
    public async Task Ask(JsonObject m, string id, Func<string, Task> send, CancellationToken ct)
    {
        var t = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (sync) if (!waits.TryAdd(id, (send, t))) throw new IOException("повтор номера запроса");
        try { await Send(m); await t.Task.WaitAsync(ct); } finally { lock (sync) waits.Remove(id); used = DateTime.UtcNow; }
    }
    public void Dispose() { try { p.StandardInput.Close(); } catch { } _ = Task.Run(async () => { try { await Task.Delay(1500); if (!p.HasExited) p.Kill(true); } catch { } finally { p.Dispose(); } }); }
}

/// <summary>Дочерние программы закрываются вместе с VMForge, даже если её завершили принудительно.</summary>
static class ChildJob
{
    static readonly IntPtr job = Make();
    static IntPtr Make()
    {
        var j = CreateJobObjectW(IntPtr.Zero, null); var i = new byte[IntPtr.Size == 8 ? 144 : 112]; BitConverter.GetBytes(0x2000).CopyTo(i, 16);   // KILL_ON_JOB_CLOSE
        SetInformationJobObject(j, 9, i, i.Length); return j;
    }
    public static void Add(Process p) { try { AssignProcessToJobObject(job, p.Handle); } catch { } }
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string name);
    [DllImport("kernel32")] static extern bool SetInformationJobObject(IntPtr j, int c, byte[] i, int n);
    [DllImport("kernel32")] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
}

/// <summary>Какой процесс держит соединение 127.0.0.1:port → 127.0.0.1:to.</summary>
static class TcpOwner
{
    [DllImport("iphlpapi")] static extern int GetExtendedTcpTable(byte[] t, ref int size, bool sort, int family, int cls, int reserved);
    public static int Of(int port, int to)
    {
        for (int size = 1 << 16, k = 0; k < 4; k++)
        {
            var b = new byte[size]; int e = GetExtendedTcpTable(b, ref size, false, 2, 4, 0);     // TCP_TABLE_OWNER_PID_CONNECTIONS
            if (e == 122) { size += 4096; continue; } if (e != 0) return 0;
            int Port(int o) => b[o] << 8 | b[o + 1];
            for (int i = 0, n = BitConverter.ToInt32(b, 0); i < n; i++) { int o = 4 + i * 24; if (Port(o + 8) == port && Port(o + 16) == to) return BitConverter.ToInt32(b, o + 20); }
            return 0;
        }
        return 0;
    }
}

/// <summary>Серверы других ПК: отдельная программа mcp-link из проекта «MCP-хост» держит связь и открывает их на 127.0.0.1.</summary>
public sealed class McpLink : IDisposable
{
    readonly Settings S; readonly Action changed; readonly object sync = new();
    Process serve; bool closing; int fails;
    readonly Dictionary<string, (bool online, string error)> pcs = new();
    readonly Dictionary<string, McpServer> open = new();
    public string Error { get; private set; }
    static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "VMForge", "mcp-link");
    public McpLink(Settings s, Action changed) { S = s; this.changed = changed; if (Exe != null && Directory.Exists(Dir)) Start(); }

    public string Exe => new[] { S.McpLink, Path.Combine(AppContext.BaseDirectory, "mcp-link.exe") }.FirstOrDefault(f => !string.IsNullOrWhiteSpace(f) && File.Exists(f));
    public List<McpServer> Servers() { lock (sync) return open.Values.ToList(); }
    public object View() { lock (sync) return new { exe = Exe, error = Error, running = serve != null, pcs = pcs.Select(p => new { name = p.Key, p.Value.online, p.Value.error }).ToList() }; }

    ProcessStartInfo Info(params string[] a)
    {
        var i = new ProcessStartInfo(Exe ?? throw new VmfException("Не найден mcp-link.exe")) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
        foreach (var x in new[] { "--json", "--dir", Dir, "--name", "VMForge" }.Concat(a)) i.ArgumentList.Add(x);
        return i;
    }

    /// <summary>Разовая команда. Ключ передаётся через ввод и не виден в списке процессов.</summary>
    public async Task<List<JsonNode>> Run(string secret, Action<JsonNode> line, int timeoutMs, params string[] a)
    {
        Stop(); Directory.CreateDirectory(Dir);
        try
        {
            using var p = Process.Start(Info(a))!; ChildJob.Add(p);
            var err = p.StandardError.ReadToEndAsync();
            if (secret != null) await p.StandardInput.WriteLineAsync(secret.Trim());
            p.StandardInput.Close();
            var res = new List<JsonNode>(); using var stop = new CancellationTokenSource(timeoutMs);
            try { while (await p.StandardOutput.ReadLineAsync(stop.Token) is { } l) { JsonNode j; try { j = JsonNode.Parse(l); } catch (JsonException) { continue; } res.Add(j); line?.Invoke(j); } await p.WaitForExitAsync(stop.Token); }
            catch (OperationCanceledException) { try { p.Kill(); } catch { } throw new VmfException("Другой ПК не ответил вовремя"); }
            if (p.ExitCode != 0) throw new VmfException((await err).Trim() is { Length: > 0 } t ? t : "mcp-link завершился с ошибкой " + p.ExitCode);
            return res;
        }
        finally { fails = 0; Start(); }
    }

    public void Start()
    {
        lock (sync)
        {
            if (closing || serve != null || Exe == null) return;
            try { serve = Process.Start(Info("serve"))!; ChildJob.Add(serve); } catch (Exception e) { Error = e.Message; return; }
            var p = serve; _ = Read(p);
        }
    }

    async Task Read(Process p)
    {
        var err = p.StandardError.ReadToEndAsync();
        try
        {
            while (await p.StandardOutput.ReadLineAsync() is { } l)
            {
                JsonNode j; try { j = JsonNode.Parse(l); } catch (JsonException) { continue; }
                lock (sync)
                {
                    if (p != serve) return; Error = null; fails = 0;
                    if (j?["closed"] is { } c) { foreach (var k in open.Where(x => x.Value.Name == c.ToString()).Select(x => x.Key).ToList()) open.Remove(k); }
                    else if (j?["url"]?.ToString() is { } url)
                    {
                        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || !u.IsLoopback) continue;
                        var pc = j["pc"]?.ToString(); var name = j["name"]?.ToString(); var id = "pc:" + pc + "/" + name;
                        open[id] = new McpServer { Id = id, Name = name, Url = url, Kind = j["type"]?.ToString() == "sse" ? "sse" : "http", Source = pc, Remote = true };
                    }
                    else if (j?["pc"]?.ToString() is { } pc2) pcs[pc2] = (j["online"]?.GetValue<bool>() == true, j["error"]?.ToString());
                }
                changed();
            }
        }
        catch { }
        string text = ""; try { text = (await err).Trim(); } catch { }
        lock (sync)
        {
            if (p != serve) return;
            serve = null; open.Clear(); foreach (var k in pcs.Keys.ToList()) pcs[k] = (false, "нет связи");
            Error = text; if (text.StartsWith("Подключённых ПК нет")) { Error = null; pcs.Clear(); return; }
        }
        changed();
        if (++fails < 6 && !closing) { await Task.Delay(5000 * fails); Start(); }
    }

    void Stop()
    {
        Process p; lock (sync) { p = serve; serve = null; open.Clear(); pcs.Clear(); }
        if (p != null) try { p.Kill(); p.WaitForExit(3000); } catch { }
    }
    public void Dispose() { closing = true; Stop(); }
}
