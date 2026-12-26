// VMForge Desktop — экран ВМ (noVNC поверх VNC-сервера локального QEMU).
import RFB from './novnc/core/rfb.js';

const { rpc, on } = window.Bridge;
const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let info = null;
let rfb = null;
let fullscreen = false;
let clipMode = 'both';
let lastFromVm = null;
let closing = false;

/* ---------------------------------------------------------------- уведомления и оверлей */
function toast(text, err) {
  const t = document.createElement('div');
  if (err) t.className = 'err';
  t.textContent = text;
  $('#toast').append(t);
  setTimeout(() => t.remove(), err ? 7000 : 3200);
}

function overlay(text, buttons, isErr) {
  const ov = $('#overlay');
  if (!text) { ov.hidden = true; return; }
  ov.hidden = false;
  ov.classList.toggle('bad', !!isErr);
  $('#ov-text').textContent = text;
  const b = $('#ov-btns'); b.innerHTML = '';
  for (const [label, fn, cls] of buttons || []) {
    const x = document.createElement('button');
    x.type = 'button'; x.textContent = label; if (cls) x.className = cls;
    x.onclick = fn; b.append(x);
  }
}

/* ---------------------------------------------------------------- подключение */
function connect(url, password) {
  overlay('Подключение к экрану ВМ…');
  const screen = $('#screen');
  screen.innerHTML = '';
  rfb = new RFB(screen, url, { credentials: { password }, wsProtocols: ['binary'], shared: true });
  rfb.background = '#000';
  rfb.focusOnClick = true;
  rfb.showDotCursor = info.video === 'std';
  rfb.qualityLevel = 6;
  rfb.compressionLevel = 2;
  applyScale();

  rfb.addEventListener('connect', () => {
    overlay(null);
    rfb.focus();
    $('#st').className = 'dot running';
    if (clipMode !== 'off' && !info.vncClipboard)
      toast('У этой машины выключен общий буфер обмена (профиль, вкладка «Видео»). Текст можно напечатать через меню «Клавиши».');
    if (info.accel === 'tcg') toast('Машина работает без аппаратного ускорения (WHPX недоступен) — будет очень медленно.', true);
    syncHostClipboard();
  });
  rfb.addEventListener('disconnect', e => {
    $('#st').className = 'dot';
    if (closing) return;
    rfb = null;
    if (info.reboot) { overlay('Машина перезагружается…'); return; }
    overlay(e.detail.clean ? 'Машина выключена или экран закрыт.' : 'Связь с экраном машины потеряна.', [
      ['Переподключиться', reconnect, 'primary'],
      ['К списку ВМ', back],
    ], true);
  });
  rfb.addEventListener('credentialsrequired', () => rfb.sendCredentials({ password }));
  rfb.addEventListener('securityfailure', e => overlay('QEMU отклонил подключение: ' + (e.detail.reason || 'ошибка безопасности'), [['Переподключиться', reconnect, 'primary'], ['К списку ВМ', back]], true));
  rfb.addEventListener('desktopname', e => { if (e.detail.name) document.title = e.detail.name; });
  rfb.addEventListener('clipboard', e => {
    if (clipMode !== 'fromVm' && clipMode !== 'both') return;
    lastFromVm = e.detail.text;
    rpc('setClipboard', { text: e.detail.text }).catch(() => {});
  });
}

async function reconnect() {
  overlay('Переподключение…');
  try {
    let st = null;
    try { st = await rpc('consoleInfo'); } catch (e) { /* выключена */ }
    if (!st) {
      overlay('Машина выключена.', [['Включить', async () => { overlay('Запуск…'); try { await rpc('connect', { id: info.id, start: true, gateway: null }); } catch (e) { overlay('Не удалось запустить: ' + e.message, [['К списку ВМ', back]], true); } }, 'primary'], ['К списку ВМ', back]], true);
      return;
    }
    info = st;
    connect(info.wsUrl, info.password);
  } catch (e) { overlay('Не удалось переподключиться: ' + e.message, [['Повторить', reconnect, 'primary'], ['К списку ВМ', back]], true); }
}

function back(log) {
  closing = true;
  try { if (rfb) rfb.disconnect(); } catch (e) { /* пусто */ }
  rpc('disconnect', { log: typeof log === 'string' ? log : '' });
}

/* ---------------------------------------------------------------- масштаб и полный экран */
function applyScale() {
  if (!rfb) return;
  const s = $('#scale').value;
  // точный размер: машина рисует ровно столько точек, сколько видно на мониторе
  rfb.resizeSession = s === 'remote';
  rfb.scaleViewport = s === 'fit';
  rfb.clipViewport = false;
  $('#screen').classList.toggle('real', s === 'real');
}

// окно перенесли на монитор с другим масштабом
(function watchDpr() {
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => { applyScale(); watchDpr(); }, { once: true });
})();
// Windows могла пропустить просьбу о размере (только что вошла или проснулась): повторяем, пока не совпадёт, но не бесконечно
let sizeTries = 0;
addEventListener('resize', () => { sizeTries = 0; });
setInterval(() => { if (rfb && rfb.resizeSession && !document.hidden && sizeTries < 8) { sizeTries++; rfb.retryRemoteResize(); } }, 3000);
on('display', m => {
  sizeTries = 0;
  if (!info || m.id !== info.id) return;
  if (m.state === 'install') toast('Настраиваю экран: картинка моргнёт один раз');
  else if (m.state === 'ready') { toast('Экран настроен: размер по окну, курсор без задержки'); setTimeout(applyScale, 1500); }
  else if (m.state === 'woke') setTimeout(applyScale, 800);
  else toast('Драйвер экрана не установился, размер по окну не подстраивается. Подробности в журнале.', true);
});

function setFsUi(on) {
  fullscreen = on;
  document.body.classList.toggle('fs', on);
  $('#b-full').replaceChildren(ico(on ? 'window' : 'full'));
  $('#b-full').title = (on ? 'В окне' : 'Полный экран') + ' (Ctrl+Alt+Enter)';
  $('#b-pin').hidden = !on;
  if (!on) document.body.classList.remove('bar-open');
}

let hideTimer = null;
document.addEventListener('mousemove', e => {
  if (!fullscreen) return;
  if (e.clientY <= 3) { clearTimeout(hideTimer); document.body.classList.add('bar-open'); }
  else if (document.body.classList.contains('bar-open') && e.clientY > 70 && !$('#bar').contains(document.activeElement) && !document.querySelector('.menu')) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => document.body.classList.remove('bar-open'), 500);
  }
});
$('#grip').onclick = () => document.body.classList.add('bar-open');
$('#b-pin').onclick = () => { const p = document.body.classList.toggle('pinned'); $('#b-pin').classList.toggle('on', p); };

// Ctrl+Alt+Enter — полный экран/окно (перехватываем до noVNC, в ВМ не уходит).
window.addEventListener('keydown', e => {
  if (e.ctrlKey && e.altKey && e.code === 'Enter') {
    e.preventDefault(); e.stopImmediatePropagation();
    rpc('fullscreen', {});
  }
}, true);

/* ---------------------------------------------------------------- буфер обмена */
function syncHostClipboard() {
  if (clipMode !== 'toVm' && clipMode !== 'both') return;
  rpc('getClipboard').then(t => { if (t && t !== lastFromVm && rfb) rfb.clipboardPasteFrom(t); }).catch(() => {});
}
on('hostClipboard', m => { if (rfb && (clipMode === 'toVm' || clipMode === 'both')) rfb.clipboardPasteFrom(m.text); });

// «Напечатать»: текст из буфера ПК вводится нажатиями клавиш (раскладка US). Не нужен ни агент, ни clipboard=vnc.
const PLAIN = { '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote', ' ': 'Space' };
const SHIFTED = { '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0', '_': 'Minus', '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash', ':': 'Semicolon', '"': 'Quote', '<': 'Comma', '>': 'Period', '?': 'Slash', '~': 'Backquote' };
function keyFor(ch) {
  if (ch === '\n') return [0xff0d, 'Enter', false];
  if (ch === '\t') return [0xff09, 'Tab', false];
  if (/[a-z]/.test(ch)) return [ch.charCodeAt(0), 'Key' + ch.toUpperCase(), false];
  if (/[A-Z]/.test(ch)) return [ch.charCodeAt(0), 'Key' + ch, true];
  if (/[0-9]/.test(ch)) return [ch.charCodeAt(0), 'Digit' + ch, false];
  if (PLAIN[ch]) return [ch.charCodeAt(0), PLAIN[ch], false];
  if (SHIFTED[ch]) return [ch.charCodeAt(0), SHIFTED[ch], true];
  return null;
}
async function typeText() {
  if (!rfb) return;
  let text;
  try { text = await rpc('getClipboard'); } catch (e) { return toast(e.message, true); }
  text = (text || '').replace(/\r\n?/g, '\n');
  if (!text) return toast('Буфер обмена ПК пуст', true);
  if (text.length > 5000) return toast('Слишком длинный текст для ввода с клавиатуры (больше 5000 символов)', true);
  let skipped = 0;
  rfb.focus();
  for (const ch of text) {
    const k = keyFor(ch);
    if (!k) { skipped++; continue; }
    const [sym, code, shift] = k;
    if (shift) rfb.sendKey(0xffe1, 'ShiftLeft', true);
    rfb.sendKey(sym, code, true);
    rfb.sendKey(sym, code, false);
    if (shift) rfb.sendKey(0xffe1, 'ShiftLeft', false);
    await sleep(6);
  }
  toast(skipped ? `Напечатано; пропущено символов не латиницы: ${skipped}` : 'Текст напечатан');
}

/* ---------------------------------------------------------------- файлы */
function showUpload(text, frac) {
  $('#upload').hidden = false;
  $('#up-text').textContent = text;
  $('#up-bar').style.width = Math.round((frac || 0) * 100) + '%';
}
let upHide = null;
on('upload', m => {
  clearTimeout(upHide);
  if (m.state === 'progress') {
    const mb = n => (n / 1048576).toFixed(1);
    showUpload(m.message ? `${m.name}: ${m.message}` : `${m.name} — ${mb(m.done)} из ${mb(m.total)} МБ`, m.total ? m.done / m.total : 0);
  } else if (m.state === 'done') {
    showUpload(`${m.name} → ${m.message}`, 1);
    upHide = setTimeout(() => { $('#upload').hidden = true; }, 5000);
  } else if (m.state === 'error') {
    $('#upload').hidden = true;
    toast('Передача не удалась: ' + m.message, true);
  }
});

function dropDest() {
  if (!info) return '';
  const viaShare = info.share && info.uploadMethod !== 'agent';
  if (viaShare) return `в общую папку: ${info.shareLetter}:\\Inbox`;
  return 'в папку ' + info.guestFolder + ' (через гостевой агент)';
}
let dragDepth = 0;
document.addEventListener('dragenter', e => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++; $('#drop').hidden = false; $('#drop-dest').textContent = dropDest();
}, true);
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } }, true);
document.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }, true);
document.addEventListener('drop', e => {
  e.preventDefault(); e.stopPropagation();
  dragDepth = 0; $('#drop').hidden = true;
  const files = [...e.dataTransfer.files];
  if (!files.length) return;
  showUpload('Подготовка…', 0);
  rpc('upload', {}, files).catch(err => { $('#upload').hidden = true; toast('Передача не удалась: ' + err.message, true); });
}, true);

/* ---------------------------------------------------------------- панель */
document.querySelectorAll('[data-i]').forEach(b => b.append(ico(b.dataset.i)));

function menu(anchor, items) {
  document.querySelectorAll('.menu').forEach(m => m.remove());
  const m = document.createElement('div'); m.className = 'menu';
  for (const it of items) {
    if (it === '-') { m.append(document.createElement('hr')); continue; }
    const [label, fn] = it;
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
    b.onclick = () => { m.remove(); fn(); };
    m.append(b);
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.top = (r.bottom + 4) + 'px';
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + 'px';
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off); } }));
}

async function power(action, label, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  try { await rpc('action', { id: info.id, action }); toast(label); }
  catch (e) { toast(e.message, true); }
}

$('#b-back').onclick = back;
$('#b-full').onclick = () => rpc('fullscreen', {});
$('#b-keys').onclick = e => menu(e.currentTarget, [
  ['Ctrl+Alt+Del', () => { if (rfb) { rfb.sendCtrlAltDel(); rfb.focus(); } }],
  ['Win+R', () => rpc('sendKeys', { keys: ['meta_l-r'] })],
  ['Alt+Tab', () => rpc('sendKeys', { keys: ['alt-tab'] })],
  ['Ctrl+Shift+Esc', () => rpc('sendKeys', { keys: ['ctrl-shift-esc'] })],
  ['Напечатать текст из буфера (латиница)', typeText],
]);
$('#b-files').onclick = () => rpc('pickFiles').catch(e => { $('#upload').hidden = true; toast('Передача не удалась: ' + e.message, true); });
$('#b-power').onclick = e => menu(e.currentTarget, [
  ['Выключить', () => power('shutdown', 'Windows выключается')],
  ['Перезагрузить', () => power('restart', 'Windows перезагружается')],
  ...(info.kind === 'vm' ? [['Сохранить и выключить', () => { info.saving = true; power('hibernate', 'Сохраняю открытые программы…'); }]] : []),
  '-',
  [info.status === 'paused' ? 'Продолжить' : 'Пауза', () => power(info.status === 'paused' ? 'resume' : 'pause', 'Готово')],
  ['Сброс питания', () => power('reset', 'Машина сброшена', 'Жёсткий сброс? Несохранённые данные будут потеряны.')],
  ['Выключить принудительно', () => power('poweroff', 'Машина выключена', 'Выключить принудительно? Это как выдернуть питание.')],
]);
on('installStall', m => {
  if (!info || m.id !== info.id) return;
  $('#stall span').textContent = `Установка не двигается уже ${m.minutes} мин. Начните её заново; если не поможет, выгрузите журнал.`;
  $('#stall').hidden = false;
});
$('#s-reset').onclick = async () => { $('#stall').hidden = true; await power('reset', 'Установка начата заново'); };
$('#s-log').onclick = () => back(info.id);
$('#scale').onchange = e => { applyScale(); rpc('setPref', { key: 'scale', value: e.target.value }); if (rfb) rfb.focus(); };
$('#clip').onchange = e => { clipMode = e.target.value; rpc('setPref', { key: 'clipboardMode', value: clipMode }); syncHostClipboard(); if (rfb) rfb.focus(); };
document.addEventListener('contextmenu', e => { if (!e.target.closest('#bar')) e.preventDefault(); });

on('fullscreen', m => { setFsUi(m.on); if (rfb) rfb.focus(); });
on('vmStatus', m => {
  if (!info || m.id !== info.id) return;
  info.status = m.status;
  info.reboot = !!m.reboot || (info.reboot && m.status !== 'stopped' && m.status !== 'running');
  if (info.reboot && !rfb) overlay('Машина перезагружается…');
  if (m.status === 'stopped' && !rfb && !closing) reconnect();
  // машина снова включилась (например, после первичной настройки и снимка) — подключиться заново
  if (m.status === 'running' && !rfb && !closing) setTimeout(reconnect, 1500);
});

/* ---------------------------------------------------------------- старт */
(async () => {
  try { info = await rpc('consoleInfo'); }
  catch (e) { overlay('Нет данных подключения: ' + e.message, [['К списку ВМ', back]], true); return; }
  $('#title').textContent = info.kind === 'template' ? `${info.name} · установка образа` : info.name;
  document.title = info.name;
  clipMode = info.clipboardMode;
  $('#clip').value = clipMode;
  $('#scale').value = info.scale;
  setFsUi(!!info.fullscreen);
  connect(info.wsUrl, info.password);
})();
