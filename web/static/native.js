/* Strom native bridge — used only inside the native macOS app (Strom.app with
   the Swift window). The app's menu bar calls window.stromNative.run(id, arg)
   and the page talks back through window.webkit.messageHandlers.strom.
   In a regular browser this file does nothing. */
(function () {
  'use strict';
  const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.strom;
  if (!handler) return;
  document.documentElement.classList.add('native-shell');

  const post = (msg) => { try { handler.postMessage(msg); } catch (e) { /* app gone */ } };

  function editable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return !el.readOnly;
    if (el.tagName !== 'INPUT') return false;
    return !el.readOnly && /^(text|search|url|email|password|number|tel|)$/i.test(el.type || '');
  }

  // Text editing goes to the native responder chain when focus is in a field
  // (or a Tools dialog is open), so ⌘C/⌘V in inputs behave like any Mac app.
  const EDIT = new Set(['cut', 'copy', 'paste', 'select-all', 'undo', 'redo']);

  function key(code, k, opts) {
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ code, key: k, bubbles: true, cancelable: true, metaKey: true }, opts || {})));
  }

  function standard(name) {
    const s = window.strom;
    const home = s.home ? s.home() : '';
    const go = (sub) => s.navigate(home + sub);
    switch (name) {
      case 'about': return window.StromTools && StromTools.open('about');
      case 'select-all': return key('KeyA', 'a');
      case 'go-home': return go('');
      case 'go-desktop': return go('/Desktop');
      case 'go-documents': return go('/Documents');
      case 'go-downloads': return go('/Downloads');
      case 'go-applications': return s.navigate('/Applications');
      case 'go-computer': return s.navigate('/');
      case 'info': return s.info && s.info();
      default: return undefined;
    }
  }
  const STANDARD = new Set(['about', 'select-all', 'go-home', 'go-desktop', 'go-documents', 'go-downloads', 'go-applications', 'go-computer', 'info']);

  // ---- request/reply bridge (DESIGN §15.5) --------------------------------
  // call(cmd, data) posts {cmd, rid, ...data}; Swift answers with
  // stromNative._reply(rid, result). Rejects after `timeout` ms (0 = never).
  const pending = new Map();
  let ridSeq = 0;
  function call(cmd, data, opts) {
    const timeout = opts && opts.timeout !== undefined ? opts.timeout : 15000;
    return new Promise((resolve, reject) => {
      const rid = 'r' + (++ridSeq) + '-' + Date.now().toString(36);
      const ent = { resolve, reject, timer: 0 };
      if (timeout > 0) {
        ent.timer = setTimeout(() => { pending.delete(rid); reject(new Error('The app didn’t answer (' + cmd + ')')); }, timeout);
      }
      pending.set(rid, ent);
      try {
        handler.postMessage(Object.assign({}, data || {}, { cmd, rid }));
      } catch (e) {
        clearTimeout(ent.timer); pending.delete(rid); reject(e);
      }
    });
  }
  function reply(rid, result) {
    const ent = pending.get(String(rid));
    if (!ent) return false;
    pending.delete(String(rid));
    clearTimeout(ent.timer);
    let r = result;
    if (typeof r === 'string' && /^\s*[[{]/.test(r)) { try { r = JSON.parse(r); } catch (e) { /* keep string */ } }
    if (r && typeof r === 'object' && r.error && r.ok === false) {
      const err = new Error(String(r.error));
      err.result = r;
      ent.reject(err);
    } else ent.resolve(r === undefined ? null : r);
    return true;
  }
  // drag & drop hooks live in app.js (they need the pane internals); these
  // wrappers keep Swift's calls safe while the page is still starting.
  const drag = () => (window.strom && window.strom.nativeDrag) || null;
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : +v || 0);
  // real file-system paths only (no archive members, no relative paths)
  const realPath = (p) => typeof p === 'string' && p.startsWith('/') && !p.includes('!/') && !p.includes('\0');

  // v0.8 (§17.4): strom://workspace?name=… → open a saved workspace (open only)
  async function openWorkspace(name) {
    const s = window.strom;
    if (s.openWorkspace) return s.openWorkspace(name);
    let list = [];
    try { const r = await s.api('GET', '/api/workspaces'); list = (r && r.workspaces) || []; } catch (e) { list = []; }
    const want = name.toLocaleLowerCase();
    const ws = list.find((w) => w && w.name === name) || list.find((w) => w && typeof w.name === 'string' && w.name.toLocaleLowerCase() === want);
    const c = ws && (s.commands() || []).find((x) => x.id === 'workspace-open:' + ws.id);
    if (c) { c.run(); return true; }
    if (s.toast) s.toast('No workspace named “' + name + '”', 'error');
    return false;
  }

  window.stromNative = {
    call,
    _reply: reply,
    post,
    // Swift → JS while files are dragged over the window (CSS px in the web view)
    dragOver(x, y, internal, copy) {
      const d = drag();
      try { return d ? d.over(num(x), num(y), !!internal, !!copy) : null; } catch (e) { return null; }
    },
    dragExit() { const d = drag(); try { if (d) d.exit(); } catch (e) { /* ignore */ } return true; },
    drop(paths, x, y, internal, copy) {
      const d = drag();
      if (!d || !Array.isArray(paths) || !paths.length) return false;
      try { return !!d.drop(paths.map(String), num(x), num(y), !!internal, !!copy); } catch (e) { return false; }
    },
    // the native drag session started from a row ended (operation: NSDragOperation raw value)
    dragEnd(operation) { const d = drag(); try { if (d && d.end) d.end(+operation || 0); } catch (e) { /* ignore */ } return true; },
    // → "ok" | "native" (let AppKit handle it) | "disabled" | "unknown" | "not-ready"
    run(id, arg, viaKey) {
      const s = window.strom;
      if (!s) return 'not-ready';
      const toolsOpen = !!(window.StromTools && StromTools.isOpen && StromTools.isOpen());
      if (EDIT.has(id) && (editable(document.activeElement) || toolsOpen)) return 'native';
      // A key the page deliberately ignored (typing in a field, dialog open)
      // must not act on the hidden file selection through the menu.
      if (viaKey && (editable(document.activeElement) || toolsOpen || (s.modalOpen && s.modalOpen()))) return 'ok';
      if (id === 'redo') return 'native';
      if (id === 'open-path' && arg) { if (s.openExternal) s.openExternal(arg); else s.newTab(arg, true); return 'ok'; }
      // strom://reveal and strom://search → 'search-in' (§16.1) — never run actions or change files
      if (id === 'reveal-path' && arg) {
        const parent = String(arg).replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';
        s.newTab(parent, true);
        setTimeout(() => { try { s.reveal(arg); } catch (e) { /* ignore */ } }, 300);
        return 'ok';
      }
      if (id === 'search-in' && arg) {
        let a = null;
        try { a = JSON.parse(arg); } catch (e) { a = null; }
        if (!a || typeof a.path !== 'string' || !s.searchIn) return 'unknown';
        s.searchIn(a.path, typeof a.q === 'string' ? a.q : '', !!a.contents);
        return 'ok';
      }
      if (id === 'open-workspace') {
        const name = typeof arg === 'string' ? arg.trim() : '';
        if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) return 'unknown';
        openWorkspace(name).catch(() => {});
        return 'ok';
      }
      if (STANDARD.has(id)) { standard(id); return 'ok'; }
      const c = (s.commands() || []).find((x) => x.id === id);
      if (!c) return 'unknown';
      if (c.enabled && !c.enabled()) return 'disabled';
      c.run();
      return 'ok';
    },
    // v0.8 (§17.1): Shortcuts actions ask the page; answers are JSON strings
    // (evaluateJavaScript can't wait for promises)
    query(kind) {
      const s = window.strom;
      if (!s) return JSON.stringify({ error: 'not-ready' });
      try {
        if (kind === 'selection') {
          const paths = (s.selection() || []).map((e) => e && e.path).filter(realPath).slice(0, 10000);
          return JSON.stringify({ paths });
        }
        if (kind === 'current') {
          const c = s.current();
          return JSON.stringify({ path: realPath(c) ? c : null });
        }
      } catch (e) { return JSON.stringify({ error: String(e && e.message || e) }); }
      return JSON.stringify({ error: 'unknown query' });
    },
    // v0.8 (§17.2): native Quick Look panel. quicklook() toggles it for the
    // given items; qlMove(±1) (arrow keys in the panel) selects the next or
    // previous row and updates the open panel.
    quicklook(paths, index) {
      const list = (Array.isArray(paths) ? paths : []).filter(realPath).slice(0, 1000);
      if (!list.length) return false;
      const i = Math.max(0, Math.min(list.length - 1, Math.floor(num(index))));
      post({ cmd: 'quicklook', paths: list, index: i });
      return true;
    },
    qlMove(delta) {
      const s = window.strom;
      if (!s || !s.entries) return false;
      const list = (s.entries() || []).filter((e) => e && realPath(e.path));
      if (!list.length) return false;
      const sel = s.selection() || [];
      const cur = sel.length ? sel[sel.length - 1].path : null;
      let i = list.findIndex((e) => e.path === cur);
      i = i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + (num(delta) < 0 ? -1 : 1)));
      const p = list[i].path;
      if (p !== cur) Promise.resolve(s.select([p])).catch(() => {});
      post({ cmd: 'quicklook', paths: [p], index: 0, refresh: true });
      return true;
    },
    // v1.0 (§19.11): Continuity Camera. Shows the system "Import from iPhone
    // or iPad" menu (Take Photo / Scan Documents / Add Sketch) at x/y (CSS px,
    // optional; default: the mouse); the picture is saved into `folder` as
    // "YYYY-MM-DD Scan.pdf" / "… Photo.jpg" and imported() is called.
    // → Promise<{ok:true}> once the menu is shown (rejects for a bad folder).
    importFromiPhone(folder, x, y) {
      const f = typeof folder === 'string' && folder ? folder : (window.strom && window.strom.current && window.strom.current());
      if (!realPath(f)) return Promise.reject(new Error('Choose a folder on this Mac to import into.'));
      const data = { folder: f };
      if (typeof x === 'number' && isFinite(x) && typeof y === 'number' && isFinite(y)) { data.x = x; data.y = y; }
      return call('import-iphone', data);
    },
    // Swift → JS: files saved from the iPhone/iPad (refresh + select when the
    // folder is shown, else a toast); also dispatches `strom:imported`.
    imported(paths, folder) {
      const s = window.strom;
      const list = (Array.isArray(paths) ? paths : []).filter(realPath);
      if (!s || !list.length) return false;
      const name = list[0].split('/').pop();
      try {
        const cur = s.current ? s.current() : null;
        if (cur === folder) {
          Promise.resolve(s.refresh ? s.refresh() : null).catch(() => {}).then(() => { try { return s.select(list); } catch (e) { return null; } }).catch(() => {});
          if (s.toast) s.toast('Saved “' + name + '” from iPhone', 'success');
        } else if (s.toast) {
          s.toast('Saved “' + name + '” in “' + (String(folder || '').split('/').pop() || folder) + '”', 'success');
        }
        window.dispatchEvent(new CustomEvent('strom:imported', { detail: { paths: list, folder } }));
      } catch (e) { /* ignore */ }
      return true;
    },
    // v1.0: Dock badge = open proposals (0 clears it). The app also polls
    // /api/mind/status itself; call this right after the count changes.
    badge(count) {
      const n = Math.max(0, Math.floor(num(count)));
      lastBadge = n;
      post({ cmd: 'badge', count: n });
      return true;
    },
    // v1.0: macOS notification (shown only while Strom is in the background
    // unless force; one per kind per minute; silently dropped if not allowed).
    notify(kind, title, body, force) {
      if (typeof title !== 'string' || !title.trim()) return false;
      post({ cmd: 'notify', kind: String(kind || 'info').slice(0, 40), title: title.slice(0, 120), body: String(body || '').slice(0, 400), force: !!force });
      return true;
    },
    // ids of commands that are currently enabled (menu validation)
    enabled() {
      const s = window.strom;
      if (!s) return [];
      return (s.commands() || []).filter((c) => !c.enabled || c.enabled()).map((c) => c.id);
    }
  };

  // ⌘W on the last tab closes the window (like Safari/Finder) instead of
  // doing nothing; ⌘N opens a new tab (single-window app).
  window.addEventListener('keydown', (e) => {
    if (!e.metaKey || e.shiftKey || e.altKey || e.ctrlKey) return;
    if (e.code === 'KeyW' && window.strom && window.strom.tabs().length <= 1 &&
        !(window.strom.modalOpen && window.strom.modalOpen())) {
      e.preventDefault(); e.stopImmediatePropagation();
      post({ cmd: 'close-window' });
    }
  }, true);

  // "ready" only after the UI finished starting (tabs restored), so paths
  // opened at launch aren't overwritten by the tab restore.
  // Appearance (System / Light / Dark): the window's title bar, menus and Quick Look follow it (NSApp.appearance).
  // Sent at once when the setting changes, and again by syncApp below.
  function sendAppearance() {
    const s = window.strom;
    const v = String((s && s.settings ? s.settings().appearance : '') || 'system');
    if (v !== lastAppearance) { lastAppearance = v; post({ cmd: 'appearance', value: v }); }
  }
  window.addEventListener('strom:settings', () => { try { sendAppearance(); } catch (e) { /* ignore */ } });
  // Look (Mac / Classic): the window installs or removes its native chrome (glass sidebar, title-bar toolbar).
  // look.js has already switched the page; the value is the one it applied.
  function sendLook() {
    const v = window.StromLook ? window.StromLook.current() : 'mac';
    if (v !== lastLook) { lastLook = v; post({ cmd: 'look', value: v }); }
  }
  window.addEventListener('strom:look', () => { try { sendLook(); } catch (e) { /* ignore */ } });

  // Dock menu items and the global shortcut setting (§16.5): pushed to the app
  // when they change (app.js emits strom:quick / strom:recent / strom:settings;
  // the app keeps the last value).
  let lastDock = '', lastHotkey = '', lastAppearance = '', lastLook = '';
  function syncApp() {
    const s = window.strom;
    if (!s) return;
    try {
      const pins = (s.pins ? s.pins() : []).slice(0, 15).map((p) => ({ name: String(p.name || ''), path: String(p.path || '') })).filter((p) => p.path.startsWith('/'));
      const recent = (s.recentFolders ? s.recentFolders() : []).filter((p) => typeof p === 'string' && p.startsWith('/') && !p.includes('!/')).slice(0, 10);
      const dock = JSON.stringify({ pins, recent });
      if (dock !== lastDock) { lastDock = dock; post({ cmd: 'dock-items', pins, recent }); }
      const hk = String((s.settings ? s.settings().globalHotkey : '') || 'off');
      if (hk !== lastHotkey) { lastHotkey = hk; post({ cmd: 'hotkey', value: hk }); }
      sendAppearance();
      sendLook();
    } catch (e) { /* ignore */ }
  }

  // v1.0: Mind status → Dock badge (open proposals) and an "indexing
  // finished" notification. Stops quietly when the server has no Mind API.
  // Read when Mind reports progress or proposals (SSE "mind" → strom:mind),
  // at most every 3 s, and every 30 s only while it is indexing (so the
  // "finished" notification comes even if no event follows the last step).
  let lastBadge = -1, mindBusy = false, mindBusyPolls = 0, mindOff = false;
  let mindTimer = 0, mindAt = 0;
  function syncMindSoon(delay) {
    clearTimeout(mindTimer);
    mindTimer = setTimeout(syncMind, Math.max(delay, mindAt + 3000 - Date.now()));
  }
  async function syncMind() {
    const s = window.strom;
    clearTimeout(mindTimer);
    mindAt = Date.now();
    if (!s || !s.api || mindOff) return;
    let st = null;
    try { st = await s.api('GET', '/api/mind/status'); } catch (e) {
      if (e && (e.status === 404 || e.status === 501)) mindOff = true;
      return;
    }
    if (!st || typeof st !== 'object') return;
    const n = Math.max(0, Math.floor(num(st.proposals)));
    if (n !== lastBadge) { lastBadge = n; post({ cmd: 'badge', count: n }); }
    const q = st.queue || {};
    const busy = !!st.scanning || num(q.new) + num(q.backlog) > 0;
    if (busy) mindBusyPolls++;
    if (mindBusy && !busy && mindBusyPolls >= 2) {
      const files = Math.floor(num(st.files));
      post({ cmd: 'notify', kind: 'indexed', title: 'Strom finished indexing', body: files ? files + ' files are in the meaning layer.' : '', force: false });
    }
    if (!busy) mindBusyPolls = 0;
    mindBusy = busy;
    if (busy) syncMindSoon(30000);
  }

  Promise.resolve(window.strom && window.strom.whenReady).catch(() => {}).then(() => {
    post({ cmd: 'ready' });
    syncApp();
    let appTimer = 0;
    const syncAppSoon = () => { clearTimeout(appTimer); appTimer = setTimeout(syncApp, 200); };
    for (const name of ['strom:quick', 'strom:recent', 'strom:settings']) window.addEventListener(name, syncAppSoon);
    window.addEventListener('blur', syncApp);   // up to date before the Dock menu is used
    document.addEventListener('strom:mind', (e) => {
      const what = e.detail && e.detail.what;
      if (what === 'progress' || what === 'proposals') syncMindSoon(0);
    });
    syncMindSoon(3000);
  });
})();
