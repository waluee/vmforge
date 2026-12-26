using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace VMForge.Desktop;

/// <summary>Машина или шаблон (золотой образ) в библиотеке: &lt;библиотека&gt;\vms\&lt;id&gt;\vm.json.</summary>
public sealed class VmRecord
{
    public string Id { get; set; }
    public string Kind { get; set; } = "vm";             // vm | template
    public string Name { get; set; }
    public string Hostname { get; set; }
    public string Preset { get; set; }
    public string Ip { get; set; }
    public string Mac { get; set; }
    public string Outbound { get; set; }
    public string CpuModel { get; set; }
    public int Memory { get; set; }
    public int Vcpu { get; set; }
    public bool Clipboard { get; set; } = true;
    public bool Share { get; set; }
    public string ShareLetter { get; set; } = "S";
    public string[] Args { get; set; } = Array.Empty<string>();
    public string Template { get; set; }                  // id шаблона-основы (для ВМ)
    public string CloneKind { get; set; } = "linked";
    public bool Pending { get; set; }                     // подключать флешку VMFORGE (первый запуск)
    public bool WantSnapshot { get; set; }                // снимок clean после первичной настройки
    public string ProfileId { get; set; }
    public JsonNode Profile { get; set; }
    public DateTime Created { get; set; } = DateTime.Now;
    public DateTime LastStart { get; set; }

    // только для шаблонов
    public string State { get; set; } = "new";            // new | installing | ready
    public string Edition { get; set; }
    public string Iso { get; set; }
    public string Virtio { get; set; }
    public string Net { get; set; }                       // gw | nat | none
    public int DiskSize { get; set; }
    public string Video { get; set; }                     // auto | std | virtio | qxl; пусто — запись старой версии
    public bool VideoReady { get; set; }                  // драйвер экрана, курсор и служба разрешения уже стоят
    public string VideoError { get; set; }                // почему драйвер не встал: дальше работает стандартный адаптер
    public bool Sound { get; set; }
    public bool Mic { get; set; }
    /// <summary>Встроенных COM-портов при последнем запуске: сохранённый сеанс нельзя продолжать с другим их числом.</summary>
    public int SerialSlots { get; set; }
    public bool Saved { get; set; }                       // Windows сохранена на диск (гибернация)
    public bool GrowPending { get; set; }                 // диск увеличен, раздел C: ещё нет
    public bool Offline { get; set; }                     // интернет отключён кнопкой
    public string DiskDir { get; set; }                   // своя папка для диска; пусто — папка машины в библиотеке

    [JsonIgnore] public string DirPath { get; set; }
    [JsonIgnore] public string Disk => string.IsNullOrWhiteSpace(DiskDir) ? Path.Combine(DirPath, "disk.qcow2") : Path.Combine(DiskDir, Id + ".qcow2");
    [JsonIgnore] public string Vars => Path.Combine(DirPath, "uefi-vars.fd");
    [JsonIgnore] public string CfgDir => Path.Combine(DirPath, Kind == "template" ? "vmftools" : "vmforge");
    [JsonIgnore] public string RunFile => Path.Combine(DirPath, "run.json");
    [JsonIgnore] public string LogFile => Path.Combine(DirPath, "qemu.log");
    [JsonIgnore] public string PrevLogFile => Path.Combine(DirPath, "qemu.prev.log");
    [JsonIgnore] public string StallShot => Path.Combine(DirPath, "stall.png");

    static readonly JsonSerializerOptions Opt = new() { WriteIndented = true };

    public void Save()
    {
        Directory.CreateDirectory(DirPath);
        var f = Path.Combine(DirPath, "vm.json");
        File.WriteAllText(f + ".tmp", JsonSerializer.Serialize(this, Opt));
        File.Move(f + ".tmp", f, true);
    }

    public static VmRecord Load(string dir)
    {
        var r = JsonSerializer.Deserialize<VmRecord>(File.ReadAllText(Path.Combine(dir, "vm.json")), Opt);
        r.DirPath = dir;
        return r;
    }
}

/// <summary>Параметры запущенного процесса QEMU — чтобы переподключиться после перезапуска программы.</summary>
public sealed class RunInfo
{
    public int Pid { get; set; }
    public DateTime Started { get; set; }
    public int QmpPort { get; set; }
    public int QgaPort { get; set; }
    public int VncDisplay { get; set; }
    public int WsPort { get; set; }
    public int NetPort { get; set; }
    public string VncPassword { get; set; }
    public bool Template { get; set; }
    public List<SerialSlot> Serial { get; set; } = new();
}

/// <summary>Последовательный порт машины: программа подключается к нему через 127.0.0.1.</summary>
public sealed class SerialSlot { public int Port { get; set; } public bool Usb { get; set; } }
