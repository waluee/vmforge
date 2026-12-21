using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VMForge.Desktop;

/// <summary>Передача файлов в ВМ: через общую папку (Inbox) или через QEMU Guest Agent.</summary>
public sealed class Uploader
{
    public sealed record Progress(string Stage, string Name, long Done, long Total, string Dest);

    readonly Settings S;
    readonly Engine engine;
    public Uploader(Settings s, Engine e) { S = s; engine = e; }

    public async Task<string> Upload(Running run, List<string> paths, Action<Progress> report)
    {
        var r = run.Rec;
        bool share = r.Share && engine.ShareRoot != null;
        string method = S.UploadMethod == "auto" ? (share ? "share" : "agent") : S.UploadMethod;
        if (method == "share" && !share) throw new VmfException("У этой машины нет общей папки — выберите в настройках передачу через агент");
        return method == "share" ? await ToShare(r, paths, report) : await ToAgent(run, paths, report);
    }

    static IEnumerable<(string src, string rel)> Walk(List<string> paths)
    {
        foreach (var p in paths)
        {
            if (File.Exists(p)) { yield return (p, Path.GetFileName(p)); continue; }
            if (!Directory.Exists(p)) continue;
            var baseDir = Path.GetDirectoryName(Path.GetFullPath(p).TrimEnd('\\'))!;
            yield return (p, Path.GetRelativePath(baseDir, p) + "\\");          // папка (в т.ч. пустая)
            foreach (var d in Directory.EnumerateDirectories(p, "*", SearchOption.AllDirectories)) yield return (d, Path.GetRelativePath(baseDir, d) + "\\");
            foreach (var f in Directory.EnumerateFiles(p, "*", SearchOption.AllDirectories)) yield return (f, Path.GetRelativePath(baseDir, f));
        }
    }

    async Task<string> ToShare(VmRecord r, List<string> paths, Action<Progress> report)
    {
        var inbox = Path.Combine(engine.ShareRoot, "Inbox");
        var items = Walk(paths).ToList();
        long total = items.Where(i => !i.rel.EndsWith('\\')).Sum(i => new FileInfo(i.src).Length), done = 0;
        foreach (var (src, rel) in items)
        {
            var dst = Path.Combine(inbox, rel);
            if (rel.EndsWith('\\')) { Directory.CreateDirectory(dst); continue; }
            Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
            await using (var i = File.OpenRead(src))
            await using (var o = File.Create(dst))
            {
                var buf = new byte[1 << 20]; int n;
                while ((n = await i.ReadAsync(buf)) > 0) { await o.WriteAsync(buf.AsMemory(0, n)); done += n; report(new Progress("copy", rel, done, total, null)); }
            }
        }
        return $"{r.ShareLetter}:\\Inbox";
    }

    /* ---------------- QEMU Guest Agent ---------------- */

    sealed class Qga : IDisposable
    {
        readonly TcpClient tcp = new();
        StreamReader rd; StreamWriter wr;

        public static async Task<Qga> Open(int port)
        {
            var q = new Qga();
            try
            {
                await q.tcp.ConnectAsync(IPAddress.Loopback, port);
                var s = q.tcp.GetStream();
                q.rd = new StreamReader(s, new UTF8Encoding(false));
                q.wr = new StreamWriter(s, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
                // guest-sync: отбросить хвосты прошлых сессий
                var id = Random.Shared.Next(1, int.MaxValue);
                var t = q.Call("guest-sync", new { id });
                if (await Task.WhenAny(t, Task.Delay(5000)) != t) throw new TimeoutException();
                while ((await t)?.GetValue<long>() != id) t = q.ReadReturn();
                return q;
            }
            catch (Exception e) when (e is not VmfException)
            {
                q.Dispose();
                throw new VmfException("Агент в ВМ не отвечает. Нужен QEMU Guest Agent (пункт «QEMU Guest Agent» в настройках образа) — или включите машине общую папку.");
            }
        }

        async Task<JsonNode> ReadReturn()
        {
            while (true)
            {
                var line = await rd.ReadLineAsync() ?? throw new VmfException("Агент закрыл соединение");
                line = line.Trim('\xff', ' ', '\r');
                if (line.Length == 0) continue;
                JsonNode n;
                try { n = JsonNode.Parse(line); } catch { continue; }
                if (n is not JsonObject o) continue;
                if (o["error"] is JsonNode e) throw new VmfException("Агент: " + (e["desc"]?.GetValue<string>() ?? "ошибка"));
                if (o.ContainsKey("return")) return o["return"];
            }
        }

        public async Task<JsonNode> Call(string cmd, object args = null)
        {
            var msg = new Dictionary<string, object> { ["execute"] = cmd };
            if (args != null) msg["arguments"] = args;
            await wr.WriteLineAsync(JsonSerializer.Serialize(msg));
            return await ReadReturn();
        }

        public void Dispose() => tcp.Dispose();
    }

    async Task<string> ToAgent(Running run, List<string> paths, Action<Progress> report)
    {
        using var q = await Qga.Open(run.Info.QgaPort);
        var dest = S.GuestFolder.TrimEnd('\\');
        var items = Walk(paths).ToList();
        long total = items.Where(i => !i.rel.EndsWith('\\')).Sum(i => new FileInfo(i.src).Length), done = 0;
        var dirs = items.Where(i => i.rel.EndsWith('\\')).Select(i => dest + "\\" + i.rel.TrimEnd('\\')).Prepend(dest).ToList();
        var ps = string.Join("; ", dirs.Select(d => "New-Item -ItemType Directory -Force -Path '" + d.Replace("'", "''") + "' | Out-Null"));
        var pid = await q.Call("guest-exec", new Dictionary<string, object>
        {
            ["path"] = "powershell.exe",
            ["arg"] = new[] { "-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(ps)) },
            ["capture-output"] = false,
        });
        var id = pid?["pid"]?.GetValue<long>() ?? 0;
        for (int k = 0; k < 200; k++)
        {
            var st = await q.Call("guest-exec-status", new { pid = id });
            if (st?["exited"]?.GetValue<bool>() == true) break;
            await Task.Delay(150);
        }
        foreach (var (src, rel) in items.Where(i => !i.rel.EndsWith('\\')))
        {
            var target = dest + "\\" + rel;
            var h = (await q.Call("guest-file-open", new Dictionary<string, object> { ["path"] = target, ["mode"] = "wb" }))!.GetValue<long>();
            try
            {
                await using var i = File.OpenRead(src);
                var buf = new byte[48 * 1024]; int n;
                while ((n = await i.ReadAsync(buf)) > 0)
                {
                    await q.Call("guest-file-write", new Dictionary<string, object> { ["handle"] = h, ["buf-b64"] = Convert.ToBase64String(buf, 0, n) });
                    done += n;
                    report(new Progress("copy", rel, done, total, null));
                }
            }
            finally { try { await q.Call("guest-file-close", new { handle = h }); } catch { } }
        }
        return dest;
    }
}
