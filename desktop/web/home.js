// VMForge Desktop — главный экран: машины, образы Windows, VPN-шлюз, профили, настройки.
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
let st = null;              // настройки и сведения о программе
let lib = null;             // { items, gateway, jobs } — машины и образы
let ws = loadWs();          // настройки VMForge (профили, сеть, VPN, образ) из хранилища программы
const busy = new Set();     // id, по которым идёт действие
const jobs = {};            // загрузки: id → {title, done, total}
let filter = '';
let lastAccel = '';

function loadWs() {
  try { const j = JSON.parse(localStorage.getItem(LS_KEY)); if (j && j.kind === 'vmforge-workspace') return migrateWs(j); } catch (e) { /* пусто */ }
  return null;
}
function saveWs() { localStorage.setItem(LS_KEY, JSON.stringify(ws)); }
function ensureWs() { if (!ws) { ws = newWorkspace(); saveWs(); } return ws; }

function toast(text, err) {
  const t = h('div', { class: err ? 'err' : '' }, text);
  $('#toast').append(t);
  setTimeout(() => t.remove(), err ? 8000 : 3500);
}

function modal(title, body, buttons, opts = {}) {
  const ov = h('div', { class: 'overlay', onmousedown: e => { if (e.target === ov && !opts.sticky) close(); } });
  const close = () => ov.remove();
  const foot = h('div', { class: 'mf' }, buttons.map(b => h('button', {
    type: 'button', class: b.cls || '',
    onclick: async ev => {
      if (!b.fn) return close();
      const btn = ev.currentTarget;
      btn.disabled = true;
      try { if (await b.fn() !== false) close(); } catch (e) { toast(e.message || String(e), true); } finally { if (ov.isConnected) btn.disabled = false; }
    },
  }, b.label)));
  ov.append(h('div', { class: 'modal' + (opts.wide ? ' wide' : '') }, h('h3', null, title), h('div', { class: 'mb' }, body), foot));
  document.body.append(ov);
  const first = ov.querySelector('input:not([type=checkbox]):not([type=radio]), select');
  if (first) first.focus();
  ov.addEventListener('keydown', e => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') { const p = foot.querySelector('button.primary'); if (p) p.click(); }
  });
  return close;
}

async function act(fn, okText) {
  try { const r = await fn(); if (okText) toast(okText); return r; }
  catch (e) { toast(e.message || String(e), true); throw e; }
}

/* ============================================================ данные */
async function refresh() {
  try { lib = await rpc('library'); } catch (e) { lib = lib || { items: [], gateway: {}, jobs: [] }; }
  render();
  renderTop();
}
setInterval(() => { if (document.visibilityState === 'visible' && !document.querySelector('.overlay, .menu')) refresh(); }, 4000);

const vmsOf = () => (lib ? lib.items : []).filter(x => x.kind === 'vm');
const tplsOf = () => (lib ? lib.items : []).filter(x => x.kind === 'template');
const byId = id => (lib ? lib.items : []).find(x => x.id === id);
const profById = id => ws && ws.profiles.find(p => p.id === id);
const stText = s => ({ running: 'работает', stopped: 'выключена', paused: 'пауза', starting: 'запускается', stopping: 'выключается' }[s] || s || '—');
const gb = mb => String(Math.round(mb / 1024 * 10) / 10).replace('.', ',') + ' ГБ';
const fmtBytes = b => b > 1073741824 ? (b / 1073741824).toFixed(1).replace('.', ',') + ' ГБ' : Math.max(1, Math.round(b / 1048576)) + ' МБ';

function gwSpec() {
  ensureWs();
  return localGwFiles(ws, { davPort: st.settings.davPort });
}

/* ============================================================ место на диске */
const GB = 1073741824;
const fmtGb = b => (b / GB).toFixed(b >= 10 * GB ? 0 : 1).replace('.', ',') + ' ГБ';

/**
 * Поле «папка» с полосой места на диске.
 * need() → { bytes, max?, text } — сколько займёт операция (max — до скольких может вырасти).
 * Полоса: занято другим | займёт | может вырасти | свободно останется.
 */
function folderField(initial, need, opts = {}) {
  const inp = h('input', { type: 'text', value: initial || '', placeholder: opts.placeholder || '' });
  const bar = h('div', { class: 'space' });
  const txt = h('div', { class: 'space-txt' });
  const msg = h('div', { class: 'space-msg' });
  let info = null, seq = 0, timer = null;
  const draw = () => {
    bar.innerHTML = ''; txt.innerHTML = ''; msg.textContent = ''; msg.className = 'space-msg';
    if (!info) return;
    if (info.error) { msg.textContent = info.error; msg.className = 'space-msg err'; return; }
    const n = need ? need() : { bytes: 0 };
    const used = info.total - info.free, take = Math.min(n.bytes || 0, info.free), grow = Math.max(0, Math.min((n.max || 0) - (n.bytes || 0), info.free - take));
    const pc = x => Math.max(x > 0 ? 0.6 : 0, x / info.total * 100) + '%';
    const bad = (n.bytes || 0) > info.free;
    bar.append(
      h('i', { class: 'used', style: 'width:' + pc(used), title: 'Уже занято: ' + fmtGb(used) }),
      take ? h('i', { class: 'need' + (bad ? ' bad' : ''), style: 'width:' + pc(take), title: (n.text || 'Займёт') + ': ' + fmtGb(n.bytes) }) : null,
      grow ? h('i', { class: 'grow', style: 'width:' + pc(grow), title: 'Может вырасти ещё на ' + fmtGb(grow) }) : null);
    const left = info.free - (n.bytes || 0);
    txt.append(
      h('span', null, h('b', null, `Диск ${info.root.replace(/\\$/, '')}`), info.label ? ` (${info.label})` : '', ` · всего ${fmtGb(info.total)}`),
      h('span', null, n.bytes ? h('span', { class: 'lg need' }, `${n.text || 'займёт'} ~${fmtGb(n.bytes)}`) : null,
        n.max > n.bytes ? h('span', { class: 'lg grow' }, `до ${fmtGb(n.max)}`) : null,
        h('span', { class: 'lg free' }, bad ? 'не хватает ' + fmtGb(-left) : `останется ${fmtGb(Math.max(0, left))} из ${fmtGb(info.free)} свободных`)));
    if (bad) { msg.textContent = `Не хватает места: нужно около ${fmtGb(n.bytes)}, а свободно ${fmtGb(info.free)}. Выберите папку на другом диске.`; msg.className = 'space-msg err'; }
    else if (n.max && n.max > info.free) { msg.textContent = `Хватит на старт, но если диск машины вырастет до ${fmtGb(n.max)}, места не останется.`; msg.className = 'space-msg warn'; }
    else if (!info.exists) msg.textContent = 'Папки ещё нет — она будет создана.';
  };
  const load = async () => {
    const my = ++seq, p = inp.value.trim();
    if (!p) { info = null; draw(); return; }
    try { const r = await rpc('diskSpace', { path: p }); if (my === seq) { info = r; draw(); } }
    catch (e) { if (my === seq) { info = { error: e.message }; draw(); } }
  };
  inp.oninput = () => { clearTimeout(timer); timer = setTimeout(load, 300); };
  const browse = h('button', { type: 'button', class: 'small', onclick: async () => { const d = await rpc('pickFolder', { title: opts.title || 'Выберите папку' }); if (d) { inp.value = d; load(); } } }, 'Обзор…');
  const reset = opts.def ? h('button', { type: 'button', class: 'small ghost', title: 'Папка по умолчанию: ' + opts.def, onclick: () => { inp.value = opts.def; load(); } }, '↺') : null;
  load();
  return {
    el: h('div', { class: 'folder' }, h('div', { class: 'frow' }, inp, browse, reset), bar, txt, msg),
    get value() { return inp.value.trim(); },
    refresh: draw,
    ok() { const n = need ? need() : { bytes: 0 }; return !info || info.error ? !info : (n.bytes || 0) <= info.free; },
  };
}
const vmsDirDefault = () => (st.library || '').replace(/\\$/, '') + '\\vms';

/* ============================================================ запуск: окно с шагами и ошибкой */
const startWatch = {};
function startProgress(v) {
  const steps = h('ol', { class: 'pg' });
  const err = h('div', { class: 'pg-err', hidden: true });
  let last = null;
  const step = text => {
    if (last) { last.classList.remove('run'); last.classList.add('ok'); }
    last = h('li', { class: 'run' }, text); steps.append(last);
  };
  const close = modal(`Запуск «${v.name}»`, h('div', { class: 'form' }, steps, err),
    [{ label: '📄 Журнал QEMU', fn: () => { logDialog(v); return false; } }, { label: 'Закрыть' }], { sticky: true });
  step('Проверка файлов и места на диске…');
  return {
    step,
    done() { close(); },
    fail(message) {
      if (last) { last.classList.remove('run'); last.classList.add('bad'); }
      err.hidden = false; err.innerHTML = '';
      err.append(h('b', null, 'Не удалось запустить'), h('div', null, message));
      if (v.kind === 'template') err.append(h('div', { class: 'faint' },
        'Если окно установки Windows появляется и сразу пишет об ошибке — обычно не совпадает редакция или язык с ISO. ',
        h('a', { onclick: () => { close(); newTemplateDialog(v); } }, 'Открыть параметры образа'), ' — редакция и язык подставятся из ISO автоматически.'));
    },
  };
}
on('progress', d => { const w = startWatch[d.id]; if (w) w.step(d.text); });

/* ============================================================ действия с машинами */
async function startVm(v, openScreen) {
  if (busy.has(v.id)) return;
  busy.add(v.id); render();
  const pg = v.kind === 'template' || openScreen ? startProgress(v) : null;
  if (pg) startWatch[v.id] = pg;
  try {
    const gateway = v.kind === 'vm' || v.net === 'gw' ? gwSpec() : null;
    if (openScreen) await rpc('connect', { id: v.id, start: true, gateway });
    else { const r = await rpc('start', { id: v.id, gateway }); if (r && r.accel) lastAccel = r.accel; toast(`«${v.name}» запущена`); }
    if (pg) pg.done();
  } catch (e) { if (pg) pg.fail(e.message); else toast(e.message, true); }
  finally { delete startWatch[v.id]; busy.delete(v.id); refresh(); }
}

async function vmAction(v, action, label) {
  busy.add(v.id); render();
  try { await rpc('action', { id: v.id, action }); if (label) toast(`«${v.name}»: ${label}`); }
  catch (e) { toast(e.message, true); }
  finally { busy.delete(v.id); setTimeout(refresh, 600); }
}

async function snapshotsDialog(v) {
  let list = [];
  try { list = await rpc('snapshots', { id: v.id }); } catch (e) { return toast(e.message, true); }
  const off = v.status === 'stopped';
  const name = h('input', { type: 'text', placeholder: 'Имя нового снимка, например before-test', value: '' });
  const rows = h('div', { class: 'checklist', style: 'max-height:260px' });
  if (!list.length) rows.append(h('div', { class: 'faint' }, 'Снимков нет'));
  let close;
  for (const s of list) {
    rows.append(h('div', { class: 'snaprow' },
      h('b', null, s.name), h('span', { class: 'faint' }, new Date(s.date).toLocaleString('ru-RU')),
      h('span', { style: 'flex:1' }),
      h('button', { type: 'button', class: 'small', disabled: !off, onclick: async () => { if (!confirm(`Откатить «${v.name}» к снимку «${s.name}»? Изменения после снимка пропадут.`)) return; try { await rpc('snapshot', { id: v.id, op: 'revert', name: s.name }); toast('Откат выполнен'); close(); } catch (e) { toast(e.message, true); } } }, '⎌ Откатить'),
      h('button', { type: 'button', class: 'small danger', disabled: !off, onclick: async () => { if (!confirm(`Удалить снимок «${s.name}»?`)) return; try { await rpc('snapshot', { id: v.id, op: 'delete', name: s.name }); close(); snapshotsDialog(v); } catch (e) { toast(e.message, true); } } }, 'Удалить')));
  }
  close = modal(`Снимки — ${v.name}`, h('div', null,
    off ? null : h('div', { class: 'banner warn' }, 'Снимки создаются и откатываются при выключенной машине.'),
    rows,
    h('div', { class: 'frow', style: 'margin-top:12px' }, name)), [
    { label: 'Закрыть' },
    { label: '📷 Сделать снимок', cls: 'primary', fn: async () => { if (!off) { toast('Сначала выключите машину', true); return false; } await rpc('snapshot', { id: v.id, op: 'create', name: name.value.trim() }); toast('Снимок создан'); } },
  ]);
}

function renameDialog(v) {
  const inp = h('input', { type: 'text', value: v.name });
  modal('Переименовать', inp, [{ label: 'Отмена' }, { label: 'Сохранить', cls: 'primary', fn: async () => { await rpc('rename', { id: v.id, name: inp.value }); refresh(); } }]);
}

function deleteDialog(v) {
  modal(v.kind === 'template' ? 'Удалить образ?' : 'Удалить машину?',
    h('p', { class: 'muted', style: 'margin:0' }, `«${v.name}» и её диск (${fmtBytes(v.diskBytes)}) будут удалены без возможности восстановления.` + (v.kind === 'vm' ? ' Профиль останется.' : '')),
    [{ label: 'Отмена' }, { label: 'Удалить', cls: 'danger', fn: async () => { await rpc('delete', { id: v.id }); toast('Удалено'); refresh(); } }]);
}

async function logDialog(v) {
  let text = '';
  try { text = v === 'gateway' ? await rpc('gwLog') : await rpc('log', { id: v.id }); } catch (e) { text = e.message; }
  const pre = h('pre', { class: 'log' }, text || '(пусто)');
  modal(v === 'gateway' ? 'Консоль VPN-шлюза' : `Журнал QEMU — ${v.name}`, pre, [{ label: 'Закрыть' }], { wide: true });
  setTimeout(() => { pre.scrollTop = pre.scrollHeight; });
}

function menu(items, anchor) {
  document.querySelectorAll('.menu').forEach(m => m.remove());
  const m = h('div', { class: 'menu' }, items.map(it => it === '-' ? h('hr') : it && h('button', { type: 'button', disabled: it.dis, onclick: () => { m.remove(); it.fn(); } }, it.label)));
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + 'px';
  m.style.left = Math.max(8, r.right - m.offsetWidth) + 'px';
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off); } }));
}

function vmMenu(v, anchor) {
  const run = v.status !== 'stopped', p = profById(v.profileId);
  menu([
    { label: '▶ Запустить без открытия экрана', fn: () => startVm(v, false), dis: run },
    { label: '⏻ Выключить (корректно)', fn: () => vmAction(v, 'shutdown', 'отправлена команда выключения'), dis: !run },
    { label: '⟲ Сброс (reset)', fn: () => vmAction(v, 'reset', 'сброшена'), dis: !run },
    v.status === 'paused' ? { label: '▶ Продолжить', fn: () => vmAction(v, 'resume') } : { label: '⏸ Пауза', fn: () => vmAction(v, 'pause'), dis: !run },
    { label: '■ Выключить принудительно', fn: () => vmAction(v, 'poweroff', 'выключена'), dis: !run },
    '-',
    { label: '📷 Снимки…', fn: () => snapshotsDialog(v) },
    { label: '✎ Переименовать…', fn: () => renameDialog(v) },
    p ? { label: '✎ Открыть профиль в редакторе', fn: () => rpc('openEditor', { hash: '#profile=' + encodeURIComponent(p.id) }) } : null,
    { label: '📁 Папка машины', fn: () => rpc('openFolder', { what: 'vm', id: v.id }) },
    { label: '📄 Журнал QEMU', fn: () => logDialog(v) },
    { label: '📦 Экспорт машины целиком…', fn: () => exportVmDialog(v), dis: run },
    '-',
    { label: '🗑 Удалить…', fn: () => deleteDialog(v), dis: run },
  ], anchor);
}

/* ============================================================ создание машины */
function newVmDialog(preselect) {
  ensureWs();
  const ready = tplsOf().filter(t => t.state === 'ready');
  if (!ws.profiles.length) return modal('Нет профилей', h('p', { class: 'muted', style: 'margin:0' }, 'Машина создаётся из профиля: в нём железо, SMBIOS, сеть и учётная запись Windows. Создайте профиль в редакторе.'), [{ label: 'Закрыть' }, { label: '+ Новый профиль', cls: 'primary', fn: () => rpc('openEditor', { hash: '#new' }) }]);
  if (!ready.length) return modal('Нет готового образа Windows', h('p', { class: 'muted', style: 'margin:0' }, 'Сначала один раз подготовьте золотой образ: Windows ставится автоматически из ISO, затем каждая машина создаётся из него за секунды.'), [{ label: 'Закрыть' }, { label: '+ Подготовить образ', cls: 'primary', fn: () => newTemplateDialog() }]);
  const sel = h('select', null, ws.profiles.map(p => h('option', { value: p.id, selected: preselect === p }, `${getP(ws, p, 'name')} — ${presetOf(getP(ws, p, 'preset')).label}`)));
  const tsel = h('select', null, ready.map(t => h('option', { value: t.id }, `${t.name} (${t.edition || 'Windows'})`)));
  const startCb = h('input', { type: 'checkbox', checked: true });
  const info = h('div', { class: 'faint', style: 'font-size:12.5px' });
  const upd = () => {
    const p = profById(sel.value); info.innerHTML = '';
    const used = vmsOf().filter(v => v.profileId === p.id);
    const errs = validateAll(ws).filter(i => i.scope === 'profile' && i.id === p.id && i.level === 'error');
    info.append(
      h('div', null, `${getP(ws, p, 'cores') * getP(ws, p, 'threads')} vCPU · ${gb(+getP(ws, p, 'memory'))} RAM · ${getP(ws, p, 'cpuModel') || 'CPU по умолчанию'}`),
      h('div', null, `Имя ПК ${getP(ws, p, 'hostname')} · пользователь ${getP(ws, p, 'user')} · IP ${getP(ws, p, 'ip')} · выход ${getP(ws, p, 'outbound') || '—'}`),
      getP(ws, p, 'cores') * getP(ws, p, 'threads') > st.hostCpus ? h('div', { class: 'warn' }, `⚠ vCPU больше, чем логических процессоров у этого ПК (${st.hostCpus}) — при запуске будет уменьшено до ${st.hostCpus}`) : null,
      +getP(ws, p, 'memory') > st.hostRamMb * 0.8 ? h('div', { class: 'warn' }, `⚠ RAM почти как у всего ПК (${gb(st.hostRamMb)}) — уменьшите в профиле`) : null,
      used.length ? h('div', { class: 'warn' }, `⚠ Из этого профиля уже создана машина «${used[0].name}». У второй будут те же MAC, IP и серийные номера — лучше «Копия профиля с новыми ID».`) : null,
      errs.length ? h('div', { class: 'err' }, '✖ В профиле есть ошибки: ' + errs.map(e => e.label + ' — ' + e.msg).join('; ')) : null);
    folder.refresh();
  };
  const vmNeed = () => {
    const p = profById(sel.value), t = byId(tsel.value);
    const max = Math.max(+getP(ws, p, 'diskGrow') || 0, t ? t.diskSize || 64 : 64) * GB;
    return getP(ws, p, 'clone') === 'full' ? { bytes: (t ? t.diskBytes : 20 * GB) + 2 * GB, max, text: 'полный клон займёт' } : { bytes: 3 * GB, max: max - (t ? t.diskBytes : 0), text: 'связанный клон займёт' };
  };
  const folder = folderField(vmsDirDefault(), vmNeed, { title: 'Папка для диска машины', def: vmsDirDefault() });
  sel.onchange = upd; tsel.onchange = upd; upd();
  const create = async copy => {
    let p = profById(sel.value);
    if (validateAll(ws).some(i => i.scope === 'profile' && i.id === p.id && i.level === 'error')) throw new Error('Исправьте ошибки профиля в редакторе');
    if (!folder.ok()) throw new Error('Не хватает места на диске — выберите другую папку');
    if (copy) { const q = duplicateProfile(ws, p); q.v.name = getP(ws, p, 'name') + '-2'; ws.profiles.push(q); saveWs(); p = q; }
    const spec = localVmSpec(ws, p);
    spec.diskDir = folder.value === vmsDirDefault() ? '' : folder.value;
    const v = await rpc('createVm', { spec, template: tsel.value });
    toast(`Машина «${v.name}» создана`);
    await refresh();
    if (startCb.checked) startVm(v, true);
  };
  modal('Новая машина', h('div', { class: 'form' },
    h('label', null, 'Профиль', sel), info,
    h('label', null, 'Образ Windows', tsel),
    h('label', null, 'Где хранить диск машины', folder.el),
    h('label', { class: 'chk' }, startCb, 'Сразу запустить и открыть экран'),
    h('p', { class: 'faint', style: 'margin:0' }, 'Связанный клон хранит только отличия от образа: создаётся за секунды и растёт по мере работы, но образ должен оставаться на месте. Полный клон (выбирается в профиле) — независимая копия. При первом запуске Windows применит настройки профиля: имя ПК, пользователь, регион, MachineGuid; если в профиле включён снимок «clean», машина выключится, снимок будет сделан, и она запустится снова.')),
    [{ label: 'Отмена' }, { label: 'Копия профиля с новыми ID', fn: () => create(true) }, { label: 'Создать', cls: 'primary', fn: () => create(false) }]);
}

/* ============================================================ образ Windows */
// Общие ключи установки Microsoft (GVLK): не активируют Windows, только выбирают редакцию.
// Ознакомительным (Evaluation) и серверным ISO ключ не нужен.
const SETUP_KEYS = [
  [/Evaluation|Server/i, ''],
  [/Pro Education N$/i, 'YVWGF-BXNMC-HTQYQ-CPQ99-66QFC'], [/Pro Education$/i, '6TP4R-GNPTD-KYYHQ-7B7DP-J447Y'],
  [/Pro for Workstations N$/i, 'WYPNQ-8C467-V2W6J-TX4WX-WT2RQ'], [/Pro for Workstations$/i, 'NRG8B-VKK3Q-CXVCJ-9G2XF-6Q84J'],
  [/Education N$/i, '2WH4N-8QGBV-H22JP-CT43Q-MDWWJ'], [/Education$/i, 'NW6C2-QMPVW-D7KKK-3GKT6-6VJXD'],
  [/Enterprise N$/i, 'DPH2V-TTNVB-4X9Q3-TJR4H-KHJW4'], [/Enterprise$/i, 'NPPR9-FWDCX-D2C8J-H872K-2YT43'],
  [/Home Single Language$/i, 'BT79Q-G7N6G-PGBYW-4YWX6-6F4BT'], [/Home N$/i, '4CPRK-NM3K3-X6XXQ-RXX86-WXCHW'], [/Home$/i, 'YTMG3-N6DKC-DKB77-7M9GH-8HVX7'],
  [/Pro N$/i, 'MH37W-N47XK-V7XM9-C7227-GCQG9'], [/Pro$/i, 'VK7JG-NPHTM-C97JM-9MPGT-3V66T'],
];
const setupKeyFor = name => { const m = SETUP_KEYS.find(([re]) => re.test(name)); return m ? m[1] : ''; };

function newTemplateDialog(redo) {
  ensureWs();
  const T = k => getT(ws, k);
  const bundled = st.bundledIsos || [];
  const cur = T('winIsoPath');
  let chosen = bundled.find(b => b.path === cur) || (!cur ? bundled[0] : null) || null;
  const iso = h('input', { type: 'text', value: chosen ? chosen.path : cur, placeholder: 'C:\\ISO\\Win11_24H2_Russian_x64.iso' });
  const pickIso = h('button', { type: 'button', class: 'small', onclick: async () => { const f = await rpc('pickFile', { title: 'ISO Windows', filter: 'Образ диска (*.iso)|*.iso|Все файлы|*.*' }); if (f) { iso.value = f; readIso(); } } }, 'Выбрать…');
  const isoRow = h('div', { class: 'frow', style: chosen ? 'display:none' : '' }, iso, pickIso);
  const bsel = bundled.length ? h('select', { onchange: () => { chosen = bundled[+bsel.value] || null; iso.value = chosen ? chosen.path : (bundled.some(b => b.path === iso.value) ? '' : iso.value); isoRow.style.display = chosen ? 'none' : ''; readIso(); } },
    ...bundled.map((b, i) => h('option', { value: i, selected: b === chosen }, b.title + ' (скачан при установке)')), h('option', { value: -1, selected: !chosen }, 'Свой ISO…')) : null;
  const vio = h('input', { type: 'text', value: T('virtioPath') || st.virtioIso || '', placeholder: 'не обязательно, но нужно для буфера обмена и перетаскивания' });
  const pickVio = h('button', { type: 'button', class: 'small', onclick: async () => { const f = await rpc('pickFile', { title: 'ISO virtio-win', filter: 'Образ диска (*.iso)|*.iso|Все файлы|*.*' }); if (f) vio.value = f; } }, 'Выбрать…');
  const dl = h('button', { type: 'button', class: 'small', onclick: async () => { await rpc('downloadVirtio'); toast('virtio-win.iso скачивается (~880 МБ) — прогресс вверху окна. Когда закончится, откройте этот диалог снова.'); } }, 'Скачать (~880 МБ)');

  // редакции и язык читаются прямо из ISO (sources\install.wim)
  const ed = h('select', { disabled: true, onchange: () => sumUpd() });
  const edText = h('input', { type: 'text', value: T('edition'), style: 'display:none', oninput: () => sumUpd() });
  const isoState = h('small', { class: 'faint' });
  let info = null, seq = 0;
  const edition = () => info ? ed.value : edText.value.trim();
  const lang = () => (info && info.language) || (chosen && chosen.lang) || T('uiLang');
  async function readIso() {
    const p = iso.value.trim(), my = ++seq;
    info = null; ed.innerHTML = ''; ed.disabled = true; ed.style.display = ''; edText.style.display = 'none';
    isoState.className = 'faint'; isoState.textContent = p ? 'Читаю ISO…' : 'Выберите ISO — редакции и язык определятся из него';
    sumUpd();
    if (!p) return;
    try {
      const r = await rpc('isoInfo', { path: p });
      if (my !== seq) return;
      info = r;
      const want = [T('edition'), chosen && chosen.edition].filter(Boolean);
      const pick = r.editions.find(e => want.includes(e.name)) || r.editions.find(e => / Pro$/.test(e.name)) || r.editions[0];
      for (const e of r.editions) ed.append(h('option', { value: e.name, selected: e === pick }, e.displayName && e.displayName !== e.name ? `${e.displayName} (${e.name})` : e.name));
      ed.disabled = false;
      isoState.textContent = `В ISO редакций: ${r.editions.length} · язык ${r.language || 'не указан'} · ${fmtBytes(r.size)}`;
    } catch (e) {
      if (my !== seq) return;
      isoState.className = 'err'; isoState.textContent = '✖ ' + e.message + ' — укажите редакцию вручную.';
      ed.style.display = 'none'; edText.style.display = '';
    }
    sumUpd();
  }

  const folder = folderField(ws.tpl.v.tplDir || vmsDirDefault(), () => ({ bytes: 25 * GB, max: (+T('diskSize') || 64) * GB, text: 'образ займёт' }), { title: 'Папка для диска образа', def: vmsDirDefault() });
  const summary = h('div', { class: 'faint', style: 'font-size:12.5px' });
  function sumUpd() {
    const e = edition(), k = setupKeyFor(e);
    summary.textContent = `Редакция: ${e || '—'} · язык ${lang() || 'спросит установщик'} · ключ установки: ${k ? 'общий ключ Microsoft (только выбирает редакцию, не активирует)' : 'не нужен'} · диск ${T('diskSize')} ГБ · ${T('cores')} ядра · ${gb(+T('memory'))} · сеть при подготовке: ${{ gw: 'через VPN-шлюз', nat: 'напрямую (NAT)', none: 'нет' }[T('tplNet')]}`;
  }
  readIso();
  const needVirtio = localTplSpec(ws).needVirtio;
  modal(redo ? `Переустановить образ «${redo.name}»` : 'Подготовить образ Windows', h('div', { class: 'form' },
    h('p', { class: 'muted', style: 'margin:0' }, 'Windows установится сама: разметка диска, редакция, служебный пользователь, драйверы и агенты. Займёт 20–60 минут; окно установки можно смотреть, но ничего нажимать не нужно. В конце sysprep выключит машину — образ готов, и из него создаются все машины.'),
    h('label', null, 'ISO Windows', bsel, isoRow),
    h('label', null, 'Редакция', ed, edText, isoState),
    h('label', null, 'ISO virtio-win (драйверы и агенты)', h('div', { class: 'frow' }, vio, pickVio, st.virtioIso ? null : dl)),
    h('label', null, 'Где хранить диск образа', folder.el,
      h('small', null, 'ISO нужен только на время установки — диск образа создаётся здесь, а не рядом с ISO. Машины по умолчанию хранят свои изменения в папке библиотеки.')),
    summary,
    h('div', null, h('a', { onclick: () => rpc('openEditor', { hash: '#page=tpl' }) }, 'Остальные параметры образа (диск, ядра, память, агенты) — в редакторе →'))),
  [{ label: 'Отмена' }, { label: redo ? 'Переустановить' : 'Создать и запустить установку', cls: 'primary', fn: async () => {
    const path = iso.value.trim(), e = edition();
    if (!path) throw new Error('Укажите ISO Windows');
    if (!e) throw new Error('Укажите редакцию Windows');
    if (!folder.ok()) throw new Error('Не хватает места на диске для образа — выберите другую папку');
    Object.assign(ws.tpl.v, { winIsoPath: path, edition: e, productKey: setupKeyFor(e) || ' ' });
    if (lang()) ws.tpl.v.uiLang = lang(); else ws.tpl.v.uiLang = ' ';
    if (vio.value.trim()) ws.tpl.v.virtioPath = vio.value.trim(); else delete ws.tpl.v.virtioPath;
    if (folder.value && folder.value !== vmsDirDefault()) ws.tpl.v.tplDir = folder.value; else delete ws.tpl.v.tplDir;
    saveWs();
    if (needVirtio && !ws.tpl.v.virtioPath && !confirm('Без virtio-win не будет общего буфера обмена и передачи файлов через агент (общая папка работать будет). Продолжить без него?')) return false;
    const spec = localTplSpec(ws);
    spec.diskDir = ws.tpl.v.tplDir || '';
    if (spec.net === 'gw' && !ws.vpn.outbounds.length) throw new Error('Для сети «через VPN-шлюз» добавьте VLESS-сервер или выберите в редакторе «Напрямую (NAT)»');
    if (redo) await rpc('delete', { id: redo.id });
    const t = await rpc('createTemplate', { spec });
    await refresh();
    startVm(t, true);
  } }], { wide: true });
}

/* ============================================================ профили: импорт/экспорт */
function exportProfile(p) {
  ensureWs();
  exportDialog(ws, [
    { key: 'one', label: `Профиль «${getP(ws, p, 'name')}»`, what: { profiles: [p.id] }, file: `vmforge-profile-${ioSlug(getP(ws, p, 'name'))}.json` },
    { key: 'profiles', label: `Все профили (${ws.profiles.length})`, what: { profiles: 'all' }, file: `vmforge-profiles-${ioStamp()}.json` },
    { key: 'infra', label: 'Конфигурация инфраструктуры', sub: 'Сеть и общая папка, VPN-шлюз и серверы, золотой образ', what: { host: true, vpn: true, tpl: true }, file: `vmforge-infra-${ioStamp()}.json` },
    { key: 'all', label: 'Всё сразу', sub: 'Инфраструктура и все профили', what: { host: true, vpn: true, tpl: true, profiles: 'all' }, file: `vmforge-all-${ioStamp()}.json` },
  ], 'one');
}

const importFiles = files => importFilesWithPreview(ensureWs(), files, msg => { saveWs(); render(); toast(msg); });

/* ============================================================ перенос машины целиком */
function exportVmDialog(v) {
  const base = v.kind === 'vm' && v.cloneKind === 'linked' ? byId(v.template) : null;
  const bytes = (v.diskBytes || 0) + (base ? base.diskBytes || 0 : 0);
  const name = 'vmf-key-' + Math.random().toString(36).slice(2);
  const withKey = h('input', { type: 'radio', name, checked: true }), noKey = h('input', { type: 'radio', name });
  const key = h('input', { type: 'text', class: 'mono', spellcheck: 'false' });
  rpc('newKey').then(k => { key.value = k; });
  const saved = h('input', { type: 'checkbox' }), risk = h('input', { type: 'checkbox' });
  const keyBox = h('div', { class: 'keybox' },
    h('div', { class: 'frow' }, key,
      h('button', { type: 'button', class: 'small', onclick: async () => { key.value = await rpc('newKey'); } }, '🎲'),
      h('button', { type: 'button', class: 'small', onclick: async () => { try { await navigator.clipboard.writeText(key.value); toast('Ключ скопирован'); } catch (e) { toast('Не удалось скопировать', true); } } }, 'Копировать')),
    h('small', { class: 'faint' }, 'Можно ввести свой (не короче 8 символов). Файл шифруется AES-256-GCM; без ключа его не открыть, и восстановить ключ невозможно.'),
    h('label', { class: 'chk' }, saved, 'Я сохранил ключ в надёжном месте'));
  const riskBox = h('div', { class: 'banner warn', hidden: true },
    h('b', null, 'Без ключа файл никак не защищён. '),
    'Любой, к кому он попадёт, получит диск машины целиком: файлы, сохранённые пароли браузеров и программ, cookie и сессии, а также ключи VPN-серверов и пароли профиля. Передавайте такой файл только по надёжному каналу и удалите после переноса.',
    h('label', { class: 'chk', style: 'margin-top:8px' }, risk, 'Понимаю риски, экспортировать без шифрования'));
  const sw = () => { keyBox.hidden = !withKey.checked; riskBox.hidden = withKey.checked; };
  withKey.onchange = noKey.onchange = sw;
  const inclWs = h('input', { type: 'checkbox', checked: true });
  const p = profById(v.profileId);
  modal(`Экспорт машины «${v.name}»`, h('div', { class: 'form' },
    h('p', { class: 'muted', style: 'margin:0' }, 'В один файл .vmfpack попадает всё, чтобы перенести систему на другой ПК точь-в-точь: диск со всеми данными и снимками, UEFI, параметры железа и Windows.',
      base ? ` Машина — связанный клон, поэтому в файл войдёт и образ «${base.name}», на котором она основана.` : ''),
    h('div', { class: 'faint' }, `Размер файла: около ${fmtBytes(bytes)}. Машина должна быть выключена.`),
    h('div', { class: 'opts' },
      h('label', { class: 'opt' }, withKey, h('span', null, h('b', null, 'Зашифровать ключом (рекомендуется)'), h('small', null, 'Импортировать можно будет только с этим ключом'))),
      h('label', { class: 'opt' }, noKey, h('span', null, h('b', null, 'Без шифрования'), h('small', null, 'Файл откроется на любом ПК с VMForge')))),
    keyBox, riskBox,
    p ? h('label', { class: 'chk' }, inclWs, `Добавить профиль «${getP(ws, p, 'name')}» и VPN-серверы — чтобы на другом ПК машина сразу вышла в сеть`) : null),
  [{ label: 'Отмена' }, { label: 'Экспортировать…', cls: 'primary', fn: async () => {
    if (v.status !== 'stopped' || (base && base.status !== 'stopped')) throw new Error('Сначала выключите машину' + (base ? ' и образ' : ''));
    let k = '';
    if (withKey.checked) {
      k = key.value.trim();
      if (k.length < 8) throw new Error('Ключ — не короче 8 символов');
      if (!saved.checked) throw new Error('Подтвердите, что ключ сохранён — без него файл не открыть');
    } else if (!risk.checked) throw new Error('Отметьте, что понимаете риски экспорта без шифрования');
    const workspace = p && inclWs.checked ? buildExport(ws, { host: true, vpn: true, profiles: [p.id] }, { secrets: true, passwords: true }) : null;
    rpc('vmExport', { id: v.id, key: k, workspace })
      .then(r => { if (r) toast(`Машина экспортирована: ${r.file}`); })
      .catch(e => toast('Экспорт: ' + e.message, true));
  } }]);
}

async function importVmDialog() {
  const file = await rpc('pickFile', { title: 'Файл машины VMForge', filter: 'Машина VMForge (*.vmfpack)|*.vmfpack|Все файлы|*.*' });
  if (!file) return;
  let info;
  try { info = JSON.parse(await rpc('vmPackInfo', { file })); } catch (e) { return toast(e.message, true); }
  if (info.needKey) return askKey(file);
  importVmPreview(file, '', info);
}

function askKey(file, wrong) {
  const key = h('input', { type: 'password', class: 'mono', spellcheck: 'false', autocomplete: 'off' });
  modal('Файл зашифрован', h('div', { class: 'form' },
    h('p', { class: 'muted', style: 'margin:0' }, `«${file.split('\\').pop()}» защищён ключом. Введите ключ, который показали при экспорте.`),
    wrong ? h('div', { class: 'err' }, wrong) : null,
    h('label', null, 'Ключ', key)),
  [{ label: 'Отмена' }, { label: 'Открыть', cls: 'primary', fn: async () => {
    const k = key.value.trim();
    if (!k) return false;
    let info;
    try { info = JSON.parse(await rpc('vmPackInfo', { file, key: k })); }
    catch (e) { setTimeout(() => askKey(file, e.message)); return; }
    setTimeout(() => importVmPreview(file, k, info));
  } }]);
}

function importVmPreview(file, key, info) {
  const isTpl = info.vmKind === 'template';
  const haveBase = info.base && byId(info.base) && byId(info.base).state === 'ready';
  const need = () => ({ bytes: haveBase ? Math.max(0, info.bytes - (byId(info.base).diskBytes || 0)) : info.bytes, text: 'займёт' });
  const folder = folderField(vmsDirDefault(), need, { title: 'Папка для дисков', def: vmsDirDefault() });
  const wsc = info.workspace && info.workspace.contents;
  const profs = (wsc && wsc.profiles) || [], obs = (wsc && wsc.vpn && wsc.vpn.outbounds) || [];
  const inclWs = h('input', { type: 'checkbox', checked: true });
  const li = (b, t) => h('div', null, h('b', null, b + ': '), t);
  modal('Импорт машины', h('div', { class: 'form' },
    h('div', { class: 'imp' },
      li(isTpl ? 'Образ Windows' : 'Машина', info.name),
      info.base ? li('Основана на образе', `${info.baseName || info.base}` + (haveBase ? ' — такой образ уже есть, повторно копироваться не будет' : ' — будет импортирован вместе с ней')) : null,
      li('Данные', fmtBytes(info.bytes) + ' (диск со всеми файлами и снимками)'),
      li('Экспортирована', new Date(info.exported).toLocaleString('ru-RU') + (info.app ? ` · VMForge ${info.app}` : '')),
      li('Шифрование', info.encrypted ? 'да, ключ подошёл' : 'нет')),
    wsc ? h('label', { class: 'chk' }, inclWs, `Добавить из файла профиль (${profs.length}) и VPN-серверы (${obs.length}), которых здесь ещё нет`) : null,
    h('label', null, 'Куда положить диск', folder.el)),
  [{ label: 'Отмена' }, { label: 'Импортировать', cls: 'primary', fn: async () => {
    if (!folder.ok()) throw new Error('Не хватает места в выбранной папке');
    if (wsc && inclWs.checked) {
      ensureWs();
      const tmp = migrateWs({ vpn: clone(wsc.vpn || { v: {}, outbounds: [] }), profiles: [] });
      const have = new Set(ws.vpn.outbounds.map(o => obTag(ws, o)));
      for (const o of tmp.vpn.outbounds) { const t = obTag(tmp, o); if (!have.has(t)) ws.vpn.outbounds.push({ id: R.uuid(), v: Object.assign(clone(o.v), { tag: t }) }); }
      for (const p of migrateWs({ profiles: clone(profs) }).profiles) if (!ws.profiles.some(q => q.id === p.id)) ws.profiles.push(p);
      saveWs();
    }
    rpc('vmImport', { file, key, diskDir: folder.value === vmsDirDefault() ? '' : folder.value })
      .then(v => { toast(`«${v.name}» импортирована`); refresh(); })
      .catch(e => toast('Импорт: ' + e.message, true));
  } }]);
}

/* ============================================================ настройки */
function settingsDialog() {
  const s = st.settings;
  const inp = (v, ph) => h('input', { type: 'text', value: v || '', placeholder: ph || '' });
  const sel = (v, opts) => h('select', null, opts.map(([k, l]) => h('option', { value: k, selected: k === v }, l)));
  const f = {
    qemuDir: inp(s.qemuDir, st.qemu || 'C:\\Program Files\\qemu'),
    libraryDir: folderField(s.libraryDir || st.library, null, { title: 'Папка библиотеки' }),
    accel: sel(s.accel, [['auto', 'Авто: WHPX, если доступно, иначе без ускорения'], ['whpx', 'Только WHPX (Windows Hypervisor Platform)'], ['tcg', 'Без ускорения (TCG, очень медленно)']]),
    cpuModel: inp(s.cpuModel, 'max'),
    windowMode: sel(s.windowMode, [['window', 'В окне'], ['fullscreen', 'Во весь экран']]),
    clipboardMode: sel(s.clipboardMode, [['both', 'В обе стороны'], ['toVm', 'Только с ПК в ВМ'], ['fromVm', 'Только из ВМ на ПК'], ['off', 'Выключен']]),
    scale: sel(s.scale, [['fit', 'Вписать в окно'], ['real', '1:1 (прокрутка)'], ['remote', 'Менять разрешение ВМ под окно']]),
    uploadMethod: sel(s.uploadMethod, [['auto', 'Авто: общая папка, если есть, иначе агент'], ['share', 'Общая папка (Inbox)'], ['agent', 'QEMU Guest Agent']]),
    guestFolder: inp(s.guestFolder, 'C:\\Users\\Public\\Desktop'),
    onClose: sel(s.onClose, [['ask', 'Спрашивать'], ['shutdown', 'Выключать машины'], ['keep', 'Оставлять работать']]),
    hubPort: h('input', { type: 'number', value: s.hubPort }),
    davPort: h('input', { type: 'number', value: s.davPort }),
  };
  const browse = inp => h('button', { type: 'button', class: 'small', onclick: async () => { const d = await rpc('pickFolder', { title: 'Выберите папку' }); if (d) inp.value = d; } }, 'Обзор…');
  const L = (l, c, hint) => h('label', null, l, c, hint ? h('small', null, hint) : null);
  modal('Настройки', h('div', { class: 'form two' },
    h('h4', null, 'QEMU и библиотека'),
    L('Папка QEMU', h('div', { class: 'frow' }, f.qemuDir, browse(f.qemuDir)), st.qemu ? 'Найден: ' + st.qemu : 'QEMU не найден'),
    h('label', { class: 'span2' }, 'Папка библиотеки (записи машин, диски по умолчанию, VPN-шлюз)', f.libraryDir.el, h('small', null, 'Образ Windows занимает ~20–25 ГБ, связанный клон — от 3 ГБ и растёт по мере работы. Для отдельного образа или машины папку можно выбрать при создании.')),
    L('Ускорение', f.accel), L('Базовая модель CPU QEMU', f.cpuModel, 'max — все возможности процессора. Название CPU из профиля подставляется поверх (model-id).'),
    h('h4', null, 'Экран машины'),
    L('Режим окна при подключении', f.windowMode), L('Масштаб', f.scale), L('Буфер обмена', f.clipboardMode),
    h('h4', null, 'Файлы и выход'),
    L('Перетаскивание файлов', f.uploadMethod), L('Папка в ВМ (для агента)', f.guestFolder),
    L('При закрытии программы с работающими машинами', f.onClose),
    L('UDP-порт коммутатора сети', f.hubPort), L('TCP-порт общей папки (WebDAV)', f.davPort)),
    [{ label: 'Отмена' }, { label: 'Сохранить', cls: 'primary', fn: async () => {
      const args = {}; for (const [k, el] of Object.entries(f)) args[k] = el.value;
      st = await rpc('saveSettings', args); render(); renderTop(); toast('Настройки сохранены');
    } }], { wide: true });
}

/* ============================================================ отрисовка */
function currentAccel() {
  if (lastAccel) return lastAccel;
  const x = lib && lib.items.find(i => i.accel);
  return (x && x.accel) || (lib && lib.gateway && lib.gateway.accel) || '';
}

function renderTop() {
  const el = $('#server'); el.innerHTML = '';
  if (!st) return;
  if (!st.qemu) { el.append(h('span', { class: 'dot err' }), 'QEMU не найден'); return; }
  const a = currentAccel();
  el.append(h('span', { class: 'dot' + (a === 'whpx' ? ' running' : a ? ' paused' : '') }), 'QEMU' + (a ? ' · ' + (a === 'whpx' ? 'ускорение WHPX' : 'без ускорения') : ''));
  el.title = st.qemu;
}

function jobBar() {
  const list = Object.entries(jobs);
  if (!list.length) return null;
  return h('div', { class: 'jobs' }, list.map(([, j]) => h('div', { class: 'job' },
    h('span', null, j.title), h('progress', { max: j.total > 0 ? j.total : 1, value: j.total > 0 ? j.done : 0 }),
    h('span', { class: 'faint' }, j.total > 0 ? `${fmtBytes(j.done)} из ${fmtBytes(j.total)}` : fmtBytes(j.done || 0)))));
}

const enableWhpx = () => act(() => rpc('enableWhpx'), 'Подтвердите запрос Windows, затем перезагрузите ПК');

function banners(main) {
  if (!st.qemu) {
    main.append(h('div', { class: 'card welcome' },
      h('h1', null, 'Нужен QEMU для Windows'),
      h('p', null, 'VMForge запускает виртуальные машины на движке QEMU с аппаратным ускорением Windows (WHPX). QEMU бесплатный и ставится один раз обычным установщиком.'),
      h('ol', { class: 'steps', style: 'text-align:left;max-width:640px;margin:0 auto 16px' },
        h('li', null, 'Запустите установщик VMForge ещё раз и отметьте «Установить QEMU» — или скачайте установщик QEMU с qemu.weilnetz.de и поставьте в папку по умолчанию.'),
        h('li', null, 'Включите компонент Windows «Платформа низкоуровневой оболочки Windows» (Windows Hypervisor Platform) и перезагрузите ПК — без него машины работают очень медленно.'),
        h('li', null, 'Вернитесь сюда и нажмите «Проверить снова».')),
      h('div', { style: 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap' },
        h('button', { class: 'primary big', type: 'button', onclick: () => rpc('openExternal', { url: 'https://qemu.weilnetz.de/w64/' }) }, '⬇ Страница загрузки QEMU'),
        h('button', { class: 'big', type: 'button', onclick: enableWhpx }, 'Включить WHPX…'),
        h('button', { class: 'big', type: 'button', onclick: async () => { st = await rpc('state'); render(); renderTop(); } }, '⟳ Проверить снова'),
        h('button', { class: 'big', type: 'button', onclick: settingsDialog }, 'Указать папку…'))));
    return false;
  }
  if (currentAccel() === 'tcg' && st.settings.accel !== 'tcg') main.append(h('div', { class: 'banner warn' },
    h('b', null, 'Аппаратное ускорение не работает — машины очень медленные. '),
    'Включите компонент «Платформа низкоуровневой оболочки Windows» и перезагрузите ПК; в BIOS должна быть включена виртуализация (VT-x / AMD-V). ',
    h('a', { onclick: enableWhpx }, 'Включить WHPX…')));
  return true;
}

function render() {
  const main = $('#main');
  const scroll = main.scrollTop;
  main.innerHTML = '';
  if (!st) return;
  const jb = jobBar(); if (jb) main.append(jb);
  if (!banners(main)) { main.append(profileSection()); return; }

  const vms = vmsOf(), tpls = tplsOf();

  // ---- первый запуск: шаги
  if (lib && !vms.length) {
    const hasTpl = tpls.some(t => t.state === 'ready'), hasProfile = !!(ws && ws.profiles.length), hasVpn = !!(ws && ws.vpn.outbounds.length);
    const step = (done, title, text, btn) => h('div', { class: 'step' + (done ? ' done' : '') }, h('div', { class: 'num' }, done ? '✓' : ''), h('div', null, h('b', null, title), h('div', { class: 'muted' }, text)), btn);
    main.append(h('div', { class: 'card' },
      h('h2', null, 'Как начать'),
      h('div', { class: 'steps2' },
        step(hasVpn, '1. VLESS-сервер', 'Вставьте ссылку vless:// — через него машины выходят в интернет. Другого выхода у них нет.', h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#page=vpn' }) }, 'Открыть')),
        step(hasProfile, '2. Профиль', 'Железо (CPU, SMBIOS, диск, MAC), Windows (имя ПК, пользователь, регион) и VPN-выход.', h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#new' }) }, '+ Профиль')),
        step(hasTpl, '3. Образ Windows', 'Один раз: автоматическая установка из ISO, 20–60 минут.', h('button', { type: 'button', class: 'small', onclick: newTemplateDialog }, '+ Образ')),
        step(false, '4. Машина', 'Из профиля и образа за секунды. Окно программы становится её экраном.', h('button', { type: 'button', class: 'small primary', onclick: () => newVmDialog() }, '+ Машина')))));
  }

  // ---- последняя запущенная
  const last = st.last && byId(st.last);
  if (last && last.kind === 'vm') {
    const run = last.status !== 'stopped', b = busy.has(last.id);
    main.append(h('div', { class: 'card hero' },
      h('div', null,
        h('div', { class: 'lbl' }, 'Последняя запущенная система'),
        h('div', { class: 'name' }, h('span', { class: 'dot ' + last.status }), last.name),
        h('div', { class: 'meta' },
          h('span', null, last.preset || ''), h('span', null, `${last.hostname || ''} · ${last.ip || ''}`),
          h('span', null, stText(last.status)),
          st.lastWhen ? h('span', { class: 'faint' }, 'открывали ' + new Date(st.lastWhen).toLocaleString('ru-RU')) : null)),
      h('div', { class: 'acts' },
        b ? h('span', { class: 'spin' }) : null,
        h('button', { class: 'primary big', type: 'button', disabled: b, onclick: () => startVm(last, true) }, run ? '🖥 Открыть экран' : '▶ Запустить'),
        h('button', { class: 'ghost', type: 'button', title: 'Действия', onclick: e => vmMenu(last, e.currentTarget) }, '⋯'))));
  }

  // ---- машины
  const search = h('input', { type: 'text', placeholder: 'Поиск по имени, IP, профилю…', value: filter, oninput: e => { filter = e.target.value; renderList(); } });
  main.append(h('div', { class: 'sechead' },
    h('h2', null, 'Виртуальные машины'), vms.length > 4 ? search : null,
    h('button', { type: 'button', class: 'small', title: 'Машина или образ из файла .vmfpack — со всеми данными', onclick: importVmDialog }, '📦 Импорт машины…'),
    h('button', { type: 'button', class: 'small primary', onclick: () => newVmDialog() }, '+ Новая машина')));
  const listBox = h('div', { class: 'list' });
  main.append(listBox);
  function renderList() {
    listBox.innerHTML = '';
    if (!lib) return listBox.append(h('div', { class: 'empty' }, h('span', { class: 'spin' }), ' Загрузка…'));
    const q = filter.trim().toLowerCase();
    const list = vms.filter(v => !q || `${v.name} ${v.ip} ${v.preset} ${v.hostname} ${v.outbound}`.toLowerCase().includes(q))
      .sort((a, b) => (a.status === 'stopped' ? 1 : 0) - (b.status === 'stopped' ? 1 : 0) || a.name.localeCompare(b.name));
    if (!list.length) listBox.append(h('div', { class: 'empty' }, vms.length ? 'Ничего не найдено' : 'Машин пока нет. Нажмите «+ Новая машина».'));
    for (const v of list) {
      const run = v.status !== 'stopped', b = busy.has(v.id);
      listBox.append(h('div', { class: 'row vmrow' + (st.last === v.id ? ' last' : ''), ondblclick: () => startVm(v, true) },
        h('span', { class: 'dot ' + v.status }),
        h('div', { class: 'nm' }, v.name, h('small', null, `${v.hostname || ''} · ${v.preset || ''}`)),
        h('div', { class: 'info' },
          h('span', null, v.ip),
          v.outbound ? h('span', { class: 'badge acc', title: 'VPN-выход' }, v.outbound) : null,
          h('span', { class: 'faint' }, `${v.vcpu} vCPU · ${gb(v.memory)}`),
          v.share ? h('span', { class: 'faint', title: 'Общая папка' }, `📁 ${v.shareLetter}:`) : null,
          run && (v.netRx || v.netTx) ? h('span', { class: 'faint', title: 'Сетевых кадров через коммутатор: от машины / к машине' }, `⇅ ${v.netRx}/${v.netTx}`) : null,
          v.pending ? h('span', { class: 'badge', title: 'При первом запуске Windows применит настройки профиля' }, 'первый запуск') : null),
        h('div', { class: 'st' }, stText(v.status), v.accel === 'tcg' ? h('div', { class: 'warn' }, 'без ускорения') : null),
        h('div', { class: 'acts' },
          b ? h('span', { class: 'spin' }) : null,
          h('button', { type: 'button', class: run ? '' : 'primary', disabled: b, onclick: () => startVm(v, true) }, run ? '🖥 Открыть' : '▶ Запустить'),
          h('button', { type: 'button', class: 'ghost', title: 'Действия', onclick: e => vmMenu(v, e.currentTarget) }, '⋯'))));
    }
  }
  renderList();

  main.append(gatewaySection());
  main.append(templateSection());
  main.append(profileSection());
  main.scrollTop = scroll;
}

function gatewaySection() {
  const g = (lib && lib.gateway) || {};
  const n = ws ? ws.vpn.outbounds.length : 0;
  const box = h('div');
  const stateText = !g.running ? 'выключен' : g.state === 'ready' ? 'работает' : g.state === 'error' ? 'ошибка' : 'загружается…';
  box.append(h('div', { class: 'sechead' }, h('h2', null, 'VPN-шлюз и сеть'),
    h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#page=vpn' }) }, 'Серверы VLESS…'),
    h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#page=host' }) }, 'Сеть и папка…')));
  box.append(h('div', { class: 'list' }, h('div', { class: 'row gwrow' },
    h('span', { class: 'dot ' + (g.running ? (g.state === 'ready' ? 'running' : g.state === 'error' ? 'err' : 'paused') : 'stopped') }),
    h('div', { class: 'nm' }, 'vmforge-gw', h('small', null, `Debian + xray · ${ws ? getH(ws, 'gwIp') : ''}`)),
    h('div', { class: 'info' },
      n ? h('span', null, `VLESS-серверов: ${n}`) : h('span', { class: 'err' }, 'нет VLESS-серверов'),
      g.running && g.message ? h('span', { class: g.state === 'error' ? 'err' : 'faint' }, g.message) : null,
      !g.running ? h('span', { class: 'faint' }, 'запустится сам вместе с первой машиной') : null),
    h('div', { class: 'st' }, stateText),
    h('div', { class: 'acts' },
      busy.has('gw') ? h('span', { class: 'spin' }) : null,
      g.running
        ? h('button', { type: 'button', class: 'small', onclick: () => gwDo('gwStart', 'Настройки шлюза применены') }, '⟳ Применить настройки')
        : h('button', { type: 'button', class: 'small', disabled: !n, onclick: () => gwDo('gwStart', 'Шлюз запускается') }, '▶ Запустить'),
      h('button', { type: 'button', class: 'ghost', onclick: e => menu([
        { label: '📄 Консоль шлюза', fn: () => logDialog('gateway') },
        { label: '■ Остановить', fn: () => gwDo('gwStop', 'Шлюз остановлен'), dis: !g.running },
        { label: '📁 Общая папка', fn: () => rpc('openFolder', { what: 'share' }) },
        { label: '♻ Пересоздать шлюз…', fn: () => modal('Пересоздать шлюз?', h('p', { class: 'muted', style: 'margin:0' }, 'Диск шлюза будет удалён и создан заново при следующем запуске (xray скачается снова). Нужно, если шлюз сломался.'), [{ label: 'Отмена' }, { label: 'Пересоздать', cls: 'danger', fn: () => gwDo('gwReset', 'Шлюз сброшен') }]) },
      ], e.currentTarget) }, '⋯')))));
  return box;
}

async function gwDo(cmd, okText) {
  busy.add('gw'); render();
  try { await rpc(cmd, cmd === 'gwStart' ? { spec: gwSpec() } : {}); toast(okText); }
  catch (e) { toast(e.message, true); }
  finally { busy.delete('gw'); refresh(); }
}

function templateSection() {
  const tpls = tplsOf();
  const box = h('div');
  box.append(h('div', { class: 'sechead' }, h('h2', null, 'Образы Windows'),
    h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#page=tpl' }) }, 'Параметры образа…'),
    h('button', { type: 'button', class: 'small', onclick: newTemplateDialog }, '+ Подготовить образ')));
  const list = h('div', { class: 'list' });
  box.append(list);
  if (!tpls.length) { list.append(h('div', { class: 'empty' }, 'Образов нет. Нужен один: из него создаются все машины.')); return box; }
  for (const t of tpls) {
    const run = t.status !== 'stopped', b = busy.has(t.id);
    const users = vmsOf().filter(v => v.template === t.id).length;
    const stt = t.state === 'ready' ? h('span', { class: 'badge ok' }, 'готов') : run ? h('span', { class: 'badge acc' }, 'установка…') : h('span', { class: 'badge' }, t.state === 'new' ? 'не установлен' : 'установка прервана');
    list.append(h('div', { class: 'row vmrow' },
      h('span', { class: 'dot ' + t.status }),
      h('div', { class: 'nm' }, t.name, h('small', null, t.edition || '')),
      h('div', { class: 'info' }, h('span', { class: 'faint', title: t.diskPath || '' }, `диск ${fmtBytes(t.diskBytes)}`), users ? h('span', { class: 'faint' }, `машин: ${users}`) : null, t.accel === 'tcg' ? h('span', { class: 'warn' }, 'без ускорения') : null),
      h('div', { class: 'st' }, stt),
      h('div', { class: 'acts' },
        b ? h('span', { class: 'spin' }) : null,
        t.state === 'ready' ? h('button', { type: 'button', class: 'small primary', onclick: () => newVmDialog() }, '+ Машина')
          : h('button', { type: 'button', class: 'small', disabled: b, onclick: () => startVm(t, true) }, run ? '🖥 Смотреть' : t.state === 'new' ? '▶ Установить' : '▶ Продолжить'),
        h('button', { type: 'button', class: 'ghost', onclick: e => menu([
          { label: '■ Выключить принудительно', fn: () => vmAction(t, 'poweroff', 'выключен'), dis: !run },
          { label: '📄 Журнал QEMU', fn: () => logDialog(t) },
          { label: '📁 Папка образа', fn: () => rpc('openFolder', { what: 'vm', id: t.id }) },
          t.state === 'ready' ? { label: '📦 Экспорт образа целиком…', fn: () => exportVmDialog(t), dis: run } : { label: '⚙ Переустановить с другими параметрами…', fn: () => newTemplateDialog(t), dis: run },
          { label: '✎ Переименовать…', fn: () => renameDialog(t) },
          '-',
          { label: '🗑 Удалить…', fn: () => deleteDialog(t), dis: run || users > 0 },
        ], e.currentTarget) }, '⋯'))));
  }
  return box;
}

function profileSection() {
  const box = h('div');
  box.append(h('div', { class: 'sechead' },
    h('h2', null, 'Профили'),
    h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#new' }) }, '+ Новый профиль'),
    h('button', { type: 'button', class: 'small', onclick: () => $('#file').click() }, 'Импорт…')));
  const list = h('div', { class: 'list' });
  box.append(list);
  if (!ws || !ws.profiles.length) {
    list.append(h('div', { class: 'empty' }, 'Профилей пока нет. Создайте их в редакторе или перетащите сюда файл .json с профилями.'));
    return box;
  }
  for (const p of ws.profiles) {
    const used = vmsOf().filter(v => v.profileId === p.id);
    list.append(h('div', { class: 'row prow' },
      h('div', { class: 'nm' }, getP(ws, p, 'name'), h('small', null, `${getP(ws, p, 'hostname')} · ${getP(ws, p, 'ip')}`)),
      h('div', { class: 'info' },
        h('span', null, presetOf(getP(ws, p, 'preset')).label),
        h('span', { class: 'faint' }, `${getP(ws, p, 'cores') * getP(ws, p, 'threads')} vCPU · ${gb(+getP(ws, p, 'memory'))} · ${getP(ws, p, 'user')}`),
        getP(ws, p, 'outbound') ? h('span', { class: 'badge acc' }, getP(ws, p, 'outbound')) : null),
      h('div', { class: 'st' }, used.length ? h('span', { class: 'badge ok' }, used.length === 1 ? 'есть машина' : `машин: ${used.length}`) : h('span', { class: 'faint' }, '—')),
      h('div', { class: 'acts' },
        h('button', { type: 'button', class: 'small primary', onclick: () => newVmDialog(p) }, '+ Машина'),
        h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#profile=' + encodeURIComponent(p.id) }) }, '✎ Изменить'),
        h('button', { type: 'button', class: 'small', onclick: () => exportProfile(p) }, 'Экспорт'))));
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
  if (files.length) importFiles(files); else if (e.dataTransfer.files.length) toast('Сюда можно перетащить только профили и настройки (.json). Машину (.vmfpack) импортируйте кнопкой «Импорт машины…», а файлы для машины перетаскивайте в окно её экрана.', true);
});
document.addEventListener('keydown', e => { if (e.key === 'F5') { e.preventDefault(); refresh(); } });

on('activated', () => { ws = loadWs(); refresh(); });
on('library', () => refresh());
on('vmStatus', () => refresh());
on('gateway', () => refresh());
on('toast', d => toast(d.text, d.error));
on('job', d => {
  if (d.finished) { delete jobs[d.id]; if (d.error) toast(`${d.title}: ${d.error}`, true); rpc('state').then(s => { st = s; render(); }); }
  else jobs[d.id] = d;
  render();
});

(async () => {
  if (!window.Bridge.available) { document.body.innerHTML = '<p style="padding:30px">Эта страница работает только внутри VMForge Desktop.</p>'; return; }
  st = await rpc('state');
  renderTop();
  render();
  await refresh();
})();
