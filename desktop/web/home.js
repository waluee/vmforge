// VMForge Desktop — главный экран: машины, образы Windows, VPN-шлюз, пресеты, настройки.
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
let ws = loadWs();          // проект VMForge (пресеты) из хранилища программы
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

/* ============================================================ действия с машинами */
async function startVm(v, openScreen) {
  if (busy.has(v.id)) return;
  busy.add(v.id); render();
  try {
    const gateway = v.kind === 'vm' || v.net === 'gw' ? gwSpec() : null;
    if (openScreen) await rpc('connect', { id: v.id, start: true, gateway });
    else { const r = await rpc('start', { id: v.id, gateway }); if (r && r.accel) lastAccel = r.accel; toast(`«${v.name}» запущена`); }
  } catch (e) { toast(e.message, true); }
  finally { busy.delete(v.id); refresh(); }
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
    h('p', { class: 'muted', style: 'margin:0' }, `«${v.name}» и её диск (${fmtBytes(v.diskBytes)}) будут удалены без возможности восстановления.` + (v.kind === 'vm' ? ' Пресет останется.' : '')),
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
    p ? { label: '✎ Открыть пресет в редакторе', fn: () => rpc('openEditor', { hash: '#profile=' + encodeURIComponent(p.id) }) } : null,
    { label: '📁 Папка машины', fn: () => rpc('openFolder', { what: 'vm', id: v.id }) },
    { label: '📄 Журнал QEMU', fn: () => logDialog(v) },
    '-',
    { label: '🗑 Удалить…', fn: () => deleteDialog(v), dis: run },
  ], anchor);
}

/* ============================================================ создание машины */
function newVmDialog(preselect) {
  ensureWs();
  const ready = tplsOf().filter(t => t.state === 'ready');
  if (!ws.profiles.length) return modal('Нет пресетов', h('p', { class: 'muted', style: 'margin:0' }, 'Машина создаётся из пресета: в нём железо, SMBIOS, сеть и учётная запись Windows. Создайте пресет в редакторе.'), [{ label: 'Закрыть' }, { label: '+ Новый пресет', cls: 'primary', fn: () => rpc('openEditor', { hash: '#new' }) }]);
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
      +getP(ws, p, 'memory') > st.hostRamMb * 0.8 ? h('div', { class: 'warn' }, `⚠ RAM почти как у всего ПК (${gb(st.hostRamMb)}) — уменьшите в пресете`) : null,
      used.length ? h('div', { class: 'warn' }, `⚠ Из этого пресета уже создана машина «${used[0].name}». У второй будут те же MAC, IP и серийные номера — лучше «Копия пресета с новыми ID».`) : null,
      errs.length ? h('div', { class: 'err' }, '✖ В пресете есть ошибки: ' + errs.map(e => e.label + ' — ' + e.msg).join('; ')) : null);
  };
  sel.onchange = upd; upd();
  const create = async copy => {
    let p = profById(sel.value);
    if (validateAll(ws).some(i => i.scope === 'profile' && i.id === p.id && i.level === 'error')) throw new Error('Исправьте ошибки пресета в редакторе');
    if (copy) { const q = duplicateProfile(ws, p); q.v.name = getP(ws, p, 'name') + '-2'; ws.profiles.push(q); saveWs(); p = q; }
    const spec = localVmSpec(ws, p);
    const v = await rpc('createVm', { spec, template: tsel.value });
    toast(`Машина «${v.name}» создана`);
    await refresh();
    if (startCb.checked) startVm(v, true);
  };
  modal('Новая машина', h('div', { class: 'form' },
    h('label', null, 'Пресет', sel), info,
    h('label', null, 'Образ Windows', tsel),
    h('label', { class: 'chk' }, startCb, 'Сразу запустить и открыть экран'),
    h('p', { class: 'faint', style: 'margin:0' }, 'Диск — связанный клон образа (создаётся за секунды). При первом запуске Windows применит настройки пресета: имя ПК, пользователь, регион, MachineGuid; если в пресете включён снимок «clean», машина выключится, снимок будет сделан, и она запустится снова.')),
    [{ label: 'Отмена' }, { label: 'Копия пресета с новыми ID', fn: () => create(true) }, { label: 'Создать', cls: 'primary', fn: () => create(false) }]);
}

/* ============================================================ образ Windows */
function newTemplateDialog() {
  ensureWs();
  const T = k => getT(ws, k);
  const iso = h('input', { type: 'text', value: T('winIsoPath'), placeholder: 'C:\\ISO\\Win11_24H2_Russian_x64.iso' });
  const vio = h('input', { type: 'text', value: T('virtioPath') || st.virtioIso || '', placeholder: 'не обязательно, но нужно для буфера обмена и перетаскивания' });
  const pick = (inp, title) => h('button', { type: 'button', class: 'small', onclick: async () => { const f = await rpc('pickFile', { title, filter: 'Образ диска (*.iso)|*.iso|Все файлы|*.*' }); if (f) inp.value = f; } }, 'Выбрать…');
  const needVirtio = localTplSpec(ws).needVirtio;
  // ISO, скачанные установщиком VMForge: редакция и язык известны заранее
  const bundled = st.bundledIsos || [];
  const bundledEd = new Set(bundled.map(b => b.edition));
  const cur = T('winIsoPath');
  let chosen = bundled.find(b => b.path === cur) || (!cur ? bundled[0] : null) || null;
  if (chosen) iso.value = chosen.path;
  const bsel = bundled.length ? h('select', { onchange: () => { chosen = bundled[+bsel.value] || null; if (chosen) iso.value = chosen.path; else if (bundled.some(b => b.path === iso.value)) iso.value = ''; isoRow.style.display = chosen ? 'none' : ''; sumUpd(); } },
    ...bundled.map((b, i) => h('option', { value: i, selected: b === chosen }, b.title)), h('option', { value: -1, selected: !chosen }, 'Свой ISO…')) : null;
  const summary = h('div', { class: 'faint', style: 'font-size:12.5px' });
  const sumUpd = () => {
    const ed = chosen ? chosen.edition : (bundledEd.has(T('edition')) ? '' : T('edition')) || 'Windows 11 Pro';
    const lang = chosen ? chosen.lang : (T('uiLang') || 'как в ISO');
    summary.textContent = `Редакция: ${ed} · язык ${lang} · диск ${T('diskSize')} ГБ · ${T('cores')} ядра · ${gb(+T('memory'))} · сеть при подготовке: ${{ gw: 'через VPN-шлюз', nat: 'напрямую (NAT)', none: 'нет' }[T('tplNet')]}`;
  };
  const isoRow = h('label', { style: chosen ? 'display:none' : '' }, 'Файл ISO', h('div', { class: 'frow' }, iso, pick(iso, 'ISO Windows')));
  sumUpd();
  const dl = h('button', { type: 'button', class: 'small', onclick: async () => { await rpc('downloadVirtio'); toast('virtio-win.iso скачивается (~880 МБ) — прогресс вверху окна. Когда закончится, откройте этот диалог снова.'); } }, 'Скачать (~880 МБ)');
  modal('Подготовить образ Windows', h('div', { class: 'form' },
    h('p', { class: 'muted', style: 'margin:0' }, 'Windows установится сама по ответам из редактора (раздел «Золотой образ»): редакция, язык, служебный пользователь, драйверы и агенты. Займёт 20–60 минут; окно установки можно смотреть, но ничего нажимать не нужно. В конце sysprep выключит машину — образ готов.'),
    bsel ? h('label', null, 'ISO Windows', bsel) : null,
    bsel ? isoRow : h('label', null, 'ISO Windows 10/11', h('div', { class: 'frow' }, iso, pick(iso, 'ISO Windows'))),
    h('label', null, 'ISO virtio-win', h('div', { class: 'frow' }, vio, pick(vio, 'ISO virtio-win'), st.virtioIso ? null : dl)),
    summary,
    h('div', null, h('a', { onclick: () => rpc('openEditor', { hash: '#page=tpl' }) }, 'Изменить параметры образа в редакторе →'))),
    [{ label: 'Отмена' }, { label: 'Создать и запустить установку', cls: 'primary', fn: async () => {
      ws.tpl.v.winIsoPath = iso.value.trim();
      if (chosen && chosen.path === ws.tpl.v.winIsoPath) {
        // ознакомительные ISO: своя редакция и язык, ключ установки не нужен
        Object.assign(ws.tpl.v, { edition: chosen.edition, uiLang: chosen.lang, productKey: ' ' });
      } else if (bundledEd.has(ws.tpl.v.edition)) {
        delete ws.tpl.v.edition; delete ws.tpl.v.uiLang; delete ws.tpl.v.productKey;
      }
      if (vio.value.trim()) ws.tpl.v.virtioPath = vio.value.trim(); else delete ws.tpl.v.virtioPath;
      saveWs();
      if (!ws.tpl.v.winIsoPath) throw new Error('Укажите ISO Windows');
      if (needVirtio && !ws.tpl.v.virtioPath && !confirm('Без virtio-win не будет общего буфера обмена и передачи файлов через агент (общая папка работать будет). Продолжить без него?')) return false;
      const spec = localTplSpec(ws);
      if (spec.net === 'gw' && !ws.vpn.outbounds.length) throw new Error('Для сети «через VPN-шлюз» добавьте VLESS-сервер или выберите в редакторе «Напрямую (NAT)»');
      const t = await rpc('createTemplate', { spec });
      await refresh();
      startVm(t, true);
    } }]);
}

/* ============================================================ пресеты: импорт/экспорт */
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
      ensureWs();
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

/* ============================================================ настройки */
function settingsDialog() {
  const s = st.settings;
  const inp = (v, ph) => h('input', { type: 'text', value: v || '', placeholder: ph || '' });
  const sel = (v, opts) => h('select', null, opts.map(([k, l]) => h('option', { value: k, selected: k === v }, l)));
  const f = {
    qemuDir: inp(s.qemuDir, st.qemu || 'C:\\Program Files\\qemu'),
    libraryDir: inp(s.libraryDir, st.library),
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
    L('Папка библиотеки (диски, образы)', h('div', { class: 'frow' }, f.libraryDir, browse(f.libraryDir)), 'Нужно место: образ Windows ~15–25 ГБ, каждая машина хранит только свои изменения.'),
    L('Ускорение', f.accel), L('Базовая модель CPU QEMU', f.cpuModel, 'max — все возможности процессора. Название CPU из пресета подставляется поверх (model-id).'),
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
  if (!banners(main)) { main.append(presetSection()); return; }

  const vms = vmsOf(), tpls = tplsOf();

  // ---- первый запуск: шаги
  if (lib && !vms.length) {
    const hasTpl = tpls.some(t => t.state === 'ready'), hasPreset = !!(ws && ws.profiles.length), hasVpn = !!(ws && ws.vpn.outbounds.length);
    const step = (done, title, text, btn) => h('div', { class: 'step' + (done ? ' done' : '') }, h('div', { class: 'num' }, done ? '✓' : ''), h('div', null, h('b', null, title), h('div', { class: 'muted' }, text)), btn);
    main.append(h('div', { class: 'card' },
      h('h2', null, 'Как начать'),
      h('div', { class: 'steps2' },
        step(hasVpn, '1. VLESS-сервер', 'Вставьте ссылку vless:// — через него машины выходят в интернет. Другого выхода у них нет.', h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#page=vpn' }) }, 'Открыть')),
        step(hasPreset, '2. Пресет', 'Железо (CPU, SMBIOS, диск, MAC), Windows (имя ПК, пользователь, регион) и VPN-выход.', h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#new' }) }, '+ Пресет')),
        step(hasTpl, '3. Образ Windows', 'Один раз: автоматическая установка из ISO, 20–60 минут.', h('button', { type: 'button', class: 'small', onclick: newTemplateDialog }, '+ Образ')),
        step(false, '4. Машина', 'Из пресета и образа за секунды. Окно программы становится её экраном.', h('button', { type: 'button', class: 'small primary', onclick: () => newVmDialog() }, '+ Машина')))));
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
  const search = h('input', { type: 'text', placeholder: 'Поиск по имени, IP, пресету…', value: filter, oninput: e => { filter = e.target.value; renderList(); } });
  main.append(h('div', { class: 'sechead' },
    h('h2', null, 'Виртуальные машины'), vms.length > 4 ? search : null,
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
          v.pending ? h('span', { class: 'badge', title: 'При первом запуске Windows применит настройки пресета' }, 'первый запуск') : null),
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
  main.append(presetSection());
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
      h('div', { class: 'info' }, h('span', { class: 'faint' }, `диск ${fmtBytes(t.diskBytes)}`), users ? h('span', { class: 'faint' }, `машин: ${users}`) : null, t.accel === 'tcg' ? h('span', { class: 'warn' }, 'без ускорения') : null),
      h('div', { class: 'st' }, stt),
      h('div', { class: 'acts' },
        b ? h('span', { class: 'spin' }) : null,
        t.state === 'ready' ? h('button', { type: 'button', class: 'small primary', onclick: () => newVmDialog() }, '+ Машина')
          : h('button', { type: 'button', class: 'small', disabled: b, onclick: () => startVm(t, true) }, run ? '🖥 Смотреть' : t.state === 'new' ? '▶ Установить' : '▶ Продолжить'),
        h('button', { type: 'button', class: 'ghost', onclick: e => menu([
          { label: '■ Выключить принудительно', fn: () => vmAction(t, 'poweroff', 'выключен'), dis: !run },
          { label: '📄 Журнал QEMU', fn: () => logDialog(t) },
          { label: '📁 Папка образа', fn: () => rpc('openFolder', { what: 'vm', id: t.id }) },
          { label: '✎ Переименовать…', fn: () => renameDialog(t) },
          '-',
          { label: '🗑 Удалить…', fn: () => deleteDialog(t), dis: run || users > 0 },
        ], e.currentTarget) }, '⋯'))));
  }
  return box;
}

function presetSection() {
  const box = h('div');
  box.append(h('div', { class: 'sechead' },
    h('h2', null, 'Пресеты'),
    h('button', { type: 'button', class: 'small', onclick: () => rpc('openEditor', { hash: '#new' }) }, '+ Новый пресет'),
    h('button', { type: 'button', class: 'small', onclick: () => $('#file').click() }, 'Импорт…')));
  const list = h('div', { class: 'list' });
  box.append(list);
  if (!ws || !ws.profiles.length) {
    list.append(h('div', { class: 'empty' }, 'Пресетов пока нет. Создайте их в редакторе или перетащите сюда JSON-файл с пресетами.'));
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
  if (files.length) importFiles(files); else if (e.dataTransfer.files.length) toast('Сюда можно перетащить только пресеты (.json). Файлы для машины перетаскивайте в окно её экрана.', true);
});
document.addEventListener('keydown', e => { if (e.key === 'F5') { e.preventDefault(); refresh(); } });

window.addEventListener('storage', e => { if (e.key === LS_KEY) { ws = loadWs(); render(); } });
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
