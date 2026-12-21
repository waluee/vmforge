// VMForge — модель данных: схемы полей, значения по умолчанию, рабочее пространство.
// Принцип: в объекте хранятся только явно заданные пользователем значения (obj.v).
// Пустое поле = используется рекомендуемое значение (field.d), его видно серым.
'use strict';

/* ---------- случайные значения ---------- */
const R = {
  int(n) { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; },
  pick(arr) { return arr[R.int(arr.length)]; },
  fmt(f) {
    const D = '0123456789', A = 'ABCDEFGHJKLMNPRSTUVWXYZ', X = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789', H = '0123456789ABCDEF';
    return f.replace(/[#AXH]/g, c => { const s = c === '#' ? D : c === 'A' ? A : c === 'X' ? X : H; return s[R.int(s.length)]; });
  },
  hex(n) { return R.fmt('H'.repeat(n)); },
  uuid() {
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  },
  mac(oui) { return (oui + ':' + R.hex(2) + ':' + R.hex(2) + ':' + R.hex(2)).toUpperCase(); },
};

/* ---------- утилиты ---------- */
// Внутри VMForge Desktop (локальные ВМ на QEMU) часть полей Proxmox не нужна и скрывается (only: 'pve' | 'local')
const VMF_LOCAL = typeof window !== 'undefined' && !!(window.chrome && window.chrome.webview);
const fieldOn = f => !f.only || (f.only === 'local') === VMF_LOCAL;
const fLabel = f => (VMF_LOCAL && f.ll) || f.l;
const fHint = f => (VMF_LOCAL && f.hl) || f.h;
const gTitle = f => VMF_LOCAL && f.gl !== undefined ? f.gl : f.g;
const isSet = v => v !== undefined && v !== null && v !== '';
const clone = o => JSON.parse(JSON.stringify(o));
const presetOf = key => HW_PRESETS[key] || HW_PRESETS['dell-optiplex-7090'];
const LAPTOP_CHASSIS = [8, 9, 10, 14, 31, 32];
const hostPrefix = ctx => LAPTOP_CHASSIS.includes(ctx.pr.chassis.type) ? 'LAPTOP-' : 'DESKTOP-';

function makeSeed(presetKey) {
  const pr = presetOf(presetKey);
  const disk = DISK_PRESETS[pr.disk] || DISK_PRESETS['samsung-870evo'];
  const ouiList = OUI[pr.ouiKey] || OUI.intel;
  return {
    preset: presetKey,
    sysSerial: R.fmt(SERIAL_FMT[pr.vendorKey] && !/ /.test(SERIAL_FMT[pr.vendorKey]) ? SERIAL_FMT[pr.vendorKey] : 'XXXXXXXXXXXX'),
    boardSerial: pr.vendorKey === 'dell' ? '/' + R.fmt('XXXXXXX') + '/CN' + R.fmt('###########') + '/' :
                 pr.vendorKey === 'lenovo' ? 'L1HF' + R.fmt('##X####') : R.fmt('XXXXXXXXXXXXXXX'),
    chassisSerial: R.fmt(pr.vendorKey === 'hp' ? 'CZC#####XX' : 'XXXXXXXXXX'),
    uuid: R.uuid().toUpperCase(),
    mac: R.mac(R.pick(ouiList)),
    diskSerial: R.fmt(disk.serialFmt).slice(0, 20),
    ramSerial: R.hex(8),
    machineGuid: R.uuid(),
    hostSuffix: R.fmt('XXXXXXX'),
    user: R.pick(FIRST_NAMES),
  };
}

/* ---------- схемы полей ----------
 k  — ключ, l — подпись, t — тип (text|num|sel|chk|area|pass), d — значение по умолчанию (или fn(ctx)),
 h  — подсказка, opts — варианты для sel (массив [value,label] или fn(ctx)), w — ширина (2 = во всю строку),
 show — fn(ctx) видимость, val — fn(value, ctx) → текст ошибки, warn — fn(value, ctx) → предупреждение
*/

const HOST_FIELDS = [
  { g: 'Proxmox-хост', gl: '' },
  { k: 'node', only: 'pve', l: 'Имя узла', t: 'text', d: '$(hostname)', h: 'Оставьте как есть — узел определится автоматически при запуске установщика.' },
  { k: 'hostCpu', only: 'pve', l: 'Процессор хоста', t: 'sel', d: 'intel', opts: [['intel', 'Intel'], ['amd', 'AMD']], h: 'Нужен, чтобы предупредить о несовпадении производителя CPU в профиле: CPUID-вендор подменить нельзя.' },
  { k: 'vmStorage', only: 'pve', l: 'Хранилище дисков ВМ', t: 'text', d: 'local-lvm', h: 'lvm-thin или zfs: связанные клоны там создаются мгновенно.' },
  { k: 'isoStorage', only: 'pve', l: 'Хранилище ISO/шаблонов', t: 'text', d: 'local', h: 'Хранилище типа dir с content iso,vztmpl,snippets.' },
  { k: 'snippetStorage', only: 'pve', l: 'Хранилище snippets', t: 'text', d: ctx => ctx.H('isoStorage'), h: 'Для hook-скрипта изоляции ВМ друг от друга.' },

  { g: 'Изолированная сеть (мост для VPN)', gl: 'Изолированная сеть ВМ' },
  { k: 'uplink', only: 'pve', l: 'Внешний мост (интернет)', t: 'text', d: 'vmbr0', h: 'Мост, через который шлюз ходит к VPN-серверу.' },
  { k: 'bridge', only: 'pve', l: 'Изолированный мост', t: 'text', d: 'vmbr9', val: v => /^vmbr\d+$/.test(v) ? null : 'Формат vmbrN', h: 'Создаётся без физических портов и без IP на хосте. Единственный выход из него — шлюз.' },
  { k: 'subnet', l: 'Подсеть /24', t: 'text', d: '10.77.0', val: v => /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v) ? null : 'Три октета, например 10.77.0', h: 'Внутренняя сеть тестовых машин.' },
  { k: 'dhcpFrom', l: 'Динамический DHCP с', t: 'num', d: 200, h: 'Машины без профиля получают адреса из этого диапазона.' },
  { k: 'dhcpTo', l: 'по', t: 'num', d: 250 },
  { k: 'guestDns', l: 'DNS для гостей', t: 'text', d: '1.1.1.1,8.8.8.8', h: 'Запросы к ним тоже уходят через VLESS — утечки DNS нет.' },
  { k: 'isolateGuests', l: 'Изолировать ВМ друг от друга', t: 'chk', d: true, hl: 'Машины видят только шлюз, но не друг друга (коммутатор программы не пересылает кадры между ВМ).', h: 'Включает port isolation на мосту: машины видят только шлюз.' },

  { g: 'Шлюз (LXC-контейнер с xray)', gl: 'VPN-шлюз (небольшая Linux-ВМ с xray)' },
  { k: 'gwId', only: 'pve', l: 'ID контейнера', t: 'num', d: 900 },
  { k: 'gwName', only: 'pve', l: 'Имя', t: 'text', d: 'vmforge-gw' },
  { k: 'gwIp', l: 'IP во внутренней сети', t: 'text', d: ctx => ctx.H('subnet') + '.1' },
  { k: 'gwWan', only: 'pve', l: 'IP на внешнем мосту', t: 'text', d: 'dhcp', h: 'dhcp или статика в виде 192.168.1.50/24' },
  { k: 'gwWanGw', only: 'pve', l: 'Шлюз внешней сети', t: 'text', d: '', h: 'Только для статического IP.', show: ctx => ctx.H('gwWan') !== 'dhcp' },
  { k: 'gwMemory', l: 'RAM, МБ', t: 'num', d: 256 },
  { k: 'gwCores', l: 'Ядер', t: 'num', d: 1 },
  { k: 'gwDisk', only: 'pve', l: 'Диск, ГБ', t: 'num', d: 2 },
  { k: 'ctTemplate', only: 'pve', l: 'Шаблон LXC', t: 'text', d: 'debian-12-standard', h: 'Берётся последняя версия из pveam.' },

  { g: 'Общая папка' },
  { k: 'shareOn', l: 'Общая папка (virtiofs)', ll: 'Общая папка', hl: 'Папка на этом ПК видна во всех ВМ как сетевой диск (WebDAV через шлюз). Перетаскивание файлов в окно ВМ тоже кладёт их сюда, в подпапку Inbox.', t: 'chk', d: true, h: 'Работает через драйвер, а не через сеть, поэтому изоляцию не нарушает. Нужен Proxmox VE 8.4+.' },
  { k: 'shareDir', only: 'local', path: true, l: 'Папка на этом ПК', t: 'text', d: '%USERPROFILE%\\VMForge\\Shared', w: 2, show: ctx => ctx.H('shareOn'), h: 'Можно использовать переменные окружения. Папка создаётся автоматически.' },
  { k: 'shareLetter', only: 'local', l: 'Буква диска в ВМ', t: 'text', d: 'S', show: ctx => ctx.H('shareOn'), val: v => /^[D-Za-z]$/.test(v) && !/^[a-cA-C]$/.test(v) ? null : 'Одна буква D…Z' },
  { k: 'sharePath', only: 'pve', l: 'Папка на хосте', t: 'text', d: '/srv/vmforge-share', show: ctx => ctx.H('shareOn') },
  { k: 'shareId', only: 'pve', l: 'ID маппинга', t: 'text', d: 'vmforge', show: ctx => ctx.H('shareOn') },
  { k: 'smbOn', only: 'pve', l: 'Раздать папку по SMB в локальную сеть', t: 'chk', d: false, h: 'Чтобы открыть её с основного ПК как \\\\proxmox\\vmforge. Пароль спросит установщик.', show: ctx => ctx.H('shareOn') },
  { k: 'smbUser', only: 'pve', l: 'Пользователь SMB', t: 'text', d: 'vmforge', show: ctx => ctx.H('shareOn') && ctx.H('smbOn') },
];

const VPN_FIELDS = [
  { g: 'Политика маршрутизации' },
  { k: 'defaultOb', l: 'Выход по умолчанию', t: 'sel', d: ctx => (ctx.ws.vpn.outbounds[0] && obTag(ctx.ws, ctx.ws.vpn.outbounds[0])) || '', opts: ctx => ctx.ws.vpn.outbounds.map(o => [obTag(ctx.ws, o), obTag(ctx.ws, o)]), h: 'Для профилей без явно выбранного выхода.' },
  { k: 'unknown', l: 'Машины без профиля', t: 'sel', d: 'block', opts: [['block', 'Блокировать'], ['default', 'Через выход по умолчанию']] },
  { k: 'blockQuic', l: 'Блокировать QUIC (UDP/443)', t: 'chk', d: true, h: 'Браузеры перейдут на TCP: через VLESS это стабильнее.' },
  { k: 'blockPrivate', l: 'Запретить доступ к частным сетям', t: 'chk', d: true, h: '10/8, 172.16/12, 192.168/16 и т. п. — чтобы гость не достучался до локальной сети на стороне VPN-сервера.' },
  { k: 'bootstrapDns', l: 'DNS шлюза (только для доменов серверов)', t: 'text', d: '1.1.1.1', h: 'Шлюзу нужен DNS, только если адрес сервера указан доменом. Лучше указывать IP — тогда шлюз не делает ни одного запроса мимо VPN.' },
  { k: 'xrayVersion', l: 'Версия xray', t: 'text', d: 'latest', h: 'Например v25.10.15 или latest.' },
  { k: 'logLevel', l: 'Уровень логов', t: 'sel', d: 'warning', opts: [['debug', 'debug'], ['info', 'info'], ['warning', 'warning'], ['error', 'error'], ['none', 'none']] },
];

const OB_FIELDS = [
  { k: 'tag', l: 'Имя (tag)', t: 'text', d: ctx => 'vpn' + (ctx.ws.vpn.outbounds.indexOf(ctx.o) + 1), val: v => /^[A-Za-z0-9_-]+$/.test(v) ? null : 'Латиница, цифры, - и _' },
  { k: 'locale', l: 'Страна выхода', t: 'sel', d: 'en-US', opts: () => Object.entries(LOCALES).map(([k, x]) => [k, x.label + ' (' + k + ')']), h: 'Профили на этом выходе по умолчанию получат язык и часовой пояс этой страны.' },
  { k: 'address', l: 'Адрес сервера', t: 'text', d: '', val: v => v ? null : 'Обязательно', h: 'Лучше IP: тогда шлюзу совсем не нужен DNS.' },
  { k: 'port', l: 'Порт', t: 'num', d: 443 },
  { k: 'uuid', l: 'UUID', t: 'pass', d: '', val: v => /^[0-9a-f-]{36}$/i.test(v) ? null : 'UUID вида xxxxxxxx-xxxx-…' },
  { k: 'network', l: 'Транспорт', t: 'sel', d: 'tcp', opts: [['tcp', 'tcp (raw)'], ['xhttp', 'xhttp'], ['ws', 'ws'], ['grpc', 'grpc'], ['httpupgrade', 'httpupgrade']] },
  { k: 'security', l: 'Шифрование', t: 'sel', d: 'reality', opts: [['reality', 'reality'], ['tls', 'tls'], ['none', 'none']] },
  { k: 'flow', l: 'Flow', t: 'sel', d: ctx => (ctx.O('network') === 'tcp' && ctx.O('security') !== 'none') ? 'xtls-rprx-vision' : '', opts: [['xtls-rprx-vision', 'xtls-rprx-vision'], ['none', '(нет)']] },
  { k: 'sni', l: 'SNI (serverName)', t: 'text', d: '', show: ctx => ctx.O('security') !== 'none' },
  { k: 'fp', l: 'Fingerprint', t: 'sel', d: 'chrome', opts: [['chrome', 'chrome'], ['firefox', 'firefox'], ['safari', 'safari'], ['edge', 'edge'], ['randomized', 'randomized']], show: ctx => ctx.O('security') !== 'none' },
  { k: 'pbk', l: 'Public key (pbk)', t: 'text', d: '', show: ctx => ctx.O('security') === 'reality', val: (v, ctx) => ctx.O('security') === 'reality' && !v ? 'Для reality обязательно' : null },
  { k: 'sid', l: 'Short ID (sid)', t: 'text', d: '', show: ctx => ctx.O('security') === 'reality' },
  { k: 'spx', l: 'SpiderX (spx)', t: 'text', d: '', show: ctx => ctx.O('security') === 'reality' },
  { k: 'alpn', l: 'ALPN', t: 'text', d: '', h: 'Через запятую, например h2,http/1.1', show: ctx => ctx.O('security') === 'tls' },
  { k: 'path', l: 'Path', t: 'text', d: '/', show: ctx => ['ws', 'xhttp', 'httpupgrade'].includes(ctx.O('network')) },
  { k: 'host', l: 'Host', t: 'text', d: '', show: ctx => ['ws', 'xhttp', 'httpupgrade'].includes(ctx.O('network')) },
  { k: 'mode', l: 'Режим xhttp', t: 'sel', d: 'auto', opts: [['auto', 'auto'], ['packet-up', 'packet-up'], ['stream-up', 'stream-up'], ['stream-one', 'stream-one']], show: ctx => ctx.O('network') === 'xhttp' },
  { k: 'serviceName', l: 'gRPC serviceName', t: 'text', d: '', show: ctx => ctx.O('network') === 'grpc' },
  { k: 'custom', l: 'Свой JSON outbound (заменяет всё выше)', t: 'area', d: '', w: 2, h: 'Для экзотических настроек. Вставьте объект outbound целиком — tag подставится автоматически.', val: v => { if (!v) return null; try { JSON.parse(v); return null; } catch (e) { return 'Неверный JSON: ' + e.message; } } },
];

const TPL_FIELDS = [
  { g: 'Золотой образ Windows (ставится один раз, полностью автоматически)' },
  { k: 'vmid', only: 'pve', l: 'ID шаблона', t: 'num', d: 9000 },
  { k: 'name', l: 'Имя', t: 'text', d: 'win-golden' },
  { k: 'winIso', only: 'pve', l: 'ISO Windows', t: 'text', d: ctx => ctx.H('isoStorage') + ':iso/Win11_24H2_x64.iso', h: 'Загрузите ISO в хранилище Proxmox и укажите его volid: хранилище:iso/имя.iso' },
  { k: 'virtioIso', only: 'pve', l: 'ISO virtio-win', t: 'text', d: ctx => ctx.H('isoStorage') + ':iso/virtio-win.iso', h: 'Если файла нет, установщик скачает стабильную версию сам.' },
  { k: 'winIsoPath', only: 'local', path: true, l: 'ISO Windows', t: 'text', d: '', w: 2, val: v => v ? null : 'Выберите файл ISO Windows 10/11', h: 'Путь к ISO на этом ПК, например C:\\ISO\\Win11_24H2_Russian_x64.iso. Кнопка «Выбрать…» — в главном окне, в разделе «Шаблоны».' },
  { k: 'virtioPath', only: 'local', path: true, l: 'ISO virtio-win', t: 'text', d: '', w: 2, h: 'Пусто — программа предложит скачать virtio-win.iso (~880 МБ) с fedorapeople.org. Нужен для агента буфера обмена и перетаскивания файлов.' },
  { k: 'tplNet', only: 'local', l: 'Интернет при подготовке образа', t: 'sel', d: ctx => ctx.ws.vpn.outbounds.length ? 'gw' : 'nat', opts: [['gw', 'Через VPN-шлюз'], ['nat', 'Напрямую (NAT этого ПК)'], ['none', 'Без сети']], h: 'Образ ещё обезличен, но если важно, чтобы даже он не ходил в сеть напрямую — выберите шлюз. Без сети не установятся WinFsp и агент буфера обмена.' },
  { k: 'edition', l: 'Редакция (имя образа)', t: 'text', d: 'Windows 11 Pro', h: 'Точное имя из install.wim. Узнать: dism /Get-WimInfo /WimFile:X:\\sources\\install.wim' },
  { k: 'productKey', l: 'Ключ установки', t: 'text', d: 'VK7JG-NPHTM-C97JM-9MPGT-3V66T', h: 'По умолчанию — общий ключ установки Pro от Microsoft: он не активирует систему, а только пропускает экран ввода ключа. Пробел — без ключа (ознакомительные ISO Enterprise и Server).' },
  { k: 'uiLang', l: 'Язык установщика', t: 'text', d: 'ru-RU', h: 'Должен совпадать с языком ISO. Очистите поле до пробела, чтобы установщик спросил сам.' },
  { k: 'diskSize', l: 'Диск, ГБ', t: 'num', d: 64 },
  { k: 'diskBus', l: 'Шина диска', t: 'sel', d: 'sata', opts: [['sata', 'SATA (реалистичная модель диска)'], ['scsi', 'VirtIO SCSI (быстрее, видно VirtIO)']], h: 'В SATA Windows видит модель диска «как у настоящего» (Samsung SSD …). Профиль может сменить шину при клонировании.' },
  { k: 'cores', l: 'Ядер при установке', t: 'num', d: 4 },
  { k: 'memory', l: 'RAM при установке, МБ', t: 'num', d: 8192 },
  { k: 'installUser', l: 'Служебный пользователь', t: 'text', d: 'setup', h: 'Существует только в шаблоне. В каждом клоне он удаляется вместе с папкой профиля.' },
  { k: 'installPass', l: 'Его пароль', t: 'pass', d: 'setup' },

  { g: 'Что подготовить внутри образа' },
  { k: 'drvNet', l: 'Драйвер VirtIO-сети', t: 'chk', d: ctx => ctx.ws.profiles.some(p => ctx.P(p, 'nicModel') === 'virtio'), h: 'Нужен, только если какой-то профиль использует сеть virtio.' },
  { k: 'drvScsi', l: 'Драйвер VirtIO SCSI', t: 'chk', d: ctx => ctx.T('diskBus') === 'scsi' || ctx.ws.profiles.some(p => ctx.P(p, 'diskBus') === 'scsi') },
  { k: 'drvGpu', l: 'Драйвер VirtIO GPU', t: 'chk', d: ctx => ctx.ws.profiles.some(p => ctx.P(p, 'vga') === 'virtio') },
  { k: 'virtiofs', only: 'pve', l: 'WinFsp + служба virtiofs', t: 'chk', d: ctx => ctx.H('shareOn'), h: 'Общая папка появится в гостях как диск. WinFsp скачивается при подготовке образа (через VPN-шлюз).' },
  { k: 'qga', l: 'QEMU Guest Agent', t: 'chk', d: () => VMF_LOCAL, hl: 'Нужен для перетаскивания файлов в окно ВМ (если у ВМ нет общей папки) и корректного выключения.', h: 'Удобен (корректное выключение, IP в интерфейсе), но его служба явно выдаёт виртуальную машину. Нужен для перетаскивания файлов в окно VMForge Desktop без общей папки.' },
  { k: 'spiceAgent', l: 'Агент буфера обмена (spice-vdagent)', t: 'chk', d: true, h: 'Нужен для общего буфера обмена (clipboard=vnc). Скачивается с spice-space.org при подготовке образа (через VPN-шлюз).' },
  { k: 'noUpdates', l: 'Отключить автообновления Windows', t: 'chk', d: true, h: 'Образ остаётся неизменным, меньше фонового трафика.' },
  { k: 'noTelemetry', l: 'Минимизировать телеметрию', t: 'chk', d: true },
  { k: 'highPerf', l: 'Схема питания «Высокая производительность», без гибернации', t: 'chk', d: true },
  { k: 'extraPs', l: 'Свои команды PowerShell (до sysprep)', t: 'area', d: '', w: 2, h: 'Например, установка софта, общего для всех профилей.' },
];

const PROFILE_FIELDS = {
  main: [
    { g: 'Основное' },
    { k: 'name', l: 'Имя ВМ', t: 'text', d: ctx => 'p-' + ctx.g('hostname').toLowerCase(), val: v => /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(v) ? null : 'Латиница, цифры, точка, дефис', h: 'Видно только в Proxmox, гость его не знает.' },
    { k: 'vmid', only: 'pve', l: 'VMID', t: 'num', d: ctx => ctx.p.seed.vmid, val: (v, ctx) => { const n = +v; if (!(n >= 100 && n <= 999999999)) return '100…999999999'; if (n === +ctx.T('vmid') || n === +ctx.H('gwId')) return 'Занят шаблоном или шлюзом'; if (ctx.ws.profiles.some(q => q !== ctx.p && +ctx.P(q, 'vmid') === n)) return 'Уже есть у другого профиля'; return null; } },
    { k: 'preset', l: 'Пресет железа', t: 'sel', d: ctx => ctx.p.seed.preset, opts: () => Object.entries(HW_PRESETS).map(([k, x]) => [k, x.label]), h: 'Задаёт рекомендуемые значения всех вкладок. Ваши правки сохраняются при смене пресета.', w: 2 },
    { k: 'clone', l: 'Тип клона', t: 'sel', d: 'linked', opts: [['linked', 'Связанный (секунды, ~0 места)'], ['full', 'Полный (независимый диск)']] },
    { k: 'startAfter', l: 'Запустить после создания', t: 'chk', d: true },
    { k: 'notes', l: 'Заметки', t: 'area', d: '', w: 2 },
  ],
  cpu: [
    { g: 'Процессор' },
    { k: 'cpuModel', l: 'Название CPU (brand string)', t: 'text', d: ctx => ctx.pr.cpu.model, w: 2, h: 'Его видят диспетчер задач, CPU-Z и WMI (Win32_Processor.Name). Пусто = настоящее название CPU хоста.', warn: (v, ctx) => { if (!v) return null; const amd = /AMD|Ryzen|EPYC|Athlon/i.test(v); if ((ctx.H('hostCpu') === 'amd') !== amd) return 'Производитель не совпадает с CPU хоста: CPUID-вендор и набор инструкций останутся от хоста — это заметно при глубокой проверке.'; return null; } },
    { k: 'cores', l: 'Физических ядер', t: 'num', d: ctx => ctx.pr.cpu.cores },
    { k: 'threads', l: 'Потоков на ядро', t: 'sel', d: ctx => String(ctx.pr.cpu.threads), opts: [['1', '1 (без SMT)'], ['2', '2 (Hyper-Threading / SMT)']], h: 'Гость получит ядра × потоки логических процессоров.' },
    { k: 'cpuSpeed', l: 'Частота в SMBIOS, МГц', t: 'num', d: ctx => ctx.pr.cpu.speed || '' },
    { k: 'cpuSocket', l: 'Сокет (SMBIOS type 4)', t: 'text', d: ctx => ctx.pr.cpu.socket },
    { k: 'cpuMfr', l: 'Производитель (SMBIOS type 4)', t: 'text', d: ctx => ctx.pr.cpu.manufacturer },
    { g: 'Сокрытие виртуализации' },
    { k: 'kvmHidden', only: 'pve', l: 'Скрыть сигнатуру KVM (kvm=off)', t: 'chk', d: ctx => !ctx.pr.plain },
    { k: 'hvVendor', only: 'pve', l: 'Hyper-V vendor id', t: 'text', d: ctx => ctx.pr.plain ? '' : (/AMD/i.test(ctx.g('cpuModel')) ? 'AuthenticAMD' : 'GenuineIntel'), val: v => v.length <= 12 ? null : 'Не длиннее 12 символов', h: 'Вместо «Microsoft Hv» / «KVMKVMKVM».' },
    { k: 'hideHv', l: 'Убрать флаг гипервизора из CPUID', t: 'chk', d: false, h: 'Windows будет считать, что работает на «железе», но отключатся паравиртуальные оптимизации Hyper-V: система станет чуть медленнее, в редких случаях — нестабильнее.' },
    { g: 'Память' },
    { k: 'memory', l: 'RAM, МБ', t: 'num', d: ctx => ctx.pr.memory, h: 'Ballooning выключается: объём в гостевой системе будет ровно этим числом.' },
    { k: 'ramPreset', l: 'Модули памяти', t: 'sel', d: ctx => ctx.pr.ram, opts: () => Object.entries(RAM_PRESETS).map(([k, x]) => [k, `${x.manufacturer} ${x.part} (${x.type}-${x.speed})`]), w: 2 },
    { k: 'ramMfr', l: 'Производитель RAM', t: 'text', d: ctx => ctx.pr.plain && !isSet(ctx.p.v.ramPreset) ? '' : RAM_PRESETS[ctx.g('ramPreset')]?.manufacturer || '' },
    { k: 'ramPart', l: 'Part number', t: 'text', d: ctx => ctx.pr.plain && !isSet(ctx.p.v.ramPreset) ? '' : RAM_PRESETS[ctx.g('ramPreset')]?.part || '' },
    { k: 'ramSpeed', l: 'Частота, МТ/с', t: 'num', d: ctx => ctx.pr.plain && !isSet(ctx.p.v.ramPreset) ? '' : RAM_PRESETS[ctx.g('ramPreset')]?.speed || '' },
    { k: 'ramSerial', l: 'Серийный номер', t: 'text', d: ctx => ctx.pr.plain ? '' : ctx.p.seed.ramSerial, rnd: () => R.hex(8) },
  ],
  smbios: [
    { g: 'BIOS (type 0)' },
    { k: 'biosVendor', l: 'Производитель BIOS', t: 'text', d: ctx => ctx.pr.bios.vendor },
    { k: 'biosVersion', l: 'Версия', t: 'text', d: ctx => ctx.pr.bios.version },
    { k: 'biosDate', l: 'Дата (MM/DD/YYYY)', t: 'text', d: ctx => ctx.pr.bios.date, val: v => !v || /^\d{2}\/\d{2}\/\d{4}$/.test(v) ? null : 'Формат MM/DD/YYYY' },
    { g: 'Система (type 1)' },
    { k: 'sysMfr', l: 'Производитель', t: 'text', d: ctx => ctx.pr.sys.manufacturer },
    { k: 'sysProduct', l: 'Модель', t: 'text', d: ctx => ctx.pr.sys.product },
    { k: 'sysVersion', l: 'Версия', t: 'text', d: ctx => ctx.pr.sys.version },
    { k: 'sysFamily', l: 'Семейство', t: 'text', d: ctx => ctx.pr.sys.family },
    { k: 'sysSku', l: 'SKU', t: 'text', d: ctx => ctx.pr.sys.sku },
    { k: 'sysSerial', l: 'Серийный номер', t: 'text', d: ctx => ctx.pr.plain ? '' : ctx.p.seed.sysSerial, rnd: ctx => makeSeed(ctx.g('preset')).sysSerial },
    { k: 'sysUuid', l: 'UUID системы', t: 'text', d: ctx => ctx.p.seed.uuid, rnd: () => R.uuid().toUpperCase(), val: v => /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(v) ? null : 'Формат UUID' },
    { g: 'Материнская плата (type 2)' },
    { k: 'boardMfr', l: 'Производитель', t: 'text', d: ctx => ctx.pr.board.manufacturer },
    { k: 'boardProduct', l: 'Модель', t: 'text', d: ctx => ctx.pr.board.product },
    { k: 'boardVersion', l: 'Ревизия', t: 'text', d: ctx => ctx.pr.board.version },
    { k: 'boardSerial', l: 'Серийный номер', t: 'text', d: ctx => ctx.pr.plain ? '' : ctx.p.seed.boardSerial, rnd: ctx => makeSeed(ctx.g('preset')).boardSerial },
    { g: 'Корпус (type 3)' },
    { k: 'chassisMfr', l: 'Производитель', t: 'text', d: ctx => ctx.pr.chassis.manufacturer, h: 'Тип корпуса (ноутбук/десктоп) QEMU не позволяет задать, всегда «Other».' },
    { k: 'chassisSerial', l: 'Серийный номер', t: 'text', d: ctx => ctx.pr.plain ? '' : ctx.p.seed.chassisSerial, rnd: ctx => makeSeed(ctx.g('preset')).chassisSerial },
    { k: 'oemStrings', l: 'OEM strings (type 11)', t: 'text', d: '', w: 2, h: 'Через «;». Обычно пусто.' },
  ],
  disk: [
    { g: 'Системный диск' },
    { k: 'diskBus', l: 'Шина', t: 'sel', d: ctx => ctx.T('diskBus'), opts: [['sata', 'SATA'], ['scsi', 'VirtIO SCSI']], warn: (v, ctx) => v === 'scsi' && ctx.T('diskBus') !== 'scsi' && !ctx.T('drvScsi') ? 'В образе нет драйвера VirtIO SCSI — Windows не загрузится. Включите его на вкладке «Шаблон».' : null },
    { k: 'diskPreset', l: 'Модель (пресет)', t: 'sel', d: ctx => ctx.pr.disk, opts: () => Object.entries(DISK_PRESETS).map(([k, x]) => [k, x.model]) },
    { k: 'diskModel', l: 'Модель диска', t: 'text', d: ctx => DISK_PRESETS[ctx.g('diskPreset')]?.model || '', val: (v, ctx) => ctx.g('diskBus') === 'sata' && v.length > 40 ? 'До 40 символов' : null, h: 'Для SCSI первое слово станет vendor (до 8 символов), остальное — product (до 16).' },
    { k: 'diskSerial', l: 'Серийный номер', t: 'text', d: ctx => ctx.p.seed.diskSerial, rnd: ctx => R.fmt(DISK_PRESETS[ctx.g('diskPreset')]?.serialFmt || 'XXXXXXXXXXXX').slice(0, 20), val: v => v.length <= 20 ? null : 'Не длиннее 20 символов' },
    { k: 'ssd', l: 'Показывать как SSD', t: 'chk', d: true },
    { k: 'diskGrow', l: 'Увеличить диск до, ГБ', t: 'num', d: '', h: 'Пусто — оставить как в шаблоне. На lvm-thin/zfs место расходуется только по факту, а раздел C: расширится сам.' },
  ],
  net: [
    { g: 'Сеть' },
    { k: 'outbound', l: 'VPN-выход', t: 'sel', d: ctx => ctx.V('defaultOb'), opts: ctx => ctx.ws.vpn.outbounds.map(o => [obTag(ctx.ws, o), obTag(ctx.ws, o)]), h: 'Через какой VLESS-сервер выходит эта машина.', val: v => v ? null : 'Добавьте хотя бы один VPN-сервер на вкладке «VPN»' },
    { k: 'ip', l: 'IP-адрес', t: 'text', d: ctx => ctx.H('subnet') + '.' + ctx.p.seed.ipHost, val: (v, ctx) => { const pre = ctx.H('subnet') + '.'; if (!v.startsWith(pre)) return 'Должен быть в подсети ' + pre + '0/24'; const h = +v.slice(pre.length); if (!(h >= 2 && h <= 254) || h >= +ctx.H('dhcpFrom') && h <= +ctx.H('dhcpTo')) return 'Хост 2…254 вне динамического диапазона'; if (v === ctx.H('gwIp')) return 'Это адрес шлюза'; if (ctx.ws.profiles.some(q => q !== ctx.p && ctx.P(q, 'ip') === v)) return 'Уже занят другим профилем'; return null; }, h: 'Выдаётся по DHCP с привязкой к MAC. По этому адресу шлюз выбирает VPN-выход.' },
    { k: 'nicModel', l: 'Модель сетевой карты', t: 'sel', d: ctx => ctx.pr.nicModel, opts: [['e1000e', 'Intel 82574L (e1000e) — драйвер есть в Windows'], ['e1000', 'Intel PRO/1000 MT 82540EM (e1000) — как в VirtualBox'], ['rtl8139', 'Realtek RTL8139 — медленная'], ['virtio', 'VirtIO — быстрее всех, видно VirtIO']], w: 2, warn: (v, ctx) => v === 'virtio' && !ctx.T('drvNet') ? 'Включите драйвер VirtIO-сети на вкладке «Шаблон».' : null },
    { k: 'mac', l: 'MAC-адрес', t: 'text', d: ctx => ctx.p.seed.mac, rnd: ctx => R.mac(R.pick(OUI[ctx.pr.ouiKey] || OUI.intel)), val: v => /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(v) && !(parseInt(v.slice(0, 2), 16) & 1) ? null : 'Формат XX:XX:XX:XX:XX:XX, unicast', h: 'OUI (первые 3 байта) соответствует производителю из пресета.' },
    { k: 'dns', l: 'DNS', t: 'text', d: ctx => ctx.H('guestDns') },
  ],
  video: [
    { g: 'Видео' },
    { k: 'vga', l: 'Видеоадаптер', t: 'sel', d: 'std', opts: [['std', 'Standard VGA (без драйверов)'], ['virtio', 'VirtIO GPU'], ['qxl', 'QXL (SPICE)'], ['none', 'Нет (только проброс GPU)']] },
    { k: 'vram', l: 'Видеопамять, МБ', t: 'num', d: 32, show: ctx => ctx.g('vga') !== 'none' },
    { k: 'vncClip', l: 'Буфер обмена через консоль', ll: 'Общий буфер обмена', hl: 'Текст копируется между этим ПК и ВМ (через агент spice-vdagent в образе).', t: 'chk', d: true, show: ctx => ctx.g('vga') !== 'none', h: 'clipboard=vnc (Proxmox 8.1+): общий буфер обмена в окне VMForge Desktop и в консоли Proxmox. В госте нужен spice-vdagent (раздел «Золотой образ»).' },
    { k: 'gpuPreset', l: 'Видимая модель GPU', t: 'sel', d: ctx => ctx.pr.gpu, opts: () => Object.entries(GPU_PRESETS).map(([k, x]) => [k, x.name || '(не менять)']) },
    { k: 'gpuName', l: 'Название в диспетчере устройств', t: 'text', d: ctx => GPU_PRESETS[ctx.g('gpuPreset')]?.name || '', w: 2, h: 'Косметика: меняется имя драйвера в реестре. Программы, читающие название через WMI/реестр, увидят его. 3D-возможностей это не добавляет.' },
    { g: 'Проброс реальной видеокарты (необязательно)', gl: '' },
    { k: 'pciAddr', only: 'pve', l: 'PCI-адрес на хосте', t: 'text', d: '', h: 'Например 0000:01:00. Пусто — без проброса. Требуется настроенный IOMMU.' },
    { k: 'pciVendor', only: 'pve', l: 'Подменить vendor-id', t: 'text', d: '', show: ctx => !!ctx.g('pciAddr') },
    { k: 'pciDevice', only: 'pve', l: 'Подменить device-id', t: 'text', d: '', show: ctx => !!ctx.g('pciAddr') },
    { k: 'pciPrimary', only: 'pve', l: 'Основной GPU (x-vga)', t: 'chk', d: true, show: ctx => !!ctx.g('pciAddr') },
  ],
  win: [
    { g: 'Учётная запись и имя' },
    { k: 'hostname', l: 'Имя компьютера', t: 'text', d: ctx => hostPrefix(ctx) + ctx.p.seed.hostSuffix, rnd: ctx => hostPrefix(ctx) + R.fmt('XXXXXXX'), val: v => /^[A-Za-z0-9-]{1,15}$/.test(v) && !/^\d+$/.test(v) ? null : 'До 15 символов: латиница, цифры, дефис' },
    { k: 'user', l: 'Пользователь', t: 'text', d: ctx => ctx.p.seed.user, rnd: () => R.pick(FIRST_NAMES), val: v => /^[^"/\\[\]:;|=,+*?<>@ ]{1,20}$/.test(v) ? null : 'До 20 символов без спецсимволов и пробелов' },
    { k: 'fullName', l: 'Полное имя', t: 'text', d: ctx => ctx.g('user').charAt(0).toUpperCase() + ctx.g('user').slice(1) },
    { k: 'password', l: 'Пароль', t: 'pass', d: '', h: 'Пусто — без пароля. Хранится в файле профиля и ISO в открытом виде: это тестовый пароль.' },
    { k: 'admin', l: 'Администратор', t: 'chk', d: true },
    { k: 'autologon', l: 'Автовход', t: 'chk', d: true },
    { k: 'org', l: 'Организация', t: 'text', d: '' },
    { g: 'Регион (по умолчанию — страна VPN-выхода)' },
    { k: 'locale', l: 'Язык и формат', t: 'sel', d: ctx => { const o = ctx.ws.vpn.outbounds.find(x => obTag(ctx.ws, x) === ctx.g('outbound')); return o ? obGet(ctx.ws, o, 'locale') : 'en-US'; }, opts: () => Object.entries(LOCALES).map(([k, x]) => [k, x.label + ' (' + k + ')']) },
    { k: 'tz', l: 'Часовой пояс Windows', t: 'text', d: ctx => LOCALES[ctx.g('locale')]?.tz || 'UTC', h: 'Список: tzutil /l' },
    { k: 'geoId', l: 'Регион (GeoID)', t: 'num', d: ctx => LOCALES[ctx.g('locale')]?.geo || 244 },
    { k: 'keyboard', l: 'Раскладки (InputLocale)', t: 'text', d: ctx => { const k = LOCALES[ctx.g('locale')]?.kb || '0409:00000409'; return k.startsWith('0409') ? k : k + ';0409:00000409'; }, w: 2 },
    { g: 'Идентификаторы и настройки системы' },
    { k: 'machineGuid', l: 'MachineGuid', t: 'text', d: ctx => ctx.p.seed.machineGuid, rnd: () => R.uuid(), w: 2, h: 'HKLM\\SOFTWARE\\Microsoft\\Cryptography — популярный идентификатор у программ лицензирования и аналитики.' },
    { k: 'noIpv6', l: 'Отключить IPv6 в гостевой системе', t: 'chk', d: true, h: 'Шлюз и так отбрасывает IPv6, это убирает лишние попытки.' },
    { k: 'noTelemetry', l: 'Минимизировать телеметрию', t: 'chk', d: ctx => ctx.T('noTelemetry') },
    { k: 'reboot', l: 'Перезагрузить после применения', t: 'chk', d: true },
    { k: 'extraPs', l: 'Свои команды PowerShell', t: 'area', d: '', w: 2, h: 'Выполнятся при первом входе после всех настроек.' },
  ],
  share: [
    { g: 'Общая папка' },
    { k: 'share', l: 'Подключить общую папку', t: 'chk', d: ctx => ctx.H('shareOn'), show: ctx => ctx.H('shareOn'), h: 'Папка хоста появится в гостевой системе как отдельный диск (обычно Z:).' },
    { k: 'snapshot', l: 'Снимок «clean» после первого запуска', t: 'chk', d: true, h: 'Установщик дождётся окончания первичной настройки (ВМ выключится сама) и сделает снимок для быстрого отката.' },
  ],
};

const PROFILE_TABS = [
  ['main', 'Основное'], ['cpu', 'CPU / RAM'], ['smbios', 'SMBIOS'], ['disk', 'Диск'],
  ['net', 'Сеть'], ['video', 'Видео'], ['win', 'Windows'], ['share', 'Папка / снимки'],
];
const ALL_PROFILE_FIELDS = Object.values(PROFILE_FIELDS).flat().filter(f => f.k);
// Поля, которые при дублировании профиля не копируются (должны быть уникальными)
const UNIQUE_KEYS = ['name', 'vmid', 'ip', 'mac', 'sysSerial', 'sysUuid', 'boardSerial', 'chassisSerial', 'diskSerial', 'ramSerial', 'machineGuid', 'hostname'];

/* ---------- рабочее пространство ---------- */
const WS_VERSION = 1;

function newWorkspace() {
  return { kind: 'vmforge-workspace', version: WS_VERSION, host: { v: {} }, vpn: { v: {}, outbounds: [] }, tpl: { v: {} }, profiles: [] };
}

function nextFree(ws, key, from, to) {
  const used = new Set(ws.profiles.map(p => {
    if (key === 'vmid') return +getP(ws, p, 'vmid');
    const ip = getP(ws, p, 'ip'); return +ip.split('.').pop();
  }));
  for (let i = from; i <= to; i++) if (!used.has(i)) return i;
  return from;
}

function migrateWs(j) {
  j.kind = 'vmforge-workspace'; j.version = WS_VERSION;
  j.host = j.host || { v: {} }; j.host.v = j.host.v || {};
  j.vpn = j.vpn || { v: {}, outbounds: [] }; j.vpn.v = j.vpn.v || {}; j.vpn.outbounds = j.vpn.outbounds || [];
  j.tpl = j.tpl || { v: {} }; j.tpl.v = j.tpl.v || {};
  j.profiles = j.profiles || [];
  for (const o of j.vpn.outbounds) { o.id = o.id || R.uuid(); o.v = o.v || {}; }
  for (const p of j.profiles) { p.id = p.id || R.uuid(); p.v = p.v || {}; if (!p.seed) p.seed = makeSeed(p.v.preset || 'dell-optiplex-7090'); }
  return j;
}

function exportProfiles(list) { return { kind: 'vmforge-profiles', version: WS_VERSION, exported: new Date().toISOString(), profiles: clone(list) }; }

// Добавляет профили в проект; при совпадении VMID/IP выдаёт свободные. Возвращает число добавленных.
function importProfilesInto(ws, list) {
  const tags = ws.vpn.outbounds.map(o => obTag(ws, o));
  let n = 0;
  for (const src of list) {
    const p = migrateWs({ profiles: [clone(src)] }).profiles[0];
    p.id = R.uuid();
    const vmid = +getP(ws, p, 'vmid'), ip = getP(ws, p, 'ip');
    if (ws.profiles.some(q => +getP(ws, q, 'vmid') === vmid)) { delete p.v.vmid; p.seed.vmid = nextFree(ws, 'vmid', 201, 899); }
    if (ws.profiles.some(q => getP(ws, q, 'ip') === ip)) { delete p.v.ip; p.seed.ipHost = nextFree(ws, 'ip', 10, +getH(ws, 'dhcpFrom') - 1); }
    if (p.v.outbound && !tags.includes(p.v.outbound)) delete p.v.outbound;
    ws.profiles.push(p); n++;
  }
  return n;
}

function newProfile(ws, presetKey = 'dell-optiplex-7090') {
  const p = { id: R.uuid(), v: {}, seed: makeSeed(presetKey) };
  p.seed.vmid = nextFree(ws, 'vmid', 201, 899);
  p.seed.ipHost = nextFree(ws, 'ip', 10, Math.max(10, +getH(ws, 'dhcpFrom') - 1));
  return p;
}

function duplicateProfile(ws, src) {
  const p = newProfile(ws, getP(ws, src, 'preset'));
  p.v = clone(src.v);
  for (const k of UNIQUE_KEYS) delete p.v[k];
  return p;
}

/* ---------- доступ к эффективным значениям ---------- */
function makeCtx(ws, p, o) {
  const ctx = { ws, p, o };
  ctx.H = k => resolve(ws.host, HOST_FIELDS, k, ctx);
  ctx.V = k => resolve(ws.vpn, VPN_FIELDS, k, ctx);
  ctx.T = k => resolve(ws.tpl, TPL_FIELDS, k, ctx);
  ctx.O = k => resolve(o, OB_FIELDS, k, ctx);
  ctx.g = k => resolve(p, ALL_PROFILE_FIELDS, k, ctx);
  ctx.P = (q, k) => getP(ws, q, k);
  if (p) Object.defineProperty(ctx, 'pr', { get: () => presetOf(ctx.g('preset')) });
  return ctx;
}

function fieldOf(list, k) { return list.find(f => f.k === k); }

function resolve(obj, list, k, ctx) {
  const f = fieldOf(list, k);
  if (!f) throw new Error('Неизвестное поле ' + k);
  if (obj && isSet(obj.v[k])) return obj.v[k];
  const d = typeof f.d === 'function' ? f.d(ctx) : f.d;
  return d === undefined || d === null ? '' : d;
}

const getH = (ws, k) => makeCtx(ws).H(k);
const getV = (ws, k) => makeCtx(ws).V(k);
const getT = (ws, k) => makeCtx(ws).T(k);
const getP = (ws, p, k) => makeCtx(ws, p).g(k);
const obGet = (ws, o, k) => makeCtx(ws, null, o).O(k);
const obTag = (ws, o) => obGet(ws, o, 'tag');

// Проверка: [{scope, id, key, label, msg, level}]
function validateAll(ws) {
  const out = [];
  const check = (list, ctx, scope, id, vis) => {
    for (const f of list) {
      if (!f.k || !fieldOn(f)) continue;
      if (f.show && !f.show(ctx)) continue;
      const v = scope === 'host' ? ctx.H(f.k) : scope === 'vpn' ? ctx.V(f.k) : scope === 'tpl' ? ctx.T(f.k) : scope === 'ob' ? ctx.O(f.k) : ctx.g(f.k);
      const e = f.val && f.val(String(v), ctx);
      if (e) out.push({ scope, id, key: f.k, label: f.l, msg: e, level: 'error', where: vis });
      const w = f.warn && f.warn(String(v), ctx);
      if (w) out.push({ scope, id, key: f.k, label: f.l, msg: w, level: 'warn', where: vis });
      if (typeof v === 'string' && !f.path && /['"\\]/.test(v) && f.t !== 'area' && f.t !== 'pass' && scope !== 'ob')
        out.push({ scope, id, key: f.k, label: f.l, msg: 'Кавычки и обратный слеш будут удалены из значения', level: 'warn', where: vis });
    }
  };
  check(HOST_FIELDS, makeCtx(ws), 'host', null, 'Хост');
  check(VPN_FIELDS, makeCtx(ws), 'vpn', null, 'VPN');
  check(TPL_FIELDS, makeCtx(ws), 'tpl', null, 'Шаблон');
  if (!ws.vpn.outbounds.length) out.push({ scope: 'vpn', id: null, key: null, label: 'VPN-серверы', msg: 'Не добавлено ни одного VLESS-сервера — шлюз не сможет выпускать трафик.', level: 'error', where: 'VPN' });
  const tags = new Set();
  for (const o of ws.vpn.outbounds) {
    const t = obTag(ws, o);
    if (tags.has(t)) out.push({ scope: 'ob', id: o.id, key: 'tag', label: 'Имя', msg: 'Повторяется имя ' + t, level: 'error', where: 'VPN · ' + t });
    tags.add(t);
    if (!obGet(ws, o, 'custom')) check(OB_FIELDS, makeCtx(ws, null, o), 'ob', o.id, 'VPN · ' + t);
  }
  for (const p of ws.profiles) check(ALL_PROFILE_FIELDS, makeCtx(ws, p), 'profile', p.id, 'Профиль · ' + getP(ws, p, 'name'));
  return out;
}

/* ---------- vless:// ссылки ---------- */
function parseVless(link) {
  link = link.trim();
  const m = /^vless:\/\/([^@]+)@(\[[^\]]+\]|[^:/?#]+):(\d+)\/?(\?[^#]*)?(#.*)?$/i.exec(link);
  if (!m) throw new Error('Не похоже на ссылку vless://uuid@host:port?…');
  const q = new URLSearchParams(m[4] || '');
  const v = { uuid: decodeURIComponent(m[1]), address: m[2].replace(/^\[|\]$/g, ''), port: +m[3] };
  const map = { security: 'security', sni: 'sni', fp: 'fp', pbk: 'pbk', sid: 'sid', spx: 'spx', flow: 'flow', path: 'path', host: 'host', serviceName: 'serviceName', mode: 'mode', alpn: 'alpn' };
  for (const [a, b] of Object.entries(map)) if (q.get(a)) v[b] = q.get(a);
  const type = q.get('type');
  if (type) v.network = type === 'raw' ? 'tcp' : type === 'splithttp' ? 'xhttp' : type;
  if (!q.get('flow') && v.network) v.flow = 'none';
  if (m[5]) {
    const name = decodeURIComponent(m[5].slice(1)).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
    if (name) v.tag = name;
  }
  return v;
}

function toVless(ws, o) {
  const g = k => obGet(ws, o, k);
  const q = new URLSearchParams({ encryption: 'none', type: g('network'), security: g('security') });
  const add = (k, v) => { if (v && v !== 'none') q.set(k, v); };
  add('flow', g('flow'));
  if (g('security') !== 'none') { add('sni', g('sni')); add('fp', g('fp')); }
  if (g('security') === 'reality') { add('pbk', g('pbk')); add('sid', g('sid')); add('spx', g('spx')); }
  if (g('security') === 'tls') add('alpn', g('alpn'));
  if (['ws', 'xhttp', 'httpupgrade'].includes(g('network'))) { add('path', g('path')); add('host', g('host')); }
  if (g('network') === 'xhttp') add('mode', g('mode'));
  if (g('network') === 'grpc') add('serviceName', g('serviceName'));
  const host = g('address').includes(':') ? `[${g('address')}]` : g('address');
  return `vless://${g('uuid')}@${host}:${g('port')}?${q.toString()}#${encodeURIComponent(g('tag'))}`;
}
