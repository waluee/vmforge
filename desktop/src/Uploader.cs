using System.IO.Compression;
using System.Text;
using System.Text.Json;

namespace VMForge.Desktop;

/// <summary>
/// Передача файлов в ВМ (перетаскивание в окно консоли).
///  agent — через QEMU Guest Agent и API Proxmox (кусками по 45 КБ; работает без сети в госте);
///  smb   — копированием в общую папку (\\сервер\vmforge\Inbox\имя-ВМ), которую гость видит через virtiofs.
/// </summary>
public sealed class Uploader
{
    const int Chunk = 45_000;   // после base64 ≤ 60 КиБ — лимит agent/file-write
    readonly Pve pve;
    readonly Settings S;

    public Uploader(Pve pve, Settings s) { this.pve = pve; S = s; }

    public sealed record Progress(string State, string Name, long Done, long Total, string Message);

    public async Task<string> Upload(string node, int vmid, string vmName, IReadOnlyList<string> paths, Action<Progress> report)
    {
        var items = paths.Where(p => File.Exists(p) || Directory.Exists(p)).ToList();
        if (items.Count == 0) throw new PveException("Нет файлов для передачи");

        string method = S.UploadMethod;
        if (method == "auto")
        {
            if (await AgentAlive(node, vmid)) method = "agent";
            else if (!string.IsNullOrWhiteSpace(S.SmbPath)) method = "smb";
            else throw new PveException("Гостевой агент не отвечает, а общая SMB-папка не указана. Включите «QEMU Guest Agent» в разделе «Золотой образ» VMForge или укажите SMB-папку в настройках.");
        }

        var temp = new List<string>();
        try
        {
            // Папки упаковываем в zip, в госте они распаковываются обратно.
            var jobs = new List<(string File, string Name, bool Expand)>();
            foreach (var p in items)
            {
                if (Directory.Exists(p) && method == "agent")
                {
                    var zip = Path.Combine(Path.GetTempPath(), "vmforge-" + Guid.NewGuid().ToString("N") + ".zip");
                    report(new Progress("progress", Path.GetFileName(p), 0, 0, "Упаковка папки…"));
                    await Task.Run(() => ZipFile.CreateFromDirectory(p, zip, CompressionLevel.Fastest, true));
                    temp.Add(zip);
                    jobs.Add((zip, Path.GetFileName(p.TrimEnd('\\', '/')), true));
                }
                else jobs.Add((p, Path.GetFileName(p.TrimEnd('\\', '/')), false));
            }

            if (method == "agent")
            {
                long total = jobs.Sum(j => new FileInfo(j.File).Length), done = 0;
                foreach (var j in jobs)
                    done = await ViaAgent(node, vmid, j.File, j.Name, j.Expand, done, total, report);
                return S.GuestFolder;
            }
            return await ViaSmb(vmName, items, report);
        }
        finally
        {
            foreach (var t in temp) try { File.Delete(t); } catch { /* пусто */ }
        }
    }

    async Task<bool> AgentAlive(string node, int vmid)
    {
        try { await pve.Post(Pve.Vm(node, vmid) + "/agent/ping"); return true; }
        catch { return false; }
    }

    async Task<long> ViaAgent(string node, int vmid, string file, string name, bool expand, long done, long total, Action<Progress> report)
    {
        var dir = @"C:\Windows\Temp\vmforge-up\" + Guid.NewGuid().ToString("N");
        await Exec(node, vmid, $"New-Item -ItemType Directory -Force -LiteralPath {Q(dir)} | Out-Null");

        var buf = new byte[Chunk];
        int part = 0;
        await using (var fs = File.OpenRead(file))
        {
            int n;
            while ((n = await ReadFull(fs, buf)) > 0)
            {
                await pve.Post(Pve.Vm(node, vmid) + "/agent/file-write", new
                {
                    file = $@"{dir}\{part++:D7}.part",
                    content = Convert.ToBase64String(buf, 0, n),
                    encode = 0,
                });
                done += n;
                report(new Progress("progress", name, done, total, null));
            }
        }

        var script = $@"
$ErrorActionPreference = 'Stop'
$src = {Q(dir)}; $dstDir = {Q(S.GuestFolder)}; $name = {Q(name)}; $expand = ${(expand ? "true" : "false")}
New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
if ($expand) {{ $target = Join-Path $src 'upload.zip' }} else {{
  $target = Join-Path $dstDir $name
  $base = [IO.Path]::GetFileNameWithoutExtension($name); $ext = [IO.Path]::GetExtension($name); $i = 2
  while (Test-Path -LiteralPath $target) {{ $target = Join-Path $dstDir ""$base ($i)$ext""; $i++ }}
}}
$out = [IO.File]::Create($target)
try {{
  Get-ChildItem -LiteralPath $src -Filter *.part | Sort-Object Name | ForEach-Object {{
    $b = [IO.File]::ReadAllBytes($_.FullName); $out.Write($b, 0, $b.Length)
  }}
}} finally {{ $out.Close() }}
if ($expand) {{ Expand-Archive -LiteralPath $target -DestinationPath $dstDir -Force }}
Remove-Item -LiteralPath $src -Recurse -Force
";
        report(new Progress("progress", name, done, total, "Сборка файла в ВМ…"));
        await Exec(node, vmid, script);
        return done;
    }

    static async Task<int> ReadFull(Stream s, byte[] buf)
    {
        int got = 0;
        while (got < buf.Length)
        {
            int n = await s.ReadAsync(buf.AsMemory(got));
            if (n == 0) break;
            got += n;
        }
        return got;
    }

    static string Q(string s) => "'" + (s ?? "").Replace("'", "''") + "'";

    /// <summary>Запускает PowerShell в госте через агент и ждёт завершения.</summary>
    async Task Exec(string node, int vmid, string script)
    {
        var enc = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
        var r = await pve.Post(Pve.Vm(node, vmid) + "/agent/exec", new
        {
            command = new[] { "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", enc },
        });
        var pid = Pve.Str(r, "pid");
        var until = DateTime.UtcNow.AddMinutes(10);
        while (DateTime.UtcNow < until)
        {
            await Task.Delay(400);
            var st = await pve.Get(Pve.Vm(node, vmid) + "/agent/exec-status?pid=" + pid);
            if (Pve.Str(st, "exited") is "1" or "True" or "true")
            {
                var code = Pve.Str(st, "exitcode");
                if (code != null && code != "0")
                    throw new PveException("Ошибка в госте: " + (Pve.Str(st, "err-data") ?? Pve.Str(st, "out-data") ?? "код " + code).Trim());
                return;
            }
        }
        throw new PveException("Команда в госте выполняется слишком долго");
    }

    async Task<string> ViaSmb(string vmName, List<string> items, Action<Progress> report)
    {
        var safe = string.Concat((vmName ?? "vm").Select(c => Path.GetInvalidFileNameChars().Contains(c) ? '_' : c));
        var dst = Path.Combine(S.SmbPath, "Inbox", safe);
        Directory.CreateDirectory(dst);

        var files = new List<(string Src, string Dst)>();
        foreach (var p in items)
        {
            if (Directory.Exists(p))
            {
                var root = Path.Combine(dst, Path.GetFileName(p.TrimEnd('\\', '/')));
                foreach (var f in Directory.EnumerateFiles(p, "*", SearchOption.AllDirectories))
                    files.Add((f, Path.Combine(root, Path.GetRelativePath(p, f))));
            }
            else files.Add((p, Path.Combine(dst, Path.GetFileName(p))));
        }

        long total = files.Sum(f => new FileInfo(f.Src).Length), done = 0;
        var buf = new byte[1 << 20];
        foreach (var (src, target) in files)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(target));
            await using var i = File.OpenRead(src);
            await using var o = File.Create(target);
            int n;
            while ((n = await i.ReadAsync(buf)) > 0)
            {
                await o.WriteAsync(buf.AsMemory(0, n));
                done += n;
                report(new Progress("progress", Path.GetFileName(src), done, total, null));
            }
        }
        return @"общая папка\Inbox\" + safe;
    }
}
