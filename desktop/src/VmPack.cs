using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VMForge.Desktop;

/// <summary>
/// Полный перенос машины в один файл .vmfpack: запись, UEFI-переменные, файлы первого запуска,
/// диск со снимками и (для связанного клона) золотой образ, на котором он основан, плюс профиль
/// и VPN-выход из редактора. По желанию — шифрование AES-256-GCM ключом, из которого
/// PBKDF2-SHA256 выводит ключ шифрования.
///
/// Формат: "VMFPACK1", флаг (1 — зашифрован), [соль 16 Б, итерации int32], затем блоки
/// [длина int32][данные] (зашифрованный блок: nonce 12 Б + шифртекст + тег 16 Б; в связанные
/// данные входят номер блока и признак последнего блока — нельзя обрезать или переставить).
/// Внутри — записи [длина имени int32][имя][размер int64][байты]; первая запись — manifest.json.
/// </summary>
public static class VmPack
{
    static readonly byte[] Magic = Encoding.ASCII.GetBytes("VMFPACK1");
    const int ChunkSize = 4 << 20;
    const int Iterations = 600_000;

    /* ======================================================== поток блоков */

    sealed class ChunkWriter : Stream
    {
        readonly Stream dst; readonly AesGcm gcm; readonly byte[] buf = new byte[ChunkSize];
        int fill; long index;
        public ChunkWriter(Stream dst, byte[] key) { this.dst = dst; if (key != null) gcm = new AesGcm(key, 16); }
        public override void Write(byte[] b, int o, int n)
        {
            while (n > 0)
            {
                int k = Math.Min(n, ChunkSize - fill);
                Buffer.BlockCopy(b, o, buf, fill, k); fill += k; o += k; n -= k;
                if (fill == ChunkSize) Emit(false);
            }
        }
        void Emit(bool last)
        {
            byte[] outb;
            if (gcm == null) outb = buf[..fill];
            else
            {
                var nonce = RandomNumberGenerator.GetBytes(12);
                var ct = new byte[fill]; var tag = new byte[16];
                gcm.Encrypt(nonce, buf.AsSpan(0, fill), ct, tag, Aad(index, last));
                outb = new byte[12 + fill + 16];
                nonce.CopyTo(outb, 0); ct.CopyTo(outb, 12); tag.CopyTo(outb, 12 + fill);
            }
            dst.Write(BitConverter.GetBytes(outb.Length | (last ? int.MinValue : 0)));
            dst.Write(outb);
            index++; fill = 0;
        }
        public void Finish() { Emit(true); dst.Flush(); }
        protected override void Dispose(bool d) { gcm?.Dispose(); base.Dispose(d); }
        public override bool CanRead => false; public override bool CanSeek => false; public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException(); public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { } public override int Read(byte[] b, int o, int c) => throw new NotSupportedException();
        public override long Seek(long o, SeekOrigin s) => throw new NotSupportedException(); public override void SetLength(long v) => throw new NotSupportedException();
    }

    sealed class ChunkReader : Stream
    {
        readonly Stream src; readonly AesGcm gcm; byte[] cur = Array.Empty<byte>();
        int pos; long index; bool done;
        public ChunkReader(Stream src, byte[] key) { this.src = src; if (key != null) gcm = new AesGcm(key, 16); }
        bool Next()
        {
            if (done) return false;
            var lb = new byte[4];
            if (src.ReadAtLeast(lb, 4, false) < 4) throw new VmfException("Файл обрезан или повреждён");
            int raw = BitConverter.ToInt32(lb); bool last = raw < 0; int len = raw & int.MaxValue;
            if (len > ChunkSize + 64) throw new VmfException("Файл повреждён");
            var data = new byte[len];
            if (src.ReadAtLeast(data, len, false) < len) throw new VmfException("Файл обрезан или повреждён");
            if (gcm == null) cur = data;
            else
            {
                if (len < 28) throw new VmfException("Файл повреждён");
                cur = new byte[len - 28];
                try { gcm.Decrypt(data.AsSpan(0, 12), data.AsSpan(12, len - 28), data.AsSpan(len - 16), cur, Aad(index, last)); }
                catch (CryptographicException) { throw new VmfException(index == 0 ? "Неверный ключ" : "Файл повреждён или изменён"); }
            }
            pos = 0; index++; done = last;
            return true;
        }
        public override int Read(byte[] b, int o, int n)
        {
            while (pos >= cur.Length) if (!Next()) return 0;
            int k = Math.Min(n, cur.Length - pos);
            Buffer.BlockCopy(cur, pos, b, o, k); pos += k;
            return k;
        }
        protected override void Dispose(bool d) { gcm?.Dispose(); base.Dispose(d); }
        public override bool CanRead => true; public override bool CanSeek => false; public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException(); public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { } public override void Write(byte[] b, int o, int c) => throw new NotSupportedException();
        public override long Seek(long o, SeekOrigin s) => throw new NotSupportedException(); public override void SetLength(long v) => throw new NotSupportedException();
    }

    static byte[] Aad(long index, bool last)
    {
        var a = new byte[9]; BitConverter.GetBytes(index).CopyTo(a, 0); a[8] = (byte)(last ? 1 : 0); return a;
    }

    static byte[] DeriveKey(string password, byte[] salt, int iter) =>
        Rfc2898DeriveBytes.Pbkdf2(Encoding.UTF8.GetBytes(password), salt, iter, HashAlgorithmName.SHA256, 32);

    /// <summary>Случайный ключ для показа пользователю: 6 групп по 5 символов (≈150 бит).</summary>
    public static string NewKey()
    {
        const string abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        var b = RandomNumberGenerator.GetBytes(30);
        var sb = new StringBuilder();
        for (int i = 0; i < 30; i++) { if (i > 0 && i % 5 == 0) sb.Append('-'); sb.Append(abc[b[i] % abc.Length]); }
        return sb.ToString();
    }

    /* ======================================================== записи */

    static void WriteEntry(Stream s, string name, Stream data, long size, Action<long> onBytes)
    {
        var nb = Encoding.UTF8.GetBytes(name);
        s.Write(BitConverter.GetBytes(nb.Length)); s.Write(nb); s.Write(BitConverter.GetBytes(size));
        var buf = new byte[1 << 20]; long left = size;
        while (left > 0)
        {
            int k = data.Read(buf, 0, (int)Math.Min(buf.Length, left));
            if (k <= 0) throw new IOException("Файл изменился во время экспорта: " + name);
            s.Write(buf, 0, k); left -= k; onBytes?.Invoke(k);
        }
    }

    static void WriteBytes(Stream s, string name, byte[] data) { using var ms = new MemoryStream(data); WriteEntry(s, name, ms, data.Length, null); }

    static (string name, long size)? ReadEntryHeader(Stream s)
    {
        var lb = new byte[4];
        int got = s.ReadAtLeast(lb, 4, false);
        if (got == 0) return null;
        if (got < 4) throw new VmfException("Файл повреждён");
        int n = BitConverter.ToInt32(lb);
        if (n <= 0 || n > 4096) throw new VmfException("Файл повреждён");
        var nb = new byte[n]; s.ReadExactly(nb);
        var sb = new byte[8]; s.ReadExactly(sb);
        return (Encoding.UTF8.GetString(nb), BitConverter.ToInt64(sb));
    }

    static void CopyN(Stream s, Stream dst, long n, Action<long> onBytes)
    {
        var buf = new byte[1 << 20];
        while (n > 0)
        {
            int k = s.Read(buf, 0, (int)Math.Min(buf.Length, n));
            if (k <= 0) throw new VmfException("Файл обрезан");
            dst?.Write(buf, 0, k); n -= k; onBytes?.Invoke(k);
        }
    }

    static byte[] ReadN(Stream s, long n) { using var ms = new MemoryStream(); CopyN(s, ms, n, null); return ms.ToArray(); }

    /* ======================================================== экспорт */

    public static async Task Export(Engine engine, Settings S, string id, string file, string key, JsonNode workspace, Action<long, long> progress)
    {
        var r = engine.Get(id);
        if (engine.IsRunning(id)) throw new VmfException("Сначала выключите машину — экспорт делается с выключенной.");
        if (r.Kind == "template" && r.State != "ready") throw new VmfException("Образ ещё не готов — экспортировать нечего.");
        VmRecord baseRec = null;
        if (r.Kind == "vm" && r.CloneKind == "linked")
        {
            baseRec = engine.Get(r.Template);
            if (engine.IsRunning(baseRec.Id)) throw new VmfException("Сейчас запущен образ, на котором основана машина");
        }
        var parts = new List<VmRecord> { r }; if (baseRec != null) parts.Insert(0, baseRec);
        long total = parts.Sum(p => new FileInfo(p.Disk).Length + (File.Exists(p.Vars) ? new FileInfo(p.Vars).Length : 0));

        var dir = Path.GetDirectoryName(Path.GetFullPath(file))!;
        var free = Storage.Free(dir);
        if (free >= 0 && free < total + (256L << 20)) throw new VmfException($"В папке назначения свободно {Storage.Gb(free)}, а нужно около {Storage.Gb(total)}.");

        var tmp = file + ".part";
        await Task.Run(() =>
        {
            try
            {
                using var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20);
                fs.Write(Magic);
                byte[] k = null;
                if (!string.IsNullOrEmpty(key))
                {
                    var salt = RandomNumberGenerator.GetBytes(16);
                    fs.WriteByte(1); fs.Write(salt); fs.Write(BitConverter.GetBytes(Iterations));
                    k = DeriveKey(key, salt, Iterations);
                }
                else fs.WriteByte(0);

                using var cw = new ChunkWriter(fs, k);
                var manifest = new JsonObject
                {
                    ["kind"] = "vmforge-vm", ["version"] = 1, ["exported"] = DateTime.Now.ToString("s"), ["app"] = Application.ProductVersion.Split('+')[0],
                    ["name"] = r.Name, ["vmKind"] = r.Kind, ["id"] = r.Id, ["base"] = baseRec?.Id, ["baseName"] = baseRec?.Name,
                    ["bytes"] = total, ["workspace"] = workspace?.DeepClone(),
                };
                WriteBytes(cw, "manifest.json", Encoding.UTF8.GetBytes(manifest.ToJsonString()));
                long done = 0;
                foreach (var p in parts)
                {
                    var tag = p == baseRec ? "base/" : "vm/";
                    WriteBytes(cw, tag + "vm.json", File.ReadAllBytes(Path.Combine(p.DirPath, "vm.json")));
                    if (File.Exists(p.Vars)) using (var vs = File.OpenRead(p.Vars)) WriteEntry(cw, tag + "uefi-vars.fd", vs, vs.Length, n => { done += n; progress(done, total); });
                    if (Directory.Exists(p.CfgDir))
                        foreach (var f in Directory.GetFiles(p.CfgDir, "*", SearchOption.AllDirectories))
                            WriteBytes(cw, tag + "cfg/" + Path.GetRelativePath(p.CfgDir, f).Replace('\\', '/'), File.ReadAllBytes(f));
                    using (var ds = new FileStream(p.Disk, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20))
                        WriteEntry(cw, tag + "disk.qcow2", ds, ds.Length, n => { done += n; progress(done, total); });
                }
                cw.Finish();
            }
            catch { try { File.Delete(tmp); } catch { } throw; }
        });
        File.Move(tmp, file, true);
    }

    /* ======================================================== импорт */

    static (FileStream fs, Stream body) Open(string file, string key)
    {
        var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20);
        try
        {
            var m = new byte[8];
            if (fs.ReadAtLeast(m, 8, false) < 8 || !m.AsSpan().SequenceEqual(Magic)) throw new VmfException("Это не файл экспорта машины VMForge (.vmfpack)");
            int flag = fs.ReadByte();
            byte[] k = null;
            if (flag == 1)
            {
                var salt = new byte[16]; fs.ReadExactly(salt);
                var ib = new byte[4]; fs.ReadExactly(ib);
                int iter = BitConverter.ToInt32(ib);
                if (string.IsNullOrEmpty(key)) throw new VmfException("NEED_KEY");
                if (iter < 10_000 || iter > 10_000_000) throw new VmfException("Файл повреждён");
                k = DeriveKey(key.Trim(), salt, iter);
            }
            else if (flag != 0) throw new VmfException("Неизвестная версия файла");
            return (fs, new ChunkReader(fs, k));
        }
        catch { fs.Dispose(); throw; }
    }

    public static JsonNode Info(string file, string key)
    {
        var (fs, body) = Open(file, key);
        using (fs) using (body)
        {
            var e = ReadEntryHeader(body) ?? throw new VmfException("Файл пуст");
            if (e.name != "manifest.json" || e.size > 64 << 20) throw new VmfException("Файл повреждён");
            var m = JsonNode.Parse(ReadN(body, e.size))!;
            m["encrypted"] = !string.IsNullOrEmpty(key);
            m["fileBytes"] = fs.Length;
            return m;
        }
    }

    public static async Task<VmRecord> Import(Engine engine, Settings S, string file, string key, string diskDir, Action<long, long> progress, Action<string> emitLibrary)
    {
        var info = Info(file, key);
        long total = info["bytes"]?.GetValue<long>() ?? 1;
        string baseId = info["base"]?.GetValue<string>();
        var existing = engine.All();
        bool reuseBase = baseId != null && existing.Any(x => x.Id == baseId && x.Kind == "template" && x.State == "ready");

        if (!string.IsNullOrWhiteSpace(diskDir)) diskDir = Path.GetFullPath(Environment.ExpandEnvironmentVariables(diskDir.Trim()));
        else diskDir = null;
        var target = diskDir ?? engine.VmsDir;
        Directory.CreateDirectory(target);
        var free = Storage.Free(target);
        if (free >= 0 && free < total + (1L << 30)) throw new VmfException($"На диске {Path.GetPathRoot(target)} свободно {Storage.Gb(free)}, а нужно около {Storage.Gb(total)}.");

        var created = new List<VmRecord>();
        VmRecord main = null, baseRec = null;
        await Task.Run(() =>
        {
            var (fs, body) = Open(file, key);
            using (fs) using (body)
            {
                long done = 0;
                VmRecord cur = null; bool skip = false;
                while (ReadEntryHeader(body) is { } e)
                {
                    if (e.name == "manifest.json") { CopyN(body, null, e.size, null); continue; }
                    var slash = e.name.IndexOf('/');
                    if (slash < 0) { CopyN(body, null, e.size, null); continue; }
                    var tag = e.name[..slash]; var rest = e.name[(slash + 1)..];
                    if (rest == "vm.json")
                    {
                        var rec = JsonSerializer.Deserialize<VmRecord>(ReadN(body, e.size))!;
                        skip = tag == "base" && reuseBase;
                        if (skip) { cur = null; baseRec = existing.First(x => x.Id == baseId); continue; }
                        var oldId = rec.Id;
                        rec.Id = existing.Any(x => x.Id == rec.Id) || created.Any(x => x.Id == rec.Id) ? NewId(rec.Id) : rec.Id;
                        rec.DirPath = Path.Combine(engine.VmsDir, rec.Id);
                        rec.DiskDir = diskDir;
                        if (Directory.Exists(rec.DirPath)) throw new VmfException("Папка уже существует: " + rec.DirPath);
                        Directory.CreateDirectory(rec.DirPath);
                        cur = rec; created.Add(rec);
                        if (tag == "base") baseRec = rec; else main = rec;
                        continue;
                    }
                    if (skip || cur == null) { CopyN(body, null, e.size, n => { done += n; progress(done, total); }); continue; }
                    string dest = rest switch
                    {
                        "uefi-vars.fd" => cur.Vars,
                        "disk.qcow2" => cur.Disk,
                        _ when rest.StartsWith("cfg/") => SafeJoin(cur.CfgDir, rest[4..]),
                        _ => null,
                    };
                    if (dest == null) { CopyN(body, null, e.size, null); continue; }
                    Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
                    using var outf = new FileStream(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1 << 20);
                    CopyN(body, outf, e.size, rest is "disk.qcow2" or "uefi-vars.fd" ? n => { done += n; progress(done, total); } : null);
                }
            }
        }).ContinueWith(t =>
        {
            if (t.IsFaulted)
            {
                foreach (var c in created) { try { if (File.Exists(c.Disk)) File.Delete(c.Disk); Directory.Delete(c.DirPath, true); } catch { } }
                throw t.Exception!.InnerException!;
            }
        });

        if (main == null) throw new VmfException("В файле нет машины");
        if (baseRec != null && created.Contains(baseRec)) baseRec.Save();
        if (baseRec != null)
        {
            main.Template = baseRec.Id;
            // путь к основе на старом ПК другой — переписываем ссылку в заголовке qcow2 (данные не меняются)
            await Qemu.RunImg(S, "rebase", "-u", "-f", "qcow2", "-b", baseRec.Disk, "-F", "qcow2", main.Disk);
        }
        main.Name = existing.Any(x => x.Name == main.Name) ? main.Name + " (импорт)" : main.Name;
        main.Save();
        emitLibrary("library");
        return main;
    }

    static string SafeJoin(string dir, string rel)
    {
        var p = Path.GetFullPath(Path.Combine(dir, rel.Replace('/', '\\')));
        if (!p.StartsWith(Path.GetFullPath(dir).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) throw new VmfException("Недопустимое имя файла в архиве");
        return p;
    }

    static string NewId(string old)
    {
        var baseName = old.Length > 7 && old[^7] == '-' ? old[..^7] : old;
        return baseName + "-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(3)).ToLowerInvariant();
    }
}
