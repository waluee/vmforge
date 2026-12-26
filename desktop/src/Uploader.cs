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

    async Task<string> ToAgent(Running run, List<string> paths, Action<Progress> report)
    {
        using var q = await Qga.Open(run);
        var dest = S.GuestFolder.TrimEnd('\\');
        var items = Walk(paths).ToList();
        long total = items.Where(i => !i.rel.EndsWith('\\')).Sum(i => new FileInfo(i.src).Length), done = 0;
        var dirs = items.Where(i => i.rel.EndsWith('\\')).Select(i => dest + "\\" + i.rel.TrimEnd('\\')).Prepend(dest).ToList();
        var ps = string.Join("; ", dirs.Select(d => "New-Item -ItemType Directory -Force -Path '" + d.Replace("'", "''") + "' | Out-Null"));
        await q.Shell(ps);
        foreach (var (src, rel) in items.Where(i => !i.rel.EndsWith('\\')))
        {
            var target = dest + "\\" + rel;
            await using var i = File.OpenRead(src);
            await q.Write(target, i, n => { done += n; report(new Progress("copy", rel, done, total, null)); });
        }
        return dest;
    }
}
