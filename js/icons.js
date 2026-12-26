// VMForge — значки из системного шрифта Windows (Segoe Fluent Icons / Segoe MDL2 Assets).
'use strict';
const ICONS = {
  settings: 'E713', refresh: 'E72C', back: 'E72B', more: 'E712', play: 'E768', pause: 'E769', stop: 'E71A', power: 'E7E8', trash: 'E74D', edit: 'E70F',
  rename: 'E8AC', camera: 'E722', folder: 'E8B7', doc: 'E8A5', download: 'E896', add: 'E710', screen: 'E7F4', copy: 'E8C8', eye: 'E7B3', undo: 'E7A7',
  save: 'E74E', up: 'E70E',
  shuffle: 'E8B1', box: 'E7B8', globe: 'E774', shield: 'EA18', check: 'E73E', chip: 'E950', warn: 'E7BA', log: 'E9D9', right: 'E76C', down: 'E70D', key: 'E8D7', disc: 'E958', keyboard: 'E765', pin: 'E718', full: 'E740', window: 'E73F',
};
function ico(name) {
  const s = document.createElement('span');
  s.className = 'i'; s.setAttribute('aria-hidden', 'true');
  s.textContent = String.fromCharCode(parseInt(ICONS[name], 16));
  return s;
}

// редактор работает без моста bridge.js, поэтому свои ошибки в журнал программы отправляет сам
if (!window.Bridge && window.chrome && window.chrome.webview) {
  const report = text => window.chrome.webview.postMessage({ id: 0, cmd: 'pageError', args: { text: location.pathname + ': ' + text } });
  window.addEventListener('error', e => report(`${e.message} (${e.filename}:${e.lineno})`));
  window.addEventListener('unhandledrejection', e => report(String((e.reason && e.reason.stack) || e.reason)));
}
