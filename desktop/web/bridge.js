// Мост между страницей и программой VMForge Desktop (WebView2 postMessage).
'use strict';
(() => {
  const wv = window.chrome && window.chrome.webview;
  let seq = 0;
  const pending = new Map();
  const handlers = {};

  class BridgeError extends Error {
    constructor(message, data) { super(message || 'Ошибка'); this.data = data || {}; }
  }

  function rpc(cmd, args, objects) {
    if (!wv) return Promise.reject(new BridgeError('Страница открыта не в VMForge Desktop'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      const msg = { id, cmd, args: args || {} };
      if (objects && objects.length) wv.postMessageWithAdditionalObjects(msg, objects);
      else wv.postMessage(msg);
    });
  }

  function on(event, fn) { (handlers[event] = handlers[event] || []).push(fn); }

  if (wv) wv.addEventListener('message', e => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (m.ok) p.resolve(m.result); else p.reject(new BridgeError(m.error, m.result));
      return;
    }
    if (m.event) (handlers[m.event] || []).forEach(fn => { try { fn(m); } catch (err) { console.error(err); } });
  });

  window.Bridge = { rpc, on, available: !!wv, BridgeError };
})();
