// VMForge — интерфейс.
'use strict';

const LS_KEY = 'vmforge.workspace.v1';
const $ = (s, r = document) => r.querySelector(s);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const svgEl = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };

/* ============================================================ состояние */
let ws = loadWs();
const view = { page: 'host', pid: null, tab: 'main', file: 0, filter: '', openOb: null };
let items = [];          // поля, отрисованные на текущей странице
let refreshers = [];     // доп. обновления страницы (сводка, схема)
let issues = [];

function migrate(j) { return migrateWs(j); }
const IN_APP = !!(window.chrome && window.chrome.webview);   // открыт внутри VMForge Desktop
function loadWs() {
  try { const j = JSON.parse(localStorage.getItem(LS_KEY)); if (j && j.kind === 'vmforge-workspace') return migrate(j); } catch (e) { /* пусто */ }
  const w = newWorkspace();
  w.profiles.push(newProfile(w, 'dell-optiplex-7090'));
  return w;
}
let saveTimer = null, storageOk = true;
function save() {
  clearTimeout(saveTimer);
  if (!storageOk) return;
  saveTimer = setTimeout(() => {
    const s = $('#saved');
    try { localStorage.setItem(LS_KEY, JSON.stringify(ws)); s.textContent = IN_APP ? 'Сохранено в программе' : 'Сохранено в браузере'; s.classList.add('flash'); setTimeout(() => s.classList.remove('flash'), 600); }
    catch (e) {
      storageOk = false;
      s.textContent = '⚠ Автосохранение недоступно — используйте «Экспорт проекта»';
      s.style.color = 'var(--warn)';
    }
  }, 250);
}
function toast(text, err) { const t = h('div', { class: err ? 'err' : '' }, text); $('#toast').append(t); setTimeout(() => t.remove(), err ? 5000 : 2600); }
function download(name, data, type = 'text/plain') {
  const blob = data instanceof Blob ? data : new Blob([data], { type: type + ';charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const stamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
const profById = id => ws.profiles.find(p => p.id === id);

/* ============================================================ поля формы */
function ctxFor(scope, obj) { return scope === 'profile' ? makeCtx(ws, obj) : scope === 'ob' ? makeCtx(ws, null, obj) : makeCtx(ws); }
function effective(scope, f, ctx) { return scope === 'host' ? ctx.H(f.k) : scope === 'vpn' ? ctx.V(f.k) : scope === 'tpl' ? ctx.T(f.k) : scope === 'ob' ? ctx.O(f.k) : ctx.g(f.k); }
function defaultOf(f, ctx) { try { const d = typeof f.d === 'function' ? f.d(ctx) : f.d; return d == null ? '' : d; } catch (e) { return ''; } }
function optsOf(f, ctx) { return (typeof f.opts === 'function' ? f.opts(ctx) : f.opts) || []; }
function optLabel(f, ctx, v) { const o = optsOf(f, ctx).find(x => String(x[0]) === String(v)); return o ? o[1] : (v === '' ? '—' : String(v)); }

function commit(scope, obj, f, val) {
  const oldTag = scope === 'ob' && f.k === 'tag' ? obTag(ws, obj) : null;
  if (val === '' || val == null || (typeof val === 'number' && isNaN(val))) delete obj.v[f.k]; else obj.v[f.k] = val;
  if (scope === 'profile' && f.k === 'preset') {
    const keep = { vmid: obj.seed.vmid, ipHost: obj.seed.ipHost, machineGuid: obj.seed.machineGuid, uuid: obj.seed.uuid, hostSuffix: obj.seed.hostSuffix, user: obj.seed.user };
    obj.seed = Object.assign(makeSeed(getP(ws, obj, 'preset')), keep);
  }
  if (oldTag !== null) {
    const nt = obTag(ws, obj);
    if (nt !== oldTag) {
      for (const p of ws.profiles) if (p.v.outbound === oldTag) p.v.outbound = nt;
      if (ws.vpn.v.defaultOb === oldTag) ws.vpn.v.defaultOb = nt;
    }
  }
  changed();
}

function buildField(f, obj, scope) {
  const wrap = h('div', { class: 'fld' + (f.w === 2 || f.t === 'area' ? ' wide' : '') + (f.t === 'chk' ? ' chk' : '') });
  const def = h('span', { class: 'def' });
  const lab = h('div', { class: 'lbl' }, fLabel(f), def);
  const msg = h('div', { class: 'msg' });
  let input, state;
  const ctl = h('div', { class: 'ctl' });

  if (f.t === 'chk') {
    input = h('button', { type: 'button', class: 'tgl', title: 'Переключить', onclick: () => commit(scope, obj, f, !bool(effective(scope, f, ctxFor(scope, obj)))) }, h('span', { class: 'knob' }));
    state = h('span', { class: 'state' });
    ctl.append(input, state);
  } else if (f.t === 'sel') {
    input = h('select', { onchange: e => commit(scope, obj, f, e.target.value) });
    ctl.append(input);
  } else if (f.t === 'area') {
    input = h('textarea', { rows: 4, spellcheck: 'false', oninput: e => commit(scope, obj, f, e.target.value) });
    ctl.append(input);
  } else {
    input = h('input', {
      type: f.t === 'num' ? 'number' : f.t === 'pass' ? 'password' : 'text', spellcheck: 'false', autocomplete: 'off',
      oninput: e => commit(scope, obj, f, f.t === 'num' && e.target.value !== '' ? Number(e.target.value) : e.target.value),
    });
    ctl.append(input);
    if (f.t === 'pass') ctl.append(h('button', { type: 'button', class: 'ic', title: 'Показать/скрыть', onclick: () => { input.type = input.type === 'password' ? 'text' : 'password'; } }, '👁'));
  }
  if (f.rnd) ctl.append(h('button', { type: 'button', class: 'ic', title: 'Сгенерировать новое случайное значение', onclick: () => { obj.v[f.k] = f.rnd(ctxFor(scope, obj)); item.sync(); changed(); } }, '🎲'));
  const reset = h('button', { type: 'button', class: 'ic', title: 'Вернуть рекомендуемое значение', onclick: () => { delete obj.v[f.k]; item.sync(); changed(); } }, '↺');
  ctl.append(reset);
  wrap.append(lab, ctl, msg);
  if (fHint(f)) wrap.append(h('div', { class: 'hint' }, fHint(f)));

  const item = {
    f, el: wrap,
    sync() { // записать сохранённое значение в элемент
      if (f.t === 'chk') return;
      const v = obj.v[f.k];
      if (f.t !== 'sel') input.value = isSet(v) ? v : '';
    },
    refresh() {
      const ctx = ctxFor(scope, obj);
      let visible = true; try { visible = !f.show || f.show(ctx); } catch (e) { /* ignore */ }
      wrap.classList.toggle('hidden', !visible);
      if (!visible) return;
      const isExplicit = isSet(obj.v[f.k]);
      const d = defaultOf(f, ctx);
      wrap.classList.toggle('set', isExplicit);
      reset.classList.toggle('hide', !isExplicit);
      if (f.t === 'chk') {
        const on = bool(effective(scope, f, ctx));
        input.classList.toggle('on', on); input.classList.toggle('dflt', !isExplicit);
        state.textContent = (on ? 'Включено' : 'Выключено') + (isExplicit ? '' : ' · рекомендуемое');
      } else if (f.t === 'sel') {
        const opts = optsOf(f, ctx);
        const sig = JSON.stringify([d, opts]);
        if (input._sig !== sig) {
          input._sig = sig; input.innerHTML = '';
          input.append(h('option', { value: '' }, 'Рекомендуемое: ' + optLabel(f, ctx, d)));
          for (const [v, l] of opts) input.append(h('option', { value: v }, l));
        }
        const cur = obj.v[f.k];
        input.value = isSet(cur) && opts.some(o => String(o[0]) === String(cur)) ? String(cur) : '';
        if (isSet(cur) && input.value === '') { input.append(h('option', { value: String(cur) }, String(cur) + ' (нет в списке)')); input.value = String(cur); input._sig = null; }
        input.classList.toggle('dflt', !isExplicit);
      } else {
        input.placeholder = f.t === 'pass' && d ? '•'.repeat(String(d).length) + '  (рекомендуемое)' : String(d);
        if (document.activeElement !== input) item.sync();
      }
      def.textContent = '';
      const eff = String(effective(scope, f, ctx));
      let e = null, w = null;
      try { e = f.val && f.val(eff, ctx); w = f.warn && f.warn(eff, ctx); } catch (er) { e = er.message; }
      msg.className = 'msg ' + (e ? 'e' : w ? 'w' : '');
      msg.textContent = e || w || '';
      wrap.classList.toggle('e', !!e);
    },
  };
  item.sync();
  return item;
}

function renderForm(list, obj, scope) {
  const box = h('div');
  let grid = null;
  for (const f of list) {
    if (f.g !== undefined) { const t = gTitle(f); if (t) { box.append(h('h3', { class: 'grp' }, t)); grid = h('div', { class: 'grid' }); box.append(grid); } continue; }
    if (!fieldOn(f)) continue;
    if (!grid) { grid = h('div', { class: 'grid' }); box.append(grid); }
    const it = buildField(f, obj, scope);
    grid.append(it.el); items.push(it);
  }
  return box;
}

function changed() {
  save();
  for (const it of items) it.refresh();
  for (const r of refreshers) r();
  renderNav();
}

/* ============================================================ навигация */
function renderNav() {
  issues = validateAll(ws);
  const nav = $('#nav'); const scroll = nav.scrollTop; nav.innerHTML = '';
  const cnt = (pred) => issues.filter(pred);
  const badgeFor = list => { const e = list.filter(i => i.level === 'error').length, w = list.length - e; return e ? h('span', { class: 'badge err' }, e) : w ? h('span', { class: 'badge warn' }, w) : null; };
  const item = (page, ico, title, sub, badge, extra = {}) => h('div', {
    class: 'nav-item' + (view.page === page && (!extra.pid || view.pid === extra.pid) ? ' active' : ''),
    onclick: () => go(page, extra),
  }, h('span', { class: 'ico' }, ico), h('span', { class: 'grow' }, h('span', { class: 't' }, title), sub ? h('span', { class: 's' }, sub) : null), badge);

  nav.append(h('div', { class: 'nav-sec' }, 'Инфраструктура'));
  nav.append(item('host', '⌂', IN_APP ? 'Сеть и общая папка' : 'Хост и изолированная сеть', IN_APP ? `${getH(ws, 'subnet')}.0/24 · ${bool(getH(ws, 'shareOn')) ? 'папка ' + getH(ws, 'shareLetter') + ':' : 'без папки'}` : `${getH(ws, 'bridge')} · ${getH(ws, 'subnet')}.0/24`, badgeFor(cnt(i => i.scope === 'host'))));
  nav.append(item('vpn', '⇄', 'VPN-шлюз и серверы', ws.vpn.outbounds.length ? ws.vpn.outbounds.map(o => obTag(ws, o)).join(', ') : 'нет серверов', badgeFor(cnt(i => i.scope === 'vpn' || i.scope === 'ob'))));
  nav.append(item('tpl', '▣', 'Золотой образ Windows', IN_APP ? getT(ws, 'edition') : `VM ${getT(ws, 'vmid')} · ${getT(ws, 'edition')}`, badgeFor(cnt(i => i.scope === 'tpl'))));

  const sec = h('div', { class: 'nav-sec' }, `Профили (${ws.profiles.length})`, h('button', { class: 'small primary', type: 'button', onclick: newProfileDialog }, '+ Новый'));
  nav.append(sec);
  if (ws.profiles.length > 5) nav.append(h('input', { class: 'nav-filter', placeholder: 'Поиск по имени, IP, пресету…', value: view.filter, oninput: e => { view.filter = e.target.value; renderNav(); setTimeout(() => { const i = $('.nav-filter'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }); } }));
  const q = view.filter.trim().toLowerCase();
  let shown = 0;
  for (const p of ws.profiles) {
    const name = getP(ws, p, 'name'), sub = `${IN_APP ? '' : getP(ws, p, 'vmid') + ' · '}${getP(ws, p, 'ip')} · ${getP(ws, p, 'outbound') || 'нет VPN'}`;
    const label = presetOf(getP(ws, p, 'preset')).label;
    if (q && !(name + ' ' + sub + ' ' + label + ' ' + getP(ws, p, 'hostname')).toLowerCase().includes(q)) continue;
    shown++;
    nav.append(item('profile', '▭', name, sub, badgeFor(cnt(i => i.scope === 'profile' && i.id === p.id)), { pid: p.id }));
  }
  if (!ws.profiles.length) nav.append(h('div', { class: 'nav-empty' }, 'Профилей пока нет'));
  else if (!shown) nav.append(h('div', { class: 'nav-empty' }, 'Ничего не найдено'));

  nav.append(h('div', { class: 'nav-sec' }, 'Результат'));
  const errs = issues.filter(i => i.level === 'error').length;
  nav.append(item('check', '✓', 'Проверка', errs ? `${errs} ошиб.` : issues.length ? `${issues.length} предупр.` : 'всё в порядке', errs ? h('span', { class: 'badge err' }, errs) : issues.length ? h('span', { class: 'badge warn' }, issues.length) : h('span', { class: 'badge ok' }, 'OK')));
  if (!IN_APP) nav.append(item('export', '⬇', 'Установщик и файлы', 'vmforge-install.sh'));
  nav.scrollTop = scroll;
}

function go(page, extra = {}) {
  view.page = page;
  if (extra.pid) view.pid = extra.pid;
  if (extra.tab) view.tab = extra.tab;
  renderPage(); renderNav();
  $('#main').scrollTop = 0;
}

/* ============================================================ страницы */
function renderPage() {
  items = []; refreshers = [];
  const main = $('#main'); main.innerHTML = '';
  const page = h('div', { class: 'page' });
  main.append(page);
  ({ host: pageHost, vpn: pageVpn, tpl: pageTpl, profile: pageProfile, check: pageCheck, export: pageExport }[view.page] || pageHost)(page);
  for (const it of items) it.refresh();
  for (const r of refreshers) r();
}

const legend = () => h('div', { class: 'legend' },
  h('span', null, h('i', { style: 'background:var(--ph)' }), 'серый текст — рекомендуемое значение, используется если поле пустое'),
  h('span', null, h('i', { style: 'background:var(--acc)' }), 'полоса слева — значение задано вами'),
  h('span', null, '↺ — вернуть рекомендуемое, 🎲 — новое случайное'));

function pageHead(title, lead, ...acts) {
  return h('div', { class: 'ph' }, h('div', null, h('h1', null, title), lead ? h('p', { class: 'lead' }, lead) : null), acts.length ? h('div', { class: 'acts' }, acts) : null);
}

/* ---------- хост ---------- */
function diagramSvg() {
  const H = k => getH(ws, k);
  const n = ws.profiles.length, obs = ws.vpn.outbounds.map(o => obTag(ws, o));
  const vms = ws.profiles.slice(0, 4).map((p, i) => `<g transform="translate(20,${28 + i * 46})"><rect width="190" height="36" rx="6" fill="#19212a" stroke="#314052"/><text x="12" y="15" fill="#e4ebf2" font-size="12">${xmlE(String(getP(ws, p, 'name')).slice(0, 26))}</text><text x="12" y="29" fill="#93a1b0" font-size="11">${xmlE(getP(ws, p, 'ip'))} → ${xmlE(getP(ws, p, 'outbound') || '—')}</text></g>`).join('');
  const more = n > 4 ? `<text x="115" y="${28 + 4 * 46 + 12}" fill="#66778a" font-size="11" text-anchor="middle">… и ещё ${n - 4}</text>` : '';
  const h0 = Math.max(4, Math.min(n, 4)) * 46 + 50;
  const cy = h0 / 2;
  const servers = (obs.length ? obs : ['нет серверов']).slice(0, 4).map((t, i, a) => { const y = cy - (a.length - 1) * 22 + i * 44; return `<g><rect x="760" y="${y - 16}" width="150" height="32" rx="6" fill="#19212a" stroke="${obs.length ? '#3dbfae' : '#f07470'}"/><text x="835" y="${y + 4}" fill="#e4ebf2" font-size="12" text-anchor="middle">VLESS · ${xmlE(t).slice(0, 14)}</text><line x1="700" y1="${cy}" x2="760" y2="${y}" stroke="#3dbfae" stroke-width="1.5"/></g>`; }).join('');
  return svgEl(`<svg class="diagram" viewBox="0 0 930 ${h0}" xmlns="http://www.w3.org/2000/svg">
    <rect x="232" y="14" width="140" height="${h0 - 28}" rx="8" fill="rgba(61,191,174,.06)" stroke="#2b8f84" stroke-dasharray="4 4"/>
    <text x="302" y="34" fill="#3dbfae" font-size="13" text-anchor="middle" font-weight="600">${xmlE(H('bridge'))}</text>
    <text x="302" y="52" fill="#93a1b0" font-size="11" text-anchor="middle">${xmlE(H('subnet'))}.0/24</text>
    <text x="302" y="${h0 - 40}" fill="#66778a" font-size="10.5" text-anchor="middle">без портов</text>
    <text x="302" y="${h0 - 26}" fill="#66778a" font-size="10.5" text-anchor="middle">без IP хоста</text>
    ${ws.profiles.slice(0, 4).map((p, i) => `<line x1="210" y1="${46 + i * 46}" x2="232" y2="${46 + i * 46}" stroke="#314052" stroke-width="2"/>`).join('')}
    ${vms}${more}
    <line x1="372" y1="${cy}" x2="420" y2="${cy}" stroke="#314052" stroke-width="2"/>
    <rect x="420" y="${cy - 48}" width="190" height="96" rx="8" fill="#19212a" stroke="#3dbfae"/>
    <text x="515" y="${cy - 26}" fill="#e4ebf2" font-size="13" text-anchor="middle" font-weight="600">Шлюз LXC ${xmlE(String(H('gwId')))}</text>
    <text x="515" y="${cy - 8}" fill="#93a1b0" font-size="11" text-anchor="middle">xray TPROXY · DHCP</text>
    <text x="515" y="${cy + 9}" fill="#93a1b0" font-size="11" text-anchor="middle">nftables: forward = drop</text>
    <text x="515" y="${cy + 26}" fill="#93a1b0" font-size="11" text-anchor="middle">наружу — только к VLESS</text>
    <text x="515" y="${cy + 41}" fill="#66778a" font-size="10.5" text-anchor="middle">${xmlE(H('gwIp'))}</text>
    <line x1="610" y1="${cy}" x2="700" y2="${cy}" stroke="#3dbfae" stroke-width="1.5"/>
    <text x="655" y="${cy - 8}" fill="#66778a" font-size="10.5" text-anchor="middle">${xmlE(H('uplink'))}</text>
    ${servers}
  </svg>`);
}

function pageHost(page) {
  if (IN_APP) page.append(pageHead('Сеть и общая папка', 'Машины подключены к отдельной виртуальной сети без выхода наружу. Единственный путь из неё — маленькая Linux-ВМ «шлюз», которая пропускает трафик только в туннель VLESS. Если xray упадёт, у машин просто пропадёт интернет: прямого маршрута нет. Шлюз запускается сам вместе с первой ВМ.'));
  else page.append(pageHead('Хост и изолированная сеть', 'Тестовые машины подключаются к отдельному мосту без физических портов. Единственный выход из него — контейнер-шлюз, который пропускает трафик только в туннель VLESS. Если xray упадёт, у машин просто пропадёт интернет: прямого маршрута нет.'));
  const dia = h('div', { class: 'card' });
  page.append(dia);
  refreshers.push(() => { dia.innerHTML = ''; dia.append(diagramSvg()); });
  page.append(legend());
  page.append(h('div', { class: 'card' }, renderForm(HOST_FIELDS, ws.host, 'host')));
}

/* ---------- VPN ---------- */
function addOutbounds(text) {
  const lines = text.split(/\s+/).map(s => s.trim()).filter(Boolean);
  let added = 0; const errs = [];
  for (const l of lines) {
    try {
      const v = parseVless(l);
      if (v.tag && ws.vpn.outbounds.some(o => obTag(ws, o) === v.tag)) v.tag = v.tag + '-' + (ws.vpn.outbounds.length + 1);
      ws.vpn.outbounds.push({ id: R.uuid(), v }); added++;
    } catch (e) { errs.push(l.slice(0, 40) + '…: ' + e.message); }
  }
  if (added) { toast(`Добавлено серверов: ${added}`); changed(); }
  if (errs.length) toast(errs.join('\n'), true);
  return added;
}

function pageVpn(page) {
  page.append(pageHead('VPN-шлюз и серверы', 'Каждый сервер — отдельный выход (outbound) xray. Профиль выбирает выход на вкладке «Сеть»; шлюз сопоставляет машину и выход по её IP-адресу.'));
  page.append(legend());
  const paste = h('textarea', { class: 'paste', placeholder: 'Вставьте одну или несколько ссылок vless://…  (каждую с новой строки)', spellcheck: 'false' });
  page.append(h('div', { class: 'card' }, h('h3', null, 'Добавить сервер'), paste,
    h('div', { class: 'row' },
      h('button', { class: 'primary', type: 'button', onclick: () => { if (addOutbounds(paste.value)) { paste.value = ''; renderPage(); } } }, 'Добавить из ссылок'),
      h('button', { type: 'button', onclick: () => { const o = { id: R.uuid(), v: {} }; ws.vpn.outbounds.push(o); view.openOb = o.id; changed(); renderPage(); } }, 'Добавить вручную'),
      h('span', { class: 'faint' }, 'Поддерживаются reality / tls, транспорты tcp, xhttp, ws, grpc, httpupgrade.'))));

  if (!ws.vpn.outbounds.length) page.append(h('div', { class: 'banner err' }, 'Нет ни одного VLESS-сервера. Без него шлюз не будет выпускать трафик: машины останутся без интернета, а прямой выход всё равно заблокирован.'));
  for (const o of ws.vpn.outbounds) {
    const open = view.openOb === o.id;
    const title = h('span', { class: 'name' }), addr = h('span', { class: 'addr' }), chips = h('span', { class: 'chips' });
    const head = h('div', { class: 'ob-h', onclick: () => { view.openOb = open ? null : o.id; renderPage(); } }, h('span', null, open ? '▾' : '▸'), title, addr, chips);
    const box = h('div', { class: 'ob' }, head);
    refreshers.push(() => {
      title.textContent = obTag(ws, o);
      addr.textContent = `${obGet(ws, o, 'address') || '?'}:${obGet(ws, o, 'port')}`;
      chips.innerHTML = '';
      const used = ws.profiles.filter(p => getP(ws, p, 'outbound') === obTag(ws, o)).length;
      chips.append(h('span', { class: 'chip' }, LOCALES[obGet(ws, o, 'locale')]?.label || ''), h('span', { class: 'chip' }, obGet(ws, o, 'security') + ' · ' + obGet(ws, o, 'network')), h('span', { class: 'chip' }, `профилей: ${used}`));
      const errs = issues.filter(i => i.scope === 'ob' && i.id === o.id && i.level === 'error').length;
      if (errs) chips.append(h('span', { class: 'badge err' }, errs));
    });
    if (open) {
      const body = h('div', { class: 'ob-b' }, renderForm(OB_FIELDS, o, 'ob'),
        h('div', { class: 'row' },
          h('button', { type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(toVless(ws, o)); toast('Ссылка скопирована'); } catch (e) { toast('Не удалось скопировать', true); } } }, 'Скопировать vless-ссылку'),
          h('button', { type: 'button', class: 'danger', onclick: () => {
            const tag = obTag(ws, o);
            ws.vpn.outbounds = ws.vpn.outbounds.filter(x => x !== o);
            for (const p of ws.profiles) if (p.v.outbound === tag) delete p.v.outbound;
            if (ws.vpn.v.defaultOb === tag) delete ws.vpn.v.defaultOb;
            changed(); renderPage(); toast('Сервер удалён');
          } }, 'Удалить сервер')));
      box.append(body);
    }
    page.append(box);
  }
  page.append(h('div', { class: 'card' }, h('h3', null, 'Политика шлюза'), renderForm(VPN_FIELDS, ws.vpn, 'vpn')));
}

/* ---------- шаблон ---------- */
function pageTpl(page) {
  page.append(pageHead('Золотой образ Windows', 'Windows ставится один раз — полностью автоматически, без участия человека. Затем образ превращается в шаблон, и каждый профиль создаётся из него связанным клоном за несколько секунд.'));
  if (IN_APP) page.append(h('div', { class: 'card' }, h('h3', null, 'Как это работает'), h('ol', { class: 'steps' },
    h('li', null, 'Укажите ISO Windows 10/11 ниже (или кнопкой «Выбрать ISO…» в главном окне, раздел «Шаблоны»).'),
    h('li', null, 'В главном окне нажмите «Создать образ». Программа создаёт ВМ и подключает флешку VMFTOOLS с Autounattend.xml: разметка диска, редакция, пользователь, пропуск OOBE и проверок TPM/Secure Boot — всё автоматически. Окно установки можно смотреть, но трогать не нужно.'),
    h('li', null, 'При первом входе выполняется template-prep.ps1: драйверы, агенты, политики. Затем sysprep обобщает систему и ВМ выключается — образ готов.'),
    h('li', null, 'Каждая ВМ из пресета — связанный клон образа (создаётся за секунды) со своим Unattend.xml: имя ПК, пользователь, регион, MachineGuid и SMBIOS.'))));
  else page.append(h('div', { class: 'card' }, h('h3', null, 'Как это работает'), h('ol', { class: 'steps' },
    h('li', null, 'Загрузите ISO Windows 10/11 в хранилище Proxmox (ISO Images → Upload) и укажите его имя ниже. virtio-win установщик скачает сам.'),
    h('li', null, 'Установщик создаёт ВМ и подключает диск VMFTOOLS с Autounattend.xml: разметка диска, редакция, пользователь, пропуск OOBE — всё автоматически.'),
    h('li', null, 'При первом входе выполняется template-prep.ps1: драйверы, WinFsp, политики. Затем sysprep обобщает систему и выключает ВМ.'),
    h('li', null, 'ВМ превращается в шаблон. Для каждого профиля создаётся клон с собственным Unattend.xml: имя ПК, пользователь, регион, MachineGuid, новый TPM.'))));
  page.append(legend());
  page.append(h('div', { class: 'card' }, renderForm(TPL_FIELDS, ws.tpl, 'tpl')));
}

/* ---------- профиль ---------- */
function profileSummary(p) {
  const g = k => getP(ws, p, k);
  const cpu = g('cpuModel') || 'как у хоста';
  const cells = [
    ['Процессор', `${cpu}`], ['Ядра / потоки', `${g('cores')} / ${g('cores') * g('threads')}`], ['Память', `${Math.round(g('memory') / 1024)} ГБ · ${g('ramMfr')}`],
    ['Система', [g('sysMfr'), g('sysProduct')].filter(Boolean).join(' ') || 'QEMU'], ['Плата', [g('boardMfr'), g('boardProduct')].filter(Boolean).join(' ') || 'QEMU'], ['BIOS', [g('biosVendor'), g('biosVersion')].filter(Boolean).join(' ') || 'EDK II'],
    ['Диск', `${g('diskModel')} · ${g('diskBus').toUpperCase()}`], ['Видео', g('gpuName') || (g('vga') === 'std' ? 'Microsoft Basic Display' : g('vga'))], ['Сеть', `${g('nicModel')} · ${g('mac')}`],
    ['Компьютер', `${g('hostname')} · ${g('user')}`], ['Регион', `${LOCALES[g('locale')]?.label || g('locale')} · ${g('tz')}`], ['VPN-выход', `${g('outbound') || '—'} · ${g('ip')}`],
  ];
  return cells.map(([b, s]) => h('div', null, h('b', null, b), h('span', { title: s }, s)));
}

function pageProfile(page) {
  const p = profById(view.pid);
  if (!p) { view.page = 'host'; return pageHost(page); }
  const tabOk = PROFILE_TABS.some(t => t[0] === view.tab); if (!tabOk) view.tab = 'main';
  const title = h('h1'), lead = h('p', { class: 'lead' });
  page.append(h('div', { class: 'ph' }, h('div', null, title, lead), h('div', { class: 'acts' },
    h('button', { type: 'button', onclick: () => { const q = duplicateProfile(ws, p); ws.profiles.push(q); changed(); go('profile', { pid: q.id }); toast('Создана копия с новыми идентификаторами'); } }, 'Дублировать'),
    h('button', { type: 'button', title: 'Новые серийные номера, MAC, UUID, MachineGuid, имя ПК', onclick: () => { const keep = { vmid: p.seed.vmid, ipHost: p.seed.ipHost }; p.seed = Object.assign(makeSeed(getP(ws, p, 'preset')), keep); for (const k of UNIQUE_KEYS) if (!['name', 'vmid', 'ip'].includes(k)) delete p.v[k]; changed(); renderPage(); toast('Идентификаторы перегенерированы'); } }, '🎲 Новые идентификаторы'),
    h('button', { type: 'button', onclick: () => download(`vmforge-profile-${alnum(getP(ws, p, 'name'))}.json`, JSON.stringify(exportProfiles([p]), null, 2), 'application/json') }, 'Экспорт профиля'),
    h('button', { type: 'button', class: 'danger', onclick: () => modal('Удалить профиль?', h('p', null, `Профиль «${getP(ws, p, 'name')}» будет удалён из проекта. Уже созданная ВМ не пострадает.`), [{ label: 'Отмена' }, { label: 'Удалить', cls: 'danger', fn: () => { ws.profiles = ws.profiles.filter(x => x !== p); view.page = ws.profiles[0] ? 'profile' : 'host'; view.pid = ws.profiles[0]?.id; changed(); renderPage(); } }]) }, 'Удалить'))));
  const sum = h('div', { class: 'summary' });
  page.append(sum);
  const tabs = h('div', { class: 'tabs' });
  page.append(tabs);
  refreshers.push(() => {
    title.textContent = getP(ws, p, 'name');
    lead.textContent = `VMID ${getP(ws, p, 'vmid')} · ${presetOf(getP(ws, p, 'preset')).label}`;
    sum.innerHTML = ''; sum.append(...profileSummary(p));
    tabs.innerHTML = '';
    for (const [k, l] of PROFILE_TABS) {
      const keys = PROFILE_FIELDS[k].filter(f => f.k).map(f => f.k);
      const iss = issues.filter(i => i.scope === 'profile' && i.id === p.id && keys.includes(i.key));
      const e = iss.filter(i => i.level === 'error').length;
      tabs.append(h('div', { class: 'tab' + (view.tab === k ? ' active' : ''), onclick: () => { view.tab = k; renderPage(); } }, l, iss.length ? h('span', { class: 'badge ' + (e ? 'err' : 'warn') }, iss.length) : null));
    }
  });
  page.append(legend());
  const card = h('div', { class: 'card' }, renderForm(PROFILE_FIELDS[view.tab], p, 'profile'),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'ghost small', onclick: () => { for (const f of PROFILE_FIELDS[view.tab]) if (f.k && f.k !== 'name' && f.k !== 'preset') delete p.v[f.k]; changed(); renderPage(); toast('Вкладка сброшена к рекомендуемым'); } }, '↺ Сбросить вкладку к рекомендуемым')));
  page.append(card);
}

/* ---------- проверка ---------- */
function issueTarget(i) {
  if (i.scope === 'host') return ['host'];
  if (i.scope === 'vpn' || i.scope === 'ob') { if (i.id) view.openOb = i.id; return ['vpn']; }
  if (i.scope === 'tpl') return ['tpl'];
  const tab = PROFILE_TABS.find(([k]) => PROFILE_FIELDS[k].some(f => f.k === i.key));
  return ['profile', { pid: i.id, tab: tab ? tab[0] : 'main' }];
}
function pageCheck(page) {
  page.append(pageHead('Проверка', 'Ошибки нужно исправить до запуска установщика. Предупреждения — на ваше усмотрение.'));
  const box = h('div', { class: 'card' });
  page.append(box);
  refreshers.push(() => {
    box.innerHTML = '';
    if (!issues.length) { box.append(h('div', { class: 'banner ok' }, IN_APP ? 'Всё в порядке — можно создавать машины в главном окне.' : 'Всё в порядке — можно скачивать установщик.'), IN_APP ? null : h('button', { class: 'primary', type: 'button', onclick: () => go('export') }, 'К установщику →')); return; }
    const sorted = [...issues].sort((a, b) => (a.level === 'error' ? 0 : 1) - (b.level === 'error' ? 0 : 1));
    for (const i of sorted) box.append(h('div', { class: 'issue', onclick: () => go(...issueTarget(i)) },
      h('span', { class: 'lvl ' + i.level }, i.level === 'error' ? 'ошибка' : 'внимание'), h('span', { class: 'where' }, i.where + (i.label ? ' · ' + i.label : '')), h('span', null, i.msg)));
  });
}

/* ---------- экспорт ---------- */
function pageExport(page) {
  const errs = issues.filter(i => i.level === 'error');
  const files = genAll(ws);
  if (view.file >= files.length) view.file = 0;
  page.append(pageHead('Установщик и файлы', 'Один файл vmforge-install.sh содержит всё: конфигурацию шлюза, автоустановку Windows и все профили. Остальные файлы ниже — для просмотра и ручной правки.',
    h('button', { class: 'primary', type: 'button', onclick: () => download('vmforge-install.sh', files[0].text) }, '⬇ vmforge-install.sh'),
    h('button', { type: 'button', onclick: () => download(`vmforge-${stamp()}.zip`, makeZip(files.map(f => ({ name: 'vmforge/' + f.path, text: f.text })))) }, '⬇ Все файлы (.zip)')));
  if (errs.length) page.append(h('div', { class: 'banner err' }, `Есть ошибки: ${errs.length}. Установщик сгенерирован, но, скорее всего, не сработает. `, h('a', { onclick: () => go('check') }, 'Открыть проверку')));
  page.append(h('div', { class: 'card' }, h('h3', null, 'Запуск на Proxmox'), h('ol', { class: 'steps' },
    h('li', null, 'Скопируйте файл на хост (из PowerShell основного ПК):', cmdLine('scp .\\vmforge-install.sh root@IP-PROXMOX:/root/')),
    h('li', null, 'Подключитесь и запустите меню:', cmdLine('ssh root@IP-PROXMOX'), cmdLine('bash /root/vmforge-install.sh')),
    h('li', null, 'Выберите пункт 1 «Всё по порядку». Первый раз займёт 30–60 минут (установка Windows), дальше профили создаются за минуты.'),
    h('li', null, 'Проверка утечек в любой момент: ', h('code', null, 'bash vmforge-install.sh status'), '. После правок здесь просто скачайте новый файл и запустите пункт 6 (профили) или 4 (шлюз).'))));

  const view_ = h('pre', { class: 'code' }), path = h('span', { class: 'p' });
  const list = h('div', { class: 'flist' });
  const show = i => {
    view.file = i; const f = files[i];
    path.textContent = f.path; view_.textContent = f.text;
    list.querySelectorAll('.fitem').forEach((el, j) => el.classList.toggle('active', j === i));
  };
  files.forEach((f, i) => list.append(h('div', { class: 'fitem' + (f.error ? ' err' : ''), title: f.path, onclick: () => show(i) }, f.path)));
  const bar = h('div', { class: 'fbar' }, path,
    h('button', { class: 'small', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(files[view.file].text); toast('Скопировано'); } catch (e) { toast('Не удалось скопировать', true); } } }, 'Копировать'),
    h('button', { class: 'small', type: 'button', onclick: () => download(files[view.file].path.split('/').pop(), files[view.file].text) }, 'Скачать'));
  page.append(h('div', { class: 'files' }, list, h('div', { class: 'fview' }, bar, view_)));
  show(view.file);
  page.append(h('p', { class: 'faint', style: 'margin-top:12px' }, '⚠ Файлы содержат UUID VPN-серверов и пароли профилей. Храните их как секреты.'));
}
function cmdLine(text) {
  return h('div', { class: 'cmd' }, h('code', null, text), h('button', { class: 'small', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(text); toast('Скопировано'); } catch (e) { toast('Не удалось скопировать', true); } } }, 'Копировать'));
}

/* ============================================================ модальные окна */
function modal(title, body, buttons) {
  const close = () => ov.remove();
  const box = h('div', { class: 'modal' }, h('h3', null, title), h('div', { class: 'mb' }, body),
    h('div', { class: 'mbtns' }, buttons.map(b => h('button', { type: 'button', class: b.cls || '', onclick: () => { if (b.fn && b.fn() === false) return; close(); } }, b.label))));
  const ov = h('div', { class: 'overlay', onclick: e => { if (e.target === ov) close(); } }, box);
  $('#modal-root').append(ov);
  const first = box.querySelector('select, input'); if (first) first.focus();
  return close;
}

function newProfileDialog() {
  const presetSel = h('select', null, h('option', { value: '*' }, '🎲 Случайный для каждого'), Object.entries(HW_PRESETS).map(([k, x]) => h('option', { value: k }, x.label)));
  const count = h('input', { type: 'number', value: 1, min: 1, max: 100 });
  const tags = ws.vpn.outbounds.map(o => obTag(ws, o));
  const obSel = h('select', null, h('option', { value: '' }, 'Выход по умолчанию'), tags.length > 1 ? h('option', { value: '*' }, 'По очереди по всем серверам') : null, tags.map(t => h('option', { value: t }, t)));
  modal('Новые профили', [
    h('label', null, 'Пресет железа', presetSel),
    h('label', null, 'Сколько создать', count),
    h('label', null, 'VPN-выход', obSel),
    h('p', { class: 'faint', style: 'margin:0' }, 'Серийные номера, MAC, UUID, имена ПК и пользователей генерируются уникальными для каждого профиля. Всё можно поправить потом.'),
  ], [{ label: 'Отмена' }, { label: 'Создать', cls: 'primary', fn: () => {
    const n = Math.max(1, Math.min(100, +count.value || 1));
    const keys = Object.keys(HW_PRESETS).filter(k => k !== 'generic-kvm');
    let last;
    for (let i = 0; i < n; i++) {
      const p = newProfile(ws, presetSel.value === '*' ? R.pick(keys) : presetSel.value);
      if (presetSel.value === '*') p.v.preset = p.seed.preset;
      if (obSel.value === '*') p.v.outbound = tags[(ws.profiles.length) % tags.length];
      else if (obSel.value) p.v.outbound = obSel.value;
      ws.profiles.push(p); last = p;
    }
    changed(); go('profile', { pid: last.id, tab: 'main' }); toast(`Создано профилей: ${n}`);
  } }]);
}

/* ============================================================ импорт / экспорт */
function exportDialog() {
  const sec = h('input', { type: 'checkbox', checked: true });
  const pw = h('input', { type: 'checkbox', checked: true });
  modal('Экспорт проекта', [
    h('p', { class: 'muted', style: 'margin:0' }, 'Весь проект в одном JSON: хост, VPN, образ и все профили. Его можно импортировать на другом компьютере или хранить как резервную копию.'),
    h('label', { class: 'opt' }, sec, h('span', null, 'Включить ключи VPN (UUID и свой JSON outbound)')),
    h('label', { class: 'opt' }, pw, h('span', null, 'Включить пароли пользователей Windows')),
  ], [
    { label: 'Только профили', fn: () => download(`vmforge-profiles-${stamp()}.json`, JSON.stringify(exportProfiles(ws.profiles.map(p => { const q = clone(p); if (!pw.checked) delete q.v.password; return q; })), null, 2), 'application/json') },
    { label: 'Отмена' },
    { label: 'Скачать проект', cls: 'primary', fn: () => {
      const j = clone(ws);
      if (!sec.checked) for (const o of j.vpn.outbounds) { delete o.v.uuid; delete o.v.custom; }
      if (!pw.checked) { for (const p of j.profiles) delete p.v.password; delete j.tpl.v.installPass; }
      download(`vmforge-project-${stamp()}.json`, JSON.stringify(j, null, 2), 'application/json');
    } },
  ]);
}

function importProfiles(list) { return importProfilesInto(ws, list); }

function handleImport(files) {
  for (const file of files) {
    const rd = new FileReader();
    rd.onload = () => {
      let j;
      try { j = JSON.parse(rd.result); } catch (e) { return toast(`${file.name}: это не JSON`, true); }
      if (j.kind === 'vmforge-workspace') {
        modal('Импорт проекта', h('p', { class: 'muted', style: 'margin:0' }, `Файл «${file.name}»: профилей ${j.profiles?.length || 0}, VPN-серверов ${j.vpn?.outbounds?.length || 0}. Заменить текущий проект или добавить из него профили и серверы?`), [
          { label: 'Отмена' },
          { label: 'Добавить', fn: () => {
            const have = new Set(ws.vpn.outbounds.map(o => obTag(ws, o)));
            for (const o of migrate(clone(j)).vpn.outbounds) { o.id = R.uuid(); if (!have.has(obTag(ws, o))) ws.vpn.outbounds.push(o); }
            const n = importProfiles(j.profiles || []); changed(); renderPage(); toast(`Добавлено профилей: ${n}`);
          } },
          { label: 'Заменить', cls: 'primary', fn: () => { ws = migrate(j); view.page = 'host'; changed(); renderPage(); toast('Проект загружен'); } },
        ]);
      } else if (j.kind === 'vmforge-profiles' || j.kind === 'vmforge-profile' || Array.isArray(j)) {
        const list = Array.isArray(j) ? j : j.profiles || (j.profile ? [j.profile] : []);
        const n = importProfiles(list); changed(); renderPage(); toast(`Импортировано профилей: ${n}`);
      } else toast(`${file.name}: неизвестный формат`, true);
    };
    rd.readAsText(file);
  }
}

/* ============================================================ запуск */
$('#btn-export').onclick = exportDialog;
$('#btn-import').onclick = () => $('#file-input').click();
$('#file-input').onchange = e => { handleImport([...e.target.files]); e.target.value = ''; };
$('#btn-new').onclick = () => modal('Новый проект', h('p', { class: 'muted', style: 'margin:0' }, 'Текущий проект будет заменён пустым. Сначала сохраните его через «Экспорт проекта», если он нужен.'), [
  { label: 'Отмена' },
  { label: 'Создать пустой', cls: 'danger', fn: () => { ws = newWorkspace(); ws.profiles.push(newProfile(ws)); view.page = 'host'; changed(); renderPage(); } },
]);
document.addEventListener('keydown', e => { if (e.key === 'Escape') { const o = $('.overlay:last-child'); if (o) o.remove(); } });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer.files.length) handleImport([...e.dataTransfer.files]); });
window.addEventListener('beforeunload', () => { clearTimeout(saveTimer); try { localStorage.setItem(LS_KEY, JSON.stringify(ws)); } catch (e) { /* пусто */ } });

// Проект изменили в другом окне (главное окно VMForge Desktop или другая вкладка) — подхватываем.
window.addEventListener('storage', e => {
  if (e.key !== LS_KEY || !e.newValue) return;
  try {
    const j = JSON.parse(e.newValue);
    if (!j || j.kind !== 'vmforge-workspace') return;
    ws = migrate(j);
    if (view.page === 'profile' && !profById(view.pid)) view.page = 'host';
    renderNav(); renderPage();
  } catch (err) { /* пусто */ }
});

// Команды из адреса: #new — диалог нового профиля, #profile=<id> — открыть профиль, #import — выбрать файл.
function hashCommand() {
  const m = location.hash.match(/^#(new|import|profile=(.+)|page=(host|vpn|tpl|check))$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname);
  if (m[3]) go(m[3]);
  else if (m[1] === 'new') newProfileDialog();
  else if (m[1] === 'import') $('#file-input').click();
  else if (profById(decodeURIComponent(m[2]))) go('profile', { pid: decodeURIComponent(m[2]), tab: 'main' });
}
window.addEventListener('hashchange', hashCommand);

renderNav();
renderPage();
hashCommand();
