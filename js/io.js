// VMForge — экспорт и импорт настроек одним файлом (редактор профилей и главное окно).
// Формат: { kind: 'vmforge-export', version, exported, contents: { host?, vpn?, tpl?, profiles? } }.
// Читаются и старые файлы: vmforge-workspace (весь проект), vmforge-profiles / vmforge-profile.
// Использует h(), modal() и toast() страницы, которая его подключила.
'use strict';

const EXPORT_KIND = 'vmforge-export';
const PART_TITLES = { host: 'Сеть и общая папка', vpn: 'VPN-шлюз и серверы', tpl: 'Золотой образ Windows', profiles: 'Профили' };

/** what: { host, vpn, tpl: bool, profiles: 'all' | [id] | null }; opt: { secrets, passwords } */
function buildExport(ws, what, opt = {}) {
  const c = {};
  if (what.host) c.host = clone(ws.host);
  if (what.vpn) c.vpn = clone(ws.vpn);
  if (what.tpl) c.tpl = clone(ws.tpl);
  if (what.profiles) c.profiles = clone(what.profiles === 'all' ? ws.profiles : ws.profiles.filter(p => what.profiles.includes(p.id)));
  if (!opt.secrets && c.vpn) for (const o of c.vpn.outbounds) { delete o.v.uuid; delete o.v.custom; }
  if (!opt.passwords) {
    if (c.tpl) delete c.tpl.v.installPass;
    for (const p of c.profiles || []) delete p.v.password;
  }
  return { kind: EXPORT_KIND, version: 1, exported: new Date().toISOString(), contents: c };
}

function parseImport(j) {
  if (!j || typeof j !== 'object') throw new Error('это не файл настроек VMForge');
  let c;
  if (j.kind === EXPORT_KIND) c = j.contents || {};
  else if (j.kind === 'vmforge-workspace') c = { host: j.host, vpn: j.vpn, tpl: j.tpl, profiles: j.profiles };
  else if (j.kind === 'vmforge-profiles' || j.kind === 'vmforge-profile' || Array.isArray(j)) c = { profiles: Array.isArray(j) ? j : j.profiles || (j.profile ? [j.profile] : []) };
  else if (j.kind === 'vmforge-vm') throw new Error('это экспорт машины целиком — импортируйте его в главном окне: «Виртуальные машины» → «Импорт машины…»');
  else throw new Error('неизвестный формат файла');
  c = clone(c);
  for (const k of Object.keys(c)) if (!c[k] || (k === 'profiles' && !c[k].length)) delete c[k];
  if (!Object.keys(c).length) throw new Error('в файле ничего нет');
  return c;
}

const ioSlug = s => String(s || '').replace(/[^\w.-]+/g, '_').slice(0, 40) || 'vmforge';
const ioStamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

function ioDownload(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/**
 * Диалог экспорта. choices: [{ key, label, sub?, what, file, disabled? }] — первый доступный выбран.
 */
function exportDialog(ws, choices, preselect) {
  const name = 'vmf-exp-' + Math.random().toString(36).slice(2);
  let cur = choices.find(c => c.key === preselect && !c.disabled) || choices.find(c => !c.disabled);
  const radios = choices.map(c => h('label', { class: 'opt' + (c.disabled ? ' dis' : '') },
    h('input', { type: 'radio', name, checked: c === cur, disabled: c.disabled, onchange: () => { cur = c; upd(); } }),
    h('span', null, h('b', null, c.label), c.sub ? h('small', null, c.sub) : null)));
  const sec = h('input', { type: 'checkbox', checked: true, onchange: () => upd() });
  const pw = h('input', { type: 'checkbox', checked: true, onchange: () => upd() });
  const note = h('p', { class: 'faint', style: 'margin:0' });
  const upd = () => {
    const c = cur && buildExport(ws, cur.what, { secrets: true, passwords: true }).contents;
    const hasSec = !!(c && c.vpn && c.vpn.outbounds.length);
    const hasPw = !!(c && (c.tpl || (c.profiles || []).some(p => isSet(p.v.password))));
    sec.parentNode.style.display = hasSec ? '' : 'none';
    pw.parentNode.style.display = hasPw ? '' : 'none';
    note.textContent = (hasSec && sec.checked) || (hasPw && pw.checked) ? '⚠ Файл будет содержать ключи VPN и/или пароли в открытом виде — храните и передавайте его как секрет.' : '';
  };
  modal('Экспорт', h('div', { class: 'form' },
    h('p', { class: 'muted', style: 'margin:0' }, 'Всё выбранное записывается в один файл .json. Его можно импортировать здесь же или на другом компьютере — перед импортом будет видно, что именно в нём есть.'),
    h('div', { class: 'opts' }, radios),
    h('label', { class: 'opt' }, sec, h('span', null, 'Включить ключи VPN (UUID и свой JSON outbound)')),
    h('label', { class: 'opt' }, pw, h('span', null, 'Включить пароли (пользователи Windows, служебный пользователь образа)')),
    note),
  [{ label: 'Отмена' }, { label: 'Сохранить файл…', cls: 'primary', fn: () => {
    if (!cur) return false;
    ioDownload(cur.file, buildExport(ws, cur.what, { secrets: sec.checked, passwords: pw.checked }));
  } }]);
  upd();
}

/** Применяет выбранные части. sel: { host, vpn, tpl: bool, profiles: [индексы] }. Возвращает строку-итог. */
function applyImport(ws, c, sel) {
  const done = [];
  const tmp = migrateWs({ host: c.host || { v: {} }, vpn: c.vpn || { v: {}, outbounds: [] }, tpl: c.tpl || { v: {} }, profiles: [] });
  if (sel.host && c.host) { ws.host = { v: clone(tmp.host.v) }; done.push('сеть и папка'); }
  if (sel.tpl && c.tpl) { ws.tpl = { v: clone(tmp.tpl.v) }; done.push('параметры образа'); }
  if (sel.vpn && c.vpn) {
    ws.vpn.v = clone(tmp.vpn.v);
    let n = 0;
    for (const o of tmp.vpn.outbounds) {
      const tag = obTag(tmp, o);
      const v = Object.assign(clone(o.v), { tag });
      const i = ws.vpn.outbounds.findIndex(x => obTag(ws, x) === tag);
      if (i >= 0) {
        // файл без ключей не должен затирать уже введённые UUID
        const old = ws.vpn.outbounds[i].v;
        if (!isSet(v.uuid) && !isSet(v.custom)) { if (isSet(old.uuid)) v.uuid = old.uuid; if (isSet(old.custom)) v.custom = old.custom; }
        ws.vpn.outbounds[i] = { id: ws.vpn.outbounds[i].id, v };
      }
      else ws.vpn.outbounds.push({ id: R.uuid(), v });
      n++;
    }
    done.push(`VPN (серверов: ${n})`);
  }
  const list = (c.profiles || []).filter((_, i) => (sel.profiles || []).includes(i));
  if (list.length) done.push(`профилей: ${importProfilesInto(ws, list)}`);
  return done.length ? 'Импортировано: ' + done.join(', ') : 'Ничего не выбрано';
}

/** Диалог предпросмотра импорта: что есть в файле, что заменится, что добавится. onApply(итог) — после применения. */
function importPreviewDialog(ws, c, fileName, onApply) {
  const tmp = migrateWs({ host: clone(c.host || { v: {} }), vpn: clone(c.vpn || { v: {}, outbounds: [] }), tpl: clone(c.tpl || { v: {} }), profiles: clone(c.profiles || []) });
  const parts = [];
  const cb = () => h('input', { type: 'checkbox', checked: true });
  const sel = {};
  const row = (key, title, lines, warn) => {
    const box = cb(); sel[key] = box;
    parts.push(h('div', { class: 'imp' }, h('label', { class: 'opt' }, box, h('span', null, h('b', null, title), lines.map(l => h('small', null, l)))), warn ? h('div', { class: 'warn' }, warn) : null));
  };
  if (c.host) {
    const H = k => getH(tmp, k);
    row('host', PART_TITLES.host, [`Подсеть ${H('subnet')}.0/24 · DNS ${H('guestDns')}`, bool(H('shareOn')) ? `Общая папка ${H('shareDir')} → диск ${H('shareLetter')}:` : 'Без общей папки'],
      'Заменит текущие настройки сети и общей папки.');
  }
  if (c.vpn) {
    const have = new Set(ws.vpn.outbounds.map(o => obTag(ws, o)));
    const obs = tmp.vpn.outbounds.map(o => { const t = obTag(tmp, o); return `${t} — ${obGet(tmp, o, 'address') || '?'}:${obGet(tmp, o, 'port')}${have.has(t) ? ' (заменит сервер с тем же именем)' : ' (новый)'}`; });
    const noKey = tmp.vpn.outbounds.filter(o => !isSet(o.v.uuid) && !isSet(o.v.custom)).length;
    row('vpn', PART_TITLES.vpn, [...(obs.length ? obs : ['серверов нет']), 'Политика шлюза (выход по умолчанию, блокировки) — заменится'],
      noKey ? `В файле нет ключей (UUID) у серверов: ${noKey}. После импорта их нужно будет ввести.` : null);
  }
  if (c.tpl) {
    const T = k => getT(tmp, k);
    row('tpl', PART_TITLES.tpl, [`${T('edition')} · язык ${T('uiLang') || 'как в ISO'} · диск ${T('diskSize')} ГБ`, T('winIsoPath') ? 'ISO: ' + T('winIsoPath') : 'ISO не указан'],
      'Заменит параметры образа. Уже готовые образы не изменятся — параметры нужны только для новых.');
  }
  const profBoxes = [];
  if (c.profiles) {
    const names = new Set(ws.profiles.map(p => getP(ws, p, 'name')));
    const all = cb();
    all.onchange = () => profBoxes.forEach(b => { b.checked = all.checked; });
    const items = tmp.profiles.map((p, i) => {
      const b = cb(); profBoxes.push(b);
      b.onchange = () => { all.checked = profBoxes.every(x => x.checked); };
      const n = getP(tmp, p, 'name');
      return h('label', { class: 'opt sub' }, b, h('span', null, h('b', null, n), h('small', null,
        `${presetOf(getP(tmp, p, 'preset')).label} · ${getP(tmp, p, 'cores') * getP(tmp, p, 'threads')} vCPU · ${Math.round(getP(tmp, p, 'memory') / 1024)} ГБ · ${getP(tmp, p, 'hostname')}` + (names.has(n) ? ' · профиль с таким именем уже есть — добавится ещё один' : ''))));
    });
    parts.push(h('div', { class: 'imp' }, h('label', { class: 'opt' }, all, h('span', null, h('b', null, `${PART_TITLES.profiles} (${tmp.profiles.length})`), h('small', null, 'Добавятся к вашим. Совпадающие IP заменятся свободными.'))), h('div', { class: 'imp-list' }, items)));
  }
  modal('Импорт: ' + fileName, h('div', { class: 'form' },
    h('p', { class: 'muted', style: 'margin:0' }, 'В файле найдено следующее. Снимите галочки с того, что импортировать не нужно.'),
    parts),
  [{ label: 'Отмена' }, { label: 'Импортировать', cls: 'primary', fn: () => {
    const s = { host: sel.host?.checked, vpn: sel.vpn?.checked, tpl: sel.tpl?.checked, profiles: profBoxes.map((b, i) => b.checked ? i : -1).filter(i => i >= 0) };
    if (!s.host && !s.vpn && !s.tpl && !s.profiles.length) { toast('Ничего не выбрано', true); return false; }
    onApply(applyImport(ws, c, s));
  } }]);
}

/** Прочитать файлы и показать предпросмотр для каждого. */
function importFilesWithPreview(ws, files, onApply) {
  for (const file of files) {
    const rd = new FileReader();
    rd.onload = () => {
      let c;
      try { c = parseImport(JSON.parse(rd.result)); }
      catch (e) { return toast(`${file.name}: ${e instanceof SyntaxError ? 'это не JSON' : e.message}`, true); }
      importPreviewDialog(ws, c, file.name, onApply);
    };
    rd.readAsText(file);
  }
}
