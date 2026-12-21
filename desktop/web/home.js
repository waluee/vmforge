// VMForge Desktop — главный экран: выбор ВМ, последняя запущенная, пресеты, настройки.
'use strict';

const LS_KEY = 'vmforge.workspace.v1';
const { rpc, on } = window.Bridge;
const $ = (s, r = document) => r.querySelector(s);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

/* ============================================================ состояние */
let st = null;              // состояние программы (настройки, вход, последняя ВМ)
let vms = null;             // ВМ с сервера (null — ещё не загружены)
let vmError = null;
let ws = loadWs();          // проект VMForge (пресеты) из хранилища программы
let busy = new Set();       // vmid, по которым идёт действие
let filter = '';
let refreshTimer = null;

function loadWs() {
  try { const j = JSON.parse(localStorage.getItem(LS_KEY)); if (j && j.kind === 'vmforge-workspace') return migrateWs(j); } catch (e) { /* пусто */ }
  return null;
}
function saveWs() { localStorage.setItem(LS_KEY, JSON.stringify(ws)); }

function toast(text, err) {
  const t = h('div', { class: err ? 'err' : '' }, text);
  $('#toast').append(t);
  setTimeout(() => t.remove(), err ? 7000 : 3000);
}

function modal(title, body, buttons, opts = {}) {
  const ov = h('div', { class: 'overlay', onmousedown: e => { if (e.target === ov && !opts.sticky) close(); } });
  const close = () => ov.remove();
  const foot = h('div', { class: 'mf' }, buttons.map(b => h('button', {
    type: 'button', class: b.cls || '',
    onclick: async ev => {
      if (!b.fn) return close();
      ev.currentTarget.disabled = true;
      try { if (await b.fn() !== false) close(); } finally { if (ov.isConnected) ev.currentTarget.disabled = false; }
    },
  }, b.label)));
  ov.append(h('div', { class: 'modal' }, h('h3', null, title), h('div', { class: 'mb' }, body), foot));
  document.body.append(ov);
  const first = ov.querySelector('input:not([type=checkbox]):not([type=radio]), select');
  if (first) first.focus();
  ov.addEventListener('keydown', e => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') { const p = foot.querySelector('button.primary'); if (p) p.click(); }
  });
  return close;
}

/* ============================================================ ошибки и вход */
// Выполняет действие; если нужен вход или подтверждение сертификата — спрашивает и повторяет.
async function act(fn, quiet) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await fn(); }
    catch (e) {
      const d = (e && e.data) || {};
      if (d.needTrust) { if (!(await trustDialog(d.fingerprint))) return; continue; }
      if (d.needLogin) { if (!(await loginDialog(e.message))) return; continue; }
      if (!quiet) toast(e.message || String(e), true);
      throw e;
    }
  }
}

function trustDialog(fp) {
  return new Promise(resolve => {
    modal('Подтвердите сертификат сервера', [
      h('p', { class: 'muted', style: 'margin:0' }, 'Proxmox обычно использует самоподписанный сертификат. Сверьте его отпечаток SHA-256 с тем, что показывает сам сервер: веб-интерфейс Proxmox → узел → Система → Сертификаты → pve-ssl.pem → «Отпечаток». Или на сервере: ',
        h('span', { class: 'mono' }, 'pvenode cert info')),
      h('div', { class: 'fp' }, fp),
      h('p', { class: 'faint', style: 'margin:0;font-size:12.5px' }, 'Если отпечаток не совпадает, не подтверждайте: соединение может перехватываться.'),
    ], [
      { label: 'Отмена', fn: () => resolve(false) },
      { label: 'Отпечаток совпадает — доверять', cls: 'primary', fn: async () => { await rpc('trustCert', { fingerprint: fp }); resolve(true); } },
    ], { sticky: true });
  });
}

function loginDialog(reason) {
  return new Promise(resolve => {
    const pw = h('input', { type: 'password', placeholder: 'Пароль', autocomplete: 'off' });
    const rem = h('input', { type: 'checkbox', checked: st.settings.rememberPassword });
    let done = false;
    const close = modal('Вход в Proxmox', [
      reason && reason !== 'Нужно войти на сервер' ? h('p', { class: 'muted', style: 'margin:0' }, reason) : null,
      h('div', { class: 'muted' }, `${st.settings.user} на ${st.settings.host}:${st.settings.port}`),
      h('label', { class: 'field' }, h('span', null, 'Пароль'), pw),
      h('label', { class: 'chk' }, rem, 'Запомнить (зашифровано для вашей учётной записи Windows)'),
    ], [
      { label: 'Отмена', fn: () => { resolve(false); } },
      { label: 'Войти', cls: 'primary', fn: async () => {
        try {
          if (rem.checked !== st.settings.rememberPassword) { st.settings.rememberPassword = rem.checked; st = await rpc('saveSettings', st.settings); }
          st = await rpc('login', { password: pw.value });
          done = true; resolve(true); renderTop();
        } catch (e) {
          if (e.data && e.data.needTrust) { if (await trustDialog(e.data.fingerprint)) return false; return false; }
          toast(e.message, true); return false;
        }
      } },
    ], { sticky: true });
    void close; void done;
  });
}

/* ============================================================ данные */
async function refresh(quiet) {
  if (!st || !st.settings.host) return;
  try {
    vms = await act(() => rpc('listVms'), quiet) || [];
    vmError = null;
    if (!st.loggedIn) { st = await rpc('state'); renderTop(); }
  } catch (e) { vmError = e.message; if (vms == null) vms = []; }
  render();
}

function schedule() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (document.visibilityState === 'visible' && st && st.loggedIn && !document.querySelector('.overlay')) refresh(true); }, 5000);
}

const qemu = () => (vms || []).filter(v => v.type === 'qemu' && !v.template);
const isVmforge = v => String(v.tags || '').split(/[;, ]/).includes('vmforge');
const profByVmid = vmid => ws && ws.profiles.find(p => +getP(ws, p, 'vmid') === +vmid);
const vmByVmid = vmid => qemu().find(v => +v.vmid === +vmid);

function fmtUptime(s) {
  if (!s) return '';
  const d = Math.floor(s / 86400), hh = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return d ? `${d} д ${hh} ч` : hh ? `${hh} ч ${m} мин` : `${m} мин`;
}
const stText = v => ({ running: 'работает', stopped: 'выключена', paused: 'пауза', suspended: 'приостановлена' }[v.status] || v.status || '—');

/* ============================================================ действия с ВМ */
async function connect(v, start) {
  busy.add(+v.vmid); render();
  try { await act(() => rpc('connect', { node: v.node, vmid: +v.vmid, name: v.name, start })); }
  catch (e) { /* уже показано */ }
  finally { busy.delete(+v.vmid); render(); }
}

async function vmAction(v, action, label) {
  busy.add(+v.vmid); render();
  try { await act(() => rpc('vmAction', { node: v.node, vmid: +v.vmid, action })); toast(`${v.name}: ${label}`); }
  catch (e) { /* уже показано */ }
  finally { busy.delete(+v.vmid); setTimeout(() => refresh(true), 800); }
}

async function rollbackDialog(v) {
  let snaps;
  try { snaps = (await act(() => rpc('snapshots', { node: v.node, vmid: +v.vmid }))).filter(s => s.name !== 'current'); } catch (e) { return; }
  if (!snaps.length) return toast(`У ${v.name} нет снимков`, true);
  const sel = h('select', null, snaps.sort((a, b) => (b.snaptime || 0) - (a.snaptime || 0)).map(s =>
    h('option', { value: s.name, selected: s.name === 'clean' }, s.name + (s.snaptime ? ' — ' + new Date(s.snaptime * 1000).toLocaleString('ru-RU') : '') + (s.description ? ' · ' + s.description.split('\n')[0] : ''))));
  modal(`Откат: ${v.name}`, [
    h('label', { class: 'field' }, h('span', null, 'Снимок'), sel),
    h('p', { class: 'muted', style: 'margin:0' }, 'Все изменения после снимка будут потеряны. Снимок «clean» сделан сразу после настройки профиля.'),
  ], [
    { label: 'Отмена' },
    { label: 'Откатить', cls: 'primary', fn: async () => {
      busy.add(+v.vmid); render();
      try { await act(() => rpc('rollback', { node: v.node, vmid: +v.vmid, name: sel.value })); toast(`${v.name}: откат к «${sel.value}» выполнен`); }
      catch (e) { /* показано */ }
      finally { busy.delete(+v.vmid); refresh(true); }
    } },
  ]);
}

function snapshotDialog(v) {
  const name = h('input', { type: 'text', value: 's' + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '') });
  modal(`Снимок: ${v.name}`, [h('label', { class: 'field' }, h('span', null, 'Имя (латиница, цифры, - и _)'), name)], [
    { label: 'Отмена' },
    { label: 'Создать', cls: 'primary', fn: async () => {
      if (!/^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(name.value)) { toast('Имя: латинская буква, затем латиница, цифры, - или _', true); return false; }
      busy.add(+v.vmid); render();
      try { await act(() => rpc('snapshot', { node: v.node, vmid: +v.vmid, name: name.value })); toast(`${v.name}: снимок «${name.value}» создан`); }
      catch (e) { /* показано */ }
      finally { busy.delete(+v.vmid); refresh(true); }
    } },
  ]);
}

function vmMenu(v, anchor) {
  document.querySelectorAll('.menu').forEach(m => m.remove());
  const run = v.status === 'running';
  const item = (label, fn, dis) => h('button', { type: 'button', disabled: dis, onclick: () => { m.remove(); fn(); } }, label);
  const m = h('div', { class: 'menu' },
    item('▶ Запустить без открытия экрана', () => vmAction(v, 'start', 'запущена'), run),
    item('⏻ Выключить (корректно)', () => vmAction(v, 'shutdown', 'отправлена команда выключения'), !run),
    item('↻ Перезагрузить', () => vmAction(v, 'reboot', 'перезагружается'), !run),
    item('⟲ Сброс (reset)', () => vmAction(v, 'reset', 'сброшена'), !run),
    item('■ Принудительно остановить', () => vmAction(v, 'stop', 'остановлена'), !run),
    h('hr'),
    item('⎌ Откатить к снимку…', () => rollbackDialog(v)),
    item('📷 Сделать снимок…', () => snapshotDialog(v)),
    profByVmid(v.vmid) ? [h('hr'), item('✎ Открыть пресет в редакторе', () => rpc('openEditor', { hash: '#profile=' + encodeURIComponent(profByVmid(v.vmid).id) }))] : null,
  );
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + 'px';
  m.style.left = Math.max(8, r.right - m.offsetWidth) + 'px';
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off); } }));
}

/* ============================================================ пресеты */
function exportProfile(p) {
  const name = `vmforge-profile-${String(getP(ws, p, 'name')).replace(/[^\w.-]+/g, '_')}.json`;
  const blob = new Blob([JSON.stringify(exportProfiles([p]), null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function importFiles(files) {
  for (const file of files) {
    const rd = new FileReader();
    rd.onload = () => {
      let j;
      try { j = JSON.parse(rd.result); } catch (e) { return toast(`${file.name}: это не JSON`, true); }
      if (!ws) { ws = newWorkspace(); }
      if (j.kind === 'vmforge-workspace') {
        modal('Импорт проекта', h('p', { class: 'muted', style: 'margin:0' }, `«${file.name}»: пресетов ${(j.profiles || []).length}, VPN-серверов ${(j.vpn && j.vpn.outbounds || []).length}. Заменить проект в программе или добавить из него пресеты и серверы?`), [
          { label: 'Отмена' },
          { label: 'Добавить', fn: () => {
            const have = new Set(ws.vpn.outbounds.map(o => obTag(ws, o)));
            for (const o of migrateWs(clone(j)).vpn.outbounds) { o.id = R.uuid(); if (!have.has(obTag(ws, o))) ws.vpn.outbounds.push(o); }
            const n = importProfilesInto(ws, j.profiles || []); saveWs(); render(); toast(`Добавлено пресетов: ${n}`);
          } },
          { label: 'Заменить', cls: 'primary', fn: () => { ws = migrateWs(j); saveWs(); render(); toast('Проект загружен'); } },
        ]);
      } else if (j.kind === 'vmforge-profiles' || j.kind === 'vmforge-profile' || Array.isArray(j)) {
        const list = Array.isArray(j) ? j : j.profiles || (j.profile ? [j.profile] : []);
        const n = importProfilesInto(ws, list); saveWs(); render(); toast(`Импортировано пресетов: ${n}`);
      } else toast(`${file.name}: неизвестный формат`, true);
    };
    rd.readAsText(file);
  }
}

function deployDialog(preselect) {
  if (!ws || !ws.profiles.length) return toast('Сначала создайте пресет', true);
  const errs = validateAll(ws).filter(i => i.level === 'error');
  const checks = ws.profiles.map(p => {
    const cb = h('input', { type: 'checkbox', checked: preselect ? preselect.includes(p) : !vmByVmid(getP(ws, p, 'vmid')) });
    cb._p = p;
    return cb;
  });
  const mode = name => h('input', { type: 'radio', name: 'dm', value: name, checked: name === 'profiles' });
  const radios = [mode('profiles'), mode('all'), mode('menu')];
  modal('Развернуть на сервере', [
    errs.length ? h('div', { class: 'badge err', style: 'padding:8px 12px;border-radius:6px;font-size:13px' }, `В проекте ошибок: ${errs.length}. Откройте редактор → «Проверка», иначе установщик, скорее всего, не сработает.`) : null,
    h('label', { class: 'radio' }, radios[0], h('div', null, 'Создать или обновить выбранные пресеты', h('small', null, 'Сервер уже подготовлен (мост, шлюз, золотой образ). Займёт пару минут на пресет.'))),
    h('div', { class: 'checklist' }, checks.map(cb => h('label', { class: 'chk' }, cb,
      `${getP(ws, cb._p, 'name')} · VMID ${getP(ws, cb._p, 'vmid')}`, vmByVmid(getP(ws, cb._p, 'vmid')) ? h('span', { class: 'badge' }, 'уже есть') : null))),
    h('label', { class: 'radio' }, radios[1], h('div', null, 'Всё по порядку — первая установка', h('small', null, 'Хост → VPN-шлюз → автоустановка Windows (30–60 мин) → все пресеты.'))),
    h('label', { class: 'radio' }, radios[2], h('div', null, 'Открыть меню установщика', h('small', null, 'Снимки, откат, статус VPN, обновление шлюза и т.д.'))),
    h('p', { class: 'faint', style: 'margin:0;font-size:12.5px' }, `Откроется окно консоли: установщик скопируется по scp на ${st.settings.sshUser}@${st.settings.host} и запустится по ssh. Введите там пароль SSH и отвечайте на вопросы установщика.`),
  ], [
    { label: 'Отмена' },
    { label: 'Развернуть', cls: 'primary', fn: async () => {
      const m = radios.find(r => r.checked).value;
      const ids = checks.filter(c => c.checked).map(c => +getP(ws, c._p, 'vmid'));
      if (m === 'profiles' && !ids.length) { toast('Отметьте хотя бы один пресет', true); return false; }
      let script;
      try { script = genAll(ws)[0].text; } catch (e) { toast('Не удалось сгенерировать установщик: ' + e.message, true); return false; }
      try { await rpc('deploy', { script, mode: m, ids }); toast('Открыто окно развёртывания'); }
      catch (e) { toast(e.message, true); return false; }
    } },
  ]);
}

/* ============================================================ настройки */
function settingsDialog() {
  const s = st.settings;
  const inp = (val, ph, type = 'text') => h('input', { type, value: val == null ? '' : val, placeholder: ph || '' });
  const sel = (val, opts) => h('select', null, opts.map(([k, l]) => h('option', { value: k, selected: k === val }, l)));
  const f = {
    host: inp(s.host, '192.168.1.10'), port: inp(s.port, '8006', 'number'), user: inp(s.user, 'root@pam'),
    password: inp('', st.hasSavedPassword ? '•••••• (сохранён — оставьте пустым)' : 'Пароль', 'password'),
    rememberPassword: h('input', { type: 'checkbox', checked: s.rememberPassword }),
    windowMode: sel(s.windowMode, [['window', 'В окне'], ['fullscreen', 'Во весь экран']]),
    scale: sel(s.scale, [['fit', 'Вписать в окно'], ['real', '1:1 (с прокруткой)'], ['remote', 'Менять разрешение ВМ под окно']]),
    clipboardMode: sel(s.clipboardMode, [['both', 'В обе стороны'], ['toVm', 'Только с ПК в ВМ'], ['fromVm', 'Только из ВМ на ПК'], ['off', 'Выключен (изоляция)']]),
    uploadMethod: sel(s.uploadMethod, [['auto', 'Автоматически'], ['agent', 'Через гостевой агент QEMU'], ['smb', 'Через общую SMB-папку']]),
    guestFolder: inp(s.guestFolder, 'C:\\Users\\Public\\Desktop'),
    smbPath: inp(s.smbPath, '\\\\192.168.1.10\\vmforge'),
    sshUser: inp(s.sshUser, 'root'), sshPort: inp(s.sshPort, '22', 'number'),
  };
  const fld = (label, el, hint) => h('label', { class: 'field' }, h('span', null, label), el, hint ? h('span', { class: 'hint' }, hint) : null);
  modal('Настройки', [
    h('div', { class: 'sec' }, 'Сервер Proxmox'),
    h('div', { class: 'grid3' }, fld('Адрес', f.host), fld('Порт', f.port)),
    h('div', { class: 'grid2' }, fld('Пользователь', f.user, 'Вместе с realm: root@pam, user@pve'), fld('Пароль', f.password)),
    h('label', { class: 'chk' }, f.rememberPassword, 'Запомнить пароль (шифруется для вашей учётной записи Windows)'),
    s.certFingerprint ? h('div', { class: 'field' }, h('span', null, 'Доверенный сертификат (SHA-256)'), h('div', { class: 'fp' }, s.certFingerprint)) : null,
    h('div', { class: 'sec' }, 'Экран ВМ'),
    h('div', { class: 'grid2' }, fld('Режим окна при подключении', f.windowMode, 'Переключение — Ctrl+Alt+Enter'), fld('Масштаб', f.scale)),
    fld('Буфер обмена', f.clipboardMode, 'Нужны clipboard=vnc у ВМ и spice-vdagent в Windows (по умолчанию в новых пресетах VMForge).'),
    h('div', { class: 'sec' }, 'Перетаскивание файлов в ВМ'),
    h('div', { class: 'grid2' }, fld('Способ', f.uploadMethod), fld('Папка в ВМ (для агента)', f.guestFolder)),
    fld('Общая SMB-папка', f.smbPath, 'Если на сервере включена раздача общей папки по SMB. Файлы попадут в Inbox\\<имя ВМ>.'),
    h('div', { class: 'sec' }, 'Развёртывание пресетов (SSH)'),
    h('div', { class: 'grid2' }, fld('Пользователь SSH', f.sshUser), fld('Порт SSH', f.sshPort)),
  ], [
    st.loggedIn || st.hasSavedPassword ? { label: 'Выйти', cls: 'danger', fn: async () => { st = await rpc('logout'); vms = []; render(); } } : null,
    { label: 'Отмена' },
    { label: 'Сохранить', cls: 'primary', fn: async () => {
      const args = {};
      for (const [k, el] of Object.entries(f)) args[k] = el.type === 'checkbox' ? el.checked : el.value;
      try { st = await act(() => rpc('saveSettings', args)); }
      catch (e) { return false; }
      renderTop(); render(); if (st.loggedIn) refresh();
      toast('Настройки сохранены');
    } },
  ].filter(Boolean));
}

/* ============================================================ отрисовка */
function renderTop() {
  const el = $('#server'); el.innerHTML = '';
  if (!st || !st.settings.host) return;
  el.append(h('span', { class: 'dot' + (st.loggedIn ? ' running' : '') }), `${st.user || st.settings.user} · ${st.settings.host}`);
  el.title = st.loggedIn ? 'Подключено' : 'Не выполнен вход';
}

function render() {
  const main = $('#main');
  const scroll = main.scrollTop;
  main.innerHTML = '';
  if (!st) return;

  if (!st.settings.host) {
    main.append(h('div', { class: 'card welcome' },
      h('h1', null, 'Добро пожаловать в VMForge'),
      h('p', null, 'Здесь вы запускаете тестовые виртуальные машины Proxmox, работаете с ними прямо в этом окне и храните пресеты (профили железа, Windows и сети). Для начала укажите сервер Proxmox.'),
      h('div', { style: 'display:flex;gap:8px;justify-content:center' },
        h('button', { class: 'primary big', type: 'button', onclick: settingsDialog }, 'Подключить сервер Proxmox'),
        h('button', { class: 'big', type: 'button', onclick: () => rpc('openEditor', {}) }, 'Сначала создать пресеты'))));
    main.append(presetSection());
    return;
  }

  if (!st.loggedIn && !st.hasSavedPassword) {
    const pw = h('input', { type: 'password', placeholder: 'Пароль ' + st.settings.user });
    const go = async () => { try { st = await act(() => rpc('login', { password: pw.value })); renderTop(); refresh(); } catch (e) { /* показано */ } };
    pw.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    main.append(h('div', { class: 'card login' },
      h('h2', null, 'Вход в Proxmox'),
      h('div', { class: 'muted' }, `${st.settings.user} на ${st.settings.host}:${st.settings.port}`),
      h('div', { class: 'row', style: 'padding:0;border:0;display:flex' }, pw, h('button', { class: 'primary', type: 'button', onclick: go }, 'Войти'))));
    main.append(presetSection());
    setTimeout(() => pw.focus());
    return;
  }

  // ---- последняя запущенная
  const last = st.last && (vmByVmid(st.last.vmId) || (vms == null ? null : undefined));
  if (st.last) {
    const v = last || { vmid: st.last.vmId, node: st.last.node, name: st.last.name, status: vms == null ? '' : 'missing' };
    const run = v.status === 'running', b = busy.has(+v.vmid), p = profByVmid(v.vmid);
    main.append(h('div', { class: 'card hero' },
      h('div', null,
        h('div', { class: 'lbl' }, 'Последняя запущенная система'),
        h('div', { class: 'name' }, h('span', { class: 'dot ' + (v.status || '') }), v.name),
        h('div', { class: 'meta' },
          h('span', null, `VMID ${v.vmid} · узел ${v.node}`),
          v.status === 'missing' ? h('span', { class: 'badge err' }, 'не найдена на сервере') : v.status ? h('span', null, stText(v) + (run ? ' · ' + fmtUptime(v.uptime) : '')) : null,
          p ? h('span', null, presetOf(getP(ws, p, 'preset')).label) : null,
          st.last.when ? h('span', { class: 'faint' }, 'открывали ' + new Date(st.last.when).toLocaleString('ru-RU')) : null)),
      h('div', { class: 'acts' },
        b ? h('span', { class: 'spin' }) : null,
        v.status === 'missing' ? null : h('button', { class: 'primary big', type: 'button', disabled: b, onclick: () => connect(v, true) }, run ? '🖥 Открыть экран' : '▶ Запустить'),
        last ? h('button', { class: 'ghost', type: 'button', title: 'Действия', onclick: e => vmMenu(v, e.currentTarget) }, '⋯') : null)));
  }

  // ---- список ВМ
  const search = h('input', { type: 'text', placeholder: 'Поиск по имени, VMID, тегу…', value: filter, oninput: e => { filter = e.target.value; renderList(); } });
  const only = h('input', { type: 'checkbox', checked: st.settings.onlyVmforge, onchange: async e => { st.settings.onlyVmforge = e.target.checked; await rpc('setPref', { key: 'onlyVmforge', value: String(e.target.checked) }); renderList(); } });
  main.append(h('div', { class: 'sechead' },
    h('h2', null, 'Виртуальные машины'),
    search,
    h('label', { class: 'chk', title: 'Показывать только ВМ, созданные VMForge (тег vmforge)' }, only, 'только VMForge'),
    h('button', { type: 'button', class: 'small', onclick: () => refresh() }, '⟳ Обновить')));
  const listBox = h('div', { class: 'list' });
  main.append(listBox);

  function renderList() {
    listBox.innerHTML = '';
    if (vms == null) return listBox.append(h('div', { class: 'empty' }, h('span', { class: 'spin' }), ' Загрузка…'));
    if (vmError) listBox.append(h('div', { class: 'empty', style: 'color:var(--err)' }, vmError));
    const q = filter.trim().toLowerCase();
    const list = qemu()
      .filter(v => !st.settings.onlyVmforge || isVmforge(v) || profByVmid(v.vmid))
      .filter(v => !q || `${v.name} ${v.vmid} ${v.tags || ''} ${v.node}`.toLowerCase().includes(q))
      .sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || a.vmid - b.vmid);
    if (!list.length && !vmError) listBox.append(h('div', { class: 'empty' }, st.settings.onlyVmforge && qemu().length ? 'ВМ VMForge нет. Снимите галочку «только VMForge» или разверните пресеты ниже.' : 'Виртуальных машин нет.'));
    for (const v of list) {
      const run = v.status === 'running', b = busy.has(+v.vmid), p = profByVmid(v.vmid);
      const tags = String(v.tags || '').split(/[;, ]/).filter(t => t && t !== 'vmforge');
      listBox.append(h('div', { class: 'row vmrow' + (st.last && +st.last.vmId === +v.vmid ? ' last' : ''), ondblclick: () => connect(v, true) },
        h('span', { class: 'dot ' + v.status }),
        h('div', { class: 'nm' }, v.name || `VM ${v.vmid}`, h('small', null, `VMID ${v.vmid} · ${v.node}`)),
        h('div', { class: 'info' },
          p ? h('span', null, presetOf(getP(ws, p, 'preset')).label) : null,
          tags.map(t => h('span', { class: 'badge acc', title: 'VPN-выход' }, t)),
          v.maxmem ? h('span', { class: 'faint' }, `${v.maxcpu} vCPU · ${Math.round(v.maxmem / 1073741824)} ГБ`) : null),
        h('div', { class: 'st' }, stText(v), run && v.uptime ? h('div', { class: 'faint' }, fmtUptime(v.uptime)) : null),
        h('div', { class: 'acts' },
          b ? h('span', { class: 'spin' }) : null,
          h('button', { type: 'button', class: run ? '' : 'primary', disabled: b, onclick: () => connect(v, true) }, run ? '🖥 Открыть' : '▶ Запустить'),
          h('button', { type: 'button', class: 'ghost', title: 'Действия', onclick: e => vmMenu(v, e.currentTarget) }, '⋯'))));
    }
  }
  renderList();

  main.append(presetSection());
  main.scrollTop = scroll;
}

function presetSection() {
  const box = h('div');
  box.append(h('div', { class: 'sechead' },
    h('h2', null, 'Пресеты в программе'),
    h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#new' }) }, '+ Новый пресет'),
    h('button', { type: 'button', class: 'small', onclick: () => $('#file').click() }, 'Импорт…'),
    ws && ws.profiles.length && st && st.settings.host ? h('button', { type: 'button', class: 'small', onclick: () => deployDialog() }, '⇪ Развернуть на сервере…') : null));
  const list = h('div', { class: 'list' });
  box.append(list);
  if (!ws || !ws.profiles.length) {
    list.append(h('div', { class: 'empty' }, 'Пресетов пока нет. Создайте их в редакторе или перетащите сюда JSON-файл с пресетами.'));
    return box;
  }
  for (const p of ws.profiles) {
    const vmid = getP(ws, p, 'vmid'), v = vms ? vmByVmid(vmid) : null;
    list.append(h('div', { class: 'row prow' },
      h('div', { class: 'nm' }, getP(ws, p, 'name'), h('small', null, `VMID ${vmid} · ${getP(ws, p, 'ip')}`)),
      h('div', { class: 'info' },
        h('span', null, presetOf(getP(ws, p, 'preset')).label),
        h('span', { class: 'faint' }, `${getP(ws, p, 'hostname')} / ${getP(ws, p, 'user')}`),
        getP(ws, p, 'outbound') ? h('span', { class: 'badge acc' }, getP(ws, p, 'outbound')) : null),
      h('div', { class: 'st' }, vms == null ? '' : v ? h('span', { class: 'badge ok' }, 'развёрнут') : h('span', { class: 'badge' }, 'не развёрнут')),
      h('div', { class: 'acts' },
        v ? h('button', { type: 'button', class: 'small', onclick: () => connect(v, true) }, v.status === 'running' ? '🖥 Открыть' : '▶ Запустить') : null,
        h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#profile=' + encodeURIComponent(p.id) }) }, '✎ Изменить'),
        h('button', { type: 'button', class: 'small', onclick: () => exportProfile(p) }, 'Экспорт'),
        st && st.settings.host ? h('button', { type: 'button', class: 'small', onclick: () => deployDialog([p]) }, 'Развернуть') : null)));
  }
  return box;
}

/* ============================================================ запуск */
$('#btn-settings').onclick = () => st && settingsDialog();
$('#server').onclick = () => st && settingsDialog();
$('#btn-editor').onclick = () => rpc('openEditor', {});
$('#file').onchange = e => { importFiles([...e.target.files]); e.target.value = ''; };

let dragDepth = 0;
document.addEventListener('dragenter', e => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; $('#drop').hidden = false; } });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; $('#drop').hidden = true;
  const files = [...e.dataTransfer.files].filter(f => /\.json$/i.test(f.name));
  if (files.length) importFiles(files); else if (e.dataTransfer.files.length) toast('Сюда можно перетащить только пресеты (.json). Файлы для ВМ перетаскивайте в окно её экрана.', true);
});
document.addEventListener('keydown', e => { if (e.key === 'F5') { e.preventDefault(); refresh(); } });

window.addEventListener('storage', e => { if (e.key === LS_KEY) { ws = loadWs(); render(); } });
on('activated', () => { ws = loadWs(); if (st && st.loggedIn) refresh(true); else render(); });

(async () => {
  if (!window.Bridge.available) { document.body.innerHTML = '<p style="padding:30px">Эта страница работает только внутри VMForge Desktop.</p>'; return; }
  st = await rpc('state');
  renderTop();
  render();
  if (st.settings.host && (st.loggedIn || st.hasSavedPassword)) {
    vms = null; render();
    await refresh();
    renderTop();
  }
  schedule();
})();
