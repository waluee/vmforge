// VMForge — генераторы для локального запуска на QEMU (VMForge Desktop, Windows + WHPX).
// Здесь только то, что зависит от профиля: аппаратный «отпечаток», файлы автонастройки
// и конфигурация шлюза. Пути, порты и ускоритель подставляет программа (C#).
'use strict';

const LOCAL_NET = {
  wanMac: '52:54:00:76:00:01',     // шлюз → интернет (user-net QEMU)
  lanMac: '52:54:00:76:00:02',     // шлюз → изолированная сеть ВМ
  sharePort: 8080,                 // WebDAV общей папки внутри изолированной сети
  hostIp: '10.0.2.2',              // этот ПК, как его видит шлюз через user-net
  mcpFrom: 47781, mcpTo: 47796,    // MCP-серверы ПК; какой машине какой порт можно, решает коммутатор программы
  uplinkFrom: 47800,               // прямой выход мимо VPN этого ПК: программа соединяет порт с сервером сама
};

const qo = v => String(v ?? '').replace(/,/g, ',,');   // значение опции QEMU (массив аргументов, без shell)
const NIC_DEV = { e1000e: 'e1000e', e1000: 'e1000', rtl8139: 'rtl8139', virtio: 'virtio-net-pci' };

function localSmbios(g) {
  const out = [];
  const sm = (type, pairs) => {
    const kv = pairs.filter(([, v]) => v !== '' && v !== undefined && v !== null && v !== 0).map(([k, v]) => k + '=' + qo(v));
    if (kv.length) out.push('-smbios', `type=${type},${kv.join(',')}`);
  };
  const model = String(g('cpuModel') || '').trim();
  sm(0, [['vendor', g('biosVendor')], ['version', g('biosVersion')], ['date', g('biosDate')]]);
  sm(1, [['manufacturer', g('sysMfr')], ['product', g('sysProduct')], ['version', g('sysVersion')], ['serial', g('sysSerial')], ['sku', g('sysSku')], ['family', g('sysFamily')]]);
  sm(2, [['manufacturer', g('boardMfr')], ['product', g('boardProduct')], ['version', g('boardVersion')], ['serial', g('boardSerial')]]);
  sm(3, [['manufacturer', g('chassisMfr')], ['serial', g('chassisSerial')]]);
  if (model || g('cpuMfr')) sm(4, [['sock_pfx', g('cpuSocket')], ['manufacturer', g('cpuMfr')], ['version', model], ['max-speed', +g('cpuSpeed') || ''], ['current-speed', +g('cpuSpeed') || '']]);
  sm(17, [['manufacturer', g('ramMfr')], ['part', g('ramPart')], ['serial', g('ramSerial')], ['speed', +g('ramSpeed') || '']]);
  const oem = String(g('oemStrings') || '').split(';').map(s => s.trim()).filter(Boolean);
  if (oem.length) out.push('-smbios', `type=11,${oem.map(v => 'value=' + qo(v)).join(',')}`);
  return out;
}

function localDiskDev(bus, model, serial, ssd, bootindex) {
  const rr = ssd ? ',rotation_rate=1' : '';
  if (bus === 'scsi') return ['-device', 'virtio-scsi-pci,id=scsi0', '-device', `scsi-hd,drive=d0,bus=scsi0.0,product=${qo(String(model).slice(0, 16))},serial=${qo(serial)}${rr},bootindex=${bootindex}`];
  return ['-device', `ide-hd,drive=d0,bus=ide.0${model ? ',model=' + qo(String(model).slice(0, 40)) : ''}${serial ? ',serial=' + qo(String(serial).slice(0, 20)) : ''}${rr},bootindex=${bootindex}`];
}

function localVga(vga, vram) {
  const mb = Math.max(4, Math.min(256, 2 ** Math.round(Math.log2(+vram || 32))));
  if (vga === 'virtio') return ['-vga', 'none', '-device', 'virtio-vga'];
  if (vga === 'qxl') return ['-vga', 'none', '-device', `qxl-vga,vgamem_mb=${mb}`];
  return ['-vga', 'none', '-device', 'VGA'];   // «Авто» и стандартный: адаптер и размер экрана подставляет программа
}

/* ---------- ВМ из профиля ---------- */
// {CPU} — базовая модель процессора из настроек программы; диск d0, сеть n0 и остальное добавляет программа.
function localVmSpec(ws, p) {
  const c = makeCtx(ws, p), g = c.g;
  const cores = Math.max(1, +g('cores') || 2), thr = Math.max(1, +g('threads') || 1), vcpu = cores * thr;
  const cpu = ['{CPU}'];
  const model = String(g('cpuModel') || '').trim();
  if (model) cpu.push('model-id=' + qo(model));
  if (bool(g('hideHv'))) cpu.push('-hypervisor');
  const args = [
    '-cpu', cpu.join(','),
    '-smp', `${vcpu},sockets=1,cores=${cores},threads=${thr},maxcpus=${vcpu}`,
    '-m', String(+g('memory') || 4096),
    '-uuid', String(g('sysUuid')),
    ...localSmbios(g),
    ...localDiskDev(g('diskBus'), g('diskModel'), g('diskSerial'), bool(g('ssd')), 1),
    '-device', `${NIC_DEV[g('nicModel')] || 'e1000e'},netdev=n0,mac=${String(g('mac')).toLowerCase()}`,
    ...localVga(g('vga'), g('vram')),
    '-rtc', 'base=localtime',
  ];
  const share = bool(getH(ws, 'shareOn')) && bool(g('share'));
  const letter = String(getH(ws, 'shareLetter') || 'S').toUpperCase();
  const shareUrl = share ? `\\\\${getH(ws, 'gwIp')}@${LOCAL_NET.sharePort}\\DavWWWRoot` : '';
  const unattend = genProfUnattend(ws, p);
  return {
    id: p.id, name: String(g('name')), hostname: String(g('hostname')), preset: presetOf(g('preset')).label,
    ip: String(g('ip')), mac: String(g('mac')), outbound: String(g('outbound') || ''),
    memory: +g('memory') || 4096, vcpu, cpuModel: model,
    clone: g('clone'), diskGrow: +g('diskGrow') || 0, start: bool(g('startAfter')),
    snapshot: bool(g('snapshot')), clipboard: bool(g('vncClip')), video: g('vga'), sound: bool(g('sound')), mic: bool(g('sound')) && bool(g('mic')), share, shareLetter: letter,
    args,
    // флешка VMFORGE: читается Windows на этапе specialize при первом запуске клона
    files: { 'Unattend.xml': unattend, 'Autounattend.xml': unattend, 'profile.ps1': genProfPs1(ws, p, { shareUrl, shareLetter: letter }) },
    profile: clone(p),
  };
}

/* ---------- золотой образ ---------- */
function localTplSpec(ws) {
  const T = makeCtx(ws).T;
  const cores = Math.max(1, +T('cores') || 4);
  return {
    name: String(T('name')), edition: String(T('edition')),
    iso: String(T('winIsoPath') || ''), virtio: String(T('virtioPath') || ''),
    diskSize: +T('diskSize') || 64, video: 'auto', net: T('tplNet'), mac: tplMac(ws).toLowerCase(), ip: tplIp(ws),
    needVirtio: [T('drvNet'), T('drvScsi'), T('drvGpu'), T('qga'), T('spiceAgent')].some(bool),
    args: [
      '-cpu', '{CPU}',
      '-smp', `${cores},sockets=1,cores=${cores},threads=1,maxcpus=${cores}`,
      '-m', String(+T('memory') || 4096),
      ...localDiskDev(T('diskBus'), '', '', true, 1),
      '-device', `e1000e,netdev=n0,mac=${tplMac(ws).toLowerCase()}`,
      ...localVga('std', 32),
      '-rtc', 'base=localtime',
    ],
    // флешка VMFTOOLS: ответы установщику + подготовка образа
    files: { 'Autounattend.xml': genTplUnattend(ws, { labConfig: true }), 'template-prep.ps1': genTplPrep(ws) },
  };
}

/* ---------- VPN-шлюз ---------- */
function localShareIps(ws) {
  if (!bool(getH(ws, 'shareOn'))) return [];
  return ws.profiles.filter(p => bool(getP(ws, p, 'share'))).map(p => getP(ws, p, 'ip'));
}

/** Серверы, до которых программа доведёт соединение через сетевую карту: [порт, адрес, порт сервера]. */
function localUplinks(ws, direct) {
  if (!direct) return [];
  return ws.vpn.outbounds.map((o, i) => {
    try { const j = genOutbound(ws, o), a = j.settings || {}; return a.address ? { tag: j.tag, port: LOCAL_NET.uplinkFrom + i, host: String(a.address), to: +a.port || 443 } : null; } catch (e) { return null; }
  }).filter(Boolean);
}

function localXray(ws, davPort, direct) {
  const j = JSON.parse(genXray(ws));
  for (const u of localUplinks(ws, direct)) {
    const o = j.outbounds.find(x => x.tag === u.tag), ss = o.streamSettings || {};
    o.settings.address = LOCAL_NET.hostIp; o.settings.port = u.port;
    // без явного имени xray взял бы его из адреса, а адрес теперь другой
    for (const k of ['tlsSettings', 'realitySettings']) if (ss[k] && !ss[k].serverName) ss[k].serverName = u.host;
    for (const k of ['wsSettings', 'httpupgradeSettings', 'xhttpSettings']) if (ss[k] && !ss[k].host) ss[k].host = (ss.tlsSettings || ss.realitySettings || {}).serverName || u.host;
    if (ss.grpcSettings && !ss.grpcSettings.authority) ss.grpcSettings.authority = (ss.tlsSettings || ss.realitySettings || {}).serverName || u.host;
  }
  for (let p = LOCAL_NET.mcpFrom; p <= LOCAL_NET.mcpTo; p++) j.inbounds.push({ tag: 'mcp-' + p, listen: getH(ws, 'gwIp'), port: p, protocol: 'dokodemo-door', settings: { address: LOCAL_NET.hostIp, port: p, network: 'tcp' } });
  j.outbounds.push({ tag: 'mcp-out', protocol: 'freedom' });
  j.routing.rules.unshift({ type: 'field', inboundTag: j.inbounds.filter(x => /^mcp-/.test(x.tag)).map(x => x.tag), outboundTag: 'mcp-out' });
  if (localShareIps(ws).length) {
    // Общая папка: шлюз пересылает 10.77.0.1:8080 на WebDAV-сервер программы на этом ПК
    j.inbounds.push({ tag: 'share-in', listen: getH(ws, 'gwIp'), port: LOCAL_NET.sharePort, protocol: 'dokodemo-door', settings: { address: LOCAL_NET.hostIp, port: davPort, network: 'tcp' } });
    j.outbounds.push({ tag: 'share-out', protocol: 'freedom' });
    j.routing.rules.unshift({ type: 'field', inboundTag: ['share-in'], outboundTag: 'share-out' });
  }
  return JSON.stringify(j, null, 2) + '\n';
}

function localNft(ws, davPort) {
  const gw = getH(ws, 'gwIp'), dns = String(getV(ws, 'bootstrapDns') || '1.1.1.1').split(/[\s,]+/).filter(x => /^[\d.]+$/.test(x));
  const ips = localShareIps(ws);
  return `#!/usr/sbin/nft -f
# VMForge: kill-switch и прозрачный прокси локального шлюза. @LAN@/@WAN@ подставляет apply.sh.
flush ruleset

table inet vmforge {
  set vpn_ep { type ipv4_addr . inet_service; flags interval; }
  set share_src { type ipv4_addr; flags interval;${ips.length ? ` elements = { ${ips.join(', ')} }` : ''} }

  chain prerouting {
    type filter hook prerouting priority mangle; policy accept;
    iifname "@LAN@" meta nfproto ipv6 drop
    iifname "@LAN@" ip daddr { ${gw}, 255.255.255.255, 224.0.0.0/4 } return
    iifname "@LAN@" meta l4proto { tcp, udp } meta mark set 1 tproxy ip to 127.0.0.1:12345 accept
    iifname "@LAN@" drop
  }

  chain input {
    type filter hook input priority filter; policy drop;
    iif "lo" accept
    ct state established,related accept
    iifname "@LAN@" meta mark 1 accept
    iifname "@LAN@" udp dport 67 accept
    iifname "@LAN@" icmp type echo-request accept
    iifname "@LAN@" tcp dport ${LOCAL_NET.sharePort} ip saddr @share_src accept
    iifname "@LAN@" tcp dport ${LOCAL_NET.mcpFrom}-${LOCAL_NET.mcpTo} accept
    iifname "@WAN@" udp sport 67 udp dport 68 accept
  }

  # Шлюз ничего не маршрутизирует: любой трафик ВМ проходит только через xray.
  chain forward {
    type filter hook forward priority filter; policy drop;
  }

  chain output {
    type filter hook output priority filter; policy drop;
    oif "lo" accept
    oifname "@LAN@" accept
    ct state established,related accept
    oifname "@WAN@" meta l4proto { tcp, udp } ip daddr . th dport @vpn_ep accept
${dns.map(d => `    oifname "@WAN@" ip daddr ${d} meta l4proto { tcp, udp } th dport 53 accept`).join('\n')}
    oifname "@WAN@" udp sport 68 udp dport 67 accept
    oifname "@WAN@" ip daddr ${LOCAL_NET.hostIp} tcp dport { ${davPort}, ${LOCAL_NET.mcpFrom}-${LOCAL_NET.mcpTo} } accept
  }
}
`;
}

function localNetworkd(ws) {
  const sub = getH(ws, 'subnet'), gw = getH(ws, 'gwIp');
  const from = +getH(ws, 'dhcpFrom'), to = +getH(ws, 'dhcpTo');
  const dns = String(getH(ws, 'guestDns')).split(/[\s,]+/).filter(Boolean).join(' ');
  const leases = [`# шаблон\n[DHCPServerStaticLease]\nMACAddress=${tplMac(ws).toLowerCase()}\nAddress=${tplIp(ws)}`];
  for (const p of ws.profiles) leases.push(`# ${S(getP(ws, p, 'name'))}\n[DHCPServerStaticLease]\nMACAddress=${String(getP(ws, p, 'mac')).toLowerCase()}\nAddress=${getP(ws, p, 'ip')}`);
  return {
    '05-vmforge-wan.network': `[Match]\nMACAddress=${LOCAL_NET.wanMac}\n\n[Network]\nDHCP=ipv4\nIPv6AcceptRA=no\nLinkLocalAddressing=no\n\n[DHCPv4]\nUseDNS=no\nUseNTP=no\n`,
    '05-vmforge-lan.network': `[Match]\nMACAddress=${LOCAL_NET.lanMac}\n\n[Link]\nRequiredForOnline=no\n\n[Network]\nAddress=${gw}/24\nDHCPServer=yes\nIPv6AcceptRA=no\nLinkLocalAddressing=no\nConfigureWithoutCarrier=yes\n\n[DHCPServer]\nPoolOffset=${from}\nPoolSize=${Math.max(1, to - from + 1)}\nEmitDNS=yes\nDNS=${dns}\nEmitRouter=yes\nDefaultLeaseTimeSec=43200\n\n${leases.join('\n\n')}\n`,
  };
}

function localGwApply(ws) {
  const ver = String(getV(ws, 'xrayVersion') || 'latest').trim();
  const dns = String(getV(ws, 'bootstrapDns') || '1.1.1.1').split(/[\s,]+/).filter(x => /^[\d.]+$/.test(x));
  return `#!/bin/sh
# VMForge: применяет конфигурацию шлюза с диска CIDATA при каждой загрузке.
set -u
SRC=/mnt/vmf/vmforge
XRAY_VERSION='${S(ver)}'
log() { echo "VMFORGE: $*"; echo "VMFORGE: $*" > /dev/ttyS0 2>/dev/null; }
ifname() { for d in /sys/class/net/*; do [ "$(cat "$d/address" 2>/dev/null)" = "$1" ] && basename "$d" && return; done; }

log "apply: начало"
WAN=$(ifname ${LOCAL_NET.wanMac}); LAN=$(ifname ${LOCAL_NET.lanMac})
[ -n "$WAN" ] && [ -n "$LAN" ] || { log "ERROR: не найдены сетевые интерфейсы (wan=$WAN lan=$LAN)"; exit 1; }

# службы (обновляются вместе с конфигурацией)
cp "$SRC"/units/*.service /etc/systemd/system/ && systemctl daemon-reload

# /boot/efi шлюзу после загрузки не нужен: медленный старт не должен уводить систему в аварийный режим
if awk '$2=="/boot/efi" && $4 !~ /nofail/ {f=1} END {exit !f}' /etc/fstab; then
  awk 'BEGIN {OFS="\t"} $2=="/boot/efi" && $4 !~ /nofail/ {$4=$4",nofail,x-systemd.device-timeout=15s"} {print}' /etc/fstab > /etc/fstab.vmf && cat /etc/fstab.vmf > /etc/fstab
  rm -f /etc/fstab.vmf; systemctl daemon-reload
fi

# сеть: systemd-networkd, DHCP-сервер для ВМ
mkdir -p /etc/systemd/network /etc/vmforge /usr/local/etc/xray
cp "$SRC"/network/*.network /etc/systemd/network/
printf '%s\\n' ${dns.map(d => `'nameserver ${d}'`).join(' ')} > /etc/resolv.conf.vmforge
systemctl disable -q --now systemd-resolved 2>/dev/null
rm -f /etc/resolv.conf; cp /etc/resolv.conf.vmforge /etc/resolv.conf
systemctl enable -q systemd-networkd 2>/dev/null
systemctl restart systemd-networkd
sysctl -q -w net.ipv4.ip_forward=0
for k in all default "$WAN" "$LAN"; do sysctl -q -w "net.ipv6.conf.$k.disable_ipv6=1" 2>/dev/null; done
for i in $(seq 1 30); do ip -4 addr show dev "$WAN" | grep -q 'inet ' && break; sleep 1; done

# пакеты (только при первом запуске; до включения kill-switch шлюз всё равно ничего не маршрутизирует)
if ! command -v nft >/dev/null 2>&1; then
  log "установка nftables…"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nftables >/dev/null || log "ERROR: не удалось установить nftables"
fi

# kill-switch
sed -e "s/@WAN@/$WAN/g" -e "s/@LAN@/$LAN/g" "$SRC/nft.conf" > /etc/vmforge/nft.conf
ip rule show | grep -q 'fwmark 0x1 lookup 100' || ip rule add fwmark 1 table 100
ip route replace local 0.0.0.0/0 dev lo table 100
nft -f /etc/vmforge/nft.conf || { log "ERROR: nft отклонил правила"; nft flush ruleset; nft add table inet vmforge; nft add chain inet vmforge f '{ type filter hook forward priority 0; policy drop; }'; exit 1; }

# xray (скачивается один раз; на это время шлюзу временно открыт выход наружу — ВМ он не даётся)
CUR=$(/usr/local/bin/xray version 2>/dev/null | awk 'NR==1 {print "v"$2}')
if [ ! -x /usr/local/bin/xray ] || { [ "$XRAY_VERSION" != latest ] && [ "$CUR" != "v\${XRAY_VERSION#v}" ]; }; then
  log "загрузка xray $XRAY_VERSION…"
  nft insert rule inet vmforge output oifname "$WAN" accept
  if [ "$XRAY_VERSION" = latest ]; then U=https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-64.zip
  else U="https://github.com/XTLS/Xray-core/releases/download/$XRAY_VERSION/Xray-linux-64.zip"; fi
  rm -rf /tmp/xray /tmp/xray.zip
  if curl -fsSL --retry 3 -o /tmp/xray.zip "$U" && curl -fsSL --retry 3 -o /tmp/xray.dgst "$U.dgst"; then
    want=$(grep -i 'SHA2-256' /tmp/xray.dgst | awk '{print $2}'); got=$(sha256sum /tmp/xray.zip | awk '{print $1}')
    if [ -n "$want" ] && [ "$want" = "$got" ]; then
      python3 -c "import zipfile; zipfile.ZipFile('/tmp/xray.zip').extractall('/tmp/xray')" && install -m 0755 /tmp/xray/xray /usr/local/bin/xray && log "xray установлен"
    else log "ERROR: контрольная сумма xray не совпала"; fi
  else log "ERROR: не удалось скачать xray"; fi
  nft -f /etc/vmforge/nft.conf
fi

# точки выхода: IP:порт VLESS-серверов
n=0
while read -r host port; do
  case "$host" in ''|\\#*) continue;; esac
  if echo "$host" | grep -Eq '^[0-9]+(\\.[0-9]+){3}$'; then ips=$host; else ips=$(getent ahostsv4 "$host" | awk '{print $1}' | sort -u); fi
  [ -z "$ips" ] && log "WARN: не удалось разрешить $host"
  for ip in $ips; do nft add element inet vmforge vpn_ep "{ $ip . \${port:-443} }" && n=$((n+1)); done
done < "$SRC/servers.list"

cp "$SRC/config.json" /usr/local/etc/xray/config.json
if [ -x /usr/local/bin/xray ]; then
  if /usr/local/bin/xray run -test -c /usr/local/etc/xray/config.json >/tmp/xray-test.log 2>&1; then
    systemctl restart vmforge-xray.service
    sleep 1
    log "lan: $(ip -br addr show dev "$LAN" | tr -s ' ') · dhcp-сервер: $(ss -Hlun 'sport = :67' | wc -l) сокет(ов)"
    log "READY xray=$(systemctl is-active vmforge-xray.service) endpoints=$n lan=$LAN wan=$WAN"
  else
    log "ERROR: xray отклонил конфигурацию: $(tail -n 3 /tmp/xray-test.log | tr '\\n' ' ')"
  fi
else
  log "ERROR: xray не установлен — у ВМ не будет интернета"
fi
`;
}

function localGwFiles(ws, env) {
  const davPort = +env.davPort || 47731, ups = localUplinks(ws, env.direct);
  const dns = String(getV(ws, 'bootstrapDns') || '1.1.1.1').split(/[\s,]+/).find(x => /^[\d.]+$/.test(x)) || '1.1.1.1';
  const units = {
    'vmforge-apply.service': `[Unit]\nDescription=VMForge: apply gateway config\nAfter=local-fs.target\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/sh -c 'mkdir -p /mnt/vmf; mountpoint -q /mnt/vmf || mount -t vfat -o ro LABEL=CIDATA /mnt/vmf; exec sh /mnt/vmf/vmforge/apply.sh'\n\n[Install]\nWantedBy=multi-user.target\n`,
    'vmforge-xray.service': `[Unit]\nDescription=VMForge: xray (VLESS)\nAfter=network.target\n\n[Service]\nExecStart=/usr/local/bin/xray run -c /usr/local/etc/xray/config.json\nRestart=always\nRestartSec=3\nLimitNOFILE=65535\n\n[Install]\nWantedBy=multi-user.target\n`,
  };
  const ind = t => t.replace(/\n$/, '').split('\n').map(l => '      ' + l).join('\n');
  const userData = `#cloud-config
hostname: vmforge-gw
ssh_pwauth: false
disable_root: true
package_update: false
package_upgrade: false
write_files:
${Object.entries(units).map(([n, t]) => `  - path: /etc/systemd/system/${n}\n    permissions: '0644'\n    content: |\n${ind(t)}`).join('\n')}
runcmd:
  - [systemctl, daemon-reload]
  - [systemctl, disable, --now, apt-daily.timer, apt-daily-upgrade.timer]
  - [systemctl, enable, vmforge-xray.service]
  - [systemctl, enable, --now, vmforge-apply.service]
`;
  const files = {
    'meta-data': 'instance-id: vmforge-gw-1\nlocal-hostname: vmforge-gw\n',
    'user-data': userData,
    'network-config': `version: 2\nethernets:\n  wan:\n    match:\n      macaddress: '${LOCAL_NET.wanMac}'\n    dhcp4: true\n`,
    'vmforge/apply.sh': localGwApply(ws),
    'vmforge/config.json': localXray(ws, davPort, env.direct),
    'vmforge/nft.conf': localNft(ws, davPort),
    'vmforge/servers.list': ups.length ? ['# прямой выход через программу', ...ups.map(u => `${LOCAL_NET.hostIp} ${u.port}`)].join('\n') + '\n' : genServers(ws),
  };
  for (const [n, t] of Object.entries(localNetworkd(ws))) files['vmforge/network/' + n] = t;
  for (const [n, t] of Object.entries(units)) files['vmforge/units/' + n] = t;
  return {
    files, uplink: ups.length ? [dns, ...ups.map(u => `${u.port} ${u.host} ${u.to}`)] : [], wanMac: LOCAL_NET.wanMac, lanMac: LOCAL_NET.lanMac,
    memory: Math.max(192, +getH(ws, 'gwMemory') || 256), cores: Math.max(1, +getH(ws, 'gwCores') || 1),
    gwIp: getH(ws, 'gwIp'), outbounds: ws.vpn.outbounds.length, isolate: bool(getH(ws, 'isolateGuests')),
    shareDir: String(getH(ws, 'shareDir') || ''), shareOn: bool(getH(ws, 'shareOn')),
  };
}
