using System.Text.Json.Nodes;

namespace VMForge.Desktop;

/// <summary>
/// Чёткий экран внутри Windows: драйвер VirtIO GPU, аппаратный курсор и служба, которая меняет разрешение под окно.
/// Всё ставится через гостевой агент один раз, файлы берутся из virtio-win.iso.
/// </summary>
public static class GuestDisplay
{
    static readonly string[] Files = { "viogpudo.inf", "viogpudo.cat", "viogpudo.sys", "vgpusrv.exe", "viogpuap.exe", "viogpures.exe" };
    const string Dir = @"C:\ProgramData\DisplayConfig";

    // HWCursor в драйвере по умолчанию выключен: курсор рисуется в картинке и отстаёт от мыши
    const string Check = """
        $ErrorActionPreference = 'SilentlyContinue'
        $dev = Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like 'PCI\VEN_1AF4&DEV_1050*' } | Select-Object -First 1
        $svc = if ($dev) { (Get-PnpDeviceProperty -InstanceId $dev.InstanceId -KeyName DEVPKEY_Device_Service).Data }
        $drv = if ($dev) { (Get-PnpDeviceProperty -InstanceId $dev.InstanceId -KeyName DEVPKEY_Device_Driver).Data }
        $key = if ($drv) { "HKLM:\SYSTEM\CurrentControlSet\Control\Class\$drv" }
        $cur = if ($key) { (Get-ItemProperty $key).HWCursor }
        $srv = Get-CimInstance Win32_Service | Where-Object { $_.PathName -like '*vgpusrv*' } | Select-Object -First 1
        function Out-State { @{ dev = [string]$dev.InstanceId; driver = [string]$svc; cursor = [int]$cur; service = [string]$srv.Name; running = [string]$srv.State; build = [Environment]::OSVersion.Version.Build; user = [bool](Get-Process explorer) } | ConvertTo-Json -Compress }
        """;

    const string Setup = """
        $dir = 'C:\ProgramData\DisplayConfig'; $log = @()
        if ($svc -ne 'VioGpuDod') {
          $log += pnputil.exe /add-driver "$dir\viogpudo.inf" /install
          for ($i = 0; $i -lt 40 -and $svc -ne 'VioGpuDod'; $i++) { Start-Sleep -Milliseconds 500; $svc = (Get-PnpDeviceProperty -InstanceId $dev.InstanceId -KeyName DEVPKEY_Device_Service).Data }
          $drv = (Get-PnpDeviceProperty -InstanceId $dev.InstanceId -KeyName DEVPKEY_Device_Driver).Data
          $key = "HKLM:\SYSTEM\CurrentControlSet\Control\Class\$drv"
        }
        if ($svc -eq 'VioGpuDod' -and (Get-ItemProperty $key).HWCursor -ne 1) {
          New-ItemProperty $key -Name HWCursor -Value 1 -PropertyType DWord -Force | Out-Null
          $log += pnputil.exe /restart-device $dev.InstanceId
          Start-Sleep 2
        }
        if (-not $srv) { Push-Location $dir; $log += & "$dir\vgpusrv.exe" -i; Pop-Location }
        $srv = Get-CimInstance Win32_Service | Where-Object { $_.PathName -like '*vgpusrv*' } | Select-Object -First 1
        if ($srv) { Set-Service $srv.Name -StartupType Automatic; Start-Service $srv.Name }
        if (Get-ScheduledTask DisplayAdapterConfig) { Start-ScheduledTask DisplayAdapterConfig }
        # масштаб текста как на основном ПК: без него на плотном экране всё получится мелким
        if ($dpi -gt 96 -and -not (Test-Path "$dir\dpi.txt")) {
          Get-ChildItem Registry::HKEY_USERS | Where-Object { $_.PSChildName -match '^S-1-5-21-[\d-]+$' } | ForEach-Object {
            $d = "Registry::$($_.Name)\Control Panel\Desktop"
            New-ItemProperty $d -Name LogPixels -Value $dpi -PropertyType DWord -Force | Out-Null
            New-ItemProperty $d -Name Win8DpiScaling -Value 1 -PropertyType DWord -Force | Out-Null
          }
          Set-Content "$dir\dpi.txt" $dpi
        }
        $cur = (Get-ItemProperty $key).HWCursor
        $srv = Get-CimInstance Win32_Service | Where-Object { $_.PathName -like '*vgpusrv*' } | Select-Object -First 1
        Set-Content "$dir\setup.log" $log
        """;

    public sealed record State(bool Device, bool Driver, bool Cursor, bool Service, bool User, int Build, string Raw)
    {
        public bool Ok => Driver && Cursor && Service;
    }

    static State Parse(string text)
    {
        JsonNode j;
        try { j = JsonNode.Parse(text.Split('\n').Last(l => l.TrimStart().StartsWith('{'))); } catch { throw new VmfException("Состояние видеодрайвера не прочитано: " + text); }
        string S(string k) => j[k]?.ToString() ?? "";
        return new(S("dev") != "", S("driver") == "VioGpuDod", S("cursor") == "1", S("service") != "" && S("running") == "Running", S("user") == "true", int.TryParse(S("build"), out var b) ? b : 0, j.ToJsonString());
    }

    public static Task Restart(Qga q) => q.Shell("$s = Get-CimInstance Win32_Service | Where-Object { $_.PathName -like '*vgpusrv*' } | Select-Object -First 1; if ($s) { Stop-Service $s.Name -Force; Stop-Process -Name viogpuap -Force -ErrorAction SilentlyContinue; Start-Service $s.Name }", 30000);

    public static async Task<State> Look(Qga q) => Parse((await q.Shell(Check + "\nOut-State")).text);

    public static async Task<State> Install(Qga q, string iso, int build, int dpi)
    {
        var files = IsoFiles.Read(iso, $@"viogpudo\{(build >= 22000 ? "w11" : "w10")}\amd64", Files);
        await q.Shell($"New-Item -ItemType Directory -Force '{Dir}' | Out-Null; Stop-Process -Name vgpusrv, viogpuap -Force -ErrorAction SilentlyContinue");
        foreach (var (name, data) in files) await q.Write(Dir + "\\" + name, new MemoryStream(data));
        return Parse((await q.Shell($"$dpi = {dpi}\n" + Check + "\n" + Setup + "\nOut-State", 120000)).text);
    }
}
