; Установщик VMForge: программа + QEMU + драйверы virtio-win + WebView2 + (по желанию) компонент Windows WHPX.
; Сборка: ISCC.exe /DAppVersion=2.0.0 installer\vmforge.iss  (нужны desktop\publish\VMForge.exe и installer\tools\7z.exe, 7z.dll, 7z-License.txt)
;
; Режимы: «Только для меня» — без прав администратора, в %LOCALAPPDATA%\Programs\VMForge;
;         «Для всех пользователей» — в Program Files.
; QEMU не запускает свой установщик (ему нужны права администратора): официальный дистрибутив
; скачивается с qemu.weilnetz.de, проверяется по SHA256 и распаковывается в папку программы.

#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef PublishDir
  #define PublishDir "..\desktop\publish"
#endif

#define QemuVersion "11.2.0"
#define QemuUrl "https://qemu.weilnetz.de/w64/2026/qemu-w64-setup-20261218.exe"
#define QemuSha256 "43314f79211c787b33cbee2647fd7dadeb95d805643c34613279663177a1e64a"
#define VirtioVersion "0.1.302"
#define VirtioUrl "https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/archive-virtio/virtio-win-0.1.302-1/virtio-win-0.1.302.iso"
; SHA256 образа подставляет CI (/DVirtioSha256=…): Fedora не публикует хэш самого ISO.
#ifndef VirtioSha256
  #define VirtioSha256 ""
#endif
#define WebView2Url "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
#define WebView2Guid "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
; if ((Get-CimInstance Win32_OptionalFeature -Filter "Name='HypervisorPlatform'").InstallState -eq 1) { exit 0 } else { exit 1 }
#define WhpxCheck "aQBmACAAKAAoAEcAZQB0AC0AQwBpAG0ASQBuAHMAdABhAG4AYwBlACAAVwBpAG4AMwAyAF8ATwBwAHQAaQBvAG4AYQBsAEYAZQBhAHQAdQByAGUAIAAtAEYAaQBsAHQAZQByACAAIgBOAGEAbQBlAD0AJwBIAHkAcABlAHIAdgBpAHMAbwByAFAAbABhAHQAZgBvAHIAbQAnACIAKQAuAEkAbgBzAHQAYQBsAGwAUwB0AGEAdABlACAALQBlAHEAIAAxACkAIAB7ACAAZQB4AGkAdAAgADAAIAB9ACAAZQBsAHMAZQAgAHsAIABlAHgAaQB0ACAAMQAgAH0A"

[Setup]
AppId={{6B7E2C51-9F0A-4D3B-8A55-2E1C7D4F9A10}
AppName=VMForge
AppVersion={#AppVersion}
AppVerName=VMForge {#AppVersion}
AppPublisher=VMForge
AppPublisherURL=https://github.com/waluee/vmforge
AppSupportURL=https://github.com/waluee/vmforge/issues
DefaultDirName={autopf}\VMForge
DefaultGroupName=VMForge
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
UsedUserAreasWarning=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17134
OutputDir=..\dist-installer
OutputBaseFilename=VMForge-Setup-{#AppVersion}
SetupIconFile=..\desktop\app.ico
UninstallDisplayIcon={app}\VMForge.exe
UninstallDisplayName=VMForge {#AppVersion}
LicenseFile=..\LICENSE
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
CloseApplications=yes
ShowLanguageDialog=no

[Languages]
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "qemu"; Description: "Установить QEMU {#QemuVersion} — движок виртуальных машин (скачается ~200 МБ с qemu.weilnetz.de, на диске ~200 МБ)"; Check: not QemuFound
Name: "virtio"; Description: "Скачать драйверы virtio-win {#VirtioVersion} — диск, сеть, буфер обмена и перетаскивание файлов в гостевой Windows (~880 МБ с fedorapeople.org)"; Check: not VirtioFound
Name: "whpx"; Description: "Включить аппаратное ускорение WHPX (компонент Windows; один запрос прав администратора, затем перезагрузка)"; Check: not WhpxEnabled
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#PublishDir}\VMForge.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\LICENSE"; DestDir: "{app}\licenses"; DestName: "VMForge-LICENSE.txt"; Flags: ignoreversion
Source: "tools\7z-License.txt"; DestDir: "{app}\licenses"; DestName: "7-Zip-License.txt"; Flags: ignoreversion
Source: "tools\7z.exe"; Flags: dontcopy
Source: "tools\7z.dll"; Flags: dontcopy

[Icons]
Name: "{autoprograms}\VMForge"; Filename: "{app}\VMForge.exe"
Name: "{autodesktop}\VMForge"; Filename: "{app}\VMForge.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\VMForge.exe"; Description: "{cm:LaunchProgram,VMForge}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\qemu"
Type: filesandordirs; Name: "{app}\drivers"
Type: dirifempty; Name: "{app}\licenses"
Type: dirifempty; Name: "{app}"

[Code]
var
  DownloadPage: TDownloadWizardPage;
  WhpxKnown, WhpxOn, NeedReboot, GetWebView2: Boolean;

function QemuFound: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\qemu\qemu-system-x86_64.exe'))
    or FileExists(ExpandConstant('{commonpf64}\qemu\qemu-system-x86_64.exe'))
    or FileExists(ExpandConstant('{localappdata}\Programs\qemu\qemu-system-x86_64.exe'));
end;

function VirtioFound: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\drivers\virtio-win.iso'));
end;

function WhpxEnabled: Boolean;
var
  Rc: Integer;
begin
  if not WhpxKnown then
  begin
    WhpxKnown := True;
    WhpxOn := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -EncodedCommand {#WhpxCheck}', '', SW_HIDE, ewWaitUntilTerminated, Rc) and (Rc = 0);
    Log('WHPX включён: ' + IntToStr(Ord(WhpxOn)));
  end;
  Result := WhpxOn;
end;

function WebView2Installed: Boolean;
var
  V: String;
begin
  Result := False;
  if RegQueryStringValue(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{#WebView2Guid}', 'pv', V) and (V <> '') and (V <> '0.0.0.0') then Result := True;
  if RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{#WebView2Guid}', 'pv', V) and (V <> '') and (V <> '0.0.0.0') then Result := True;
end;

function OnDownloadProgress(const Url, FileName: String; const Progress, ProgressMax: Int64): Boolean;
begin
  Result := True;
end;

procedure InitializeWizard;
begin
  DownloadPage := CreateDownloadPage('Загрузка компонентов', 'Скачиваются компоненты, нужные для работы VMForge.', @OnDownloadProgress);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Need: Boolean;
begin
  Result := True;
  if CurPageID <> wpReady then Exit;
  GetWebView2 := not WebView2Installed;
  Need := False;
  DownloadPage.Clear;
  if WizardIsTaskSelected('qemu') then
  begin
    DownloadPage.Add('{#QemuUrl}', 'qemu-setup.exe', '{#QemuSha256}');
    Need := True;
  end;
  if WizardIsTaskSelected('virtio') then
  begin
    DownloadPage.Add('{#VirtioUrl}', 'virtio-win.iso', '{#VirtioSha256}');
    Need := True;
  end;
  if GetWebView2 then
  begin
    DownloadPage.Add('{#WebView2Url}', 'webview2-setup.exe', '');
    Need := True;
  end;
  if not Need then Exit;
  DownloadPage.Show;
  try
    try
      DownloadPage.Download;
    except
      if not DownloadPage.AbortedByUser then
        SuppressibleMsgBox('Не удалось скачать компоненты: ' + GetExceptionMessage + #13#10#13#10 +
          'Проверьте интернет и нажмите «Установить» ещё раз, либо вернитесь и снимите галочки загружаемых компонентов.', mbCriticalError, MB_OK, IDOK);
      Result := False;
    end;
  finally
    DownloadPage.Hide;
  end;
end;

procedure InstallQemu;
var
  Rc: Integer;
  Dest, Args: String;
begin
  WizardForm.StatusLabel.Caption := 'Распаковка QEMU {#QemuVersion}…';
  ExtractTemporaryFile('7z.exe');
  ExtractTemporaryFile('7z.dll');
  Dest := ExpandConstant('{app}\qemu');
  { только то, что нужно VMForge: x86_64, qemu-img, библиотеки, прошивки и ROM }
  Args := 'x -y -bd "' + ExpandConstant('{tmp}\qemu-setup.exe') + '" -o"' + Dest + '"' +
    ' -i!qemu-system-x86_64.exe -i!qemu-system-x86_64w.exe -i!qemu-img.exe -i!*.dll' +
    ' -i!share\*.rom -i!share\*.bin -i!share\edk2-x86_64-*.fd -i!share\edk2-i386-*.fd -i!share\edk2-licenses.txt' +
    ' -i!share\firmware\* -i!share\keymaps\* -i!COPYING -i!COPYING.LIB -i!README.txt -x!$PLUGINSDIR';
  if not Exec(ExpandConstant('{tmp}\7z.exe'), Args, '', SW_HIDE, ewWaitUntilTerminated, Rc) or (Rc > 1) then
    SuppressibleMsgBox('Не удалось распаковать QEMU (код ' + IntToStr(Rc) + '). Установите QEMU вручную с qemu.weilnetz.de.', mbError, MB_OK, IDOK)
  else if not FileExists(Dest + '\qemu-system-x86_64.exe') then
    SuppressibleMsgBox('QEMU распакован, но qemu-system-x86_64.exe не найден. Установите QEMU вручную с qemu.weilnetz.de.', mbError, MB_OK, IDOK);
end;

procedure InstallVirtio;
var
  Src, Dest: String;
begin
  WizardForm.StatusLabel.Caption := 'Копирование драйверов virtio-win…';
  Src := ExpandConstant('{tmp}\virtio-win.iso');
  Dest := ExpandConstant('{app}\drivers\virtio-win.iso');
  ForceDirectories(ExtractFileDir(Dest));
  DeleteFile(Dest);
  if not RenameFile(Src, Dest) and not FileCopy(Src, Dest, False) then
    SuppressibleMsgBox('Не удалось сохранить virtio-win.iso в ' + Dest + '. Его можно скачать позже в программе.', mbError, MB_OK, IDOK);
end;

procedure InstallWebView2;
var
  Rc: Integer;
begin
  WizardForm.StatusLabel.Caption := 'Установка Microsoft Edge WebView2…';
  if not Exec(ExpandConstant('{tmp}\webview2-setup.exe'), '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, Rc) or (Rc <> 0) then
    SuppressibleMsgBox('WebView2 Runtime не установился (код ' + IntToStr(Rc) + '). Установите его вручную: https://go.microsoft.com/fwlink/p/?LinkId=2124703', mbError, MB_OK, IDOK);
end;

procedure EnableWhpx;
var
  Rc: Integer;
  Ok: Boolean;
  Params: String;
begin
  WizardForm.StatusLabel.Caption := 'Включение компонента Windows Hypervisor Platform…';
  Params := '/online /enable-feature /featurename:HypervisorPlatform /all /norestart /quiet';
  if IsAdminInstallMode then
    Ok := Exec(ExpandConstant('{sys}\dism.exe'), Params, '', SW_HIDE, ewWaitUntilTerminated, Rc)
  else
    Ok := ShellExec('runas', ExpandConstant('{sys}\dism.exe'), Params, '', SW_HIDE, ewWaitUntilTerminated, Rc);
  if Ok and (Rc = 3010) then NeedReboot := True
  else if not Ok or (Rc <> 0) then
    SuppressibleMsgBox('Не удалось включить WHPX (код ' + IntToStr(Rc) + '). Его можно включить позже в программе: плашка «Включить WHPX…» или «Компоненты Windows» → «Платформа низкоуровневой оболочки Windows».', mbInformation, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep <> ssPostInstall then Exit;
  if WizardIsTaskSelected('qemu') then InstallQemu;
  if WizardIsTaskSelected('virtio') then InstallVirtio;
  if GetWebView2 then InstallWebView2;
  if WizardIsTaskSelected('whpx') then EnableWhpx;
end;

function NeedRestart: Boolean;
begin
  Result := NeedReboot;
end;
