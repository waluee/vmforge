// VMForge — справочники и типовые конфигурации железа.
// Все значения — правдоподобные строки реальных конфигураций.
'use strict';

const OUI = {
  intel:   ['3C:FD:FE', 'A4:BF:01', '8C:16:45', 'B4:96:91', 'F8:F2:1E', '00:1B:21'],
  realtek: ['00:E0:4C', '52:54:AB', 'E0:D5:5E', '4C:CC:6A', '1C:69:7A'],
  dell:    ['D0:94:66', 'B0:7B:25', '6C:2B:59', '18:66:DA', 'F4:8E:38'],
  lenovo:  ['54:E1:AD', '8C:8C:AA', 'E8:6A:64', '98:FA:9B', '60:D9:C7'],
  hp:      ['3C:52:82', 'B0:22:7A', '70:5A:0F', 'EC:B1:D7', '9C:7B:EF'],
  asus:    ['04:D4:C4', '24:4B:FE', 'A8:5E:45', 'FC:34:97', '70:85:C2'],
  msi:     ['00:D8:61', '2C:F0:5D', 'D8:BB:C1', '04:7C:16'],
  gigabyte:['18:C0:4D', 'B4:2E:99', '74:56:3C', 'E0:D5:5E'],
};

// Генераторы серийников: '#' цифра, 'A' буква, 'X' буква/цифра, 'H' hex
const SERIAL_FMT = {
  dell:     'XXXXXXX',
  lenovo:   'PFXXXXXX',
  hp:       'CZC#####XX',
  asus:     'System Serial Number',
  msi:      'To be filled by O.E.M.',
  gigabyte: 'Default string',
  generic:  'XXXXXXXXXXXX',
};

const DISK_PRESETS = {
  'samsung-980pro':  { model: 'Samsung SSD 980 PRO 1TB', serialFmt: 'S5GXNX0R######A', size: 1000 },
  'samsung-970evo':  { model: 'Samsung SSD 970 EVO Plus 500GB', serialFmt: 'S4EVNX0N######K', size: 500 },
  'samsung-870evo':  { model: 'Samsung SSD 870 EVO 500GB', serialFmt: 'S62ANX0R######W', size: 500 },
  'wd-sn770':        { model: 'WD_BLACK SN770 1TB', serialFmt: '22####800###', size: 1000 },
  'wd-blue-sn570':   { model: 'WDC WDS500G3B0C-00AXZ0', serialFmt: '21####800###', size: 500 },
  'kingston-nv2':    { model: 'KINGSTON SNV2S500G', serialFmt: '50026B7686######', size: 500 },
  'crucial-p3':      { model: 'CT1000P3SSD8', serialFmt: '2245E6######', size: 1000 },
  'sk-pc711':        { model: 'SK hynix PC711 HFS512GDE9X073N', serialFmt: 'CY1AN#####0########', size: 512 },
  'toshiba-kbg40':   { model: 'KBG40ZNS256G NVMe KIOXIA 256GB', serialFmt: 'X0#XXXXXXXXX', size: 256 },
  'intel-660p':      { model: 'INTEL SSDPEKNW512G8', serialFmt: 'BTNH######512A', size: 512 },
};

const GPU_PRESETS = {
  'none':        { name: '', vendor: '', device: '' },
  'intel-uhd630':{ name: 'Intel(R) UHD Graphics 630', vendor: '0x8086', device: '0x3e92' },
  'intel-uhd770':{ name: 'Intel(R) UHD Graphics 770', vendor: '0x8086', device: '0x4680' },
  'intel-iris-xe':{ name: 'Intel(R) Iris(R) Xe Graphics', vendor: '0x8086', device: '0x46a8' },
  'nv-gtx1650':  { name: 'NVIDIA GeForce GTX 1650', vendor: '0x10de', device: '0x1f82' },
  'nv-rtx3060':  { name: 'NVIDIA GeForce RTX 3060', vendor: '0x10de', device: '0x2503' },
  'nv-rtx4070':  { name: 'NVIDIA GeForce RTX 4070', vendor: '0x10de', device: '0x2786' },
  'amd-rx6600':  { name: 'AMD Radeon RX 6600', vendor: '0x1002', device: '0x73ff' },
  'amd-vega8':   { name: 'AMD Radeon(TM) Graphics', vendor: '0x1002', device: '0x1638' },
};

const RAM_PRESETS = {
  'kingston-fury': { manufacturer: 'Kingston', part: 'KF432C16BB/16', speed: 3200, type: 'DDR4' },
  'samsung-ddr4':  { manufacturer: 'Samsung', part: 'M378A2K43EB1-CWE', speed: 3200, type: 'DDR4' },
  'samsung-sodimm':{ manufacturer: 'Samsung', part: 'M471A2K43EB1-CWE', speed: 3200, type: 'DDR4' },
  'hynix-ddr4':    { manufacturer: 'SK Hynix', part: 'HMA82GU6CJR8N-XN', speed: 3200, type: 'DDR4' },
  'micron-ddr4':   { manufacturer: 'Micron', part: '8ATF1G64AZ-3G2J1', speed: 3200, type: 'DDR4' },
  'corsair-ddr5':  { manufacturer: 'Corsair', part: 'CMK32GX5M2B5600C36', speed: 5600, type: 'DDR5' },
  'gskill-ddr5':   { manufacturer: 'G Skill Intl', part: 'F5-6000J3636F16G', speed: 6000, type: 'DDR5' },
};

// Типовые конфигурации целой машины. Поля совпадают с полями профиля (см. profile.js).
const HW_PRESETS = {
  'dell-optiplex-7090': {
    label: 'Dell OptiPlex 7090 (офисный ПК, i7-10700)',
    vendorKey: 'dell', ouiKey: 'intel',
    bios: { vendor: 'Dell Inc.', version: '1.21.0', date: '06/13/2023' },
    sys:  { manufacturer: 'Dell Inc.', product: 'OptiPlex 7090', version: '', family: 'OptiPlex', sku: '0A5C' },
    board:{ manufacturer: 'Dell Inc.', product: '0284HG', version: 'A00' },
    chassis: { manufacturer: 'Dell Inc.', type: 3 },
    cpu:  { model: 'Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz', manufacturer: 'Intel(R) Corporation', cores: 8, threads: 2, speed: 2900, socket: 'LGA1200' },
    ram: 'samsung-ddr4', memory: 16384, disk: 'samsung-980pro', gpu: 'intel-uhd630', nicModel: 'e1000e',
  },
  'lenovo-t14-g3': {
    label: 'Lenovo ThinkPad T14 Gen 3 (ноутбук, i5-1245U)',
    vendorKey: 'lenovo', ouiKey: 'intel',
    bios: { vendor: 'LENOVO', version: 'N3MET18W (1.17 )', date: '03/09/2024' },
    sys:  { manufacturer: 'LENOVO', product: '21AH00BURT', version: 'ThinkPad T14 Gen 3', family: 'ThinkPad T14 Gen 3', sku: 'LENOVO_MT_21AH_BU_Think_FM_ThinkPad T14 Gen 3' },
    board:{ manufacturer: 'LENOVO', product: '21AH00BURT', version: 'SDK0T76530 WIN' },
    chassis: { manufacturer: 'LENOVO', type: 10 },
    cpu:  { model: '12th Gen Intel(R) Core(TM) i5-1245U', manufacturer: 'Intel(R) Corporation', cores: 10, threads: 1, speed: 1600, socket: 'U3E1' },
    ram: 'samsung-sodimm', memory: 16384, disk: 'sk-pc711', gpu: 'intel-iris-xe', nicModel: 'e1000e',
  },
  'hp-elitedesk-800g6': {
    label: 'HP EliteDesk 800 G6 SFF (офисный ПК, i5-10500)',
    vendorKey: 'hp', ouiKey: 'intel',
    bios: { vendor: 'HP', version: 'S01 Ver. 02.15.00', date: '09/14/2023' },
    sys:  { manufacturer: 'HP', product: 'HP EliteDesk 800 G6 Small Form Factor PC', version: '', family: '103C_53307F HP EliteDesk', sku: '1D2F0EA#ACB' },
    board:{ manufacturer: 'HP', product: '870C', version: 'KBC Version 08.D8.00' },
    chassis: { manufacturer: 'HP', type: 4 },
    cpu:  { model: 'Intel(R) Core(TM) i5-10500 CPU @ 3.10GHz', manufacturer: 'Intel(R) Corporation', cores: 6, threads: 2, speed: 3100, socket: 'U3E1' },
    ram: 'hynix-ddr4', memory: 16384, disk: 'toshiba-kbg40', gpu: 'intel-uhd630', nicModel: 'e1000e',
  },
  'asus-z690-12700k': {
    label: 'Сборка ASUS PRIME Z690-P (i7-12700K, RTX 3060)',
    vendorKey: 'asus', ouiKey: 'realtek',
    bios: { vendor: 'American Megatrends Inc.', version: '2803', date: '04/27/2023' },
    sys:  { manufacturer: 'ASUS', product: 'System Product Name', version: 'System Version', family: 'To be filled by O.E.M.', sku: 'SKU' },
    board:{ manufacturer: 'ASUSTeK COMPUTER INC.', product: 'PRIME Z690-P', version: 'Rev 1.xx' },
    chassis: { manufacturer: 'Default string', type: 3 },
    cpu:  { model: '12th Gen Intel(R) Core(TM) i7-12700K', manufacturer: 'Intel(R) Corporation', cores: 12, threads: 2, speed: 3600, socket: 'LGA1700' },
    ram: 'kingston-fury', memory: 32768, disk: 'wd-sn770', gpu: 'nv-rtx3060', nicModel: 'e1000e',
  },
  'msi-b550-5600x': {
    label: 'Сборка MSI B550-A PRO (Ryzen 5 5600X, RX 6600)',
    vendorKey: 'msi', ouiKey: 'realtek',
    bios: { vendor: 'American Megatrends International, LLC.', version: '1.D0', date: '11/08/2023' },
    sys:  { manufacturer: 'Micro-Star International Co., Ltd.', product: 'MS-7C56', version: '2.0', family: 'To be filled by O.E.M.', sku: 'To be filled by O.E.M.' },
    board:{ manufacturer: 'Micro-Star International Co., Ltd.', product: 'B550-A PRO (MS-7C56)', version: '2.0' },
    chassis: { manufacturer: 'Micro-Star International Co., Ltd.', type: 3 },
    cpu:  { model: 'AMD Ryzen 5 5600X 6-Core Processor', manufacturer: 'Advanced Micro Devices, Inc.', cores: 6, threads: 2, speed: 3700, socket: 'AM4' },
    ram: 'micron-ddr4', memory: 16384, disk: 'crucial-p3', gpu: 'amd-rx6600', nicModel: 'e1000e',
  },
  'gigabyte-b650-7800x3d': {
    label: 'Сборка Gigabyte B650 AORUS ELITE AX (Ryzen 7 7800X3D, RTX 4070)',
    vendorKey: 'gigabyte', ouiKey: 'intel',
    bios: { vendor: 'American Megatrends International, LLC.', version: 'F21', date: '02/22/2024' },
    sys:  { manufacturer: 'Gigabyte Technology Co., Ltd.', product: 'B650 AORUS ELITE AX', version: 'Default string', family: 'B650 MB', sku: 'Default string' },
    board:{ manufacturer: 'Gigabyte Technology Co., Ltd.', product: 'B650 AORUS ELITE AX', version: 'x.x' },
    chassis: { manufacturer: 'Default string', type: 3 },
    cpu:  { model: 'AMD Ryzen 7 7800X3D 8-Core Processor', manufacturer: 'Advanced Micro Devices, Inc.', cores: 8, threads: 2, speed: 4200, socket: 'AM5' },
    ram: 'gskill-ddr5', memory: 32768, disk: 'samsung-980pro', gpu: 'nv-rtx4070', nicModel: 'e1000e',
  },
  'generic-kvm': {
    label: 'Без маскировки (обычная KVM-машина, максимум скорости)',
    vendorKey: 'generic', ouiKey: 'realtek', plain: true,
    bios: { vendor: '', version: '', date: '' },
    sys:  { manufacturer: '', product: '', version: '', family: '', sku: '' },
    board:{ manufacturer: '', product: '', version: '' },
    chassis: { manufacturer: '', type: 1 },
    cpu:  { model: '', manufacturer: '', cores: 4, threads: 1, speed: 0, socket: '' },
    ram: 'samsung-ddr4', memory: 8192, disk: 'samsung-870evo', gpu: 'none', nicModel: 'virtio',
  },
};

const CHASSIS_TYPES = [
  [1, 'Other'], [3, 'Desktop'], [4, 'Low Profile Desktop'], [6, 'Mini Tower'],
  [7, 'Tower'], [9, 'Laptop'], [10, 'Notebook'], [13, 'All in One'], [35, 'Mini PC'],
];

// Часовые пояса Windows ↔ страна выхода VPN (для подсказок)
const LOCALES = {
  'ru-RU': { tz: 'Russian Standard Time', geo: 203, kb: '0419:00000419', label: 'Россия' },
  'en-US': { tz: 'Eastern Standard Time', geo: 244, kb: '0409:00000409', label: 'США (восток)' },
  'en-GB': { tz: 'GMT Standard Time', geo: 242, kb: '0809:00000809', label: 'Великобритания' },
  'de-DE': { tz: 'W. Europe Standard Time', geo: 94, kb: '0407:00000407', label: 'Германия' },
  'nl-NL': { tz: 'W. Europe Standard Time', geo: 176, kb: '0413:00020409', label: 'Нидерланды' },
  'fr-FR': { tz: 'Romance Standard Time', geo: 84, kb: '040c:0000040c', label: 'Франция' },
  'fi-FI': { tz: 'FLE Standard Time', geo: 77, kb: '040b:0000040b', label: 'Финляндия' },
  'pl-PL': { tz: 'Central European Standard Time', geo: 191, kb: '0415:00000415', label: 'Польша' },
  'tr-TR': { tz: 'Turkey Standard Time', geo: 235, kb: '041f:0000041f', label: 'Турция' },
  'kk-KZ': { tz: 'West Asia Standard Time', geo: 137, kb: '043f:0000043f', label: 'Казахстан' },
  'ja-JP': { tz: 'Tokyo Standard Time', geo: 122, kb: '0411:{03B5835F-F03C-411B-9CE2-AA23E1171E36}{A76C93D9-5523-4E90-AAFA-4DB112F9AC76}', label: 'Япония' },
};

const FIRST_NAMES = ['alex', 'max', 'anna', 'ivan', 'olga', 'dmitry', 'elena', 'sergey', 'maria', 'pavel', 'nikita', 'irina', 'john', 'kate', 'mike', 'tom', 'sara', 'daniel'];
