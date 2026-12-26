# VMForge — профиль @@NAME@@, сгенерирован @@DATE@@.
# -Phase system : выполняется из Unattend.xml на этапе specialize от имени SYSTEM
# -Phase user   : выполняется при первом входе пользователя
# Повторный запуск вручную (от администратора): D:\profile.ps1 -Phase system
param([ValidateSet('system', 'user')][string]$Phase = 'user')
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
Start-Transcript -Path "$env:SystemRoot\Temp\vmforge-profile-$Phase.log" -Append | Out-Null

$Cfg = @{
  TemplateUser = @@TPLUSER@@
  MachineGuid  = @@MACHINEGUID@@
  NoIPv6       = @@NOIPV6@@
  NoTelemetry  = @@NOTELEMETRY@@
  GpuName      = @@GPUNAME@@
  ExtendDisk   = @@EXTEND@@
  Final        = @@FINAL@@
  ShareUrl     = @@SHAREURL@@
  ShareLetter  = @@SHARELETTER@@
}

function Set-Reg([string]$Path, [string]$Name, $Value, [string]$Type = 'DWord') {
  if (-not (Test-Path $Path)) { New-Item -Path $Path -Force | Out-Null }
  New-ItemProperty -Path $Path -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
}

function Set-GpuName([string]$Name) {
  if (-not $Name) { return }
  $cls = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
  Get-ChildItem $cls -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^\d{4}$' } | ForEach-Object {
    Set-ItemProperty -Path $_.PSPath -Name DriverDesc -Value $Name -ErrorAction SilentlyContinue
    Set-Reg $_.PSPath 'HardwareInformation.AdapterString' ([Text.Encoding]::Unicode.GetBytes($Name + [char]0)) 'Binary'
  }
  Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | ForEach-Object {
    Set-Reg "HKLM:\SYSTEM\CurrentControlSet\Enum\$($_.InstanceId)" 'FriendlyName' $Name 'String'
  }
}

# Аппаратный курсор: в драйвере VirtIO GPU он по умолчанию выключен, и указатель отстаёт от мыши
function Set-Cursor {
  $cls = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
  Get-ChildItem $cls -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^\d{4}$' -and (Get-ItemProperty $_.PSPath).MatchingDeviceId -like 'PCI\VEN_1AF4*' } |
    ForEach-Object { Set-Reg $_.PSPath 'HWCursor' 1 }
}

if ($Phase -eq 'system') {
  Set-Cursor
  # 1. Удалить служебного пользователя шаблона вместе с папкой профиля
  if ($Cfg.TemplateUser) {
    $u = Get-LocalUser -Name $Cfg.TemplateUser -ErrorAction SilentlyContinue
    if ($u) {
      Get-CimInstance Win32_UserProfile -ErrorAction SilentlyContinue | Where-Object { $_.SID -eq $u.SID.Value } | Remove-CimInstance -ErrorAction SilentlyContinue
      Remove-LocalUser -Name $Cfg.TemplateUser -ErrorAction SilentlyContinue
      $dir = Join-Path $env:SystemDrive "Users\$($Cfg.TemplateUser)"
      if (Test-Path $dir) { cmd.exe /c rd /s /q "`"$dir`"" }
      Write-Host "Пользователь шаблона $($Cfg.TemplateUser) удалён"
    }
  }

  # 2. Идентификаторы
  Set-Reg 'HKLM:\SOFTWARE\Microsoft\Cryptography' 'MachineGuid' $Cfg.MachineGuid 'String'

  # 3. Сеть
  if ($Cfg.NoIPv6) { Set-Reg 'HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip6\Parameters' 'DisabledComponents' 0xFF }

  # 4. Телеметрия
  if ($Cfg.NoTelemetry) {
    Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\DataCollection' 'AllowTelemetry' 0
    Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\AdvertisingInfo' 'DisabledByGroupPolicy' 1
    Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent' 'DisableWindowsConsumerFeatures' 1
    Set-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\System' 'PublishUserActivities' 0
    Set-Service DiagTrack -StartupType Disabled -ErrorAction SilentlyContinue
  }

  # 5. Расширить C: до размера диска
  if ($Cfg.ExtendDisk) {
    try {
      $max = (Get-PartitionSupportedSize -DriveLetter C).SizeMax
      if ($max -gt (Get-Partition -DriveLetter C).Size + 64MB) { Resize-Partition -DriveLetter C -Size $max; Write-Host 'Раздел C: расширен' }
    } catch { Write-Warning "Расширение диска: $_" }
  }

  # 6. Видимое имя видеоадаптера (+ задача, чтобы имя сохранялось после переустановки драйвера)
  if ($Cfg.GpuName) {
    Set-GpuName $Cfg.GpuName
    try {
      $dir = Join-Path $env:ProgramData 'DisplayConfig'
      New-Item $dir -ItemType Directory -Force | Out-Null
      $body = "function Set-Reg {${function:Set-Reg}}`nfunction Set-GpuName {${function:Set-GpuName}}`nSet-GpuName '$($Cfg.GpuName)'"
      Set-Content -Path (Join-Path $dir 'apply.ps1') -Value $body -Encoding UTF8
      $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$dir\apply.ps1`""
      Register-ScheduledTask -TaskName 'DisplayAdapterConfig' -Action $act -Trigger (New-ScheduledTaskTrigger -AtStartup) -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
    } catch { Write-Warning "Задача для имени GPU: $_" }
  }

  # 7. Общая папка VMForge Desktop (WebDAV через шлюз): служба WebClient и лимит размера файла 4 ГБ
  if ($Cfg.ShareUrl) {
    Set-Service WebClient -StartupType Automatic -ErrorAction SilentlyContinue
    Set-Reg 'HKLM:\SYSTEM\CurrentControlSet\Services\WebClient\Parameters' 'FileSizeLimitInBytes' 0xFFFFFFFF
    Set-Reg 'HKLM:\SYSTEM\CurrentControlSet\Services\WebClient\Parameters' 'FileAttributesLimitInBytes' 10000000
  }

  Stop-Transcript | Out-Null
  exit 0
}

# ---------------- Phase user ----------------
$Host.UI.RawUI.WindowTitle = 'Настройка завершается…'
if ($Cfg.ShareUrl) {
  Start-Service WebClient -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 30; $i++) {
    net.exe use "$($Cfg.ShareLetter):" $Cfg.ShareUrl /persistent:yes | Out-Null
    if ($LASTEXITCODE -eq 0) { Write-Host "Общая папка подключена как $($Cfg.ShareLetter):"; break }
    Start-Sleep -Seconds 4
  }
  try { (New-Object -ComObject Shell.Application).NameSpace("$($Cfg.ShareLetter):\").Self.Name = 'VMForge' } catch {}
}
try {
@@EXTRAPS@@
} catch { Write-Warning "Ошибка в пользовательских командах: $_" }

Stop-Transcript | Out-Null
switch ($Cfg.Final) {
  'shutdown' { shutdown.exe /s /t 10 /c 'Настройка завершена' }
  'reboot'   { shutdown.exe /r /t 10 /c 'Настройка завершена' }
}
