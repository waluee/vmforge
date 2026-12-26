using System.Text;

namespace VMForge.Desktop;

/// <summary>Чтение отдельных файлов из ISO с длинными именами (Joliet) без монтирования.</summary>
public static class IsoFiles
{
    const int Sec = 2048;

    public static Dictionary<string, byte[]> Read(string iso, string dir, params string[] names)
    {
        using var fs = new FileStream(iso, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        byte[] Rd(long sector, long len)
        {
            if (len < 0 || len > 64 << 20) throw new VmfException("ISO повреждён");
            var b = new byte[len];
            fs.Seek(sector * Sec, SeekOrigin.Begin);
            fs.ReadExactly(b);
            return b;
        }
        byte[] root = null;
        for (int i = 16; i < 48; i++)
        {
            var d = Rd(i, Sec);
            if (Encoding.ASCII.GetString(d, 1, 5) != "CD001" || d[0] == 255) break;
            if (d[0] == 2 && d[88] == '%' && d[89] == '/') { root = d[156..190]; break; }
        }
        if (root == null) throw new VmfException("В ISO нет длинных имён файлов (Joliet)");

        Dictionary<string, (uint lba, uint len, bool dir)> List(uint lba, uint len)
        {
            var b = Rd(lba, len); var res = new Dictionary<string, (uint, uint, bool)>(StringComparer.OrdinalIgnoreCase);
            for (int p = 0; p < b.Length;)
            {
                int n = b[p];
                if (n == 0) { p = (p / Sec + 1) * Sec; continue; }      // запись не переходит через границу сектора
                if (n < 34 || p + n > b.Length) break;
                int k = b[p + 32];
                if (k > 1) res[Encoding.BigEndianUnicode.GetString(b, p + 33, k).Split(';')[0]] = (BitConverter.ToUInt32(b, p + 2), BitConverter.ToUInt32(b, p + 10), (b[p + 25] & 2) != 0);
                p += n;
            }
            return res;
        }

        var at = List(BitConverter.ToUInt32(root, 2), BitConverter.ToUInt32(root, 10));
        foreach (var part in dir.Split(new[] { (char)92, (char)47 }, StringSplitOptions.RemoveEmptyEntries))
        {
            if (!at.TryGetValue(part, out var e) || !e.dir) throw new VmfException($"В ISO нет папки {dir}");
            at = List(e.lba, e.len);
        }
        return names.ToDictionary(n => n, n => at.TryGetValue(n, out var e) && !e.dir ? Rd(e.lba, e.len) : throw new VmfException($"В ISO нет файла {dir}\\{n}"));
    }
}
