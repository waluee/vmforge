namespace VMForge.Desktop;

/// <summary>Свободное место на дисках — для индикаторов и проверок перед созданием машин.</summary>
public static class Storage
{
    public static long Free(string path)
    {
        try { return new DriveInfo(Path.GetPathRoot(Path.GetFullPath(path))!).AvailableFreeSpace; } catch { return -1; }
    }

    public static string Gb(long b) => (b / 1073741824.0).ToString(b >= 10L << 30 ? "0" : "0.0") + " ГБ";

    /// <summary>Сведения о диске, на котором лежит (или будет лежать) папка.</summary>
    public static object Info(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) throw new VmfException("Папка не указана");
        var full = Path.GetFullPath(Environment.ExpandEnvironmentVariables(path.Trim()));
        var root = Path.GetPathRoot(full);
        if (string.IsNullOrEmpty(root)) throw new VmfException("Неверный путь");
        DriveInfo d;
        try { d = new DriveInfo(root); if (!d.IsReady) throw new IOException(); }
        catch { throw new VmfException("Диск " + root + " недоступен"); }
        string label = "";
        try { label = d.VolumeLabel; } catch { }
        return new { path = full, root, label, free = d.AvailableFreeSpace, total = d.TotalSize, exists = Directory.Exists(full), fs = d.DriveFormat };
    }
}
