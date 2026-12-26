using System.Net;
using System.Net.Sockets;
using System.Security;
using System.Text;

namespace VMForge.Desktop;

/// <summary>
/// Небольшой WebDAV-сервер общей папки. Слушает только 127.0.0.1; ВМ доходят до него через шлюз
/// (xray пересылает 10.77.0.1:8080 → 10.0.2.2:порт, а user-net QEMU превращает 10.0.2.2 в 127.0.0.1).
/// В Windows-гостях подключается как сетевой диск: net use S: \\10.77.0.1@8080\DavWWWRoot
/// </summary>
public sealed class DavServer : IDisposable
{
    readonly TcpListener listener;
    public string Root { get; private set; }
    public int Port { get; }

    /// <summary>Дополнительная папка ПК: в машине видна как папка верхнего уровня общего диска.</summary>
    public sealed record Mount(string Name, string Path, bool ReadOnly);
    volatile Mount[] mounts = Array.Empty<Mount>();
    public void SetMounts(IEnumerable<Mount> list) =>
        mounts = list.Where(m => Directory.Exists(m.Path)).Select(m => m with { Path = Path.GetFullPath(m.Path).TrimEnd('\\') + "\\" }).ToArray();
    bool Top(string full) => full.TrimEnd('\\') + "\\" is var f && (f.Equals(Root, StringComparison.OrdinalIgnoreCase) || mounts.Any(m => m.Path.Equals(f, StringComparison.OrdinalIgnoreCase)));

    public DavServer(int port, string root)
    {
        Port = port;
        SetRoot(root);
        listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        _ = AcceptLoop();
    }

    public void SetRoot(string root)
    {
        Root = Path.GetFullPath(root).TrimEnd('\\') + "\\";
        Directory.CreateDirectory(Root);
        Directory.CreateDirectory(Path.Combine(Root, "Inbox"));
    }

    async Task AcceptLoop()
    {
        while (true)
        {
            TcpClient c;
            try { c = await listener.AcceptTcpClientAsync(); } catch { return; }
            _ = Task.Run(() => Serve(c));
        }
    }

    sealed class Req
    {
        public string Method, Path, Version;
        public Dictionary<string, string> H = new(StringComparer.OrdinalIgnoreCase);
        public string Header(string n) => H.TryGetValue(n, out var v) ? v : null;
    }

    static async Task<string> ReadLine(Stream s)
    {
        var sb = new StringBuilder();
        var b = new byte[1];
        while (true)
        {
            int n = await s.ReadAsync(b);
            if (n == 0) return sb.Length == 0 ? null : sb.ToString();
            if (b[0] == '\n') return sb.ToString().TrimEnd('\r');
            sb.Append((char)b[0]);
            if (sb.Length > 16384) throw new IOException("слишком длинная строка");
        }
    }

    async Task Serve(TcpClient c)
    {
        using var _ = c;
        c.NoDelay = true;
        var net = c.GetStream();
        var s = new BufferedStream(net, 65536);
        try
        {
            while (true)
            {
                var first = await ReadLine(s);
                if (first == null) return;
                if (first.Length == 0) continue;
                var parts = first.Split(' ');
                if (parts.Length < 3) return;
                var r = new Req { Method = parts[0].ToUpperInvariant(), Path = parts[1], Version = parts[2] };
                string line;
                while (!string.IsNullOrEmpty(line = await ReadLine(s)))
                {
                    int i = line.IndexOf(':');
                    if (i > 0) r.H[line[..i].Trim()] = line[(i + 1)..].Trim();
                }
                if (string.Equals(r.Header("Expect"), "100-continue", StringComparison.OrdinalIgnoreCase))
                {
                    await s.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 100 Continue\r\n\r\n"));
                    await s.FlushAsync();
                }
                bool keep = !string.Equals(r.Header("Connection"), "close", StringComparison.OrdinalIgnoreCase) && r.Version == "HTTP/1.1";
                await Handle(r, s, keep);
                await s.FlushAsync();
                if (!keep) return;
            }
        }
        catch { /* клиент отключился */ }
    }

    /* ---------------- тело запроса ---------------- */

    static async Task CopyBody(Req r, Stream s, Stream dst)
    {
        if (string.Equals(r.Header("Transfer-Encoding"), "chunked", StringComparison.OrdinalIgnoreCase))
        {
            while (true)
            {
                var sz = await ReadLine(s);
                if (sz == null) throw new IOException("обрыв");
                int n = Convert.ToInt32(sz.Split(';')[0].Trim(), 16);
                if (n == 0) { while (!string.IsNullOrEmpty(await ReadLine(s))) { } return; }
                await CopyN(s, dst, n);
                await ReadLine(s);
            }
        }
        if (long.TryParse(r.Header("Content-Length"), out var len) && len > 0) await CopyN(s, dst, len);
    }

    static async Task CopyN(Stream s, Stream dst, long n)
    {
        var buf = new byte[81920];
        while (n > 0)
        {
            int k = await s.ReadAsync(buf.AsMemory(0, (int)Math.Min(buf.Length, n)));
            if (k == 0) throw new IOException("обрыв");
            if (dst != null) await dst.WriteAsync(buf.AsMemory(0, k));
            n -= k;
        }
    }

    static async Task<string> BodyText(Req r, Stream s)
    {
        var ms = new MemoryStream();
        await CopyBody(r, s, ms);
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    /* ---------------- ответы ---------------- */

    static async Task Send(Stream s, int code, string reason, Dictionary<string, string> hdr, byte[] body, bool keep, bool headOnly = false, long? len = null)
    {
        var sb = new StringBuilder($"HTTP/1.1 {code} {reason}\r\nServer: VMForge\r\nDate: {DateTime.UtcNow:R}\r\n");
        if (hdr != null) foreach (var (k, v) in hdr) sb.Append(k).Append(": ").Append(v).Append("\r\n");
        sb.Append("Content-Length: ").Append(len ?? body?.Length ?? 0).Append("\r\n");
        sb.Append(keep ? "Connection: keep-alive\r\n" : "Connection: close\r\n").Append("\r\n");
        await s.WriteAsync(Encoding.ASCII.GetBytes(sb.ToString()));
        if (body != null && !headOnly) await s.WriteAsync(body);
    }

    static Task Status(Stream s, int code, string reason, bool keep, Dictionary<string, string> hdr = null) => Send(s, code, reason, hdr, null, keep);

    /* ---------------- пути ---------------- */

    string Local(string urlPath) => Local(urlPath, out _);
    string Local(string urlPath, out Mount mount)
    {
        var p = urlPath.Split('?')[0];
        if (p.StartsWith("http://") || p.StartsWith("https://")) p = new Uri(p).AbsolutePath;
        p = Uri.UnescapeDataString(p).Replace('/', '\\').TrimStart('\\');
        if (p.StartsWith("DavWWWRoot", StringComparison.OrdinalIgnoreCase)) p = p[10..].TrimStart('\\');
        var first = p.Split('\\')[0];
        mount = mounts.FirstOrDefault(m => m.Name.Equals(first, StringComparison.OrdinalIgnoreCase));
        var top = mount?.Path ?? Root;
        if (mount != null) p = p[first.Length..].TrimStart('\\');
        var full = Path.GetFullPath(Path.Combine(top, p));
        if (!(full.TrimEnd('\\') + "\\").StartsWith(top, StringComparison.OrdinalIgnoreCase)) throw new UnauthorizedAccessException();
        return full;
    }

    string Href(string full, bool dir, Mount mount = null)
    {
        var top = mount?.Path ?? Root;
        var rel = full.Length >= top.Length ? full[top.Length..] : "";
        if (mount != null) rel = mount.Name + "\\" + rel;
        var h = "/" + string.Join("/", rel.Split('\\', StringSplitOptions.RemoveEmptyEntries).Select(Uri.EscapeDataString));
        if (dir && !h.EndsWith('/')) h += "/";
        return h;
    }

    static string Etag(FileSystemInfo i) => "\"" + i.LastWriteTimeUtc.Ticks.ToString("x") + (i is FileInfo f ? "-" + f.Length.ToString("x") : "") + "\"";

    string PropXml(FileSystemInfo i, bool root, Mount mount = null)
    {
        bool dir = i is DirectoryInfo;
        var name = root ? "VMForge" : mount != null && Top(i.FullName) ? mount.Name : i.Name;
        var sb = new StringBuilder();
        sb.Append("<D:response><D:href>").Append(SecurityElement.Escape(Href(i.FullName.TrimEnd('\\'), dir, mount))).Append("</D:href><D:propstat><D:prop>");
        sb.Append("<D:displayname>").Append(SecurityElement.Escape(name)).Append("</D:displayname>");
        sb.Append(dir ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>");
        if (!dir) sb.Append("<D:getcontentlength>").Append(((FileInfo)i).Length).Append("</D:getcontentlength><D:getcontenttype>application/octet-stream</D:getcontenttype>");
        sb.Append("<D:getlastmodified>").Append(i.LastWriteTimeUtc.ToString("R")).Append("</D:getlastmodified>");
        sb.Append("<D:creationdate>").Append(i.CreationTimeUtc.ToString("yyyy-MM-ddTHH:mm:ssZ")).Append("</D:creationdate>");
        sb.Append("<D:getetag>").Append(SecurityElement.Escape(Etag(i))).Append("</D:getetag>");
        sb.Append("<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>");
        if (root)
        {
            try
            {
                var d = new DriveInfo(Path.GetPathRoot(Root)!);
                sb.Append("<D:quota-available-bytes>").Append(d.AvailableFreeSpace).Append("</D:quota-available-bytes><D:quota-used-bytes>").Append(d.TotalSize - d.TotalFreeSpace).Append("</D:quota-used-bytes>");
            }
            catch { }
        }
        sb.Append("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>");
        return sb.ToString();
    }

    /* ---------------- методы ---------------- */

    async Task Handle(Req r, Stream s, bool keep)
    {
        string path; Mount mount;
        try { path = Local(r.Path, out mount); }
        catch { await CopyBody(r, s, null); await Status(s, 403, "Forbidden", keep); return; }
        if (mount?.ReadOnly == true && r.Method is "PUT" or "DELETE" or "MKCOL" or "MOVE" or "PROPPATCH" or "LOCK")
        { await CopyBody(r, s, null); await Status(s, 403, "Forbidden", keep); return; }
        bool isDir = Directory.Exists(path), isFile = File.Exists(path);

        switch (r.Method)
        {
            case "OPTIONS":
                await Status(s, 200, "OK", keep, new() { ["DAV"] = "1,2", ["MS-Author-Via"] = "DAV", ["Allow"] = "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND, PROPPATCH, LOCK, UNLOCK" });
                return;

            case "GET":
            case "HEAD":
                if (isFile)
                {
                    var fi = new FileInfo(path);
                    var hdr = new Dictionary<string, string> { ["Content-Type"] = "application/octet-stream", ["Last-Modified"] = fi.LastWriteTimeUtc.ToString("R"), ["ETag"] = Etag(fi) };
                    await Send(s, 200, "OK", hdr, null, keep, true, fi.Length);
                    if (r.Method == "GET") { await using var f = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 81920, true); await f.CopyToAsync(s); }
                    return;
                }
                if (isDir) { await Send(s, 200, "OK", new() { ["Content-Type"] = "text/plain; charset=utf-8" }, Encoding.UTF8.GetBytes("VMForge shared folder"), keep, r.Method == "HEAD"); return; }
                await Status(s, 404, "Not Found", keep);
                return;

            case "PUT":
            {
                if (isDir) { await CopyBody(r, s, null); await Status(s, 405, "Method Not Allowed", keep); return; }
                if (!Directory.Exists(Path.GetDirectoryName(path))) { await CopyBody(r, s, null); await Status(s, 409, "Conflict", keep); return; }
                var tmp = path + ".vmf-upload";
                await using (var f = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true)) await CopyBody(r, s, f);
                File.Move(tmp, path, true);
                await Status(s, isFile ? 204 : 201, isFile ? "No Content" : "Created", keep);
                return;
            }

            case "DELETE":
                await CopyBody(r, s, null);
                if (Top(path)) { await Status(s, 403, "Forbidden", keep); return; }
                if (isFile) File.Delete(path);
                else if (isDir) Directory.Delete(path, true);
                else { await Status(s, 404, "Not Found", keep); return; }
                await Status(s, 204, "No Content", keep);
                return;

            case "MKCOL":
                await CopyBody(r, s, null);
                if (isDir || isFile) { await Status(s, 405, "Method Not Allowed", keep); return; }
                if (!Directory.Exists(Path.GetDirectoryName(path))) { await Status(s, 409, "Conflict", keep); return; }
                Directory.CreateDirectory(path);
                await Status(s, 201, "Created", keep);
                return;

            case "MOVE":
            case "COPY":
            {
                await CopyBody(r, s, null);
                string dst;
                Mount to;
                try { dst = Local(r.Header("Destination") ?? "", out to); } catch { await Status(s, 403, "Forbidden", keep); return; }
                if (to?.ReadOnly == true || Top(dst) || r.Method == "MOVE" && Top(path)) { await Status(s, 403, "Forbidden", keep); return; }
                if (!isDir && !isFile) { await Status(s, 404, "Not Found", keep); return; }
                bool overwrite = !string.Equals(r.Header("Overwrite"), "F", StringComparison.OrdinalIgnoreCase);
                bool exists = File.Exists(dst) || Directory.Exists(dst);
                if (exists && !overwrite) { await Status(s, 412, "Precondition Failed", keep); return; }
                if (string.Equals(path, dst, StringComparison.OrdinalIgnoreCase)) { await Status(s, 403, "Forbidden", keep); return; }
                if (exists) { if (File.Exists(dst)) File.Delete(dst); else Directory.Delete(dst, true); }
                if (r.Method == "MOVE") { if (isDir) Directory.Move(path, dst); else File.Move(path, dst); }
                else if (isDir) CopyDir(path, dst);
                else File.Copy(path, dst);
                await Status(s, exists ? 204 : 201, exists ? "No Content" : "Created", keep);
                return;
            }

            case "PROPFIND":
            {
                await BodyText(r, s);
                if (!isDir && !isFile) { await Status(s, 404, "Not Found", keep); return; }
                var depth = r.Header("Depth") ?? "1";
                var sb = new StringBuilder("<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\">");
                bool root = isDir && path.TrimEnd('\\') + "\\" == Root;
                FileSystemInfo self = isDir ? new DirectoryInfo(path) : new FileInfo(path);
                sb.Append(PropXml(self, root, mount));
                if (isDir && depth != "0")
                    foreach (var e in new DirectoryInfo(path).EnumerateFileSystemInfos())
                    {
                        if (e.Name.EndsWith(".vmf-upload")) continue;
                        if (root && mounts.Any(m => m.Name.Equals(e.Name, StringComparison.OrdinalIgnoreCase))) continue;
                        sb.Append(PropXml(e, false, mount));
                    }
                if (root && depth != "0") foreach (var m in mounts) sb.Append(PropXml(new DirectoryInfo(m.Path), false, m));
                sb.Append("</D:multistatus>");
                await Send(s, 207, "Multi-Status", new() { ["Content-Type"] = "application/xml; charset=utf-8" }, Encoding.UTF8.GetBytes(sb.ToString()), keep);
                return;
            }

            case "PROPPATCH":
            {
                // Windows пишет сюда атрибуты и время файла — отвечаем «принято», не сохраняя.
                var body = await BodyText(r, s);
                var props = System.Text.RegularExpressions.Regex.Matches(body, @"<(?:\w+:)?prop>\s*<([\w:]+)[\s/>]").Select(m => m.Groups[1].Value).Distinct();
                var sb = new StringBuilder("<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\" xmlns:Z=\"urn:schemas-microsoft-com:\"><D:response><D:href>");
                sb.Append(SecurityElement.Escape(Href(path, isDir, mount))).Append("</D:href><D:propstat><D:prop>");
                foreach (var p in props) sb.Append('<').Append(p.Contains(':') ? "Z:" + p.Split(':')[1] : p).Append("/>");
                sb.Append("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>");
                await Send(s, 207, "Multi-Status", new() { ["Content-Type"] = "application/xml; charset=utf-8" }, Encoding.UTF8.GetBytes(sb.ToString()), keep);
                return;
            }

            case "LOCK":
            {
                await BodyText(r, s);
                bool created = false;
                if (!isDir && !isFile && Directory.Exists(Path.GetDirectoryName(path))) { File.WriteAllBytes(path, Array.Empty<byte>()); created = true; }
                var token = "opaquelocktoken:" + Guid.NewGuid();
                var xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:prop xmlns:D=\"DAV:\"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>"
                          + token + "</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>";
                await Send(s, created ? 201 : 200, created ? "Created" : "OK", new() { ["Content-Type"] = "application/xml; charset=utf-8", ["Lock-Token"] = "<" + token + ">" }, Encoding.UTF8.GetBytes(xml), keep);
                return;
            }

            case "UNLOCK":
                await CopyBody(r, s, null);
                await Status(s, 204, "No Content", keep);
                return;
        }
        await CopyBody(r, s, null);
        await Status(s, 405, "Method Not Allowed", keep);
    }

    static void CopyDir(string src, string dst)
    {
        Directory.CreateDirectory(dst);
        foreach (var f in Directory.GetFiles(src)) File.Copy(f, Path.Combine(dst, Path.GetFileName(f)));
        foreach (var d in Directory.GetDirectories(src)) CopyDir(d, Path.Combine(dst, Path.GetFileName(d)));
    }

    public void Dispose() { try { listener.Stop(); } catch { } }
}
