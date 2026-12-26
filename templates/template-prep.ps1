# VMForge — подготовка золотого образа (@@DATE@@).
# Запускается автоматически при первом входе после установки Windows.
# По окончании выполняет sysprep и выключает ВМ.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
Start-Transcript -Path "$env:SystemRoot\Temp\vmforge-template-prep.log" -Append | Out-Null

$Opt = @{
  Net         = @@DRV_NET@@
  Scsi        = @@DRV_SCSI@@
  Gpu         = @@DRV_GPU@@
  VirtioFs    = @@VIRTIOFS@@
  Qga         = @@QGA@@
  Spice       = @@SPICE@@
  NoUpdates   = @@NOUPDATES@@
  NoTelemetry = @@NOTELEMETRY@@
  HighPerf    = @@HIGHPERF@@
}

function Set-Reg([string]$Path, [string]$Name, $Value, [string]$Type = 'DWord') {
  if (-not (Test-Path $Path)) { New-Item -Path $Path -Force | Out-Null }
  New-ItemProperty -Path $Path -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
}
function Step([string]$Text) { Write-Host "`n=== $Text ===" -ForegroundColor Cyan }

$Host.UI.RawUI.WindowTitle = 'VMForge: подготовка образа'
Step 'VMForge: подготовка образа. Ничего не трогайте — по окончании ВМ выключится сама.'
Start-Sleep -Seconds 20

$virtio = ([IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.VolumeLabel -like 'virtio-win*' } | Select-Object -First 1).Name
$os = if ([Environment]::OSVersion.Version.Build -ge 22000) { 'w11' } else { 'w10' }
if (-not $virtio) { Write-Warning 'Диск virtio-win не найден — драйверы VirtIO не будут установлены' }

function Add-Driver([string]$Name) {
  if (-not $virtio) { return }
  $p = Join-Path $virtio "$Name\$os\amd64"
  if (-not (Test-Path $p)) {
    $p = Get-ChildItem (Join-Path $virtio $Name) -Directory -ErrorAction SilentlyContinue |
         Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'amd64' } |
         Where-Object { Test-Path $_ } | Select-Object -First 1
  }
  if ($p) { Write-Host "Драйвер $Name"; pnputil.exe /add-driver "$p\*.inf" /install | Out-Null }
  else { Write-Warning "Драйвер $Name не найден на диске virtio-win" }
}

# --- то, что мешает sysprep и генерализации
Step 'Базовые настройки'
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent' 'DisableWindowsConsumerFeatures' 1
Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\WindowsStore' 'AutoDownload' 2
Set-Reg 'HKLM:\SYSTEM\CurrentControlSet\Control\BitLocker' 'PreventDeviceEncryption' 1
try { Disable-BitLocker -MountPoint 'C:' -ErrorAction Stop | Out-Null } catch {}

if ($Opt.NoUpdates) {
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' 'NoAutoUpdate' 1
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' 'AUOptions' 1
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate' 'ExcludeWUDriversInQualityUpdate' 1
  Set-Reg 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\DeliveryOptimization\Config' 'DODownloadMode' 0
}
if ($Opt.NoTelemetry) {
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\DataCollection' 'AllowTelemetry' 0
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\AdvertisingInfo' 'DisabledByGroupPolicy' 1
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\System' 'PublishUserActivities' 0
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\System' 'UploadUserActivities' 0
  Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Windows Error Reporting' 'Disabled' 1
  Set-Service DiagTrack -StartupType Disabled -ErrorAction SilentlyContinue
  Stop-Service DiagTrack -Force -ErrorAction SilentlyContinue
}
if ($Opt.HighPerf) {
  powercfg.exe /setactive 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c | Out-Null
  powercfg.exe /hibernate off | Out-Null
  powercfg.exe /change monitor-timeout-ac 0 | Out-Null
  powercfg.exe /change standby-timeout-ac 0 | Out-Null
}

# --- драйверы
Step 'Драйверы'
if ($Opt.Net)  { Add-Driver 'NetKVM' }
if ($Opt.Scsi) { Add-Driver 'vioscsi' }
if ($Opt.Gpu) {
  Add-Driver 'viogpudo'
  # служба меняет разрешение вслед за окном на основном ПК
  $src = Join-Path $virtio "viogpudo\$os\amd64"
  if ($virtio -and (Test-Path "$src\vgpusrv.exe")) {
    $dir = Join-Path $env:ProgramData 'DisplayConfig'
    New-Item $dir -ItemType Directory -Force | Out-Null
    Copy-Item "$src\vgpusrv.exe", "$src\viogpuap.exe", "$src\viogpures.exe" $dir -Force
    Push-Location $dir; & "$dir\vgpusrv.exe" -i | Out-Host; Pop-Location
  }
}

if ($Opt.VirtioFs) {
  Step 'Общая папка: WinFsp + служба virtiofs'
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $rel = Invoke-RestMethod 'https://api.github.com/repos/winfsp/winfsp/releases/latest' -UseBasicParsing -TimeoutSec 60
    $asset = $rel.assets | Where-Object { $_.name -like '*.msi' } | Select-Object -First 1
    $msi = Join-Path $env:TEMP 'winfsp.msi'
    Invoke-WebRequest $asset.browser_download_url -OutFile $msi -UseBasicParsing -TimeoutSec 600
    Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait
    Write-Host "WinFsp $($rel.tag_name) установлен"
  } catch { Write-Warning "WinFsp не установлен (нет интернета через шлюз?): $_" }
  Add-Driver 'viofs'
  if ($virtio) {
    $src = Join-Path $virtio "viofs\$os\amd64\virtiofs.exe"
    if (Test-Path $src) {
      $dst = Join-Path $env:ProgramFiles 'VirtioFS'
      New-Item $dst -ItemType Directory -Force | Out-Null
      Copy-Item $src $dst -Force
      sc.exe create VirtioFsSvc binPath= "`"$dst\virtiofs.exe`"" start= auto depend= 'WinFsp.Launcher/VirtioFsDrv' DisplayName= 'Virtio FS Service' | Out-Null
      Write-Host 'Служба VirtioFsSvc создана'
    } else { Write-Warning 'virtiofs.exe не найден на диске virtio-win' }
  }
}

if ($Opt.Qga) {
  Step 'QEMU Guest Agent'
  Add-Driver 'vioserial'
  if ($virtio) {
    $qga = Join-Path $virtio 'guest-agent\qemu-ga-x86_64.msi'
    if (Test-Path $qga) { Start-Process msiexec.exe -ArgumentList "/i `"$qga`" /qn /norestart" -Wait }
  }
}

if ($Opt.Spice) {
  # Общий буфер обмена с окном VMForge Desktop (vga ...,clipboard=vnc)
  Step 'Агент буфера обмена (spice-vdagent)'
  Add-Driver 'vioserial'
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $base = 'https://www.spice-space.org/download/windows/vdagent/'
    $ver = (Invoke-WebRequest $base -UseBasicParsing -TimeoutSec 60).Links.href |
      Where-Object { $_ -match '^vdagent-win-([\d.]+)/$' } |
      Sort-Object { [version]($_ -replace '^vdagent-win-|/$', '') } -Descending | Select-Object -First 1
    if (-not $ver) { $ver = 'vdagent-win-0.10.0/' }
    $v = $ver -replace '^vdagent-win-|/$', ''
    $msi = Join-Path $env:TEMP 'spice-vdagent.msi'
    Invoke-WebRequest "$base${ver}spice-vdagent-x64-$v.msi" -OutFile $msi -UseBasicParsing -TimeoutSec 600
    Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait
    Write-Host "spice-vdagent $v установлен"
  } catch { Write-Warning "spice-vdagent не установлен (нет интернета через шлюз?): $_" }
}

# --- свои команды
Step 'Пользовательские команды'
try {
@@EXTRAPS@@
} catch { Write-Warning "Ошибка в пользовательских командах: $_" }

# --- очистка перед sysprep
Step 'Очистка перед sysprep'
try {
  $prov = (Get-AppxProvisionedPackage -Online).DisplayName
  Get-AppxPackage -AllUsers | Where-Object { -not $_.NonRemovable -and $_.SignatureKind -ne 'System' -and $prov -notcontains $_.Name } |
    ForEach-Object { try { Remove-AppxPackage -Package $_.PackageFullName -AllUsers -ErrorAction Stop; Write-Host "Удалён пакет $($_.Name)" } catch {} }
} catch { Write-Warning "Проверка Appx: $_" }
Remove-Item "$env:SystemRoot\Panther\unattend.xml", "$env:SystemRoot\Panther\Unattend" -Recurse -Force -ErrorAction SilentlyContinue
$wl = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Set-Reg $wl 'AutoAdminLogon' '0' 'String'
Remove-ItemProperty $wl -Name DefaultPassword -ErrorAction SilentlyContinue
Remove-Item "$env:TEMP\*" -Recurse -Force -ErrorAction SilentlyContinue
Clear-RecycleBin -Force -ErrorAction SilentlyContinue

Step 'Sysprep — после него ВМ выключится'
Stop-Transcript | Out-Null
Start-Process "$env:SystemRoot\System32\Sysprep\sysprep.exe" -ArgumentList '/generalize', '/oobe', '/shutdown', '/quiet' -Wait
Start-Sleep -Seconds 180

# Если мы всё ещё здесь — sysprep не удался
$err = "$env:SystemRoot\System32\Sysprep\Panther\setuperr.log"
Write-Host "`nSysprep завершился с ошибкой. Журнал: $err" -ForegroundColor Red
if (Test-Path $err) { Get-Content $err -Tail 25 | Out-Host }
Write-Host 'Исправьте причину и запустите sysprep вручную: Generalize + OOBE + Shutdown.' -ForegroundColor Yellow
Read-Host 'Enter — закрыть окно'
