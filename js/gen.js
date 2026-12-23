// VMForge — генераторы: конфиг xray шлюза, файлы автоустановки Windows (шаблон и профили).
'use strict';

/* ---------- экранирование ---------- */
const S = v => String(v ?? '').replace(/['"\\]/g, '');            // убрать кавычки/слеши
const QV = v => S(v).replace(/,/g, ',,');                           // значение опции QEMU
const xmlE = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const psq = v => "'" + String(v ?? '').replace(/'/g, "''") + "'";  // строка PowerShell
const b64 = s => btoa(unescape(encodeURIComponent(s)));
const bool = v => v === true || v === 'true' || v === 1 || v === '1';
const alnum = v => String(v ?? '').replace(/[^A-Za-z0-9]/g, '');
const scsiStr = (v, n) => String(v ?? '').replace(/[^A-Za-z0-9_ -]/g, '').trim().slice(0, n);
const psBool = b => bool(b) ? '$true' : '$false';
const fill = (tpl, map) => Object.entries(map).reduce((s, [k, v]) => s.split('@@' + k + '@@').join(String(v)), tpl);
// Шаблоны лежат в templates/*, build.ps1 упаковывает их в js/templates.js (объект VMF_TEMPLATES)
const TEMPLATE = id => { const t = (typeof VMF_TEMPLATES !== 'undefined') && VMF_TEMPLATES[id.replace(/^t-/, '')]; if (t == null) throw new Error('нет шаблона ' + id + ' — запустите build.ps1'); return t.replace(/\r\n/g, '\n'); };

const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '224.0.0.0/4', '240.0.0.0/4'];

// MAC шаблона постоянный: по нему шлюз выдаёт образу фиксированный адрес .9
const tplMac = () => 'BC:24:11:00:23:28';
const tplIp = ws => getH(ws, 'subnet') + '.9';

/* ---------- xray ---------- */
// Xray 26.12 убрал settings.vnext: адрес и пользователь теперь лежат прямо в settings.
function flatVless(j) {
  const srv = j.protocol === 'vless' && j.settings && Array.isArray(j.settings.vnext) && j.settings.vnext[0];
  if (!srv) return j;
  const { vnext, ...rest } = j.settings;
  return { ...j, settings: { ...rest, address: srv.address, port: srv.port, encryption: 'none', ...((srv.users || [])[0] || {}) } };
}

function genOutbound(ws, o) {
  const g = k => obGet(ws, o, k);
  const tag = g('tag');
  if (g('custom')) { const j = flatVless(JSON.parse(g('custom'))); j.tag = tag; return j; }
  const settings = { address: g('address'), port: +g('port'), id: g('uuid'), encryption: g('encryption') || 'none' };
  const flow = g('flow'); if (flow && flow !== 'none') settings.flow = flow;
  const ss = { network: g('network') === 'tcp' ? 'raw' : g('network'), security: g('security') };
  if (g('security') === 'reality') ss.realitySettings = { serverName: g('sni'), fingerprint: g('fp'), publicKey: g('pbk'), shortId: g('sid'), spiderX: g('spx') };
  if (g('security') === 'tls') { ss.tlsSettings = { serverName: g('sni'), fingerprint: g('fp') }; if (g('alpn')) ss.tlsSettings.alpn = g('alpn').split(',').map(s => s.trim()).filter(Boolean); }
  const n = g('network');
  if (n === 'ws') ss.wsSettings = { path: g('path'), host: g('host') };
  if (n === 'httpupgrade') ss.httpupgradeSettings = { path: g('path'), host: g('host') };
  if (n === 'xhttp') ss.xhttpSettings = { path: g('path'), host: g('host'), mode: g('mode') };
  if (n === 'grpc') ss.grpcSettings = { serviceName: g('serviceName') };
  return { tag, protocol: 'vless', settings, streamSettings: ss };
}

function genXray(ws) {
  const obs = ws.vpn.outbounds;
  const tags = obs.map(o => obTag(ws, o));
  const def = getV(ws, 'defaultOb') || tags[0];
  const inbounds = [{
    tag: 'tproxy-in', listen: '0.0.0.0', port: 12345, protocol: 'dokodemo-door',
    settings: { network: 'tcp,udp', followRedirect: true },
    streamSettings: { sockopt: { tproxy: 'tproxy' } },
    sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true },
  }];
  const rules = [];
  tags.forEach((t, i) => {
    inbounds.push({ tag: 'test-' + t, listen: '127.0.0.1', port: 10801 + i, protocol: 'socks', settings: { udp: false } });
    rules.push({ type: 'field', inboundTag: ['test-' + t], outboundTag: t });
  });
  if (bool(getV(ws, 'blockPrivate'))) rules.push({ type: 'field', ip: PRIVATE_NETS, outboundTag: 'block' });
  if (bool(getV(ws, 'blockQuic'))) rules.push({ type: 'field', network: 'udp', port: '443', outboundTag: 'block' });
  const bySrc = {};
  for (const p of ws.profiles) { const t = getP(ws, p, 'outbound'); if (tags.includes(t)) (bySrc[t] = bySrc[t] || []).push(getP(ws, p, 'ip')); }
  if (def) (bySrc[def] = bySrc[def] || []).push(tplIp(ws));
  for (const t of tags) if (bySrc[t]) rules.push({ type: 'field', inboundTag: ['tproxy-in'], source: bySrc[t], outboundTag: t });
  rules.push({ type: 'field', inboundTag: ['tproxy-in'], outboundTag: getV(ws, 'unknown') === 'default' && def ? def : 'block' });
  rules.push({ type: 'field', network: 'tcp,udp', outboundTag: 'block' });
  return JSON.stringify({
    log: { loglevel: getV(ws, 'logLevel') },
    inbounds,
    outbounds: [...obs.map(o => genOutbound(ws, o)), { tag: 'block', protocol: 'blackhole' }],
    routing: { domainStrategy: 'AsIs', rules },
  }, null, 2) + '\n';
}

/* ---------- шлюз: список серверов ---------- */
function genServers(ws) {
  const lines = ['# адрес порт — точки, куда шлюзу разрешено подключаться'];
  for (const o of ws.vpn.outbounds) {
    try {
      const j = genOutbound(ws, o);
      const v = j.settings || {};
      if (v.address) lines.push(`${v.address} ${v.port || 443}`);
    } catch (e) { /* ошибку покажет валидатор */ }
  }
  return lines.join('\n') + '\n';
}

/* ---------- Windows: шаблон ---------- */
const XMLNS = 'xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State"';
const comp = (name, body) => `    <component name="${name}" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">\n${body}\n    </component>`;
const findVolPs = (label, file, args = '') => `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Normal -Command "$d=[IO.DriveInfo]::GetDrives()|?{$_.IsReady -and $_.VolumeLabel -eq '${label}'}|select -First 1; if($d){&amp; ($d.Name+'${file}') ${args}}"`;

function genTplUnattend(ws, opt = {}) {
  const c = makeCtx(ws), T = c.T;
  // Локальный QEMU: нет TPM и Secure Boot — снимаем проверки установщика Windows 11
  const lab = opt.labConfig ? `\n      <RunSynchronous>\n${['BypassTPMCheck', 'BypassSecureBootCheck', 'BypassRAMCheck', 'BypassCPUCheck', 'BypassStorageCheck'].map((k, i) => `        <RunSynchronousCommand wcm:action="add"><Order>${i + 1}</Order><Path>reg.exe add HKLM\\SYSTEM\\Setup\\LabConfig /v ${k} /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>`).join('\n')}\n      </RunSynchronous>` : '';
  const lang = S(T('uiLang')).trim();
  const user = xmlE(S(T('installUser'))), pass = xmlE(T('installPass'));
  const drv = T('diskBus') === 'scsi'
    ? comp('Microsoft-Windows-PnpCustomizationsWinPE', `      <DriverPaths>\n${'DEFGHI'.split('').map((l, i) => `        <PathAndCredentials wcm:action="add" wcm:keyValue="${i + 1}"><Path>${l}:\\vioscsi\\w11\\amd64</Path></PathAndCredentials>`).join('\n')}\n      </DriverPaths>`) + '\n'
    : '';
  const intl = lang ? comp('Microsoft-Windows-International-Core-WinPE', `      <SetupUILanguage><UILanguage>${xmlE(lang)}</UILanguage></SetupUILanguage>\n      <InputLocale>${xmlE(lang)}</InputLocale>\n      <SystemLocale>${xmlE(lang)}</SystemLocale>\n      <UILanguage>${xmlE(lang)}</UILanguage>\n      <UserLocale>${xmlE(lang)}</UserLocale>`) + '\n' : '';
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- VMForge: автоматическая установка золотого образа -->
<unattend ${XMLNS}>
  <settings pass="windowsPE">
${intl}${drv}${comp('Microsoft-Windows-Setup', `      <DiskConfiguration>
        <Disk wcm:action="add">
          <DiskID>0</DiskID>
          <WillWipeDisk>true</WillWipeDisk>
          <CreatePartitions>
            <CreatePartition wcm:action="add"><Order>1</Order><Type>EFI</Type><Size>300</Size></CreatePartition>
            <CreatePartition wcm:action="add"><Order>2</Order><Type>MSR</Type><Size>16</Size></CreatePartition>
            <CreatePartition wcm:action="add"><Order>3</Order><Type>Primary</Type><Extend>true</Extend></CreatePartition>
          </CreatePartitions>
          <ModifyPartitions>
            <ModifyPartition wcm:action="add"><Order>1</Order><PartitionID>1</PartitionID><Format>FAT32</Format><Label>System</Label></ModifyPartition>
            <ModifyPartition wcm:action="add"><Order>2</Order><PartitionID>2</PartitionID></ModifyPartition>
            <ModifyPartition wcm:action="add"><Order>3</Order><PartitionID>3</PartitionID><Format>NTFS</Format><Label>Windows</Label><Letter>C</Letter></ModifyPartition>
          </ModifyPartitions>
        </Disk>
      </DiskConfiguration>
      <ImageInstall>
        <OSImage>
          <InstallFrom><MetaData wcm:action="add"><Key>/IMAGE/NAME</Key><Value>${xmlE(T('edition'))}</Value></MetaData></InstallFrom>
          <InstallTo><DiskID>0</DiskID><PartitionID>3</PartitionID></InstallTo>
        </OSImage>
      </ImageInstall>
      <UserData>
${S(T('productKey')).trim() ? `        <ProductKey><Key>${xmlE(S(T('productKey')).trim())}</Key><WillShowUI>OnError</WillShowUI></ProductKey>\n` : ''}        <AcceptEula>true</AcceptEula>
      </UserData>${lab}`)}
  </settings>
  <settings pass="specialize">
${comp('Microsoft-Windows-Shell-Setup', '      <ComputerName>GOLDEN</ComputerName>')}
${comp('Microsoft-Windows-Deployment', `      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add"><Order>1</Order><Path>reg.exe add HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE /v BypassNRO /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
      </RunSynchronous>`)}
  </settings>
  <settings pass="oobeSystem">
${comp('Microsoft-Windows-International-Core', `      <InputLocale>${xmlE(lang || 'en-US')}</InputLocale>
      <SystemLocale>${xmlE(lang || 'en-US')}</SystemLocale>${lang ? `\n      <UILanguage>${xmlE(lang)}</UILanguage>` : ''}
      <UserLocale>${xmlE(lang || 'en-US')}</UserLocale>`)}
${comp('Microsoft-Windows-Shell-Setup', `      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Password><Value>${pass}</Value><PlainText>true</PlainText></Password>
            <Group>Administrators</Group>
            <DisplayName>${user}</DisplayName>
            <Name>${user}</Name>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
      <AutoLogon>
        <Password><Value>${pass}</Value><PlainText>true</PlainText></Password>
        <Enabled>true</Enabled>
        <LogonCount>5</LogonCount>
        <Username>${user}</Username>
      </AutoLogon>
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add">
          <Order>1</Order>
          <CommandLine>${findVolPs('VMFTOOLS', 'template-prep.ps1')}</CommandLine>
          <Description>VMForge template prep</Description>
          <RequiresUserInput>false</RequiresUserInput>
        </SynchronousCommand>
      </FirstLogonCommands>`)}
  </settings>
</unattend>
`;
}

function genTplPrep(ws) {
  const T = makeCtx(ws).T;
  return fill(TEMPLATE('t-template-prep'), {
    DATE: new Date().toISOString().slice(0, 16).replace('T', ' '),
    DRV_NET: psBool(T('drvNet')), DRV_SCSI: psBool(T('drvScsi')), DRV_GPU: psBool(T('drvGpu')),
    VIRTIOFS: '$false', QGA: psBool(T('qga')), SPICE: psBool(T('spiceAgent')), NOUPDATES: psBool(T('noUpdates')),
    NOTELEMETRY: psBool(T('noTelemetry')), HIGHPERF: psBool(T('highPerf')),
  }).split('@@EXTRAPS@@').join(T('extraPs') || '# (нет)');
}

/* ---------- Windows: профиль ---------- */
function finalAction(c) { return bool(c.g('snapshot')) ? 'shutdown' : bool(c.g('reboot')) ? 'reboot' : 'none'; }

function genProfUnattend(ws, p) {
  const c = makeCtx(ws, p), g = c.g;
  const user = xmlE(S(g('user'))), pass = xmlE(g('password')), full = xmlE(S(g('fullName')));
  const loc = xmlE(g('locale'));
  const ui = S(c.T('uiLang')).trim(); // язык самой Windows: какой стоит в образе
  const autologon = bool(g('autologon')) ? `
      <AutoLogon>
        <Password><Value>${pass}</Value><PlainText>true</PlainText></Password>
        <Enabled>true</Enabled>
        <LogonCount>9999</LogonCount>
        <Username>${user}</Username>
      </AutoLogon>` : '';
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- VMForge: профиль ${xmlE(S(g('name')))} -->
<unattend ${XMLNS}>
  <settings pass="specialize">
${comp('Microsoft-Windows-Shell-Setup', `      <ComputerName>${xmlE(S(g('hostname')))}</ComputerName>
      <RegisteredOwner>${full}</RegisteredOwner>
      <RegisteredOrganization>${xmlE(S(g('org')))}</RegisteredOrganization>
      <TimeZone>${xmlE(S(g('tz')))}</TimeZone>`)}
${comp('Microsoft-Windows-Deployment', `      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Path>${findVolPs('VMFORGE', 'profile.ps1', '-Phase system')}</Path>
          <Description>VMForge system phase</Description>
        </RunSynchronousCommand>
      </RunSynchronous>`)}
  </settings>
  <settings pass="oobeSystem">
${comp('Microsoft-Windows-International-Core', `      <InputLocale>${xmlE(S(g('keyboard')))}</InputLocale>
      <SystemLocale>${loc}</SystemLocale>${ui ? `\n      <UILanguage>${xmlE(ui)}</UILanguage>` : ''}
      <UserLocale>${loc}</UserLocale>`)}
${comp('Microsoft-Windows-Shell-Setup', `      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <TimeZone>${xmlE(S(g('tz')))}</TimeZone>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Password><Value>${pass}</Value><PlainText>true</PlainText></Password>
            <Group>${bool(g('admin')) ? 'Administrators' : 'Users'}</Group>
            <DisplayName>${full}</DisplayName>
            <Name>${user}</Name>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>${autologon}
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add">
          <Order>1</Order>
          <CommandLine>${findVolPs('VMFORGE', 'profile.ps1', '-Phase user')}</CommandLine>
          <Description>VMForge user phase</Description>
          <RequiresUserInput>false</RequiresUserInput>
        </SynchronousCommand>
      </FirstLogonCommands>`)}
  </settings>
</unattend>
`;
}

function genProfPs1(ws, p, opt = {}) {
  const c = makeCtx(ws, p), g = c.g;
  return fill(TEMPLATE('t-profile'), {
    NAME: S(g('name')), DATE: new Date().toISOString().slice(0, 16).replace('T', ' '),
    TPLUSER: psq(S(c.T('installUser'))), MACHINEGUID: psq(S(g('machineGuid'))),
    NOIPV6: psBool(g('noIpv6')), NOTELEMETRY: psBool(g('noTelemetry')),
    GPUNAME: psq(S(g('gpuName'))), EXTEND: psBool(!!g('diskGrow')), FINAL: psq(finalAction(c)),
    SHAREURL: psq(opt.shareUrl || ''), SHARELETTER: psq(opt.shareLetter || ''),
  }).split('@@EXTRAPS@@').join(g('extraPs') || '# (нет)');
}
