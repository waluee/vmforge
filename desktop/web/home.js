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
let libSig = '';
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
  // список перерисовывается, только когда что-то изменилось: без мелькания и лишней работы
  const sig = JSON.stringify([lib, st, ws, [...busy], Object.keys(jobs), tab]);
  if (sig !== libSig) { libSig = sig; render(); }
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
  const reset = opts.def ? h('button', { type: 'button', class: 'small ghost', title: 'Папка по умолчанию: ' + opts.def, onclick: () => { inp.value = opts.def; load(); } }, ico('undo')) : null;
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
    [{ label: 'Журнал', fn: () => { logViewer(v.id); return false; } }, { label: 'Закрыть' }], { sticky: true });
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
      h('button', { type: 'button', class: 'small', disabled: !off, onclick: async () => { if (!confirm(`Откатить «${v.name}» к снимку «${s.name}»? Изменения после снимка пропадут.`)) return; try { await rpc('snapshot', { id: v.id, op: 'revert', name: s.name }); toast('Откат выполнен'); close(); } catch (e) { toast(e.message, true); } } }, 'Откатить'),
      h('button', { type: 'button', class: 'small danger', disabled: !off, onclick: async () => { if (!confirm(`Удалить снимок «${s.name}»?`)) return; try { await rpc('snapshot', { id: v.id, op: 'delete', name: s.name }); close(); snapshotsDialog(v); } catch (e) { toast(e.message, true); } } }, 'Удалить')));
  }
  close = modal(`Снимки — ${v.name}`, h('div', null,
    off ? null : h('div', { class: 'banner warn' }, 'Снимки создаются и откатываются при выключенной машине.'),
    rows,
    h('div', { class: 'frow', style: 'margin-top:12px' }, name)), [
    { label: 'Закрыть' },
    { label: 'Сделать снимок', cls: 'primary', fn: async () => { if (!off) { toast('Сначала выключите машину', true); return false; } await rpc('snapshot', { id: v.id, op: 'create', name: name.value.trim() }); toast('Снимок создан'); } },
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

function menu(items, anchor) {
  document.querySelectorAll('.menu').forEach(m => m.remove());
  const m = h('div', { class: 'menu' }, items.map(it => it === '-' ? h('hr') : it && h('button', { type: 'button', disabled: it.dis, class: it.danger ? 'danger' : '', onclick: () => { m.remove(); it.fn(); } }, it.icon ? ico(it.icon) : null, it.label)));
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + 'px';
  m.style.left = Math.max(8, r.right - m.offsetWidth) + 'px';
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off); } }));
}

function vmMenu(v, anchor) {
  const run = v.status !== 'stopped', p = profById(v.profileId);
  menu([
    { icon: 'play', label: 'Запустить без открытия экрана', fn: () => startVm(v, false), dis: run },
    { icon: 'power', label: 'Выключить (корректно)', fn: () => vmAction(v, 'shutdown', 'отправлена команда выключения'), dis: !run },
    { icon: 'refresh', label: 'Сброс (reset)', fn: () => vmAction(v, 'reset', 'сброшена'), dis: !run },
    v.status === 'paused' ? { icon: 'play', label: 'Продолжить', fn: () => vmAction(v, 'resume') } : { icon: 'pause', label: 'Пауза', fn: () => vmAction(v, 'pause'), dis: !run },
    { icon: 'stop', label: 'Выключить принудительно', fn: () => vmAction(v, 'poweroff', 'выключена'), dis: !run },
    '-',
    { icon: 'camera', label: 'Снимки…', fn: () => snapshotsDialog(v) },
    { icon: 'rename', label: 'Переименовать…', fn: () => renameDialog(v) },
    p ? { icon: 'edit', label: 'Открыть профиль в редакторе', fn: () => rpc('openEditor', { hash: '#profile=' + encodeURIComponent(p.id) }) } : null,
    { icon: 'folder', label: 'Папка машины', fn: () => rpc('openFolder', { what: 'vm', id: v.id }) },
    { icon: 'log', label: 'Журнал QEMU', fn: () => logViewer(v.id) },
    { icon: 'box', label: 'Экспорт машины целиком…', fn: () => exportVmDialog(v), dis: run },
    '-',
    { icon: 'trash', danger: true, label: 'Удалить…', fn: () => deleteDialog(v), dis: run },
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
    info.append(...[
      h('div', null, `${getP(ws, p, 'cores') * getP(ws, p, 'threads')} vCPU · ${gb(+getP(ws, p, 'memory'))} RAM · ${getP(ws, p, 'cpuModel') || 'CPU по умолчанию'}`),
      h('div', null, `Имя ПК ${getP(ws, p, 'hostname')} · пользователь ${getP(ws, p, 'user')} · IP ${getP(ws, p, 'ip')} · выход ${getP(ws, p, 'outbound') || '—'}`),
      getP(ws, p, 'cores') * getP(ws, p, 'threads') > st.hostCpus ? h('div', { class: 'warn' }, `vCPU больше, чем логических процессоров у этого ПК (${st.hostCpus}) — при запуске будет уменьшено до ${st.hostCpus}`) : null,
      +getP(ws, p, 'memory') > st.hostRamMb * 0.8 ? h('div', { class: 'warn' }, `RAM почти как у всего ПК (${gb(st.hostRamMb)}) — уменьшите в профиле`) : null,
      used.length ? h('div', { class: 'warn' }, `Из этого профиля уже создана машина «${used[0].name}». У второй будут те же MAC, IP и серийные номера — лучше «Копия профиля с новыми ID».`) : null,
      errs.length ? h('div', { class: 'err' }, 'В профиле есть ошибки: ' + errs.map(e => e.label + ' — ' + e.msg).join('; ')) : null].filter(Boolean));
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
      isoState.className = 'err'; isoState.textContent = '' + e.message + ' — укажите редакцию вручную.';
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
      h('button', { type: 'button', class: 'small', onclick: async () => { key.value = await rpc('newKey'); } }, ico('shuffle')),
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
    L('UDP-порт коммутатора сети', f.hubPort), L('TCP-порт общей папки (WebDAV)', f.davPort),
    h('h4', null, 'Журнал'),
    h('div', { class: 'span2 frow' }, h('button', { type: 'button', onclick: () => logViewer() }, 'Открыть журнал'), h('button', { type: 'button', onclick: async () => { try { const x = await rpc('logExport'); if (x) toast('Сохранено: ' + x); } catch (e) { toast(e.message, true); } } }, 'Выгрузить архив…'))),
    [{ label: 'Отмена' }, { label: 'Сохранить', cls: 'primary', fn: async () => {
      const args = {}; for (const [k, el] of Object.entries(f)) args[k] = el.value;
      st = await rpc('saveSettings', args); render(); toast('Настройки сохранены');
    } }], { wide: true });
}

/* ============================================================ журнал */
async function logViewer(source = 'app') {
  let list = [{ id: 'app', name: 'Программа' }, { id: 'gateway', name: 'VPN-шлюз' }];
  try { list = await rpc('logSources'); } catch (e) { /* только основные */ }
  const src = h('select', { title: 'Источник', onchange: () => load(true) }, list.map(s => h('option', { value: s.id, selected: s.id === source }, s.name)));
  const q = h('input', { type: 'text', placeholder: 'Поиск', oninput: () => draw() });
  const only = h('input', { type: 'checkbox', onchange: () => draw() });
  const pre = h('pre', { class: 'log', tabindex: 0 });
  let text = '';
  const level = l => /\bERROR\b|error:|ошибк|Failed|FATAL|panic/i.test(l) ? 'l-err' : /\bWARN|warning/i.test(l) ? 'l-warn' : '';
  const draw = toEnd => {
    const stick = toEnd || pre.scrollTop + pre.clientHeight > pre.scrollHeight - 30, top = pre.scrollTop, f = q.value.trim().toLowerCase();
    const lines = text.split('\n').filter(l => l && (!f || l.toLowerCase().includes(f)) && (!only.checked || level(l)));
    pre.replaceChildren(...lines.slice(-4000).map(l => h('div', { class: level(l) }, l)));
    if (!lines.length) pre.textContent = text ? 'Ничего не найдено' : 'Журнал пуст';
    pre.scrollTop = stick ? pre.scrollHeight : top;
  };
  const load = async toEnd => {
    let t; try { t = await rpc('logText', { id: src.value }); } catch (e) { t = e.message; }
    if (toEnd || t !== text) { text = t; draw(toEnd); }
  };
  modal('Журнал', h('div', { class: 'form' },
    h('div', { class: 'logbar' }, src, q, h('label', { class: 'chk' }, only, 'Только ошибки')), pre,
    h('div', { class: 'faint', style: 'font-size:12.5px' }, 'В архив попадут журналы программы, машин и шлюза. Ключи VPN, пароли, серийные номера и адреса серверов вырезаются.')),
  [{ label: 'Папка', fn: () => { rpc('openFolder', { what: 'logs' }); return false; } },
    { label: 'Скопировать', fn: async () => { await navigator.clipboard.writeText(pre.innerText); toast('Скопировано'); return false; } },
    { label: 'Закрыть' },
    { label: 'Выгрузить…', cls: 'primary', fn: async () => { const f = await rpc('logExport'); if (f) toast('Сохранено: ' + f); return false; } }], { wide: true });
  await load(true);
  const timer = setInterval(() => { if (!pre.isConnected) clearInterval(timer); else load(); }, 2500);
}

/* ============================================================ отрисовка */
const TABS = [['vms', 'Машины'], ['tpls', 'Образы'], ['profiles', 'Профили'], ['gateway', 'Шлюз']];
let tab = sessionStorage.getItem('vmf.tab') || 'vms';
if (!TABS.some(t => t[0] === tab)) tab = 'vms';

function setTab(t) {
  if (t === tab) return;
  tab = t; sessionStorage.setItem('vmf.tab', t);
  render();
  const m = $('#main'); m.scrollTop = 0;
  for (const el of [...m.children, ...$('#foot').children]) el.classList.add('fade');
}

function currentAccel() {
  if (lastAccel) return lastAccel;
  const x = lib && lib.items.find(i => i.accel);
  return (x && x.accel) || (lib && lib.gateway && lib.gateway.accel) || '';
}

const btn = (label, fn, cls, icon, extra) => h('button', Object.assign({ type: 'button', class: cls || '', onclick: fn }, extra), icon ? ico(icon) : null, label);
const more = fn => h('button', { type: 'button', class: 'ghost more', title: 'Действия', onclick: e => fn(e.currentTarget) }, ico('more'));
const editor = hash => rpc('openEditor', { hash });
const enableWhpx = () => act(() => rpc('enableWhpx'), 'Подтвердите запрос Windows, затем перезагрузите ПК');
const spin = on => on ? h('span', { class: 'spin' }) : null;

function renderTop() {
  $('#tabs').replaceChildren(...TABS.map(([k, l]) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(k === tab), class: k === tab ? 'on' : '', onclick: () => setTab(k) }, l)));
  document.body.dataset.mode = tab;
}

function renderNotes() {
  const box = $('#notes'); box.innerHTML = '';
  const list = Object.values(jobs);
  if (list.length) box.append(h('div', { class: 'jobs' }, list.map(j => h('div', { class: 'job' },
    h('span', null, j.title), h('progress', { max: j.total > 0 ? j.total : 1, value: j.total > 0 ? j.done : 0 }),
    h('span', { class: 'faint' }, j.total > 0 ? `${fmtBytes(j.done)} из ${fmtBytes(j.total)}` : fmtBytes(j.done || 0))))));
  if (st.qemu && currentAccel() === 'tcg' && st.settings.accel !== 'tcg') box.append(h('div', { class: 'banner warn' },
    'Аппаратное ускорение не работает, машины будут очень медленными. ', h('a', { onclick: enableWhpx }, 'Включить WHPX'), ' и перезагрузите ПК; в BIOS нужна виртуализация (VT-x / AMD-V).'));
}

/** Нижняя панель: слева итог, справа действия. Главная кнопка на экране одна. */
function foot(title, note, ...acts) {
  $('#foot').replaceChildren(h('div', { class: 'sum' }, h('b', null, title), note ? h('small', null, note) : null), h('div', { class: 'acts' }, acts));
}
const empty = (title, text, ...btns) => h('div', { class: 'empty' }, h('b', null, title), text ? h('p', null, text) : null, btns.length ? h('div', { class: 'frow' }, btns) : null);

function render() {
  if (!st) return;
  renderTop(); renderNotes();
  const main = $('#main'), scroll = main.scrollTop;
  main.innerHTML = '';
  if (!st.qemu && tab !== 'profiles') {
    main.append(empty('Нужен QEMU', 'Запустите установщик VMForge ещё раз и отметьте «Установить QEMU» или поставьте QEMU для Windows сами. Также нужен компонент Windows Hypervisor Platform.',
      btn('Страница загрузки', () => rpc('openExternal', { url: 'https://qemu.weilnetz.de/w64/' })), btn('Включить WHPX…', enableWhpx), btn('Указать папку…', settingsDialog)));
    foot('QEMU не найден', null, btn('Проверить снова', async () => { st = await rpc('state'); render(); }, 'primary big'));
    return;
  }
  if (!lib) { main.append(h('div', { class: 'empty' }, spin(true))); foot('Загрузка…'); return; }
  ({ vms: vmsPage, tpls: tplsPage, profiles: profilesPage, gateway: gatewayPage })[tab](main);
  main.scrollTop = scroll;
}

/* ---------- машины ---------- */
function vmsPage(main) {
  const vms = vmsOf();
  const imp = btn('Импорт…', importVmDialog, 'big', null, { title: 'Машина или образ из файла .vmfpack — со всеми данными' });
  if (!vms.length) return startSteps(main, imp);

  const box = h('div');
  if (vms.length > 6) main.append(h('div', { class: 'search' }, h('input', { type: 'text', placeholder: 'Поиск', value: filter, oninput: e => { filter = e.target.value; rows(); } })));
  main.append(box);
  const rows = () => {
    const q = filter.trim().toLowerCase();
    const list = vms.filter(v => !q || `${v.name} ${v.ip} ${v.preset} ${v.hostname} ${v.outbound}`.toLowerCase().includes(q))
      .sort((a, b) => (b.id === st.last) - (a.id === st.last) || (a.status === 'stopped') - (b.status === 'stopped') || a.name.localeCompare(b.name));
    box.replaceChildren(...list.map(vmRow));
    if (!list.length) box.append(h('div', { class: 'empty' }, 'Ничего не найдено'));
  };
  rows();

  const run = vms.filter(v => v.status !== 'stopped').length;
  const last = vms.find(v => v.id === st.last) || (vms.length === 1 ? vms[0] : null);
  const a = currentAccel();
  const note = [h('span', { class: 'dot' + (a === 'whpx' ? ' running' : a ? ' paused' : '') }), a === 'whpx' ? 'Ускорение WHPX работает' : a ? 'Без ускорения' : 'QEMU готов'];
  const create = btn('Новая машина', () => newVmDialog(), last ? 'big' : 'big primary');
  foot(`Машин: ${vms.length}` + (run ? ` · работает: ${run}` : ''), note, imp, create,
    last ? btn(last.status !== 'stopped' ? `Открыть «${last.name}»` : `Запустить «${last.name}»`, () => startVm(last, true), 'primary big', null, { disabled: busy.has(last.id), title: st.lastWhen ? 'Последняя запущенная · ' + new Date(st.lastWhen).toLocaleString('ru-RU') : null }) : null);
}

function vmRow(v) {
  const run = v.status !== 'stopped', b = busy.has(v.id);
  return h('div', { class: 'row vmrow' + (st.last === v.id ? ' last' : ''), ondblclick: () => startVm(v, true) },
    h('span', { class: 'dot ' + v.status }),
    h('div', { class: 'nm' }, v.name, h('small', null, v.preset || v.hostname || '')),
    h('div', { class: 'info' },
      h('span', null, v.ip), h('span', null, `${v.vcpu} vCPU · ${gb(v.memory)}`),
      v.outbound ? h('span', { class: 'badge acc', title: 'VPN-выход' }, v.outbound) : null,
      v.pending ? h('span', { class: 'badge', title: 'При первом запуске Windows применит настройки профиля' }, 'первый запуск') : null),
    h('div', { class: 'st' }, stText(v.status), v.accel === 'tcg' ? h('div', { class: 'warn' }, 'без ускорения') : null),
    h('div', { class: 'acts' }, spin(b), btn(run ? 'Открыть' : 'Запустить', () => startVm(v, true), '', null, { disabled: b }), more(el => vmMenu(v, el))));
}

function startSteps(main, imp) {
  const steps = [
    [!!(ws && ws.vpn.outbounds.length), 'VLESS-сервер', 'Через него машины выходят в интернет, другого выхода у них нет.', 'Добавить сервер', () => editor('#page=vpn')],
    [!!(ws && ws.profiles.length), 'Профиль', 'Железо, Windows и VPN-выход будущей машины.', 'Создать профиль', () => editor('#new')],
    [tplsOf().some(t => t.state === 'ready'), 'Образ Windows', 'Один раз ставится сам из ISO, 20–60 минут.', 'Подготовить образ', () => { setTab('tpls'); if (!tplsOf().length) newTemplateDialog(); }],
    [false, 'Машина', 'Создаётся из профиля и образа за секунды.', 'Новая машина', () => newVmDialog()],
  ];
  const next = steps.findIndex(s => !s[0]);
  main.append(...steps.map(([done, title, text, label, fn], i) => h('div', { class: 'row steprow' + (i === next ? ' last' : '') },
    h('div', { class: 'num' + (done ? ' done' : '') }, done ? ico('check') : String(i + 1)),
    h('div', { class: 'nm' }, title, h('small', null, text)),
    done ? btn('Изменить', fn, 'ghost small') : null)));
  foot('Машин пока нет', `Шаг ${next + 1} из 4`, imp, btn(steps[next][3], steps[next][4], 'primary big'));
}

/* ---------- образы ---------- */
function tplsPage(main) {
  const tpls = tplsOf();
  if (!tpls.length) main.append(empty('Образов пока нет', 'Нужен один: Windows ставится в него сама, а все машины создаются из него за секунды.'));
  for (const t of tpls) {
    const run = t.status !== 'stopped', b = busy.has(t.id), users = vmsOf().filter(v => v.template === t.id).length;
    const badge = t.state === 'ready' ? ['ok', 'готов'] : run ? ['acc', 'установка…'] : t.state === 'new' ? ['', 'не установлен'] : ['warn', 'прервана'];
    main.append(h('div', { class: 'row vmrow' },
      h('span', { class: 'dot ' + t.status }),
      h('div', { class: 'nm' }, t.name, h('small', null, t.edition || '')),
      h('div', { class: 'info' }, h('span', { title: t.diskPath || '' }, `диск ${fmtBytes(t.diskBytes)}`), users ? h('span', null, `машин: ${users}`) : null, t.accel === 'tcg' ? h('span', { class: 'warn' }, 'без ускорения') : null),
      h('div', { class: 'st' }, h('span', { class: 'badge ' + badge[0] }, badge[1])),
      h('div', { class: 'acts' }, spin(b),
        t.state === 'ready' ? btn('Новая машина', () => newVmDialog()) : btn(run ? 'Смотреть' : t.state === 'new' ? 'Установить' : 'Продолжить', () => startVm(t, true), '', null, { disabled: b }),
        more(el => menu([
          { icon: 'stop', label: 'Выключить принудительно', fn: () => vmAction(t, 'poweroff', 'выключен'), dis: !run },
          { icon: 'log', label: 'Журнал', fn: () => logViewer(t.id) },
          { icon: 'folder', label: 'Папка образа', fn: () => rpc('openFolder', { what: 'vm', id: t.id }) },
          t.state === 'ready' ? { icon: 'box', label: 'Экспорт образа целиком…', fn: () => exportVmDialog(t), dis: run } : { icon: 'refresh', label: 'Переустановить с другими параметрами…', fn: () => newTemplateDialog(t), dis: run },
          { icon: 'rename', label: 'Переименовать…', fn: () => renameDialog(t) },
          '-',
          { icon: 'trash', label: 'Удалить…', fn: () => deleteDialog(t), dis: run || users > 0, danger: true },
        ], el)))));
  }
  const size = tpls.reduce((s, t) => s + (t.diskBytes || 0), 0);
  foot(tpls.length ? `Образов: ${tpls.length} · ${fmtBytes(size)}` : 'Образ Windows', 'Установка идёт сама, нажимать ничего не нужно',
    btn('Параметры…', () => editor('#page=tpl'), 'big'), btn('Подготовить образ', () => newTemplateDialog(), 'primary big'));
}

/* ---------- профили ---------- */
function profilesPage(main) {
  const list = ws ? ws.profiles : [];
  if (!list.length) main.append(empty('Профилей пока нет', 'Профиль задаёт железо, Windows и сеть машины. Создайте новый или перетащите сюда файл .json.'));
  for (const p of list) {
    const used = vmsOf().filter(v => v.profileId === p.id).length;
    main.append(h('div', { class: 'row prow', ondblclick: () => editor('#profile=' + encodeURIComponent(p.id)) },
      h('div', { class: 'nm' }, getP(ws, p, 'name'), h('small', null, `${getP(ws, p, 'hostname')} · ${getP(ws, p, 'ip')}`)),
      h('div', { class: 'info' }, h('span', null, presetOf(getP(ws, p, 'preset')).label), h('span', null, `${getP(ws, p, 'cores') * getP(ws, p, 'threads')} vCPU · ${gb(+getP(ws, p, 'memory'))}`),
        getP(ws, p, 'outbound') ? h('span', { class: 'badge acc' }, getP(ws, p, 'outbound')) : null),
      h('div', { class: 'st' }, used ? `машин: ${used}` : ''),
      h('div', { class: 'acts' }, btn('Изменить', () => editor('#profile=' + encodeURIComponent(p.id))),
        more(el => menu([
          { icon: 'add', label: 'Создать машину…', fn: () => newVmDialog(p) },
          { icon: 'download', label: 'Экспорт…', fn: () => exportProfile(p) },
        ], el)))));
  }
  foot(`Профилей: ${list.length}`, 'Железо, Windows и VPN-выход машины', btn('Импорт…', () => $('#file').click(), 'big'), btn('Новый профиль', () => editor('#new'), 'primary big'));
}

/* ---------- шлюз ---------- */
function gatewayPage(main) {
  const g = lib.gateway || {}, obs = ws ? ws.vpn.outbounds : [], n = obs.length;
  const text = !g.running ? 'выключен' : g.state === 'ready' ? 'работает' : g.state === 'error' ? 'ошибка' : 'загружается…';
  main.append(h('div', { class: 'row gwrow last' },
    h('span', { class: 'dot ' + (g.running ? (g.state === 'ready' ? 'running' : g.state === 'error' ? 'err' : 'paused') : 'stopped') }),
    h('div', { class: 'nm' }, 'VPN-шлюз', h('small', null, ws ? getH(ws, 'gwIp') : '')),
    h('div', { class: 'info' }, g.running ? (g.state === 'booting' ? g.message : g.state === 'ready' ? 'Трафик машин идёт только через VLESS' : 'Машины остались без интернета') : 'Запустится сам вместе с первой машиной'),
    h('div', { class: 'st' }, text),
    h('div', { class: 'acts' }, spin(busy.has('gw')), more(el => menu([
      { icon: 'log', label: 'Журнал шлюза', fn: () => logViewer('gateway') },
      { icon: 'folder', label: 'Общая папка', fn: () => rpc('openFolder', { what: 'share' }) },
      { icon: 'stop', label: 'Остановить', fn: () => gwDo('gwStop', 'Шлюз остановлен'), dis: !g.running },
      '-',
      { icon: 'refresh', label: 'Пересоздать шлюз…', danger: true, fn: () => modal('Пересоздать шлюз?', h('p', { class: 'muted', style: 'margin:0' }, 'Диск шлюза будет удалён и создан заново при следующем запуске, xray скачается снова.'), [{ label: 'Отмена' }, { label: 'Пересоздать', cls: 'danger', fn: () => gwDo('gwReset', 'Шлюз сброшен') }]) },
    ], el)))));
  if (g.running && g.state === 'error') main.append(h('div', { class: 'banner err gwmsg err' }, g.message));
  for (const o of obs) {
    const t = obTag(ws, o), used = ws.profiles.filter(p => getP(ws, p, 'outbound') === t).length;
    main.append(h('div', { class: 'row gwrow' }, h('span'), h('div', { class: 'nm' }, t, h('small', null, `${obGet(ws, o, 'address') || '?'}:${obGet(ws, o, 'port')}`)),
      h('div', { class: 'info' }, h('span', null, `${obGet(ws, o, 'security')} · ${obGet(ws, o, 'network')}`)), h('div', { class: 'st' }, used ? `профилей: ${used}` : ''),
      h('div', { class: 'acts' }, btn('Изменить', () => editor('#page=vpn')))));
  }
  if (!n) main.append(empty('Нет VLESS-серверов', 'Вставьте ссылку vless://, иначе машины останутся без интернета.'));
  foot(`VLESS-серверов: ${n}`, 'Прямого выхода в интернет у машин нет', btn('Сеть и папка…', () => editor('#page=host'), 'big'),
    n ? btn('Серверы…', () => editor('#page=vpn'), 'big') : null,
    n ? btn(g.running ? 'Применить настройки' : 'Запустить шлюз', () => gwDo('gwStart', g.running ? 'Настройки шлюза применены' : 'Шлюз запускается'), 'primary big', null, { disabled: busy.has('gw') })
      : btn('Добавить сервер', () => editor('#page=vpn'), 'primary big'));
}

async function gwDo(cmd, okText) {
  busy.add('gw'); render();
  try { await rpc(cmd, cmd === 'gwStart' ? { spec: gwSpec() } : {}); toast(okText); }
  catch (e) { toast(e.message, true); }
  finally { busy.delete('gw'); refresh(); }
}

/* ============================================================ запуск */
$('#btn-settings').append(ico('settings')); $('#btn-log').append(ico('log')); $('#btn-refresh').append(ico('refresh'));
$('#btn-settings').onclick = () => st && settingsDialog();
$('#btn-log').onclick = () => logViewer();
$('#btn-refresh').onclick = async () => { st = await rpc('state'); refresh(); };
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
on('installStall', d => { const v = byId(d.id); toast(`Установка «${v ? v.name : d.id}» не двигается уже ${d.minutes} мин. Подробности — в журнале.`, true); });
on('toast', d => toast(d.text, d.error));
on('job', d => {
  if (d.finished) { delete jobs[d.id]; if (d.error) toast(`${d.title}: ${d.error}`, true); rpc('state').then(s => { st = s; render(); }); }
  else jobs[d.id] = d;
  render();
});

(async () => {
  if (!window.Bridge.available) { document.body.innerHTML = '<p style="padding:30px">Эта страница работает только внутри VMForge Desktop.</p>'; return; }
  st = await rpc('state');
  render();
  await refresh();
  const m = location.hash.match(/^#log=(.+)$/);
  if (m) { history.replaceState(null, '', location.pathname); logViewer(decodeURIComponent(m[1])); }
})();
