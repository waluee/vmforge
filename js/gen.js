// VMForge — генераторы: установщик (bash), конфиги шлюза, файлы автоустановки Windows.
'use strict';

/* ---------- экранирование ---------- */
const S = v => String(v ?? '').replace(/['"\\]/g, '');            // убрать кавычки/слеши
const QV = v => S(v).replace(/,/g, ',,');                           // значение опции QEMU
const shq = v => "'" + String(v ?? '').replace(/'/g, `'\\''`) + "'"; // строка bash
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

const HV_FLAGS = ['hv-relaxed', 'hv-spinlocks=0x1fff', 'hv-vapic', 'hv-time', 'hv-vpindex', 'hv-synic', 'hv-stimer', 'hv-reset', 'hv-runtime', 'hv-frequencies', 'hv-tlbflush', 'hv-ipi'];
const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '224.0.0.0/4', '240.0.0.0/4'];

function tplMac(ws) {
  const id = (+getT(ws, 'vmid') & 0xffffff).toString(16).padStart(6, '0').toUpperCase();
  return 'BC:24:11:' + id.match(/../g).join(':');
}
const tplIp = ws => getH(ws, 'subnet') + '.9';

/* ---------- xray ---------- */
function genOutbound(ws, o) {
  const g = k => obGet(ws, o, k);
  const tag = g('tag');
  if (g('custom')) { const j = JSON.parse(g('custom')); j.tag = tag; return j; }
  const user = { id: g('uuid'), encryption: 'none' };
  const flow = g('flow'); if (flow && flow !== 'none') user.flow = flow;
  const ss = { network: g('network') === 'tcp' ? 'raw' : g('network'), security: g('security') };
  if (g('security') === 'reality') ss.realitySettings = { serverName: g('sni'), fingerprint: g('fp'), publicKey: g('pbk'), shortId: g('sid'), spiderX: g('spx') };
  if (g('security') === 'tls') { ss.tlsSettings = { serverName: g('sni'), fingerprint: g('fp') }; if (g('alpn')) ss.tlsSettings.alpn = g('alpn').split(',').map(s => s.trim()).filter(Boolean); }
  const n = g('network');
  if (n === 'ws') ss.wsSettings = { path: g('path'), host: g('host') };
  if (n === 'httpupgrade') ss.httpupgradeSettings = { path: g('path'), host: g('host') };
  if (n === 'xhttp') ss.xhttpSettings = { path: g('path'), host: g('host'), mode: g('mode') };
  if (n === 'grpc') ss.grpcSettings = { serviceName: g('serviceName') };
  return { tag, protocol: 'vless', settings: { vnext: [{ address: g('address'), port: +g('port'), users: [user] }] }, streamSettings: ss };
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

/* ---------- шлюз: nftables, dnsmasq, список серверов ---------- */
function genNft(ws) {
  const gw = getH(ws, 'gwIp');
  return `#!/usr/sbin/nft -f
# VMForge: kill-switch и прозрачный прокси шлюза. Генерируется — не редактируйте вручную.
flush ruleset

table inet vmforge {
  # Разрешённые точки выхода: IP . порт VLESS-серверов (заполняет vmforge-fw)
  set vpn_ep { type ipv4_addr . inet_service; flags interval; }
  set dns_boot { type ipv4_addr; }

  chain prerouting {
    type filter hook prerouting priority mangle; policy accept;
    iifname "eth1" meta nfproto ipv6 drop
    iifname "eth1" ip daddr { ${gw}, 255.255.255.255, 224.0.0.0/4 } return
    iifname "eth1" meta l4proto { tcp, udp } meta mark set 1 tproxy ip to 127.0.0.1:12345 accept
    iifname "eth1" drop
  }

  chain input {
    type filter hook input priority filter; policy drop;
    iif "lo" accept
    ct state established,related accept
    iifname "eth1" meta mark 1 accept
    iifname "eth1" udp dport 67 accept
    iifname "eth1" icmp type echo-request accept
    iifname "eth0" udp sport 67 udp dport 68 accept
  }

  # Шлюз ничего не маршрутизирует: любой трафик гостей проходит только через xray.
  chain forward {
    type filter hook forward priority filter; policy drop;
  }

  chain output {
    type filter hook output priority filter; policy drop;
    oif "lo" accept
    oifname "eth1" accept
    ct state established,related accept
    oifname "eth0" meta l4proto { tcp, udp } ip daddr . th dport @vpn_ep accept
    oifname "eth0" ip daddr @dns_boot meta l4proto { tcp, udp } th dport 53 accept
    oifname "eth0" udp sport 68 udp dport 67 accept
  }
}
`;
}

function genServers(ws) {
  const lines = ['# адрес порт — точки, куда шлюзу разрешено подключаться'];
  for (const o of ws.vpn.outbounds) {
    try {
      const j = genOutbound(ws, o);
      const v = j.settings?.vnext?.[0] || j.settings || {};
      if (v.address) lines.push(`${v.address} ${v.port || 443}`);
    } catch (e) { /* ошибку покажет валидатор */ }
  }
  return lines.join('\n') + '\n';
}

function genDnsmasq(ws) {
  const sub = getH(ws, 'subnet'), gw = getH(ws, 'gwIp');
  const L = [
    '# VMForge: DHCP изолированной сети (DNS-сервер выключен: DNS гостей идёт через VPN)',
    'interface=eth1', 'bind-interfaces', 'except-interface=lo', 'port=0', 'dhcp-authoritative', 'dhcp-rapid-commit',
    `dhcp-range=${sub}.0,static,255.255.255.0,infinite`,
    `dhcp-range=${sub}.${getH(ws, 'dhcpFrom')},${sub}.${getH(ws, 'dhcpTo')},255.255.255.0,12h`,
    `dhcp-option=option:router,${gw}`,
    `dhcp-option=option:dns-server,${S(getH(ws, 'guestDns'))}`, '',
    `# шаблон`, `dhcp-host=${tplMac(ws)},${tplIp(ws)},infinite`,
  ];
  for (const p of ws.profiles) {
    const id = getP(ws, p, 'vmid');
    L.push(`# ${S(getP(ws, p, 'name'))}`);
    L.push(`dhcp-host=${getP(ws, p, 'mac')},set:p${id},${getP(ws, p, 'ip')},${S(getP(ws, p, 'hostname'))},infinite`);
    L.push(`dhcp-option=tag:p${id},option:dns-server,${S(getP(ws, p, 'dns'))}`);
  }
  return L.join('\n') + '\n';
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
    VIRTIOFS: psBool(T('virtiofs')), QGA: psBool(T('qga')), SPICE: psBool(T('spiceAgent')), NOUPDATES: psBool(T('noUpdates')),
    NOTELEMETRY: psBool(T('noTelemetry')), HIGHPERF: psBool(T('highPerf')),
  }).split('@@EXTRAPS@@').join(T('extraPs') || '# (нет)');
}

/* ---------- Windows: профиль ---------- */
function finalAction(c) { return bool(c.g('snapshot')) ? 'shutdown' : bool(c.g('reboot')) ? 'reboot' : 'none'; }

function genProfUnattend(ws, p) {
  const c = makeCtx(ws, p), g = c.g;
  const user = xmlE(S(g('user'))), pass = xmlE(g('password')), full = xmlE(S(g('fullName')));
  const loc = xmlE(g('locale'));
  const autologon = bool(g('autologon')) ? `
      <AutoLogon>
        <Password><Value>${pass}</Value><PlainText>true</PlainText></Password>
        <Enabled>true</Enabled>
        <LogonCount>9999</LogonCount>
        <Username>${user}</Username>
      </AutoLogon>` : '';
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- VMForge: профиль ${xmlE(S(g('name')))} (VMID ${g('vmid')}) -->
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
      <SystemLocale>${loc}</SystemLocale>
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
    NAME: S(g('name')), VMID: g('vmid'), DATE: new Date().toISOString().slice(0, 16).replace('T', ' '),
    TPLUSER: psq(S(c.T('installUser'))), MACHINEGUID: psq(S(g('machineGuid'))),
    NOIPV6: psBool(g('noIpv6')), NOTELEMETRY: psBool(g('noTelemetry')),
    GPUNAME: psq(S(g('gpuName'))), EXTEND: psBool(!!g('diskGrow')), FINAL: psq(finalAction(c)),
    SHAREURL: psq(opt.shareUrl || ''), SHARELETTER: psq(opt.shareLetter || ''),
  }).split('@@EXTRAPS@@').join(g('extraPs') || '# (нет)');
}

/* ---------- профиль: параметры qm ---------- */
function qemuArgs(c) {
  const g = c.g, parts = [];
  const cores = +g('cores'), thr = +g('threads'), vcpu = cores * thr;
  const model = S(g('cpuModel')), hideHv = bool(g('hideHv'));
  if (model || hideHv) {
    const f = ['host'];
    if (model) f.push('model-id=' + QV(model));
    if (bool(g('kvmHidden'))) f.push('kvm=off');
    if (hideHv) f.push('-hypervisor');
    else { f.push(...HV_FLAGS); if (alnum(g('hvVendor'))) f.push('hv-vendor-id=' + alnum(g('hvVendor')).slice(0, 12)); }
    parts.push(`-cpu "${f.join(',')}"`);
  }
  if (thr > 1) parts.push(`-smp "${vcpu},sockets=1,cores=${cores},threads=${thr},maxcpus=${vcpu}"`);
  const sm = (type, pairs) => {
    const kv = pairs.filter(([, v]) => v !== '' && v !== undefined && v !== null && v !== 0).map(([k, v]) => k + '=' + QV(v));
    if (kv.length) parts.push(`-smbios "type=${type},${kv.join(',')}"`);
  };
  sm(0, [['vendor', g('biosVendor')], ['version', g('biosVersion')], ['date', g('biosDate')]]);
  sm(2, [['manufacturer', g('boardMfr')], ['product', g('boardProduct')], ['version', g('boardVersion')], ['serial', g('boardSerial')]]);
  sm(3, [['manufacturer', g('chassisMfr')], ['serial', g('chassisSerial')]]);
  if (model || g('cpuMfr')) sm(4, [['sock_pfx', g('cpuSocket')], ['manufacturer', g('cpuMfr')], ['version', model], ['max-speed', +g('cpuSpeed') || ''], ['current-speed', +g('cpuSpeed') || '']]);
  sm(17, [['manufacturer', g('ramMfr')], ['part', g('ramPart')], ['serial', g('ramSerial')], ['speed', +g('ramSpeed') || '']]);
  const oem = String(g('oemStrings') || '').split(';').map(s => s.trim()).filter(Boolean);
  if (oem.length) parts.push(`-smbios "type=11,${oem.map(v => 'value=' + QV(v)).join(',')}"`);
  return parts.join(' ');
}

function profileBash(ws, p) {
  const c = makeCtx(ws, p), g = c.g;
  const id = +g('vmid');
  const cores = +g('cores'), thr = +g('threads');
  const set = [], del = [];
  const A = (k, v) => set.push(`--${k} ${shq(v)}`);
  A('name', S(g('name')));
  A('sockets', 1); A('cores', cores * thr); A('numa', 0);
  A('memory', +g('memory')); A('balloon', 0);
  let cpu = 'host';
  if (bool(g('kvmHidden'))) cpu += ',hidden=1';
  if (alnum(g('hvVendor'))) cpu += ',hv-vendor-id=' + alnum(g('hvVendor')).slice(0, 12);
  A('cpu', cpu);
  const s1 = ['uuid=' + S(g('sysUuid'))];
  let any = false;
  for (const [k, f] of [['manufacturer', 'sysMfr'], ['product', 'sysProduct'], ['version', 'sysVersion'], ['serial', 'sysSerial'], ['sku', 'sysSku'], ['family', 'sysFamily']]) {
    const v = S(g(f)); if (v) { s1.push(k + '=' + b64(v)); any = true; }
  }
  if (any) s1.push('base64=1');
  A('smbios1', s1.join(','));
  A('net0', `${g('nicModel')}=${String(g('mac')).toUpperCase()},bridge=${getH(ws, 'bridge')},firewall=0`);
  A('vga', g('vga') === 'none' ? 'none' : `${g('vga')},memory=${+g('vram') || 32}${bool(g('vncClip')) ? ',clipboard=vnc' : ''}`);
  const args = qemuArgs(c);
  if (args) A('args', args); else del.push('args');
  if (g('pciAddr')) {
    let h = `${S(g('pciAddr'))},pcie=1`;
    if (bool(g('pciPrimary'))) h += ',x-vga=1';
    if (g('pciVendor')) h += ',vendor-id=' + S(g('pciVendor'));
    if (g('pciDevice')) h += ',device-id=' + S(g('pciDevice'));
    A('hostpci0', h);
  } else del.push('hostpci0');
  A('agent', bool(c.T('qga')) ? 1 : 0);
  A('onboot', 0);
  A('tags', 'vmforge;' + alnum(getP(ws, p, 'outbound')).toLowerCase());
  const desc = [`VMForge профиль · ${presetOf(g('preset')).label}`, `VPN-выход: ${g('outbound')} · IP ${g('ip')} · ${g('hostname')} / ${g('user')}`, g('notes')].filter(Boolean).join('\n');
  A('description', desc);

  const bus = g('diskBus');
  const serial = encodeURIComponent(S(g('diskSerial')).slice(0, 20));
  let dopts;
  if (bus === 'sata') dopts = `serial=${serial},model=${encodeURIComponent(S(g('diskModel')).slice(0, 40))}`;
  else {
    const w = S(g('diskModel')).split(/\s+/);
    dopts = `serial=${serial},vendor=${scsiStr(w[0], 8)},product=${scsiStr(w.slice(1).join(' ') || w[0], 16)},iothread=1`;
  }
  if (bool(g('ssd'))) dopts += ',ssd=1';
  dopts += ',discard=on';

  return `
# ---------------------------------------------------------------- профиль ${id}
prof_${id}() {
  P_VMID=${id}
  P_NAME=${shq(S(g('name')))}
  P_LABEL=${shq(`${S(g('name'))} · ${presetOf(g('preset')).label.split(' (')[0]} · ${g('outbound')} · ${g('ip')}`)}
  P_CLONE=${g('clone') === 'full' ? 'full' : 'linked'}
  P_START=${bool(g('startAfter')) ? 1 : 0}
  P_SNAPSHOT=${bool(g('snapshot')) ? 1 : 0}
  P_SHARE=${bool(g('share')) && bool(getH(ws, 'shareOn')) ? 1 : 0}
  P_BUS=${bus}
  P_DISKOPTS=${shq(dopts)}
  P_GROW=${shq(+g('diskGrow') || '')}
  P_SET=(
    ${set.join('\n    ')}
  )
  P_DEL=(${del.join(' ')})
}
emit_p${id}_unattend() {
cat <<'VMF_EOF'
${genProfUnattend(ws, p)}VMF_EOF
}
emit_p${id}_ps1() {
cat <<'VMF_EOF'
${genProfPs1(ws, p)}VMF_EOF
}
`;
}

/* ---------- установщик целиком ---------- */
function genInstaller(ws) {
  const c = makeCtx(ws), H = c.H, T = c.T, V = c.V;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const node = H('node') === '$(hostname)' ? '"$(hostname)"' : shq(S(H('node')));
  const tags = ws.vpn.outbounds.map(o => shq(obTag(ws, o)));
  const ids = ws.profiles.map(p => +getP(ws, p, 'vmid'));
  const wan = H('gwWan') === 'dhcp' ? 'ip=dhcp' : `ip=${S(H('gwWan'))}${H('gwWanGw') ? ',gw=' + S(H('gwWanGw')) : ''}`;
  const heredoc = (name, body) => `emit_${name}() {\ncat <<'VMF_EOF'\n${body.endsWith('\n') ? body : body + '\n'}VMF_EOF\n}\n`;

  for (const body of [genXray(ws), genTplPrep(ws)]) if (/^VMF_EOF$/m.test(body)) throw new Error('Строка VMF_EOF внутри данных недопустима');

  const cfg = `#!/usr/bin/env bash
# =====================================================================
#  VMForge — установщик изолированных тестовых ВМ для Proxmox VE
#  Сгенерировано: ${now} · профилей: ${ids.length} · VPN-выходов: ${tags.length}
#
#  Запуск на хосте Proxmox от root:
#     bash vmforge-install.sh            — интерактивное меню
#     bash vmforge-install.sh help       — список команд
#
#  ВНИМАНИЕ: файл содержит ключи VPN и пароли профилей. Не публикуйте его.
# =====================================================================
set -Eeuo pipefail
export LC_ALL=C.UTF-8 LANG=C.UTF-8

VMF_GEN=${shq(now)}
WORK=/var/lib/vmforge

# ---------- хост ----------
NODE=${node}
HOST_CPU=${shq(H('hostCpu'))}
VM_STORAGE=${shq(S(H('vmStorage')))}
ISO_STORAGE=${shq(S(H('isoStorage')))}
SNIP_STORAGE=${shq(S(H('snippetStorage')))}
UPLINK=${shq(S(H('uplink')))}
BRIDGE=${shq(S(H('bridge')))}
SUBNET=${shq(S(H('subnet')))}
ISOLATE=${bool(H('isolateGuests')) ? 1 : 0}

# ---------- шлюз ----------
GW_ID=${+H('gwId')}
GW_NAME=${shq(S(H('gwName')))}
GW_IP=${shq(S(H('gwIp')))}
GW_WAN=${shq(wan)}
GW_MEM=${+H('gwMemory')}
GW_CORES=${+H('gwCores')}
GW_DISK=${+H('gwDisk')}
CT_TEMPLATE=${shq(S(H('ctTemplate')))}
BOOT_DNS=${shq(S(V('bootstrapDns')))}
XRAY_VERSION=${shq(S(V('xrayVersion')))}
OB_TAGS=(${tags.join(' ')})

# ---------- общая папка ----------
SHARE_ON=${bool(H('shareOn')) ? 1 : 0}
SHARE_PATH=${shq(S(H('sharePath')))}
SHARE_ID=${shq(S(H('shareId')))}
SMB_ON=${bool(H('shareOn')) && bool(H('smbOn')) ? 1 : 0}
SMB_USER=${shq(S(H('smbUser')))}

# ---------- золотой образ ----------
TPL_ID=${+T('vmid')}
TPL_NAME=${shq(S(T('name')))}
TPL_MAC=${shq(tplMac(ws))}
WIN_ISO=${shq(S(T('winIso')))}
VIRTIO_ISO=${shq(S(T('virtioIso')))}
TPL_DISK=${+T('diskSize')}
TPL_BUS=${shq(T('diskBus'))}
TPL_CORES=${+T('cores')}
TPL_MEM=${+T('memory')}

# ---------- профили ----------
PROFILES=(${ids.join(' ')})
`;

  let out = cfg + '\n# ===================================================== встроенные файлы\n';
  out += heredoc('gw_xray', genXray(ws));
  out += heredoc('gw_nft', genNft(ws));
  out += heredoc('gw_dnsmasq', genDnsmasq(ws));
  out += heredoc('gw_servers', genServers(ws));
  out += heredoc('gw_fw', fill(TEMPLATE('t-gw-fw'), {}));
  out += heredoc('gw_units', fill(TEMPLATE('t-gw-units'), {}));
  out += heredoc('hook', fill(TEMPLATE('t-hook'), { BRIDGE: S(H('bridge')) }));
  out += heredoc('tpl_unattend', genTplUnattend(ws));
  out += heredoc('tpl_prep', genTplPrep(ws));
  out += ws.profiles.map(p => profileBash(ws, p)).join('');
  out += '\n# ===================================================== логика\n';
  out += TEMPLATE('t-installer-lib');
  return out.replace(/\r\n/g, '\n');
}

/* ---------- все файлы для предпросмотра ---------- */
function genAll(ws) {
  const files = [];
  const add = (path, lang, fn) => { try { files.push({ path, lang, text: fn() }); } catch (e) { files.push({ path, lang, text: '# Ошибка генерации: ' + e.message, error: true }); } };
  add('vmforge-install.sh', 'bash', () => genInstaller(ws));
  add('gateway/config.json', 'json', () => genXray(ws));
  add('gateway/nft.conf', 'nft', () => genNft(ws));
  add('gateway/dnsmasq.conf', 'ini', () => genDnsmasq(ws));
  add('template/Autounattend.xml', 'xml', () => genTplUnattend(ws));
  add('template/template-prep.ps1', 'ps1', () => genTplPrep(ws));
  for (const p of ws.profiles) {
    const n = S(getP(ws, p, 'name'));
    add(`profiles/${n}/qm.sh`, 'bash', () => profileBash(ws, p).split('emit_p')[0]);
    add(`profiles/${n}/Unattend.xml`, 'xml', () => genProfUnattend(ws, p));
    add(`profiles/${n}/profile.ps1`, 'ps1', () => genProfPs1(ws, p));
  }
  return files;
}
