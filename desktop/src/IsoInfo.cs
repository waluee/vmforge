using System.Text;
using System.Text.RegularExpressions;

namespace VMForge.Desktop;

/// <summary>
/// Сведения об ISO Windows без монтирования: читает файловую систему UDF, находит
/// sources\install.wim (или install.esd) и берёт из его XML-описания редакции и язык.
/// </summary>
public static class IsoInfo
{
    const int Sec = 2048;

    public sealed record Edition(int Index, string Name, string DisplayName);
    public sealed record Result(List<Edition> Editions, string Language, long Size);

    public static Result Read(string path)
    {
        if (!File.Exists(path)) throw new VmfException("Файл не найден: " + path);
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        byte[] Rd(long off, int n)
        {
            var b = new byte[n];
            fs.Seek(off, SeekOrigin.Begin);
            int got = 0;
            while (got < n) { int k = fs.Read(b, got, n - got); if (k <= 0) break; got += k; }
            return b;
        }
        static ushort U16(byte[] b, int o) => BitConverter.ToUInt16(b, o);
        static uint U32(byte[] b, int o) => BitConverter.ToUInt32(b, o);

        // якорь UDF (сектор 256) → основная последовательность дескрипторов тома
        var avdp = Rd(256L * Sec, Sec);
        if (U16(avdp, 0) != 2) throw new VmfException("Это не ISO Windows (нет файловой системы UDF)");
        uint vdsLen = U32(avdp, 16), vdsLoc = U32(avdp, 20);
        var vds = Rd((long)vdsLoc * Sec, (int)Math.Min(vdsLen, 64 * Sec));
        long partStart = -1; byte[] lvd = null;
        for (int i = 0; i + Sec <= vds.Length; i += Sec)
        {
            var tag = U16(vds, i);
            if (tag == 5) partStart = U32(vds, i + 188);
            if (tag == 6) lvd = vds[i..(i + Sec)];
            if (tag == 8) break;
        }
        if (partStart < 0 || lvd == null) throw new VmfException("Не удалось прочитать UDF");
        long Lb(uint lb) => (partStart + lb) * Sec;

        var fsd = Rd(Lb(U32(lvd, 252)), Sec);
        uint rootLb = U32(fsd, 404);

        (long size, List<(uint pos, uint len)> exts, byte[] inline) Entry(uint lb)
        {
            var fe = Rd(Lb(lb), Sec);
            var tag = U16(fe, 0);
            long size = BitConverter.ToInt64(fe, 56);
            int lea, lad, bas;
            if (tag == 261) { lea = (int)U32(fe, 168); lad = (int)U32(fe, 172); bas = 176; }
            else if (tag == 266) { lea = (int)U32(fe, 208); lad = (int)U32(fe, 212); bas = 216; }
            else throw new VmfException("Неожиданная структура UDF");
            var ads = fe[(bas + lea)..(bas + lea + lad)];
            int kind = U16(fe, 34) & 7;
            if (kind == 3) return (size, null, ads);
            int step = kind == 0 ? 8 : 16;
            var list = new List<(uint, uint)>();
            for (int j = 0; j + step <= ads.Length; j += step) list.Add((U32(ads, j + 4), U32(ads, j) & 0x3FFFFFFF));
            return (size, list, null);
        }

        byte[] ReadAll(uint lb)
        {
            var (size, exts, inline) = Entry(lb);
            if (inline != null) return inline;
            using var ms = new MemoryStream();
            foreach (var (pos, len) in exts) { ms.Write(Rd(Lb(pos), (int)len)); if (ms.Length >= size) break; }
            return ms.ToArray()[..(int)Math.Min(size, ms.Length)];
        }

        Dictionary<string, uint> List(uint lb)
        {
            var d = ReadAll(lb); var res = new Dictionary<string, uint>(StringComparer.OrdinalIgnoreCase);
            int i = 0;
            while (i + 38 <= d.Length && U16(d, i) == 257)
            {
                int lfi = d[i + 19]; uint icb = U32(d, i + 24); int liu = U16(d, i + 36);
                if (lfi > 0)
                {
                    var nb = d[(i + 38 + liu)..(i + 38 + liu + lfi)];
                    var name = nb[0] == 8 ? Encoding.Latin1.GetString(nb, 1, nb.Length - 1) : Encoding.BigEndianUnicode.GetString(nb, 1, nb.Length - 1);
                    res[name] = icb;
                }
                i += (38 + liu + lfi + 3) & ~3;
            }
            return res;
        }

        var root = List(rootLb);
        if (!root.TryGetValue("sources", out var srcLb)) throw new VmfException("В ISO нет папки sources — это не установочный образ Windows");
        var src = List(srcLb);
        if (!src.TryGetValue("install.wim", out var wimLb) && !src.TryGetValue("install.esd", out wimLb))
            throw new VmfException("В ISO нет sources\\install.wim — это не установочный образ Windows");
        var (_, wexts, _) = Entry(wimLb);

        byte[] WRead(long off, int n)
        {
            using var ms = new MemoryStream(); long b = 0;
            foreach (var (pos, len) in wexts)
            {
                if (off < b + len && n > 0)
                {
                    long s = off - b; int take = (int)Math.Min(len - s, n);
                    ms.Write(Rd(Lb(pos) + s, take)); off += take; n -= take;
                }
                b += len;
            }
            return ms.ToArray();
        }

        var hdr = WRead(0, 208);
        if (Encoding.ASCII.GetString(hdr, 0, 5) != "MSWIM") throw new VmfException("install.wim повреждён или зашифрован");
        long xsz = BitConverter.ToInt64(hdr, 0x48) & 0x00FFFFFFFFFFFFFF, xoff = BitConverter.ToInt64(hdr, 0x50);
        if (xsz <= 0 || xsz > 16 << 20) throw new VmfException("Не удалось прочитать описание install.wim");
        var xml = Encoding.Unicode.GetString(WRead(xoff, (int)xsz));

        var eds = new List<Edition>();
        foreach (Match m in Regex.Matches(xml, "<IMAGE INDEX=\"(\\d+)\">(.*?)</IMAGE>", RegexOptions.Singleline))
        {
            var body = m.Groups[2].Value;
            string Tag(string t) { var x = Regex.Match(body, $"<{t}>(.*?)</{t}>", RegexOptions.Singleline); return x.Success ? System.Net.WebUtility.HtmlDecode(x.Groups[1].Value) : null; }
            eds.Add(new Edition(int.Parse(m.Groups[1].Value), Tag("NAME") ?? "", Tag("DISPLAYNAME") ?? Tag("NAME") ?? ""));
        }
        var lang = Regex.Match(xml, "<DEFAULT>(.*?)</DEFAULT>").Groups[1].Value;
        return new Result(eds, string.IsNullOrEmpty(lang) ? null : lang, fs.Length);
    }
}
