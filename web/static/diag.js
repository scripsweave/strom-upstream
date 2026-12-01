/*
 * diag.js: Help > Export Diagnostics. Remembers what the window showed (notices, errors) since it was opened, in
 * memory only, and on request asks the engine to write one zip with the log files and these messages into Downloads.
 * Nothing is sent anywhere: the file stays on this Mac until you hand it to someone.
 */
(function () {
  'use strict';
  var seen = [], MAX = 500, last = '';
  function note(kind, text) {
    text = String(text || '').replace(/\s+/g, ' ').trim(); if (!text) return;
    var line = new Date().toISOString().slice(11, 19) + ' ' + kind + ' ' + text.slice(0, 1500);
    if (kind + text === last) return; last = kind + text;
    seen.push(line); if (seen.length > MAX) seen.shift();
  }
  window.addEventListener('error', function (e) { note('script-error', (e.message || '') + ' ' + String(e.filename || '').split('/').pop() + ':' + (e.lineno || '')); });
  window.addEventListener('unhandledrejection', function (e) { note('script-error', e.reason && (e.reason.message || e.reason)); });
  function watch() {
    var t = document.getElementById('toast'); if (!t) return setTimeout(watch, 300);
    new MutationObserver(function () {
      var m = t.querySelector('.t-msg'); if (!m || !t.classList.contains('show') && !m.textContent) return;
      note(/error|warning|success/.test(t.className) ? t.className.replace(/\bshow\b/, '').trim() || 'info' : 'info', m.textContent);
    }).observe(t, { childList: true, subtree: true, characterData: true });
  }
  watch();
  async function exportNow() {
    var s = window.strom; if (!s || !s.api) return;
    try {
      var r = await s.api('POST', '/api/diagnostics/export', { messages: seen.concat(window.stromPilot && window.stromPilot.trace ? window.stromPilot.trace() : []).sort().slice(-500), client: {
        window: innerWidth + 'x' + innerHeight + ' @' + (window.devicePixelRatio || 1), shell: window.webkit && window.webkit.messageHandlers ? 'app' : 'browser',
        pilot: window.stromPilot && window.stromPilot.isOn() ? 'on' : 'off', folder: s.current ? String(s.current()) : '', agent: navigator.userAgent } });
      if (r && r.path) { s.toast('Diagnostics saved: ' + r.path.split('/').pop() + '. It stays on this Mac until you send it.', 'success'); if (s.reveal) s.reveal(r.path); }
    } catch (e) { s.toast('Could not export diagnostics: ' + (e && e.message || e), 'error'); }
  }
  window.stromDiag = { export: exportNow, messages: function () { return seen.slice(); } };
  // the menu command hooks into window.stromNative.run, which exists only in
  // Strom.app (native.js, loaded later): wait for it there, at most 10 s
  var shell = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.strom;
  var tries = 0;
  var wrap = shell && setInterval(function () {
    if (++tries > 50) { clearInterval(wrap); return; }
    var n = window.stromNative; if (!n || !n.run || n.run._diag) return;
    var run0 = n.run; n.run = function (id, arg, viaKey) { if (id === 'export-diagnostics') { exportNow(); return 'ok'; } return run0.call(n, id, arg, viaKey); };
    n.run._diag = true; ['_pilot', '_tree'].forEach(function (k) { if (run0[k]) n.run[k] = true; }); clearInterval(wrap);
  }, 200);
})();
