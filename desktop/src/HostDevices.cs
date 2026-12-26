using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace VMForge.Desktop
{
    /// <summary>Один узел дерева устройств Windows.</summary>
    public class Node { public string Id, Parent, Class = "", Name = "", Compat = "", Driver = "", Port, Service = ""; public string Disks; /* буквы дисков, «?» — узнать не удалось */ }

    /// <summary>USB-устройство целиком или отдельный COM-порт этого ПК.</summary>
    public class HostDevice
    {
        public string Id, Title, Driver, Serial, Com; public int Vid, Pid; public bool Usb;
        public string Block; // подключать нельзя
        public string Warn;  // подключать только после согласия
        public bool Net;     // может дать ВМ интернет мимо VPN
        public bool Manual;  // не подключать самим при следующем запуске
        public string Kind = "";
    }

    /// <summary>Находит USB-устройства и COM-порты и решает, что с ними можно делать.</summary>
    public class HostDevices
    {
        public Func<List<Node>> Read = Nodes; // в проверках заменяется
        /// <summary>Папки, которые нельзя потерять: диск с ними отдавать в ВМ нельзя.</summary>
        public List<string> Keep = new List<string> { Environment.SystemDirectory, AppDomain.CurrentDomain.BaseDirectory, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) };

        static readonly Regex UsbId = new Regex(@"^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})\\(.+)$", RegexOptions.IgnoreCase);
        static bool Is(Node n, params string[] c) => c.Any(x => string.Equals(n.Class, x, StringComparison.OrdinalIgnoreCase));

        public List<HostDevice> Scan()
        {
            var all = Read(); var by = all.GroupBy(n => n.Id, StringComparer.OrdinalIgnoreCase).ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase); var kids = all.Where(n => n.Parent != null).ToLookup(n => n.Parent, StringComparer.OrdinalIgnoreCase);
            var res = new List<HostDevice>();
            foreach (var n in all)
            {
                var m = UsbId.Match(n.Id); if (!m.Success || Hub(n) || Taken(n, m)) continue;
                var tree = new List<Node> { n }; for (int i = 0; i < tree.Count && i < 500; i++) tree.AddRange(kids[tree[i].Id].Where(k => !tree.Contains(k) && !(UsbId.IsMatch(k.Id)))); // устройства за концентратором сами по себе
                var ser = m.Groups[3].Value; var d = new HostDevice { Id = n.Id, Usb = true, Driver = n.Driver, Vid = Convert.ToInt32(m.Groups[1].Value, 16), Pid = Convert.ToInt32(m.Groups[2].Value, 16), Serial = ser.Contains("&") ? null : ser };
                var ports = tree.Where(x => x.Port != null).Select(x => x.Port).Distinct().OrderBy(Num).ToList(); d.Com = ports.Count == 0 ? null : string.Join(", ", ports);
                d.Title = Title(tree.FirstOrDefault(x => x.Port != null) ?? tree.Skip(1).FirstOrDefault(x => !Is(x, "USB", "HIDClass", "Volume", "") && x.Name != "") ?? n);
                Judge(d, tree); res.Add(d);
            }
            foreach (var n in all.Where(x => x.Port != null && Regex.IsMatch(x.Port, @"^COM\d{1,3}$")))
            {
                bool usb = false; var p = n; for (int i = 0; p != null && i < 20 && !usb; i++) { usb = UsbId.IsMatch(p.Id) && !Hub(p); p = p.Parent != null && by.TryGetValue(p.Parent, out var q) ? q : null; }
                if (usb && !n.Id.StartsWith("BTHENUM", StringComparison.OrdinalIgnoreCase)) continue; // подключается вместе со своим USB-устройством
                bool bt = n.Id.StartsWith("BTHENUM", StringComparison.OrdinalIgnoreCase), modem = Is(n, "Modem");
                res.Add(new HostDevice { Id = n.Id, Com = n.Port, Title = Title(n), Kind = modem ? "Модем" : bt ? "COM-порт Bluetooth" : "COM-порт", Net = modem || bt, Manual = modem || bt, Warn = modem || bt ? "Через этот порт ВМ может выйти в интернет мимо VPN, если за ним модем или телефон." : null });
            }
            return res.OrderBy(d => d.Block != null).ThenBy(d => d.Com == null).ThenBy(d => d.Com == null ? 0 : Num(d.Com)).ThenBy(d => d.Net || d.Manual).ThenBy(d => d.Title, StringComparer.CurrentCultureIgnoreCase).ToList();
        }

        static int Num(string com) { var m = Regex.Match(com, @"\d+"); return m.Success ? int.Parse(m.Value) : 0; }
        static string Title(Node n) => Regex.Replace(n.Name ?? "", @"\s*\(COM\d+\)\s*$", "") is var t && t != "" ? t : "USB-устройство";
        static bool Hub(Node n) => Regex.IsMatch(n.Compat, @"USB\\Class_09", RegexOptions.IgnoreCase) || Regex.IsMatch(n.Service ?? "", "^(usbhub|usbhub3)$", RegexOptions.IgnoreCase);
        static bool Taken(Node n, Match m) => m.Groups[1].Value.Equals("80EE", StringComparison.OrdinalIgnoreCase); // уже отдано виртуальной машине

        void Judge(HostDevice d, List<Node> tree)
        {
            bool C(string p) => tree.Any(n => Regex.IsMatch(n.Compat, p, RegexOptions.IgnoreCase));
            var disks = tree.Where(n => Is(n, "DiskDrive")).ToList();
            if (tree.Any(n => Is(n, "Net", "NetClient")) || C(@"USB\\Class_02&SubClass_(06|0A|0C|0D|0E)") || C(@"USB\\Class_EF&SubClass_04&Prot_01") || C(@"USB\\Class_E0&SubClass_01&Prot_03") || C(@"USB\\Class_02&SubClass_02&Prot_FF")) Web("Сетевой адаптер");
            else if (tree.Any(n => Is(n, "Modem"))) Web("Модем");
            else if (tree.Any(n => Is(n, "Bluetooth")) || C(@"USB\\Class_E0")) Web("Bluetooth");
            else if (tree.Any(n => Is(n, "WPD", "AndroidUsbDeviceClass")) && disks.Count == 0 || d.Vid == 0x05AC && tree.Any(n => (n.Service ?? "").StartsWith("usbaapl", StringComparison.OrdinalIgnoreCase))) Web("Телефон или плеер");
            else if (disks.Count > 0)
            {
                d.Kind = "Накопитель"; d.Manual = true; var letters = string.Join("", disks.Select(x => x.Disks ?? "")).ToUpperInvariant();
                if (letters.Contains("?")) d.Block = "Не удалось узнать, что лежит на этом диске";
                else if (Keep.Any(k => k.Length > 1 && k[1] == ':' && letters.Contains(char.ToUpperInvariant(k[0])))) d.Block = "На этом диске лежат ВМ, Windows или эта программа";
                else d.Warn = "Диск" + (letters == "" ? "" : " " + string.Join(", ", letters.Distinct().Select(c => c + ":"))) + " исчезнет с этого ПК. Сначала закройте файлы и программы, которые им пользуются, иначе данные могут повредиться.";
            }
            else if (tree.Any(n => Is(n, "Keyboard", "Mouse"))) { d.Kind = "Клавиатура или мышь"; d.Manual = true; d.Warn = "Это устройство перестанет работать на самом ПК. Если другой клавиатуры и мыши нет, управлять получится только виртуальной машиной."; }
            else if (tree.All(n => Is(n, "", "Unknown"))) { d.Kind = "Нет драйвера"; d.Manual = true; d.Net = true; d.Warn = "На этом ПК нет драйвера, поэтому программа не знает, что это. Если это Wi‑Fi‑адаптер или модем, ВМ сможет выйти в интернет мимо VPN."; }
            else d.Kind = d.Com != null ? "USB, последовательный порт" : tree.Any(n => Is(n, "Camera", "Image")) ? "Камера или сканер" : tree.Any(n => Is(n, "MEDIA", "AudioEndpoint")) ? "Звук" : tree.Any(n => Is(n, "Printer", "PrintQueue")) ? "Принтер" : "USB";
            void Web(string kind) { d.Kind = kind; d.Net = d.Manual = true; d.Warn = "ВМ сможет выйти в интернет мимо VPN через это устройство. Сайты увидят настоящий адрес, а шлюз этому не помешает."; }
        }

        // ---------- Чтение дерева устройств ----------

        static List<Node> Nodes()
        {
            var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase); var res = new List<Node>(); var todo = new Queue<uint>();
            foreach (var (filter, flags) in new[] { ("USB", 0x101u), ("{4d36e978-e325-11ce-bfc1-08002be10318}", 0x300u) }) // присутствующие: USB и COM-порты
                foreach (var id in List(filter, flags)) if (CM_Locate_DevNodeW(out uint n, id, 0) == 0) todo.Enqueue(n);
            while (todo.Count > 0 && res.Count < 4000)
            {
                uint n = todo.Dequeue(); var id = IdOf(n); if (id == null || !ids.Add(id)) continue;
                var x = new Node { Id = id, Class = Prop(n, 8), Name = Prop(n, 0xD) is var f && f != "" ? f : Prop(n, 1), Compat = Prop(n, 3), Driver = Prop(n, 0xA), Service = Prop(n, 5) };
                if (CM_Get_Parent(out uint up, n, 0) == 0) { x.Parent = IdOf(up); if (!id.StartsWith("USB\\", StringComparison.OrdinalIgnoreCase)) todo.Enqueue(up); } // у порта нужно знать, чей он
                if (x.Class.Equals("Ports", StringComparison.OrdinalIgnoreCase) || x.Class.Equals("Modem", StringComparison.OrdinalIgnoreCase))
                    try { using (var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Enum\" + id + @"\Device Parameters")) { var p = k?.GetValue("PortName") as string; if (p != null && p.StartsWith("COM", StringComparison.OrdinalIgnoreCase)) x.Port = p.ToUpperInvariant(); } } catch (Exception e) when (e is System.Security.SecurityException || e is IOException || e is UnauthorizedAccessException) { }
                if (x.Class.Equals("DiskDrive", StringComparison.OrdinalIgnoreCase)) x.Disks = Letters(id);
                res.Add(x);
                // Потомки нужны только у самих USB-устройств: у корневых узлов это половина компьютера
                if (id.StartsWith("USB\\VID_", StringComparison.OrdinalIgnoreCase) || x.Parent != null && ids.Contains(x.Parent) && InUsb(res, x)) for (var ok = CM_Get_Child(out uint c, n, 0); ok == 0; ok = CM_Get_Sibling(out c, c, 0)) todo.Enqueue(c);
            }
            return res;
        }
        static bool InUsb(List<Node> all, Node n) { for (int i = 0; n != null && i < 20; i++) { if (n.Id.StartsWith("USB\\VID_", StringComparison.OrdinalIgnoreCase)) return true; var p = n.Parent; n = p == null ? null : all.FirstOrDefault(x => x.Id.Equals(p, StringComparison.OrdinalIgnoreCase)); } return false; }

        /// <summary>Буквы дисков на накопителе: номер диска сравнивается у него и у каждого тома.</summary>
        static string Letters(string id)
        {
            var disk = new Guid("53f56307-b6bf-11d0-94f2-00a0c91efb8b"); var r = new StringBuilder(); int mine = -1;
            if (CM_Get_Device_Interface_List_SizeW(out uint n, ref disk, id, 0) != 0) return "?";
            var b = new char[n]; if (CM_Get_Device_Interface_ListW(ref disk, id, b, n, 0) != 0) return "?";
            foreach (var p in new string(b).Split('\0')) if (p != "" && (mine = DiskNumber(p)) >= 0) break;
            if (mine < 0) return "?";
            foreach (var d in DriveInfo.GetDrives()) if (d.DriveType is DriveType.Fixed or DriveType.Removable) { int x = DiskNumber(@"\\.\" + d.Name[..2]); if (x == mine) r.Append(d.Name[0]); else if (x < 0 && d.DriveType == DriveType.Fixed) return "?"; }
            return r.ToString();
        }
        static int DiskNumber(string path)
        {
            using var h = CreateFileW(path, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero); if (h.IsInvalid) return -1;
            var o = new byte[1024];
            if (DeviceIoControl(h, 0x2D1080, null, 0, o, 12, out _, IntPtr.Zero)) return BitConverter.ToInt32(o, 4);           // STORAGE_GET_DEVICE_NUMBER
            return DeviceIoControl(h, 0x560000, null, 0, o, o.Length, out _, IntPtr.Zero) && BitConverter.ToInt32(o, 0) == 1 ? BitConverter.ToInt32(o, 8) : -1;    // том на нескольких дисках: неизвестно
        }
        [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
        [DllImport("kernel32")] static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] i, int il, byte[] o, int ol, out int got, IntPtr ov);
        [DllImport(Cfg, CharSet = CharSet.Unicode)] static extern int CM_Get_Device_Interface_List_SizeW(out uint len, ref Guid g, string id, uint flags);
        [DllImport(Cfg, CharSet = CharSet.Unicode)] static extern int CM_Get_Device_Interface_ListW(ref Guid g, string id, [Out] char[] buf, uint len, uint flags);

        static IEnumerable<string> List(string filter, uint flags)
        {
            for (int i = 0; i < 3; i++) { if (CM_Get_Device_ID_List_SizeW(out uint n, filter, flags) != 0) yield break; var b = new char[n]; if (CM_Get_Device_ID_ListW(filter, b, n, flags) != 0) continue; foreach (var s in new string(b).Split('\0')) if (s != "") yield return s; yield break; }
        }
        static string IdOf(uint n) { var b = new StringBuilder(512); return CM_Get_Device_IDW(n, b, 512, 0) == 0 ? b.ToString() : null; }
        static string Prop(uint n, uint p) { uint len = 4096; var b = new byte[len]; return CM_Get_DevNode_Registry_PropertyW(n, p, out _, b, ref len, 0) != 0 ? "" : Encoding.Unicode.GetString(b, 0, (int)len).TrimEnd('\0').Replace('\0', ';'); }

        const string Cfg = "cfgmgr32.dll";
        [DllImport(Cfg, CharSet = CharSet.Unicode)] static extern int CM_Get_Device_ID_List_SizeW(out uint len, string filter, uint flags);
        [DllImport(Cfg, CharSet = CharSet.Unicode)] static extern int CM_Get_Device_ID_ListW(string filter, [Out] char[] buf, uint len, uint flags);
        [DllImport(Cfg, CharSet = CharSet.Unicode)] static extern int CM_Locate_DevNodeW(out uint n, string id, uint flags);
        [DllImport(Cfg, CharSet = CharSet.Unicode)] static extern int CM_Get_Device_IDW(uint n, StringBuilder b, int len, uint flags);
        [DllImport(Cfg)] static extern int CM_Get_Parent(out uint p, uint n, uint flags);
        [DllImport(Cfg)] static extern int CM_Get_Child(out uint c, uint n, uint flags);
        [DllImport(Cfg)] static extern int CM_Get_Sibling(out uint s, uint n, uint flags);
        [DllImport(Cfg, CharSet = CharSet.Unicode)] static extern int CM_Get_DevNode_Registry_PropertyW(uint n, uint prop, out uint type, [Out] byte[] buf, ref uint len, uint flags);
    }
}
