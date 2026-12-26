// VMForge Desktop — обзор, MCP, устройства, журнал и настройки.
'use strict';

const SHAPE = {
  play: 'M3 1.600C3 .4 4.300-.3 5.300.3l9.900 6.300c1 .6 1 2.200 0 2.800l-9.900 6.300C4.300 16.300 3 15.600 3 14.400z',
  stop: 'M3 .5h10A2.500 2.500 0 0 1 15.500 3v10a2.500 2.500 0 0 1-2.500 2.500H3A2.500 2.500 0 0 1 .5 13V3A2.500 2.500 0 0 1 3 .5z',
  add: 'M6.300 1h3.400v5.300H15v3.400H9.700V15H6.300V9.700H1V6.300h5.300z',
  screen: 'M2.500 1.500h11A1.500 1.500 0 0 1 15 3v8a1.500 1.500 0 0 1-1.500 1.500H10V14h1.500v1.500h-7V14H6v-1.500H2.500A1.500 1.500 0 0 1 1 11V3a1.500 1.500 0 0 1 1.500-1.500z',
};
function shape(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), p = document.createElementNS(s.namespaceURI, 'path');
  s.setAttribute('viewBox', '0 0 16 16'); p.setAttribute('d', SHAPE[name]); s.append(p); return s;
}
/** Большая кнопка со стрелкой: kind — go | halt | wait. */
const split = (kind, icon, label, fn, items, dis) => h('div', { class: 'split ' + (kind || '') },
  h('button', { type: 'button', disabled: dis, onclick: fn }, shape(icon), label),
  items ? h('button', { type: 'button', title: 'Другие варианты', 'aria-label': 'Другие варианты', onclick: e => menu(items(), e.currentTarget, true) }, ico('up')) : null);

/* ============================================================ обзор */
const mainVm = () => { const l = vmsOf(); return l.find(v => v.id === sessionStorage.getItem('vmf.main')) || l.find(v => v.id === st.last) || l[0]; };
const vmWord = v => v.saving ? 'Сохраняется' : v.status === 'stopped' ? (v.saved ? 'Сохранена' : 'Выключена') : ({ running: 'Работает', paused: 'На паузе', starting: 'Запускается', stopping: 'Выключается' })[v.status] || v.status;
const gwWord = g => !g.running ? 'Выключен' : g.state === 'ready' ? 'Готов' : g.state === 'error' ? 'Ошибка' : 'Загружается';
const gwBad = g => !!g.problem || g.running && g.state === 'error';
let devs = null, mcp = null, ports = [];

function card(cap, dot, now, note, part, ...btns) {
  return h('div', { class: 'panel stat' }, h('div', { class: 'cap' }, cap), h('div', { class: 'now' }, h('span', { class: 'dot ' + dot }), now),
    h('div', { class: 'note' }, note), part != null ? h('progress', { max: 1, value: part }) : null, h('div', { class: 'frow' }, btns));
}

function homePage(main) {
  const vms = vmsOf(); if (!vms.length) return startSteps(main, btn('Импорт…', importVmDialog, 'big'));
  main.classList.add('bare');
  const v = mainVm(), g = lib.gateway || {}, on = v.status === 'running', b = busy.has(v.id), max = (v.diskSize || 0) * GB;
  const cap = vms.length > 1 ? h('select', { title: 'Рабочая машина', onchange: e => { sessionStorage.setItem('vmf.main', e.target.value); render(); } }, vms.map(x => h('option', { value: x.id, selected: x === v }, x.name))) : v.name;
  const side = devs && devs.list.find(d => d.vm === v.id && d.net);
  const net = side ? ['paused', 'Возможен выход мимо VPN', `Подключено: ${side.title}. Отключить можно на вкладке «Устройства».`]
    : v.offline ? ['stopped', 'Отключена', 'Общая папка и разрешённые MCP-серверы работают']
    : on && g.state === 'ready' ? ['running', 'Только через VPN', `Прямого выхода нет\nВыход: ${v.outbound || 'по умолчанию'}`]
    : gwBad(g) && on ? ['err', 'Нет выхода', 'Шлюз не работает, прямого выхода нет'] : ['stopped', 'Нет выхода', 'Появится вместе со шлюзом'];
  main.append(h('div', { class: 'cards' },
    card(cap, v.saving ? 'paused' : v.status, vmWord(v), `${v.vcpu} CPU · ${gb(v.memory)} памяти\nНа диске ${fmtBytes(v.diskBytes)}` + (max ? ` из ${v.diskSize} ГБ` : ''), max ? Math.min(1, v.diskBytes / max) : null,
      btn('Настроить', () => editVmDialog(v), '', null, { disabled: v.status !== 'stopped' || b, title: v.status !== 'stopped' ? 'Сначала выключите машину' : null })),
    card('Шлюз', gwBad(g) ? 'err' : g.running ? (g.state === 'ready' ? 'running' : 'paused') : 'stopped', gwWord(g), g.problem || (g.running ? (g.state === 'ready' ? (g.direct ? 'Выходит мимо VPN этого ПК' : 'Весь трафик идёт через VLESS') : g.message) : 'Запустится вместе с машиной'), null,
      btn('Перезапустить', () => gwDo('gwRestart', 'Шлюз перезапущен'), '', null, { disabled: busy.has('gw') || !g.running })),
    card('Интернет машины', ...net, null, btn(v.offline ? 'Включить интернет' : 'Отключить интернет', () => act(() => rpc('offline', { id: v.id, off: !v.offline })).then(refresh, () => {}), '', null, { disabled: b }))));
  const ev = lib.events || [];
  main.append(h('div', { class: 'panel events' }, h('div', { class: 'cap' }, 'Последние события'), h('div', { class: 'list' }, ev.length ? ev.map(e => h('div', null, h('time', null, new Date(e.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })), e.text)) : h('span', { class: 'faint' }, 'Пока пусто'))));
  const wait = b && v.status === 'stopped' || v.status === 'starting';
  const more = () => v.status === 'stopped' ? [
    { icon: 'screen', label: 'Запустить в окне', fn: () => startVm(v, true, 'window'), dis: b }, { icon: 'full', label: 'Запустить на весь экран', fn: () => startVm(v, true, 'fullscreen'), dis: b }, { icon: 'play', label: 'Запустить без экрана', fn: () => startVm(v, false), dis: b },
    '-', ...(wait ? [{ icon: 'stop', label: 'Выключить питание', danger: true, fn: () => vmAction(v, 'poweroff', 'питание выключено') }] : [])].filter((x, i, a) => x !== '-' || i < a.length - 1)
    : [{ icon: 'save', label: 'Сохранить и выключить', fn: () => vmAction(v, 'hibernate', 'сохраняется'), dis: !on || v.saving }, { icon: 'power', label: 'Выключить', fn: () => vmAction(v, 'shutdown', 'выключается') }, { icon: 'refresh', label: 'Перезагрузить', fn: () => vmAction(v, 'restart', 'перезагружается'), dis: !on },
      '-', { icon: 'stop', label: 'Выключить питание', danger: true, fn: () => powerOff(v) }];
  const ok = on && g.state === 'ready';
  foot(ok ? 'Всё работает' : on ? 'Машина работает без интернета' : wait ? 'Запускаю…' : v.saving ? 'Сохраняю…' : 'Машина выключена', st.library,
    v.status !== 'stopped' ? btn('Открыть экран', () => startVm(v, true), 'big') : null,
    wait ? split('wait', 'play', 'Запускаю…', () => {}, more, true) : v.status === 'stopped' ? split('go', 'play', v.saved ? 'Продолжить' : 'Запустить', () => startVm(v, true), more)
      : split('halt', 'stop', 'Сохранить и выключить', () => vmAction(v, 'hibernate', 'сохраняется'), more, !on || v.saving));
}
const powerOff = v => modal('Выключить питание?', h('p', { class: 'muted', style: 'margin:0' }, 'Несохранённые данные в машине пропадут. Используйте, только если она зависла.'), [{ label: 'Отмена' }, { label: 'Выключить', cls: 'danger', fn: () => vmAction(v, 'poweroff', 'питание выключено') }]);

/* ============================================================ настройка готовой машины */
async function editVmDialog(v) {
  let disk = 0; try { disk = await rpc('vmDisk', { id: v.id }); } catch (e) { return toast(e.message, true); }
  const recMem = Math.max(4096, Math.min(16384, Math.floor(st.hostRamMb / 2 / 1024) * 1024)), recCpu = Math.max(2, Math.min(8, Math.floor(st.hostCpus / 2)));
  const num = ph => h('input', { type: 'number', placeholder: ph, min: 1 });
  const mem = num(String(Math.round(v.memory / 1024 * 10) / 10)), cpu = num(String(v.vcpu)), dsk = num(String(disk));
  const vid = h('select', null, [['auto', 'Авто: размер по окну'], ['virtio', 'VirtIO GPU'], ['std', 'Стандартный VGA'], ['qxl', 'QXL']].map(([k, l]) => h('option', { value: k, selected: k === (v.video || 'auto') }, l)));
  const chk = (on, label, fn) => { const i = h('input', { type: 'checkbox', checked: !!on, onchange: fn }); return { i, el: h('label', { class: 'chk' }, i, label) }; };
  const snd = chk(v.sound, 'Звук', () => { if (!snd.i.checked) mic.i.checked = false; }), clip = chk(v.clipboard, 'Общий буфер обмена');
  const mic = chk(v.mic, 'Микрофон', () => { if (mic.i.checked && !confirm('Программы внутри машины смогут слышать микрофон этого ПК. Включить?')) mic.i.checked = false; if (mic.i.checked) snd.i.checked = true; });
  const L = (l, c, hint) => h('label', null, l, c, hint ? h('small', null, hint) : null);
  modal(`Настройка «${v.name}»`, h('div', { class: 'form two' },
    v.saved ? h('div', { class: 'banner warn span2' }, 'Машина сохранена вместе с программами. Чтобы менять железо, запустите её и выключите обычным способом.') : null,
    L('Память, ГБ', mem, `У этого ПК ${gb(st.hostRamMb)}`), L('Процессоры', cpu, `У этого ПК ${st.hostCpus} потоков`),
    L('Диск, ГБ', dsk, 'Можно только увеличить. Диск C: расширится сам.'), L('Видео', vid, v.videoError ? 'Драйвер не установился: ' + v.videoError : null),
    h('div', { class: 'span2 frow', style: 'gap:22px' }, snd.el, mic.el, clip.el)),
  [{ label: 'Рекомендуемые', fn: () => { mem.value = recMem / 1024; cpu.value = recCpu; vid.value = 'auto'; return false; } }, { label: 'Отмена' }, { label: 'Сохранить', cls: 'primary', fn: async () => {
    await rpc('vmConfig', { id: v.id, memory: mem.value ? Math.round(+mem.value * 1024) : 0, vcpu: +cpu.value || 0, disk: +dsk.value || 0, video: vid.value, sound: snd.i.checked, mic: mic.i.checked, clipboard: clip.i.checked });
    toast('Сохранено, подействует при запуске'); refresh();
  } }]);
}

/* ============================================================ MCP */
async function loadMcp(scan) { try { mcp = await rpc('mcp', { scan: !!scan }); } catch (e) { toast(e.message, true); } if (tab === 'mcp') render(); }
const mcpUrl = s => `http://${getH(ensureWs(), 'gwIp')}:${s.port}${s.path}`;
function mcpPage(main) {
  if (!mcp) { loadMcp(true); main.append(h('div', { class: 'empty' }, spin(true))); foot('MCP-серверы'); return; }
  main.append(h('div', { class: 'pagehead' }, h('div', null, h('b', null, 'MCP-серверы для машин'), h('small', null, 'Машина видит только те серверы, которые вы ей разрешили. Остальные адреса ПК закрыты.'))));
  for (const s of mcp.servers) {
    const who = s.vms.map(id => byId(id)).filter(Boolean), on = s.vms.length > 0;
    main.append(h('div', { class: 'row srow' }, h('span', { class: 'dot ' + (s.error ? 'err' : on ? 'running' : '') }),
      h('div', { class: 'nm' }, h('span', null, s.name), h('small', { title: s.command || s.url }, `${s.source} · ${s.kind === 'stdio' ? 'запускается по запросу' : s.remote ? 'другой ПК' : s.url}`),
        s.error ? h('small', { class: 'err' }, s.error) : on ? h('small', { class: 'acc' }, `${mcpUrl(s)} · ${who.map(v => v.name).join(', ') || 'машина удалена'}`) : null),
      h('div', { class: 'acts' }, on && s.port ? btn('Команда для ВМ', async () => { await navigator.clipboard.writeText(`claude mcp add --transport ${s.kind === 'sse' ? 'sse' : 'http'} "${s.name.replace(/[^\w-]+/g, '-')}" ${mcpUrl(s)}`); toast('Команда скопирована, выполните её внутри машины'); }) : null,
        btn(on ? 'Доступ…' : 'Разрешить', () => mcpAccess(s)), s.manual ? more(el => menu([{ icon: 'trash', label: 'Убрать из списка', danger: true, fn: () => act(() => rpc('mcpRemove', { id: s.id })).then(() => loadMcp(), () => {}) }], el)) : null)));
  }
  if (!mcp.servers.length) main.append(empty('MCP-серверов не найдено', 'Серверы из настроек Claude и Cursor появляются сами. Уже запущенный сервер можно найти или добавить по адресу.'));
  const n = mcp.servers.filter(s => s.vms.length).length;
  foot(`Серверов: ${mcp.servers.length}`, n ? `Открыто машинам: ${n}` : 'Машинам ничего не открыто',
    btn('Найти на этом ПК', async e => { const b = e.currentTarget; b.disabled = true; toast('Ищу…'); try { const k = await rpc('mcpFind'); toast(k ? `Найдено: ${k}` : 'Новых серверов нет'); } catch (x) { toast(x.message, true); } loadMcp(); }, 'big', null, { title: 'Спросить у программ, которые слушают порты этого ПК' }),
    btn('Удалённые ПК…', farDialog, 'big'), btn('Добавить адрес…', () => {
      const a = h('input', { type: 'text', placeholder: '127.0.0.1:3845' }), nm = h('input', { type: 'text', placeholder: 'сервер назовёт себя сам' });
      modal('Добавить MCP-сервер', h('div', { class: 'form' }, h('label', null, 'Адрес', a), h('label', null, 'Имя', nm)), [{ label: 'Отмена' }, { label: 'Добавить', cls: 'primary', fn: async () => { toast('Добавлен: ' + await rpc('mcpAdd', { address: a.value, name: nm.value })); loadMcp(); } }]);
    }, 'primary big'));
}
function mcpAccess(s) {
  const vms = vmsOf(); if (!vms.length) return toast('Сначала создайте машину', true);
  const list = vms.map(v => ({ v, i: h('input', { type: 'checkbox', checked: s.vms.includes(v.id) || !s.vms.length && vms.length === 1 }) }));
  modal(`Доступ к «${s.name}»`, h('div', { class: 'form' }, h('div', { class: 'banner warn' }, 'Сервер работает с вашими правами на этом ПК. Программа внутри машины сможет делать всё, что умеет сервер, например читать файлы.'), h('div', { class: 'opts' }, list.map(x => h('label', { class: 'chk' }, x.i, x.v.name)))),
    [{ label: 'Отмена' }, { label: 'Сохранить', cls: 'primary', fn: async () => { for (const x of list) if (x.i.checked !== s.vms.includes(x.v.id)) await rpc('mcpAllow', { id: s.id, vm: x.v.id, on: x.i.checked }); await loadMcp(); } }]);
}
function farDialog() {
  const k = mcp.link, box = h('div', { class: 'form' });
  const secret = ph => h('textarea', { class: 'secret', placeholder: ph, spellcheck: 'false', autocomplete: 'off' });
  if (!k.exe) box.append(h('p', { class: 'muted', style: 'margin:0' }, 'Серверы другого ПК открывает MCP-хост: он ставится на тот ПК, а здесь нужна его программа mcp-link.exe.'));
  else {
    if (k.error) box.append(h('div', { class: 'banner err' }, k.error));
    box.append(k.pcs.length ? h('div', { class: 'opts' }, k.pcs.map(p => h('div', { class: 'bar' }, h('span', null, h('span', { class: 'dot ' + (p.online ? 'running' : '') }), ' ', p.name, h('small', { class: 'faint' }, p.online ? ' · на связи' : ' · ' + (p.error || 'подключаюсь'))),
      btn('Отключить', () => act(() => rpc('mcpLinkForget', { name: p.name }), 'ПК отключён').then(() => { close(); loadMcp(); }, () => {}), 'small danger')))) : h('p', { class: 'muted', style: 'margin:0' }, 'Подключённых ПК пока нет. Выберите связь, затем вставьте код из MCP-хоста с другого ПК.'));
  }
  const way = () => {
    const w = h('select', null, h('option', { value: 'cloud' }, 'Облако (свой ретранслятор)'), h('option', { value: 'vpn' }, 'Свой VPN')), t = secret('Ключ mcpr1… или ссылка vless://…');
    modal('Способ связи', h('div', { class: 'form' }, h('label', null, 'Как связываются ПК', w), h('label', null, 'Ключ или ссылка', t, h('small', null, 'На обоих ПК нужен один и тот же способ.'))), [{ label: 'Отмена' }, { label: 'Сохранить', cls: 'primary', fn: async () => { await rpc('mcpLinkWay', { way: w.value, secret: t.value }); toast('Связь настроена'); } }]);
  };
  const pair = () => {
    const t = secret('mcph1…'), d = h('div', { class: 'digits' }), note = h('p', { class: 'muted', style: 'margin:0' }, 'В MCP-хосте на другом ПК нажмите «Подключить ПК» и вставьте сюда код.');
    showDigits = x => { d.textContent = x; note.textContent = 'Сверьте цифры и подтвердите подключение на другом ПК.'; };
    modal('Подключить ПК', h('div', { class: 'form' }, note, t, d), [{ label: 'Отмена' }, { label: 'Подключить', cls: 'primary', fn: async () => { const n = await rpc('mcpLinkPair', { secret: t.value }); toast('Подключён: ' + n); loadMcp(); } }], { sticky: true });
  };
  const close = modal('Удалённые ПК', box, [{ label: 'Закрыть' }, ...(k.exe ? [{ label: 'Способ связи…', fn: way }, { label: 'Подключить ПК…', cls: 'primary', fn: pair }]
    : [{ label: 'Проект MCP-хост', fn: () => { rpc('openExternal', { url: 'https://github.com/waluee/mcp-host' }); return false; } }, { label: 'Указать mcp-link.exe…', cls: 'primary', fn: async () => { if (!await rpc('mcpLinkPath')) return false; await loadMcp(); farDialog(); } }])]);
}
let showDigits = () => {};

/* ============================================================ устройства */
async function loadDevs(scan) { try { devs = await rpc('devices', { scan: !!scan }); } catch (e) { toast(e.message, true); } if (tab === 'devices' || tab === 'home') render(); }
function devicesPage(main) {
  if (!devs) { loadDevs(true); main.append(h('div', { class: 'empty' }, spin(true))); foot('Устройства'); return; }
  main.append(h('div', { class: 'pagehead' }, h('div', null, h('b', null, 'USB и COM-порты этого ПК'), h('small', null, 'Подключённое к машине устройство занято ею, пока вы его не отключите.'))));
  for (const d of devs.list) {
    const v = d.vm && byId(d.vm), usb = !d.com;
    main.append(h('div', { class: 'row srow' }, h('span', { class: 'dot ' + (d.vm ? 'running' : '') }),
      h('div', { class: 'nm' }, h('span', null, d.com ? `${d.com} · ${d.title}` : d.title), h('small', { title: d.block || d.warn || '' }, d.vm ? `Подключено к «${v ? v.name : d.vm}»` : d.block || [d.kind, d.warn].filter(Boolean).join(' · '))),
      h('div', { class: 'acts' },
        d.com ? h('select', { title: 'Скорость порта. Поставьте такую же, как в программе внутри машины.', style: 'width:104px', onchange: e => act(() => rpc('deviceBaud', { id: d.id, baud: +e.target.value })).catch(() => {}) }, [...new Set([9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, d.baud])].sort((a, b) => a - b).map(b => h('option', { value: b, selected: b === d.baud }, b))) : null,
        d.vm ? btn('Отключить', () => act(() => rpc('deviceDetach', { id: d.id })).then(() => loadDevs(), () => {})) : btn('Подключить', e => attachDevice(d, e.currentTarget), '', null, { disabled: !!d.block, title: d.block || (usb && !devs.usbDk ? 'Нужен драйвер UsbDk' : null) }))));
  }
  if (!devs.list.length) main.append(empty('Устройств нет', 'Подключите USB-устройство или COM-порт, и оно появится здесь само.'));
  foot(`Устройств: ${devs.list.length}`, 'COM-порт работает на выбранной скорости, 8N1', btn('Обновить', () => loadDevs(true), 'big'));
}
function attachDevice(d, anchor) {
  const run = vmsOf().filter(v => v.status === 'running');
  if (!run.length) return toast('Сначала запустите машину', true);
  if (!d.com && !devs.usbDk) return modal('Нужен драйвер UsbDk', h('p', { class: 'muted', style: 'margin:0' }, 'Windows не отдаёт USB-устройства программам без этого драйвера. Его нужно один раз установить с правами администратора и перезагрузить ПК. COM-порты работают и без него.'), [{ label: 'Закрыть' }, { label: 'Страница загрузки', cls: 'primary', fn: () => rpc('openExternal', { url: 'https://github.com/daynix/UsbDk/releases' }) }]);
  const go = v => {
    const f = () => act(() => rpc('deviceAttach', { id: d.id, vm: v.id }), `${d.com || d.title} → «${v.name}»`).then(note => { if (note) modal(`${d.com} подключён`, h('p', { class: 'muted', style: 'margin:0' }, note), [{ label: 'Понятно', cls: 'primary' }]); loadDevs(); }, () => loadDevs());
    if (!d.warn) return f();
    modal(`Подключить «${d.title}»?`, h('div', { class: 'banner warn' }, d.warn), [{ label: 'Отмена' }, { label: 'Подключить', cls: 'primary', fn: f }]);
  };
  if (run.length === 1) go(run[0]); else menu(run.map(v => ({ icon: 'screen', label: v.name, fn: () => go(v) })), anchor);
}
const portBanners = () => ports.map(p => h('div', { class: 'banner warn bar' }, h('span', null, `Подключён ${p.com}, ${p.title}. Отдать его машине?`),
  btn('Подключить', e => { ports = ports.filter(x => x !== p); const d = devs && devs.list.find(x => x.id === p.id); if (d) attachDevice(d, e.currentTarget); render(); }, 'small'), btn('Не сейчас', () => { ports = ports.filter(x => x !== p); render(); }, 'small ghost')));

/* ============================================================ журнал */
let logSrc = 'app';
function logPage(main) {
  if (main.querySelector('.logpage')) return;
  main.append(logPane(logSrc, id => { logSrc = id; }));
  foot('Журнал', 'Ключи VPN, пароли и серийные номера из архива вырезаются', btn('Папка', () => rpc('openFolder', { what: 'logs' }), 'big'),
    btn('Скопировать', async () => { await navigator.clipboard.writeText($('.logpage pre').innerText); toast('Скопировано'); }, 'big'), btn('Выгрузить…', async () => { const f = await act(() => rpc('logExport')); if (f) toast('Сохранено: ' + f); }, 'primary big'));
}

/* ============================================================ настройки */
function settingsDialog(part = 'app') {
  ensureWs();
  const s = st.settings, vms = vmsOf();
  const inp = (v, ph) => h('input', { type: 'text', value: v || '', placeholder: ph || '' });
  const num = (v, ph) => h('input', { type: 'number', value: v || '', placeholder: ph });
  const sel = (v, opts) => h('select', null, opts.map(([k, l]) => h('option', { value: k, selected: k === v }, l)));
  const chk = (v, l) => { const i = h('input', { type: 'checkbox', checked: !!v }); return { get value() { return i.checked; }, el: h('label', { class: 'chk span2' }, i, l) }; };
  const f = {
    theme: sel(s.theme, [['auto', 'Как в Windows'], ['light', 'Светлая'], ['dark', 'Тёмная']]),
    onClose: sel(s.onClose, [['tray', 'Оставить работать возле часов'], ['save', 'Сохранить машины и выйти'], ['shutdown', 'Выключить машины и выйти'], ['ask', 'Спросить'], ['keep', 'Выйти, машины без интернета']]),
    autoRun: chk(s.autoRun, 'Запускать вместе с Windows'), autoSave: chk(s.autoSave, 'При выключении ПК сохранять машины вместе с программами'),
    autoVm: sel(s.autoVm, [['', 'Нет'], ...vms.map(v => [v.id, v.name])]),
    windowMode: sel(s.windowMode, [['window', 'В окне'], ['fullscreen', 'Во весь экран']]),
    scale: sel(s.scale, [['remote', 'Экран по окну, чёткая картинка'], ['fit', 'Растянуть картинку'], ['real', '1:1 с прокруткой']]),
    clipboardMode: sel(s.clipboardMode, [['both', 'В обе стороны'], ['toVm', 'Только с ПК в машину'], ['fromVm', 'Только из машины на ПК'], ['off', 'Выключен']]),
    uploadMethod: sel(s.uploadMethod, [['auto', 'Как получится'], ['share', 'Через общую папку'], ['agent', 'Через агент']]),
    guestFolder: inp(s.guestFolder, 'C:\\Users\\Public\\Desktop'), direct: chk(s.direct, 'Выходить мимо VPN, включённого на этом ПК'),
    qemuDir: inp(s.qemuDir, st.qemu || 'C:\\Program Files\\qemu'), libraryDir: folderField(s.libraryDir || st.library, null, { title: 'Папка библиотеки' }),
    accel: sel(s.accel, [['auto', 'Авто'], ['whpx', 'Только WHPX'], ['tcg', 'Без ускорения']]), cpuModel: inp(s.cpuModel, 'max'), hubPort: num(s.hubPort, '47700'), davPort: num(s.davPort, '47731'),
  };
  const gw = { mem: num('', String(getH(ws, 'gwMemory'))), cpu: num('', String(getH(ws, 'gwCores'))), dns: inp('', getV(ws, 'bootstrapDns')), gdns: inp('', getH(ws, 'guestDns')), link: h('textarea', { class: 'secret', spellcheck: 'false', placeholder: ws.vpn.outbounds.length ? `Серверов: ${ws.vpn.outbounds.length}. Вставьте ссылку vless://, чтобы добавить ещё один` : 'vless://…' }) };
  const shares = h('div', { class: 'form' });
  const addShare = x => { const n = inp(x.name, 'Имя в машине'), p = inp(x.path, 'C:\\Папка'), ro = h('input', { type: 'checkbox', checked: x.readOnly !== false }); const row = h('div', { class: 'sharerow' }, n, p, btn('Обзор…', async () => { const d = await rpc('pickFolder'); if (d) p.value = d; }, 'small'), h('label', { class: 'chk' }, ro, 'Только чтение'), h('button', { type: 'button', class: 'ghost small', title: 'Убрать', onclick: () => row.remove() }, ico('trash'))); row.read = () => ({ name: n.value, path: p.value, readOnly: ro.checked }); shares.append(row); };
  (st.shares || []).forEach(addShare);
  const L = (l, c, hint) => h('label', null, l, c.el || c, hint ? h('small', null, hint) : null);
  const parts = {
    app: ['Программа', () => [L('Тема', f.theme), L('При закрытии окна с работающими машинами', f.onClose), f.autoRun.el, L('Включать машину при запуске', f.autoVm), f.autoSave.el]],
    screen: ['Экран и файлы', () => [L('Окно при подключении', f.windowMode), L('Экран машины', f.scale), L('Буфер обмена', f.clipboardMode), L('Перетаскивание файлов', f.uploadMethod), L('Папка в машине для агента', f.guestFolder)]],
    folders: ['Папки', () => [h('div', { class: 'span2 muted' }, `Общая папка машин: ${getH(ws, 'shareDir')}, в машине это диск ${getH(ws, 'shareLetter')}:. Папки ниже появятся на том же диске.`), h('div', { class: 'span2' }, shares, h('div', { style: 'margin-top:12px' }, btn('Добавить папку…', async () => { const d = await rpc('pickFolder', { title: 'Папка для машин' }); if (d) addShare({ path: d, name: d.split('\\').filter(Boolean).pop().replace(':', '') }); })))]],
    gw: ['Шлюз', () => [L('Память, МБ', gw.mem), L('Ядра', gw.cpu), L('DNS шлюза', gw.dns, 'Нужен, только если сервер указан доменом'), L('DNS машин', gw.gdns, 'Запросы идут через VPN'), h('label', { class: 'span2' }, 'Ссылка VLESS', gw.link), f.direct.el, h('small', { class: 'faint span2' }, 'Нужно, если на ПК работает VPN и шлюз из-за него не соединяется. Соединение идёт через сетевую карту, содержимое остаётся зашифрованным.'), h('div', { class: 'span2 frow' }, btn('Все параметры сети…', () => editor('#page=host')), btn('Серверы…', () => editor('#page=vpn')))]],
    qemu: ['QEMU', () => [L('Папка QEMU', h('div', { class: 'frow' }, f.qemuDir, btn('Обзор…', async () => { const d = await rpc('pickFolder'); if (d) f.qemuDir.value = d; }, 'small')), st.qemu ? 'Найден: ' + st.qemu : 'QEMU не найден'), L('Ускорение', f.accel), h('label', { class: 'span2' }, 'Папка библиотеки', f.libraryDir.el), L('Базовая модель CPU', f.cpuModel), L('Порт сети машин, UDP', f.hubPort), L('Порт общей папки, TCP', f.davPort)]],
  };
  const body = h('div', { class: 'form two' }), pills = h('div', { class: 'pills', style: 'align-self:flex-start' });
  const show = k => { pills.replaceChildren(...Object.entries(parts).map(([x, [l]]) => h('button', { type: 'button', class: x === k ? 'on' : '', onclick: () => show(x) }, l))); body.replaceChildren(...parts[k][1]()); body.classList.remove('fade'); void body.offsetWidth; body.classList.add('fade'); };
  show(part);
  modal('Настройки', h('div', { class: 'form setbody' }, pills, body), [{ label: 'Отмена' }, { label: 'Сохранить', cls: 'primary', fn: async () => {
    const had = JSON.stringify(ws) + s.direct, o = clone(ws);
    if (gw.mem.value) o.host.v.gwMemory = +gw.mem.value; if (gw.cpu.value) o.host.v.gwCores = +gw.cpu.value; if (gw.dns.value.trim()) o.vpn.v.bootstrapDns = gw.dns.value.trim(); if (gw.gdns.value.trim()) o.host.v.guestDns = gw.gdns.value.trim();
    for (const l of gw.link.value.split(/\s+/).filter(Boolean)) { const v = parseVless(l); if (v.tag && o.vpn.outbounds.some(x => obTag(o, x) === v.tag)) v.tag += '-' + (o.vpn.outbounds.length + 1); o.vpn.outbounds.push({ id: R.uuid(), v }); }
    const args = { shares: [...shares.children].map(r => r.read()) }; for (const [k, el] of Object.entries(f)) args[k] = el.value;
    st = await rpc('saveSettings', args); ws = o; saveWs();
    toast(had !== JSON.stringify(ws) + st.settings.direct && lib && lib.gateway && lib.gateway.running ? 'Сохранено. Шлюз возьмёт новые настройки после перезапуска' : 'Сохранено'); refresh(); render();
  } }], { wide: true });
}

on('devices', () => { if (devs || tab === 'devices') loadDevs(); });
on('mcp', () => { if (mcp) loadMcp(); });
on('newPort', async d => { await loadDevs(); if (vmsOf().some(v => v.status === 'running')) { ports.push(d); render(); } });
on('mcpDigits', d => showDigits(d.digits));
on('open', d => { const v = byId(d.id); if (v) startVm(v, true); });
on('display', d => { if (d.state === 'failed') toast('Драйвер экрана не установился. Подробности в журнале.', true); refresh(); });
