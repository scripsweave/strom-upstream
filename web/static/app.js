/* Strom — Explorer-style file manager UI. Plain JS, no dependencies. */
(function () {
  'use strict';

  // ------------------------------------------------------------------ utils
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const I = window.StromIcons;
  const meta = (n) => { const m = document.querySelector(`meta[name="${n}"]`); return m ? (m.getAttribute('content') || '') : ''; };
  const TOKEN = meta('strom-token');
  const START = meta('strom-start');

  const store = {
    get(k, d) { try { const v = localStorage.getItem('strom.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('strom.' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } }
  };

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const ui = (id, cls = 'i') => `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;

  // Archive virtual paths (DESIGN 9.2): "/x/a.zip!/" is the archive root, "/x/a.zip!/dir/f" inside.
  // Only a "!/" right after a supported archive file name counts (QA2-06: folders named "x!" are normal folders).
  const ARCHIVE_RE = /\.(zip|jar|tar|tgz|tar\.gz|tbz2|tbz|tar\.bz2|7z|rar|xz|tar\.xz|txz|iso|cpio)$/i;
  const isArcFile = (p) => ARCHIVE_RE.test(p);
  // index of the first "!/" that closes an archive file name, or -1
  function archiveBang(p) {
    if (typeof p !== 'string') return -1;
    for (let i = p.indexOf('!/'); i > 0; i = p.indexOf('!/', i + 1)) if (isArcFile(p.slice(0, i))) return i;
    return -1;
  }
  const isArchivePath = (p) => archiveBang(p) > 0;
  const isArchiveRoot = (p) => typeof p === 'string' && p.length > 2 && p.endsWith('!/') && archiveBang(p) === p.length - 2;
  function dirname(p) {
    if (!p || p === '/') return null;
    if (isArchiveRoot(p)) return dirname(p.slice(0, -2));
    const i = p.lastIndexOf('/');
    if (i <= 0) return '/';
    const d = p.slice(0, i);
    return d.endsWith('!') && isArcFile(d.slice(0, -1)) && isArchivePath(p) ? d + '/' : d;
  }
  const basename = (p) => (p === '/' ? '/' : isArchiveRoot(p) ? basename(p.slice(0, -2)) : p.slice(p.lastIndexOf('/') + 1));
  const isUnder = (p, root) => (root === '/' ? p.charAt(0) === '/' : root.endsWith('/') ? (p === root || p.startsWith(root)) : (p === root || p.startsWith(root + '/')));
  function ancestors(p) {
    const out = ['/'];
    let acc = '';
    for (const seg of p.split('/').filter(Boolean)) {
      acc += (acc.endsWith('/') ? '' : '/') + seg;
      if (seg.endsWith('!') && isArcFile(acc.slice(0, -1)) && p.startsWith(acc + '/')) acc += '/';   // archive root segment
      out.push(acc);
    }
    return out;
  }
  // archive file of a virtual path ("/x/a.zip!/d" -> "/x/a.zip")
  const archiveFile = (p) => { const i = archiveBang(p); return i > 0 ? p.slice(0, i) : null; };

  // UI text is English (DESIGN §12); dates and numbers follow the system locale.
  const LOCALE = (() => { try { return Intl.DateTimeFormat.supportedLocalesOf([navigator.language || 'en-US'])[0] || 'en-US'; } catch (e) { return 'en-US'; } })();
  const collator = new Intl.Collator(LOCALE, { numeric: true, sensitivity: 'base' });
  const pad = (n) => String(n).padStart(2, '0');
  const DF_ABS = new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const DF_TIME = new Intl.DateTimeFormat(LOCALE, { hour: 'numeric', minute: '2-digit' });
  const DF_WEEKDAY = new Intl.DateTimeFormat('en', { weekday: 'long' });
  const NF = new Intl.NumberFormat(LOCALE);
  const NF1 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 });
  const NF0 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });
  const fmtNum = (n) => NF.format(n);
  function fmtDateAbs(ms) { return ms ? DF_ABS.format(new Date(ms)) : ''; }
  // relative style (settings dateStyle=relative): "Just now", "5 min ago", "Today 14:02", "Yesterday 9:15", "Monday 9:15"
  function fmtDateRel(ms) {
    if (!ms) return '';
    const d = new Date(ms), now = new Date(), diff = now - d;
    if (diff >= 0 && diff < 60e3) return 'Just now';
    if (diff >= 0 && diff < 3600e3) return `${Math.floor(diff / 60e3)} min ago`;
    const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const t = DF_TIME.format(d);
    if (ms >= day0 && ms < day0 + 864e5) return `Today ${t}`;
    if (ms >= day0 - 864e5 && ms < day0) return `Yesterday ${t}`;
    if (ms >= day0 - 6 * 864e5 && ms < day0) return `${DF_WEEKDAY.format(d)} ${t}`;
    return fmtDateAbs(ms);
  }
  const fmtDate = (ms) => (settingVal('dateStyle') === 'relative' ? fmtDateRel(ms) : fmtDateAbs(ms));
  function fmtSize(b) {
    if (b == null) return '';
    if (b < 1000) return fmtNum(b) + (b === 1 ? ' byte' : ' bytes');
    const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
    let v = b / 1000, i = 0;
    while (v >= 999.95 && i < units.length - 1) { v /= 1000; i++; }
    return (v < 10 ? NF1 : NF0).format(v) + ' ' + units[i];
  }
  const plural = (n, one, many) => (n === 1 ? one : many);
  const itemsText = (n) => `${fmtNum(n)} ${plural(n, 'item', 'items')}`;
  const selText = (n) => `${fmtNum(n)} ${plural(n, 'item', 'items')} selected`;

  // ------------------------------------------------------------------ API
  class ApiError extends Error { constructor(msg, status, extra) { super(msg); this.status = status; if (extra && extra.settingsUrl) this.settingsUrl = extra.settingsUrl; if (extra) this.data = extra; } }
  async function api(method, url, data, signal) {
    const opts = { method, headers: { 'X-Strom-Token': TOKEN }, cache: 'no-store' };
    if (signal) opts.signal = signal;
    if (method === 'GET' && data) url += '?' + new URLSearchParams(data).toString();
    else if (data !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(data); }
    let res;
    try { res = await fetch(url, opts); } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new ApiError('Can’t connect to the Strom server.', 0);
    }
    let json = null;
    try { json = await res.json(); } catch (e) { if (e && e.name === 'AbortError') throw e; /* non-JSON */ }
    if (!res.ok) {
      if (res.status === 403 && json && json.error === 'invalid token') serverRestarted();
      throw new ApiError((json && json.error) || `Server error (${res.status})`, res.status, json);
    }
    return json;
  }
  // QA2-10: the server was restarted (new per-launch token): this window can't talk to it any more.
  // Reload picks up the new token from index.html; tabs are saved in localStorage first.
  let restartShown = false;
  function serverRestarted() {
    if (restartShown || (typeof quitting !== 'undefined' && quitting)) return;
    restartShown = true;
    try { saveTabs(); } catch (e) { /* ignore */ }
    const b = document.createElement('div');
    b.id = 'restart-banner';
    b.setAttribute('role', 'alert');
    b.innerHTML = '<span>Strom was restarted. Reload this window to continue.</span><button type="button" class="btn primary">Reload</button>';
    b.querySelector('button').addEventListener('click', () => location.reload());
    document.body.append(b);
    b.querySelector('button').focus();
  }
  // probe the page itself: when the server answers again with a new token, reload automatically
  async function checkRestart() {
    try {
      const r = await fetch('/', { cache: 'no-store' });
      if (!r.ok) return false;
      const m = /name="strom-token" content="([^"]*)"/.exec(await r.text());
      if (m && m[1] && m[1] !== TOKEN) { serverRestarted(); return true; }
    } catch (e) { /* still down */ }
    return false;
  }
  const apiGet = (u, p, signal) => api('GET', u, p, signal);
  const rawUrl = (p) => '/api/raw?' + new URLSearchParams({ path: p, t: TOKEN }).toString();
  const apiPost = (u, b) => api('POST', u, b || {});
  const hiddenParam = () => (showHidden() ? '1' : '0');

  // ------------------------------------------------------------------ settings, Finder prefs, system info (DESIGN §10.4, §11.2, §12.1)
  // Effective value of a setting: explicit user setting → Finder preference → built-in default.
  const SET_DEFAULTS = {
    view: 'details', foldersFirst: true, singleClick: false, confirmTrash: false, extensionWarning: true, appearance: 'system', look: 'mac',
    dateStyle: 'absolute', iconSize: 96, showVolumes: true, showTags: true, showFinderFavorites: true
  };
  const VIEWS = ['details', 'list', 'icons'];
  const FINDER_KEYS = { foldersFirst: 'foldersFirst', extensionWarning: 'extensionChangeWarning', view: 'preferredView' };
  let SETTINGS = {};          // as stored by /api/settings (unknown keys preserved)
  let FINDER = null;          // /api/finder (cached)
  let SYSTEM = null;          // /api/system (cached)
  function finderPref(k, d) {
    const p = FINDER && FINDER.available !== false && FINDER.prefs;
    return p && p[k] !== undefined && p[k] !== null ? p[k] : d;
  }
  function settingVal(k) {
    if (SETTINGS[k] !== undefined && SETTINGS[k] !== null) {
      if (k === 'dateStyle' && SETTINGS.dateFormat && SETTINGS.dateStyle === undefined) return SETTINGS.dateFormat;
      return SETTINGS[k];
    }
    if (k === 'dateStyle' && SETTINGS.dateFormat) return SETTINGS.dateFormat;   // §10.4 name
    if (FINDER_KEYS[k]) {
      let v = finderPref(FINDER_KEYS[k]);
      if (k === 'view' && v !== undefined) v = { icnv: 'icons', Nlsv: 'details', clmv: 'details', glyv: 'details', list: 'details', column: 'details', gallery: 'details' }[v] || (VIEWS.includes(v) ? v : undefined);
      if (v !== undefined) return v;
    }
    return SET_DEFAULTS[k];
  }
  const showHidden = () => (S.hidden === null ? !!finderPref('showAllFiles', SETTINGS.showHidden === true) : S.hidden);
  const showExtensions = () => finderPref('showAllExtensions', true) !== false;
  const emit = (name, detail) => { try { window.dispatchEvent(new CustomEvent('strom:' + name, { detail })); } catch (e) { /* ignore */ } };

  async function loadSettings() {
    try { const d = await apiGet('/api/settings'); SETTINGS = (d && d.settings && typeof d.settings === 'object') ? d.settings : {}; }
    catch (e) { SETTINGS = {}; }
    migrateLocalSettings();
  }
  // one-time migration of v0.3 localStorage values (DESIGN §10.4)
  function migrateLocalSettings() {
    if (store.get('settingsMigrated', false)) return;
    store.set('settingsMigrated', true);
    const patch = {};
    const v = store.get('view', null);
    if (VIEWS.includes(v) && SETTINGS.view === undefined) patch.view = v;
    if (Object.keys(patch).length) setSettings(patch, { quiet: true });
  }
  async function reloadSettings() {
    const before = Object.assign({}, SETTINGS);
    try { const d = await apiGet('/api/settings'); if (d && d.settings) SETTINGS = d.settings; } catch (e) { return; }
    const patch = {};
    for (const k of new Set([...Object.keys(before), ...Object.keys(SETTINGS)])) if (JSON.stringify(before[k]) !== JSON.stringify(SETTINGS[k])) patch[k] = SETTINGS[k];
    if (Object.keys(patch).length) applySettings(before, patch);
  }
  async function resetSettings() {
    const before = Object.assign({}, SETTINGS);
    try { const d = await apiPost('/api/settings', { reset: true }); SETTINGS = (d && d.settings) || {}; }
    catch (e) { toastError(e); return Object.assign({}, SETTINGS); }
    try { sessionStorage.removeItem('strom.hidden'); } catch (e) { /* ignore */ }
    S.hidden = null;
    store.set('view', null);
    applySettings(before, Object.assign({}, before, SETTINGS));
    return Object.assign({}, SETTINGS);
  }
  let settingsSaveChain = Promise.resolve();
  function setSettings(patch, opts = {}) {
    if (!patch || typeof patch !== 'object') return Promise.resolve(Object.assign({}, SETTINGS));
    const before = Object.assign({}, SETTINGS);
    SETTINGS = Object.assign({}, SETTINGS, patch);
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete SETTINGS[k];
    applySettings(before, patch);
    const snapshot = Object.assign({}, SETTINGS);
    const body = {};   // POST merges: only changed keys, null = back to default
    for (const [k, v] of Object.entries(patch)) body[k] = v === undefined ? null : v;
    settingsSaveChain = settingsSaveChain.then(() => apiPost('/api/settings', { settings: body }))
      .then((d) => { if (d && d.settings && typeof d.settings === 'object') SETTINGS = Object.assign({}, d.settings, patchOnlyNewer(snapshot)); return Object.assign({}, SETTINGS); })
      .catch((e) => { if (!opts.quiet) toast('Couldn’t save settings: ' + e.message, 'error'); return Object.assign({}, SETTINGS); });
    return settingsSaveChain;
  }
  // keep values set while a save was in flight
  const patchOnlyNewer = (snap) => { const o = {}; for (const k of Object.keys(SETTINGS)) if (SETTINGS[k] !== snap[k]) o[k] = SETTINGS[k]; return o; };

  // apply settings live; `patch` = keys that changed (all when omitted)
  function applySettings(before, patch) {
    const ch = (k) => !patch || Object.prototype.hasOwnProperty.call(patch, k);
    if (ch('view') && patch) setView(settingVal('view'));
    if (ch('iconSize')) applyIconSize();
    if (ch('singleClick')) document.body.classList.toggle('single-click', !!settingVal('singleClick'));
    if (ch('showVolumes') || ch('showTags') || ch('showFinderFavorites')) { if (S.places) { buildNav(); if (S.cur) syncTree(S.cur); } }
    if (ch('showTags')) { tagCache.clear(); }
    if (ch('foldersFirst') || ch('dateStyle') || ch('dateFormat') || ch('showTags')) {
      for (const p of P) onPane(p.i, () => { if (S.cur) rerenderKeepSelection(); });
    }
    if (ch('dateStyle') || ch('dateFormat')) { pvKey = ''; schedulePreview(true); }
    emit('settings', Object.assign({}, SETTINGS));
  }

  let finderPromise = null, finderAt = 0;
  function loadFinder(force) {
    if (!force && finderPromise && Date.now() - finderAt < 5000) return finderPromise;
    finderAt = Date.now();
    const prev = FINDER ? JSON.stringify(FINDER) : '';
    finderPromise = apiGet('/api/finder').then((d) => {
      FINDER = d && typeof d === 'object' ? d : { available: false };
      if (prev && prev !== JSON.stringify(FINDER)) onFinderChanged();
      return FINDER;
    }).catch(() => { FINDER = FINDER || { available: false, favorites: [], tags: [], prefs: {} }; return FINDER; });
    return finderPromise;
  }
  function onFinderChanged() {
    if (S.places) { buildNav(); if (S.cur) syncTree(S.cur); }
    if (S.hidden === null) { refresh({ silent: true }); refreshOthers(); }
    tagCache.clear();
    for (const p of P) onPane(p.i, () => { if (S.cur) rerenderKeepSelection(); });
    emit('finder', FINDER);
  }
  let systemPromise = null;
  function loadSystem() {
    if (!systemPromise) systemPromise = apiGet('/api/system').then((d) => (SYSTEM = d || {})).catch(() => { systemPromise = null; return (SYSTEM = SYSTEM || {}); });
    return systemPromise;
  }

  // ------------------------------------------------------------------ state
  let watchApi = true, watchSig = null, watchAt = 0, watchTimer = 0, watchReleased = false;   // POST /api/watch state (§15.2)
  let contentSearchError = '';   // set after a 501 for content=1 (no Spotlight)
  let searchScope = 'names';   // 'names' | 'contents' (§15.4); restored from localStorage below
  let pbCount = null;        // NSPasteboard changeCount right after Strom last wrote (or claimed) it (§15.1)
  let pbExternal = false;    // the pasteboard holds files from another app (newer than Strom's copy)
  const S = {
    cur: null, parent: null,
    entries: [],          // raw entries currently displayed (folder or search)
    view: [],             // sorted entries
    index: new Map(),     // path -> index in view
    rows: new Map(),      // path -> row element
    history: [], hIndex: -1,
    sort: store.get('sort', { col: 'name', dir: 1 }),
    widths: Object.assign({ name: 320, loc: 200, mtime: 178, kind: 160, size: 96 }, store.get('cols', {})),
    widthsDual: Object.assign({ name: 250, loc: 120, mtime: 150, kind: 110, size: 80 }, store.get('colsDual', {})),
    // ⌘⇧. is a per-window View action (sessionStorage); the default comes from Finder (AppleShowAllFiles)
    hidden: (() => { try { const v = sessionStorage.getItem('strom.hidden'); return v === null ? null : v === '1'; } catch (e) { return null; } })(),
    viewMode: null,       // 'details' | 'list' | 'icons' (set in init from localStorage / settings)
    sel: new Set(), anchor: null, focus: null,
    clip: null,           // {mode:'cut'|'copy', paths:[...]}
    search: null,         // {q, truncated}
    places: null, home: null, roots: [],
    renaming: null,
    navSeq: 0, searchSeq: 0,
    hq: {},               // history index -> search query that was active there (per tab)
    tabs: [], active: 0,  // tab objects; per-tab fields are swapped in/out of S (see TAB_KEYS)
    preview: !!store.get('preview', false),
    dragSrc: null,        // paths whose rows must stay in the DOM while dragging
    branch: false,        // branch view (flat recursive list) — per tab
    filter: '', filterOpen: false,   // quick filter — per pane
    undo: [],             // /api/undo items (newest first)
    dual: !!store.get('dual', false)
  };

  // ------------------------------------------------------------------ elements
  // pane widths live on <html>: the Tahoe layout (glass.css) lays out #main's children in #app's grid
  const rootStyle = document.documentElement.style;
  const el = {
    back: $('#btn-back'), forward: $('#btn-forward'), up: $('#btn-up'), refresh: $('#btn-refresh'),
    address: $('#address'), bc: $('#breadcrumb'), addrInput: $('#address-input'), addrIcon: $('#address .addr-icon'),
    search: $('#search-input'), searchClear: $('#search-clear'),
    nav: $('#nav'), splitter: $('#splitter'), main: $('#main'),
    list: null, head: null, body: null, empty: null, status: null, qfBar: null, qf: null, qfCount: null, paneHead: null,   // bound to the active pane
    content: $('#content'), divider: $('#content .pane-divider'), toast: $('#toast'),
    ctx: $('#context-menu'), crumbMenu: $('#crumb-menu'), sortMenu: $('#sort-menu'), subMenu: $('#sub-menu'), moreMenu: $('#more-menu'),
    confirm: $('#confirm'), confirmOk: $('#confirm-ok'), confirmCancel: $('#confirm-cancel'), confirmTitle: $('#confirm-title'), confirmText: $('#confirm-text'), confirmIcon: $('#confirm .confirm-icon'),
    tabs: $('#tabs'), tabList: $('#tabs .tab-list'), tabNew: $('#tab-new'),
    preview: $('#preview'), pvStage: $('#preview-stage'), pvMeta: $('#preview-meta'), pvSplitter: $('#preview-splitter')
  };
  const cmd = {};
  for (const id of ['new-folder', 'new-file', 'new-template', 'cut', 'copy', 'paste', 'rename', 'trash', 'undo', 'sort', 'view', 'hidden', 'preview', 'dual', 'more',
    'branch', 'sizes', 'terminal', 'reveal', 'quicklook', 'info', 'multirename', 'compare', 'duplicates', 'checksum', 'actions', 'palette', 'settings', 'help', 'about', 'quit']) cmd[id] = $('#cmd-' + id);

  // ------------------------------------------------------------------ panes (dual mode)
  // Each pane owns its tabs, rendered rows and DOM. The active pane's state lives in S / el
  // (exactly like the active tab's fields); other panes are swapped in temporarily via onPane().
  const PANE_KEYS = ['tabs', 'active', 'view', 'index', 'rows', 'navSeq', 'searchSeq', 'renaming', 'filter', 'filterOpen'];
  const EL_KEYS = ['list', 'head', 'body', 'empty', 'status', 'qfBar', 'qf', 'qfCount', 'paneHead'];
  const P = $$('.pane').map((root, i) => ({
    i, root,
    el: {
      list: $('.file-list', root), head: $('.list-header', root), body: $('.list-body', root), empty: $('.list-empty', root),
      status: $('.pane-status', root), qfBar: $('.qf-bar', root), qf: $('.quick-filter', root), qfCount: $('.qf-count', root),
      paneHead: $('.pane-head', root)
    },
    tabs: [], active: 0, view: [], index: new Map(), rows: new Map(), navSeq: 0, searchSeq: 0, renaming: null,
    filter: '', filterOpen: false, win: { start: 0, end: 0 }
  }));
  let AP = 0;      // active pane index
  let inS = 0;     // pane whose state is currently loaded into S / el
  let bg = false;  // true while a non-active pane is swapped in (chrome updates are skipped)
  Object.assign(el, P[0].el);

  // ------------------------------------------------------------------ display names
  // English UI: standard folders keep their real names (Desktop, Downloads, Users, Applications…)
  const LOCAL_ROOT = {};
  const LOCAL_HOME = {};
  const HOME_ICONS = { Desktop: 'ft-desktop', Documents: 'ft-documents', Downloads: 'ft-downloads', Pictures: 'ft-pictures', Music: 'ft-music', Movies: 'ft-movies' };
  function displayName(p) {
    if (p === '/') return 'Macintosh HD';
    if (isArchivePath(p)) return basename(p);
    const parent = dirname(p), name = basename(p);
    if (parent === '/' && LOCAL_ROOT[name]) return LOCAL_ROOT[name];
    if (S.home && parent === S.home && LOCAL_HOME[name]) return LOCAL_HOME[name];
    return StromText.safe(name);
  }
  // a file name as HTML: bidi controls made visible, real extension isolated (C-11)
  const nameHtml = (e, text) => (StromText.has(text === undefined ? e.name : text) ? StromText.html(e.name, e.isDir) : esc(text === undefined ? e.name : text));
  function folderIcon(p) {
    if (p === '/') return 'ft-disk';
    if (isArchiveRoot(p)) return 'ft-archive';
    if (isArchivePath(p)) return 'ft-folder';
    if (S.home && p === S.home) return 'ft-home';
    if (S.home && dirname(p) === S.home && HOME_ICONS[basename(p)]) return HOME_ICONS[basename(p)];
    for (const r of S.roots) if (r.path === p && r.icon) return r.icon;
    return 'ft-folder';
  }
  function sortByDisplay(children) {
    return children.map((c) => ({ c, n: displayName(c.path) })).sort((a, b) => collator.compare(a.n, b.n)).map((x) => x.c);
  }
  // location like the breadcrumb: "hubert › Documents › Invoices" (QA-15)
  const locCache = new Map();
  function locLabel(dir) {
    let v = locCache.get(dir);
    if (v === undefined) {
      let segs = ancestors(dir);
      if (S.home && S.home !== '/' && isUnder(dir, S.home)) segs = segs.filter((a) => isUnder(a, S.home));
      else if (segs.length > 1) segs = segs.slice(1);
      v = segs.map(displayName).join(' › ');
      if (locCache.size > 5000) locCache.clear();
      locCache.set(dir, v);
    }
    return v;
  }
  function prettyPath(p) {
    if (S.home && isUnder(p, S.home) && S.home !== '/') return '~' + p.slice(S.home.length);
    return p;
  }

  // ------------------------------------------------------------------ toast
  let toastTimer = null;
  function toast(msg, kind = 'info', ms, action) {
    if (msg === undefined || msg === null || msg === '') return;
    el.toast.className = kind === 'error' || kind === 'success' || kind === 'warning' ? kind : '';
    el.toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    el.toast.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    el.toast.innerHTML = ui({ error: 'i-error', success: 'i-success', warning: 'i-warn' }[kind] || 'i-info') + `<span class="t-msg">${esc(msg)}</span>`;
    if (action) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 't-action'; b.textContent = action.label;
      b.addEventListener('click', (ev) => { ev.stopPropagation(); action.run(); el.toast.classList.remove('show'); });
      el.toast.append(b);
      ms = ms || 9000;
    }
    void el.toast.offsetWidth;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms || (kind === 'error' ? 5000 : 2600));
  }
  const toastError = (e) => toast((e && e.message) || String(e), 'error', 0,
    e && e.settingsUrl ? { label: 'Open System Settings', run: () => openSystemURL(e.settingsUrl) } : null);
  // x-apple.systempreferences: links are handed to macOS by the browser
  function openSystemURL(url) {
    if (!/^x-apple\.systempreferences:/.test(url)) return;
    const a = document.createElement('a');
    a.href = url; a.rel = 'noopener';
    document.body.append(a); a.click(); a.remove();
  }
  el.toast.addEventListener('click', () => el.toast.classList.remove('show'));
  // VoiceOver announcements (§17.9): polite live region, re-set so repeated messages are read again
  let announceTimer = 0;
  function announce(msg) {
    const r = document.getElementById('sr-live');
    if (!r || !msg) return;
    clearTimeout(announceTimer);
    r.textContent = '';
    announceTimer = setTimeout(() => { r.textContent = msg; }, 60);
  }

  // ------------------------------------------------------------------ loading indicator
  let loadingTimer = null, loadingCount = 0;
  function setLoading(on) {
    loadingCount = Math.max(0, loadingCount + (on ? 1 : -1));
    clearTimeout(loadingTimer);
    if (loadingCount > 0) loadingTimer = setTimeout(() => el.address.classList.add('loading'), 180);
    else el.address.classList.remove('loading');
  }

  // ------------------------------------------------------------------ sorting & list rendering
  const COLS = { name: 'Name', loc: 'Location', mtime: 'Date modified', kind: 'Type', size: 'Size' };
  const MIN_W = { name: 140, loc: 90, mtime: 90, kind: 70, size: 60 };
  // dual panes are narrow: like Total Commander they drop the Type column
  // narrow panes drop the Type column first (QA2-14), like Total Commander's dual mode
  const narrowList = () => (el.list && el.list.clientWidth ? el.list.clientWidth : 1000) < (S.search || S.branch ? 900 : 720);
  const showKind = () => !S.dual && !narrowList();
  const activeCols = () => {
    const c = S.search || S.branch ? ['name', 'loc', 'mtime', 'kind', 'size'] : ['name', 'mtime', 'kind', 'size'];
    return showKind() ? c : c.filter((x) => x !== 'kind');
  };
  // the date column is never narrower than a formatted date (locale dependent)
  let dateMinW = 0;
  function dateColMin() {
    if (dateMinW) return dateMinW;
    try {
      const c = document.createElement('canvas').getContext('2d');
      c.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
      const samples = [fmtDateAbs(new Date(2026, 11, 28, 22, 58).getTime()), 'Yesterday ' + DF_TIME.format(new Date(2026, 0, 1, 22, 58)), 'Wednesday ' + DF_TIME.format(new Date(2026, 0, 1, 22, 58))];
      dateMinW = Math.ceil(Math.max(...samples.map((x) => c.measureText(x).width))) + 22;
    } catch (e) { dateMinW = 150; }
    return dateMinW;
  }
  const colW = (c) => (c === 'mtime' ? Math.max(W().mtime, dateColMin()) : W()[c]);
  const readOnly = () => isArchivePath(S.cur);
  const W = () => (S.dual ? S.widthsDual : S.widths);

  // folder sizes computed by #cmd-sizes: path -> {size, truncated} | 'pending'
  const dirSizes = new Map();
  const dirSizeKey = (e) => e.path + '|' + e.mtime;
  function sizeOf(e) {
    if (!e.isDir) return e.size || 0;
    const v = dirSizes.get(dirSizeKey(e));
    return v && v !== 'pending' ? v.size : -1;
  }
  function sizeCell(e) {
    if (!e.isDir) return fmtSize(e.size);
    const v = dirSizes.get(dirSizeKey(e));
    if (!v) return '';
    if (v === 'pending') return '<span class="sz-pending">…</span>';
    return (v.truncated ? '&gt; ' : '') + fmtSize(v.size);
  }

  // quick filter: substring, or wildcard pattern with * and ?
  let filterCache = { q: null, fn: null };
  function filterFn(q) {
    if (filterCache.q === q) return filterCache.fn;
    const n = q.normalize('NFC').toLowerCase();
    let fn;
    if (/[*?]/.test(n)) {
      const re = new RegExp('^' + n.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
      fn = (e) => re.test(nfcName(e));
    } else fn = (e) => nfcName(e).toLowerCase().includes(n);
    filterCache = { q, fn };
    return fn;
  }

  // macOS file names are often NFD; compare everything in NFC (QA-02). Cached per entry.
  const nfcName = (e) => (e._nfc !== undefined ? e._nfc : (e._nfc = String(e.name).normalize('NFC')));
  // the order itself lives in sort.js (window.StromSort; tested by web/jstest/sort.test.js)
  function sortEntries(arr) {
    const { col, dir } = S.sort;
    return window.StromSort.sortEntries(arr, {
      col, dir, foldersFirst: !!settingVal('foldersFirst'),
      compareNames: (a, b) => collator.compare(nfcName(a), nfcName(b)),
      compareText: (x, y) => collator.compare(x, y),
      sizeOf, dirname
    });
  }

  function applyColumnWidths() {
    const cols = activeCols();
    // dual panes: the name column flexes so the other columns stay visible in narrow panes
    const flexName = S.dual;
    const tpl = flexName
      ? cols.map((c) => (c === 'name' ? 'minmax(110px, 1fr)' : colW(c) + 'px')).join(' ')
      : cols.map((c) => colW(c) + 'px').join(' ') + ' minmax(0, 1fr)';
    el.list.style.setProperty('--cols', tpl);
    el.list._narrow = narrowList();
    const total = cols.reduce((s, c) => s + (flexName && c === 'name' ? 110 : colW(c)), 0) + 16;
    el.list.style.setProperty('--rows-min', `max(100%, ${total}px)`);
  }

  function renderHeader() {
    const cols = activeCols();
    el.head.innerHTML = cols.map((c) => {
      const sorted = S.sort.col === c;
      const cls = 'col-head' + (sorted ? ' sorted' + (S.sort.dir < 0 ? ' desc' : '') : '');
      return `<div class="${cls}" data-col="${c}" role="columnheader" aria-sort="${sorted ? (S.sort.dir > 0 ? 'ascending' : 'descending') : 'none'}">` +
        `<span class="lbl">${COLS[c]}</span>${sorted ? ui('i-chev-down', 'i sort-ind') : ''}<span class="col-resizer" data-col="${c}"></span></div>`;
    }).join('');
    // chevron-down rotated = up arrow for ascending
    $$('.sort-ind', el.head).forEach((s) => { s.style.transform = S.sort.dir > 0 ? 'rotate(180deg)' : 'none'; });
  }

  function isCut(p) { return S.clip && S.clip.mode === 'cut' && S.clip.set.has(p); }
  // Finder "Show all filename extensions" off → hide the extension in displayed names (rename still edits the full name)
  // VoiceOver label for a row / tile: "report.pdf, PDF document, 2.1 MB, modified 11/17/2026, 10:40 AM, tags Red"
  function ariaLabel(e) {
    const t = tagCache.get(e.path);
    return [StromText.safe(e.name), e.kind || (e.isDir ? 'Folder' : 'File'), e.cloud === 'cloud' ? 'in iCloud, not downloaded' : '', e.isDir ? '' : fmtSize(e.size || 0), e.mtime ? 'modified ' + fmtDate(e.mtime) : '',
      t && t.length ? 'tags ' + t.map((x) => x.name).join(', ') : ''].filter(Boolean).join(', ');
  }
  function shownName(e) {
    if (showExtensions() || e.isDir || !e.ext) return e.name;
    const dot = e.name.lastIndexOf('.');
    return dot > 0 && e.name.slice(dot + 1).toLowerCase() === String(e.ext).toLowerCase() ? e.name.slice(0, dot) : e.name;
  }

  // iCloud Drive: item not downloaded (§15.3)
  const cloudBadge = (e) => (e.cloud === 'cloud' ? `<span class="cloud-badge" title="In iCloud — not downloaded">${ui('i-cloud-down')}</span>` : '');
  function rowHtml(e) {
    let cls = 'row';
    if (S.sel.has(e.path)) cls += ' selected';
    if (isCut(e.path)) cls += ' cut';
    if (e.hidden) cls += ' is-hidden';
    if (S.focus === e.path) cls += ' focus';
    const p = esc(e.path);
    const icon = I.svg(I.forEntry(e)) + (e.isSymlink ? '<svg class="lnk" aria-hidden="true"><use href="#ft-link"/></svg>' : '');
    const badge = e.archive ? '<svg class="arc" aria-hidden="true"><use href="#ft-arcbadge"/></svg>' : '';
    let h = `<div class="${cls}" data-path="${p}"${e.isDir ? ' data-dir="1"' : ''}${e.archive ? ' data-archive="1"' : ''} draggable="true" role="row" aria-selected="${S.sel.has(e.path)}" aria-label="${esc(ariaLabel(e))}">` +
      `<div class="cell c-name" role="gridcell" title="${esc(StromText.safe(e.name))}"><span class="ico">${icon}${badge}</span><span class="name">${nameHtml(e, StromText.has(e.name) ? undefined : shownName(e))}</span>${cloudBadge(e)}${tagDots(e.path)}</div>`;
    if (S.search || S.branch) {
      const d = dirname(e.path) || '/';
      const loc = S.branch && !S.search ? (e.dir !== undefined ? (e.dir && e.dir !== '.' ? e.dir : '·') : locLabel(d)) : locLabel(d);
      h += `<div class="cell c-loc" role="gridcell" title="${esc(d)}">${esc(loc)}</div>`;
    }
    h += `<div class="cell c-mtime" role="gridcell">${fmtDate(e.mtime)}</div>${!showKind() ? '' : `<div class="cell c-kind" role="gridcell">${esc(e.kind || '')}</div>`}` +
      `<div class="cell c-size" role="gridcell">${sizeCell(e)}</div></div>`;
    return h;
  }

  // Virtual list: every item is absolutely positioned inside .list-body (whose height covers all
  // items). Details view: one row per ROW_H. List / icons views: a grid of tiles (row-of-tiles
  // virtualization). Folders up to VIRTUAL_MIN items are rendered completely; bigger ones only
  // render the visible window plus a buffer. S.rows holds rendered items only.
  const ROW_H = 29, VIRTUAL_MIN = 300, BUF = 30;
  const ITEM = '.row, .tile';
  const rowTpl = document.createElement('template');
  let win = { start: 0, end: 0 };
  let lastRenderMs = 0;

  const isGrid = () => S.viewMode === 'list' || S.viewMode === 'icons';
  const iconSize = () => clamp(Math.round(+settingVal('iconSize') || 96), 48, 256);
  // tile geometry for the grid views: {tw, th, cols}
  function gridMetrics() {
    const w = Math.max(1, (el.list.clientWidth || 800) - 16);
    if (S.viewMode === 'icons') {
      const sz = iconSize();
      const base = sz + 40;
      const cols = Math.max(1, Math.floor(w / base));
      return { tw: Math.floor(w / cols), th: sz + 54, cols };
    }
    const tw = S.dual ? 220 : 260;
    return { tw, th: 28, cols: Math.max(1, Math.floor(w / tw)) };
  }
  function itemBox(i, gm) {
    if (!isGrid()) return { top: i * ROW_H, h: ROW_H };
    gm = gm || gridMetrics();
    return { top: Math.floor(i / gm.cols) * gm.th, left: 8 + (i % gm.cols) * gm.tw, h: gm.th, w: gm.tw };
  }

  function tileHtml(e) {
    let cls = 'tile' + (S.viewMode === 'icons' ? ' t-big' : ' t-small');
    if (S.sel.has(e.path)) cls += ' selected';
    if (isCut(e.path)) cls += ' cut';
    if (e.hidden) cls += ' is-hidden';
    if (S.focus === e.path) cls += ' focus';
    const p = esc(e.path);
    const iconId = e.archive ? 'ft-archive' : I.forEntry(e);
    const icon = I.svg(iconId) + (e.isSymlink ? '<svg class="lnk" aria-hidden="true"><use href="#ft-link"/></svg>' : '');
    const badge = e.archive ? '<svg class="arc" aria-hidden="true"><use href="#ft-arcbadge"/></svg>' : '';
    const thumb = S.viewMode === 'icons' ? thumbFor(e) : '';
    const tip = esc(StromText.safe(e.name) + (e.isDir ? '' : '\n' + (e.kind || '') + (e.size || e.size === 0 ? ' · ' + fmtSize(e.size) : '')) + '\n' + fmtDate(e.mtime));
    return `<div class="${cls}${thumb ? ' has-thumb' : ''}" data-path="${p}"${e.isDir ? ' data-dir="1"' : ''}${e.archive ? ' data-archive="1"' : ''} draggable="true" role="row" aria-selected="${S.sel.has(e.path)}" aria-label="${esc(ariaLabel(e))}" title="${tip}">` +
      `<span class="ico t-ico" aria-hidden="true">${icon}${badge}${thumb}</span><span class="c-name t-label" role="gridcell"><span class="name">${nameHtml(e, StromText.has(e.name) ? undefined : shownName(e))}</span>${cloudBadge(e)}${tagDots(e.path)}</span></div>`;
  }

  function renderList(opts = {}) {
    const t0 = performance.now();
    cancelRename(true);
    const base = S.search && typeof S.search.vfilter === 'function' ? S.entries.filter(S.search.vfilter) : S.entries;   // §19.5 entity page filters
    S.view = sortEntries(S.filter ? base.filter(filterFn(S.filter)) : base);
    const index = new Map();
    for (let i = 0; i < S.view.length; i++) index.set(S.view[i].path, i);
    S.index = index;
    const grid = isGrid();
    el.list.dataset.view = S.viewMode || 'details';
    el.list.classList.toggle('grid', grid);
    el.list.style.setProperty('--icon-size', iconSize() + 'px');
    applyColumnWidths();
    renderHeader();
    el.body.textContent = '';
    S.rows = new Map();
    win = { start: 0, end: 0 };
    if (grid) {
      const gm = gridMetrics();
      el.list._cols = gm.cols;
      el.body.style.height = (Math.ceil(S.view.length / gm.cols) * gm.th + 8) + 'px';
    } else el.body.style.height = (S.view.length * ROW_H) + 'px';
    el.list.classList.toggle('virtual', S.view.length > VIRTUAL_MIN);
    el.list.setAttribute('aria-rowcount', String(S.view.length + 1));
    el.list.classList.toggle('readonly', readOnly());
    if (!S.view.length) {
      el.empty.hidden = false;
      el.empty.textContent = S.filter && S.entries.length ? 'No items match the filter.' : S.search ? (S.search.virtual ? (S.search.virtual.empty || 'Nothing here yet.') : S.search.tag ? 'No items have this tag.' : 'No items match your search.') :
        S.branch ? 'There are no files in this folder or its subfolders.' : 'This folder is empty.';
    } else el.empty.hidden = true;
    if (opts.resetScroll) el.list.scrollTop = 0;
    if (opts.scroll !== undefined) el.list.scrollTop = opts.scroll;
    renderWindow(true);
    updateSelectionUI();
    lastRenderMs = performance.now() - t0;
  }

  function visibleRange() {
    const n = S.view.length;
    if (n <= VIRTUAL_MIN) return { start: 0, end: n };
    const top = el.list.scrollTop - el.body.offsetTop;
    const h = el.list.clientHeight || 800;
    if (isGrid()) {
      const gm = gridMetrics();
      const rows = Math.ceil(n / gm.cols), buf = S.viewMode === 'icons' ? 3 : 12;
      const r0 = clamp(Math.floor(top / gm.th) - buf, 0, rows), r1 = clamp(Math.ceil((top + h) / gm.th) + buf, 0, rows);
      return { start: r0 * gm.cols, end: Math.min(n, r1 * gm.cols) };
    }
    return {
      start: clamp(Math.floor(top / ROW_H) - BUF, 0, n),
      end: clamp(Math.ceil((top + h) / ROW_H) + BUF, 0, n)
    };
  }

  function renderWindow(force) {
    const { start, end } = visibleRange();
    if (!force && start === win.start && end === win.end) return;
    win = { start, end };
    // rows that must survive outside the window (inline rename, drag source)
    const pinned = new Set();
    if (S.renaming) pinned.add(S.renaming.path);
    if (S.dragSrc) for (const p of S.dragSrc) pinned.add(p);
    for (const [p, r] of S.rows) {
      const i = S.index.get(p);
      if (i === undefined || ((i < start || i >= end) && !pinned.has(p))) { r.remove(); S.rows.delete(p); }
    }
    let firstKept = Infinity;
    for (const [p] of S.rows) { const i = S.index.get(p); if (i >= start && i < end && i < firstKept) firstKept = i; }
    let html = '';
    const idxs = [];
    const grid = isGrid();
    const mk = grid ? tileHtml : rowHtml;
    for (let i = start; i < end; i++) {
      const e = S.view[i];
      if (!S.rows.has(e.path)) { html += mk(e); idxs.push(i); }
    }
    if (html) {
      rowTpl.innerHTML = html;
      const nodes = Array.from(rowTpl.content.children);
      const before = document.createDocumentFragment(), after = document.createDocumentFragment();
      const gm = grid ? gridMetrics() : null;
      nodes.forEach((r, k) => {
        const i = idxs[k];
        const b = itemBox(i, gm);
        r.style.top = b.top + 'px';
        r.id = `it${inS}_${i}`;
        r.setAttribute('aria-rowindex', String(i + 2));
        if (grid) { r.style.left = b.left + 'px'; r.style.width = b.w + 'px'; }
        S.rows.set(S.view[i].path, r);
        (i < firstKept ? before : after).append(r);
        if (grid && S.viewMode === 'icons' && !r.classList.contains('has-thumb')) observeThumb(r, S.view[i]);
      });
      el.body.prepend(before);
      el.body.append(after);
    }
    scheduleTags();
  }
  // grid views re-flow when the pane width changes the column count
  // The re-render runs on the next frame: changing layout inside the observer
  // callback makes browsers report "ResizeObserver loop completed with
  // undelivered notifications" (WebKit logs it as an error).
  const roPending = new Set();
  let roFrame = 0;
  const gridRO = window.ResizeObserver ? new ResizeObserver((items) => {
    for (const it of items) roPending.add(it.target);
    if (roFrame) return;
    roFrame = requestAnimationFrame(() => {
      roFrame = 0;
      const targets = [...roPending];
      roPending.clear();
      for (const target of targets) {
        const pp = P.find((p) => p.el.list === target);
        if (!pp) continue;
        onPane(pp.i, () => {
          if (!S.cur) return;
          if (isGrid() ? gridMetrics().cols !== el.list._cols : narrowList() !== el.list._narrow) rerenderKeepSelection();
        });
      }
    });
  }) : null;

  function entryOf(p) { const i = S.index.get(p); return i === undefined ? null : S.view[i]; }
  function selectedEntries() {
    if (!S.sel.size) return [];
    if (S.sel.size * 8 < S.view.length) {
      const idx = [];
      for (const p of S.sel) { const i = S.index.get(p); if (i !== undefined) idx.push(i); }
      return idx.sort((a, b) => a - b).map((i) => S.view[i]);
    }
    return S.view.filter((e) => S.sel.has(e.path));
  }

  // ------------------------------------------------------------------ thumbnails (icons view, /api/thumb)
  const THUMB_ANY = /Mac/i.test(navigator.platform || navigator.userAgent || '');   // qlmanage renders almost every type on macOS
  const THUMB_EXT = new Set('png jpg jpeg jpe gif bmp webp heic heif tif tiff avif ico icns psd svg pdf mp4 mov m4v avi mkv webm key pages numbers docx xlsx pptx doc xls ppt rtf'.split(' '));
  const THUMB_EXT_PLAIN = new Set('png jpg jpeg jpe gif'.split(' '));
  const thumbs = new Map();     // key -> blob URL ('' = no thumbnail)
  const thumbKey = (e) => `${e.path}|${e.mtime}|${e.size}|${thumbPx()}`;
  const thumbPx = () => (iconSize() * (window.devicePixelRatio || 1) > 128 ? 256 : 128);
  function wantsThumb(e) {
    if (!e || e.isDir || (e.isPackage && !THUMB_ANY)) return false;
    const x = (e.ext || '').toLowerCase();
    return THUMB_ANY ? (e.isPackage || THUMB_EXT.has(x)) : THUMB_EXT_PLAIN.has(x);
  }
  function thumbFor(e) {
    const u = thumbs.get(thumbKey(e));
    return u ? `<img class="thumb" alt="" draggable="false" src="${u}">` : '';
  }
  const thumbIO = window.IntersectionObserver ? new IntersectionObserver((items) => {
    for (const it of items) if (it.isIntersecting) { thumbIO.unobserve(it.target); queueThumb(it.target); }
  }, { rootMargin: '300px 0px' }) : null;
  function observeThumb(tile, e) {
    if (!wantsThumb(e) || thumbs.get(thumbKey(e)) === '') return;
    tile._entry = e;
    if (thumbIO) thumbIO.observe(tile); else queueThumb(tile);
  }
  const thumbQueue = [];
  let thumbActive = 0;
  function queueThumb(tile) { thumbQueue.push(tile); pumpThumbs(); }
  function pumpThumbs() {
    while (thumbActive < 4 && thumbQueue.length) {
      const tile = thumbQueue.shift();
      const e = tile._entry;
      if (!tile.isConnected || !e) continue;
      const key = thumbKey(e);
      if (thumbs.has(key)) { applyThumb(tile, thumbs.get(key)); continue; }
      thumbActive++;
      const url = '/api/thumb?' + new URLSearchParams({ path: e.path, size: thumbPx(), t: TOKEN, m: e.mtime || 0 }).toString();
      fetch(url, { cache: 'default' }).then((r) => (r.ok ? r.blob() : null)).then((b) => {
        const u = b && b.size && /^image\//.test(b.type || 'image/') ? URL.createObjectURL(b) : '';
        thumbs.set(key, u);
        if (thumbs.size > 600) {   // simple LRU: drop the oldest
          const [k0, u0] = thumbs.entries().next().value;
          thumbs.delete(k0);
          if (u0) setTimeout(() => URL.revokeObjectURL(u0), 30000);
        }
        // the tile may have been re-rendered meanwhile: apply to whatever shows this path now
        for (const p of P) { const t2 = p.el.body.querySelector(`.tile[data-path="${cssEsc(e.path)}"]`); if (t2) applyThumb(t2, u); }
      }).catch(() => thumbs.set(key, '')).finally(() => { thumbActive--; pumpThumbs(); });
    }
  }
  function applyThumb(tile, u) {
    if (!u || tile.classList.contains('has-thumb')) return;
    const img = document.createElement('img');
    img.className = 'thumb'; img.alt = ''; img.draggable = false;
    img.addEventListener('load', () => tile.classList.add('has-thumb'), { once: true });
    img.src = u;
    $('.t-ico', tile).append(img);
  }
  const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));

  // ------------------------------------------------------------------ Finder tags (colour dots, §11.2)
  const TAG_COLORS = ['none', 'gray', 'green', 'purple', 'blue', 'yellow', 'red', 'orange'];
  const TAG_NAMES = { gray: 'Gray', green: 'Green', purple: 'Purple', blue: 'Blue', yellow: 'Yellow', red: 'Red', orange: 'Orange' };
  const tagCache = new Map();   // path -> [{name,color}] for the current listing
  let tagsDisabled = false;
  function normTag(t) {
    if (!t) return null;
    if (typeof t === 'string') { const [name, c] = t.split('\n'); return { name, color: tagColor(c) }; }
    return { name: String(t.name || ''), color: tagColor(t.color !== undefined ? t.color : t.colorIndex) };
  }
  function tagColor(c) {
    if (c === undefined || c === null || c === '') return 'none';
    if (typeof c === 'number' || /^\d+$/.test(String(c))) return TAG_COLORS[+c] || 'none';
    const s = String(c).toLowerCase();
    return TAG_COLORS.includes(s) ? s : (s === 'grey' ? 'gray' : 'none');
  }
  const tagsOn = () => !tagsDisabled && settingVal('showTags') !== false && !!(FINDER && FINDER.available !== false);
  function tagDots(p) {
    if (!tagsOn()) return '';
    const t = tagCache.get(p);
    if (!t || !t.length) return '<span class="tags"></span>';
    const shown = t.filter((x) => x.color !== 'none').slice(0, 3);
    const title = esc(t.map((x) => x.name).join(', '));
    return `<span class="tags" title="${title}">${(shown.length ? shown : t.slice(0, 1)).map((x) => `<i class="tag-dot tc-${x.color}"></i>`).join('')}</span>`;
  }
  let tagTimer = 0;
  function scheduleTags() {
    if (!tagsOn()) return;
    clearTimeout(tagTimer);
    tagTimer = setTimeout(fetchVisibleTags, 60);
  }
  async function fetchVisibleTags() {
    if (!tagsOn()) return;
    const want = [];
    for (const p of P) onPane(p.i, () => { for (const path of S.rows.keys()) if (!tagCache.has(path) && !isArchivePath(path)) want.push(path); });
    if (!want.length) return;
    for (const path of want) tagCache.set(path, []);   // mark as requested
    for (let i = 0; i < want.length; i += 500) {
      const chunk = want.slice(i, i + 500);
      let d;
      try { d = await apiPost('/api/tags', { paths: chunk }); }
      catch (e) { if (e.status === 404 || e.status === 501) tagsDisabled = true; for (const path of chunk) tagCache.delete(path); return; }
      const map = new Map();
      if (d && d.tags && !Array.isArray(d.tags)) for (const [k, v] of Object.entries(d.tags)) map.set(k, v);
      else if (d && Array.isArray(d.results)) for (const r of d.results) map.set(r.path, r.tags);
      for (const path of chunk) {
        const t = (map.get(path) || []).map(normTag).filter((x) => x && x.name);
        tagCache.set(path, t);
        if (t.length) paintTags(path);
      }
    }
  }
  function paintTags(path) {
    for (const p of P) {
      const r = p.el.body.querySelector(`[data-path="${cssEsc(path)}"]`);
      if (!r) continue;
      const old = $('.tags', r);
      const tpl = document.createElement('template');
      tpl.innerHTML = tagDots(path);
      if (old) old.replaceWith(tpl.content); else { const n = $('.c-name', r); if (n) n.append(tpl.content); }
    }
  }

  // ------------------------------------------------------------------ selection
  function updateSelectionUI() {
    for (const [p, r] of S.rows) {
      const on = S.sel.has(p);
      r.classList.toggle('selected', on);
      r.setAttribute('aria-selected', on ? 'true' : 'false');
      r.classList.toggle('focus', S.focus === p);
    }
    const fr = S.focus && S.rows.get(S.focus);
    if (fr) el.list.setAttribute('aria-activedescendant', fr.id); else el.list.removeAttribute('aria-activedescendant');
    updateStatus();
    updateCommands();
    schedulePreview();
    scheduleSaveTabs();
    if (!bg) emitSelection();
  }
  // §19.5 the Related panel follows the selection (strom:selection, coalesced per frame)
  let selEvtPending = false;
  function emitSelection() {
    if (selEvtPending) return;
    selEvtPending = true;
    requestAnimationFrame(() => { selEvtPending = false; document.dispatchEvent(new CustomEvent('strom:selection')); });
  }
  function setSelection(paths, focus, anchor) {
    S.sel = new Set(paths);
    if (focus !== undefined) S.focus = focus;
    if (anchor !== undefined) S.anchor = anchor;
    updateSelectionUI();
  }
  function selectRange(fromPath, toPath, additive) {
    const a = S.index.get(fromPath), b = S.index.get(toPath);
    if (a === undefined || b === undefined) { setSelection([toPath], toPath, toPath); return; }
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const set = additive ? new Set(S.sel) : new Set();
    for (let i = lo; i <= hi; i++) set.add(S.view[i].path);
    S.sel = set; S.focus = toPath;
    updateSelectionUI();
  }
  function scrollRowIntoView(p) {
    const i = S.index.get(p);
    if (i === undefined) return;
    const headH = isGrid() ? 0 : el.head.offsetHeight;
    const b = itemBox(i);
    const top = el.body.offsetTop + b.top, bottom = top + b.h - 1;
    const stH = el.status ? el.status.offsetHeight : 0;
    const viewTop = el.list.scrollTop + headH, viewBottom = el.list.scrollTop + el.list.clientHeight - stH;
    if (top < viewTop) el.list.scrollTop = top - headH - 2;
    else if (bottom > viewBottom) el.list.scrollTop = bottom - el.list.clientHeight + stH + 4;
    renderWindow();
  }
  function moveFocusTo(idx, extend) {
    if (!S.view.length) return;
    idx = clamp(idx, 0, S.view.length - 1);
    const p = S.view[idx].path;
    if (extend && S.anchor && S.index.has(S.anchor)) selectRange(S.anchor, p, false);
    else setSelection([p], p, p);
    scrollRowIntoView(p);
  }

  // ------------------------------------------------------------------ views (details / list / icons)
  function setView(v, opts = {}) {
    if (!VIEWS.includes(v)) return S.viewMode;
    if (opts.persist !== false) store.set('view', v);
    if (v === S.viewMode) return v;
    S.viewMode = v;
    document.body.dataset.view = v;
    for (const p of P) onPane(p.i, () => { if (S.cur) rerenderKeepSelection(); });
    updateViewMenu();
    return v;
  }
  function applyIconSize() {
    const sz = iconSize();
    const r = $('#icon-size');
    if (r && +r.value !== sz) r.value = sz;
    if (S.viewMode === 'icons') for (const p of P) onPane(p.i, () => { if (S.cur) rerenderKeepSelection(); });
  }
  function stepIconSize(dir) {
    if (S.viewMode !== 'icons') { setView('icons'); return; }
    const steps = [48, 64, 80, 96, 128, 160, 192, 256];
    const cur = iconSize();
    let i = steps.findIndex((s) => s >= cur);
    if (i < 0) i = steps.length - 1;
    const next = dir > 0 ? steps[Math.min(steps.length - 1, steps[i] > cur ? i : i + 1)] : steps[Math.max(0, i - 1)];
    setSettings({ iconSize: next });
  }
  function updateViewMenu() {
    for (const b of $$('.view-opt')) {
      const on = b.dataset.view === S.viewMode;
      b.classList.toggle('checked', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    const ic = $('#cmd-view .view-ico use');
    if (ic) ic.setAttribute('href', { details: '#i-view-details', list: '#i-view-list', icons: '#i-view-icons' }[S.viewMode] || '#i-view-details');
    const row = $('#view-menu .vm-size');
    if (row) row.classList.toggle('disabled', S.viewMode !== 'icons');
  }

  // rubber-band selection: drag on empty space (all views)
  function startRubber(e) {
    const L = el.list, B = el.body, pi = inS;
    const bodyPt = (cx, cy) => { const r = B.getBoundingClientRect(); return { x: cx - r.left, y: cy - r.top }; };
    const p0 = bodyPt(e.clientX, e.clientY);
    const base = (e.metaKey || e.ctrlKey || e.shiftKey) ? new Set(S.sel) : new Set();
    const toggle = e.metaKey || e.ctrlKey;
    let band = null, last = { x: e.clientX, y: e.clientY }, raf = 0, scrollTimer = 0;
    const hit = (x0, y0, x1, y1) => {
      const out = [];
      const n = S.view.length;
      if (!n) return out;
      if (isGrid()) {
        const gm = gridMetrics();
        const r0 = Math.max(0, Math.floor(y0 / gm.th)), r1 = Math.floor(y1 / gm.th);
        const c0 = Math.max(0, Math.floor((x0 - 8) / gm.tw)), c1 = Math.min(gm.cols - 1, Math.floor((x1 - 8) / gm.tw));
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
          const i = r * gm.cols + c;
          if (i >= n) break;
          // inner box of the tile (ignore the gutter)
          const lx = 8 + c * gm.tw, ty = r * gm.th;
          if (x1 < lx + 6 || x0 > lx + gm.tw - 6 || y1 < ty + 4 || y0 > ty + gm.th - 4) continue;
          out.push(i);
        }
      } else {
        const w = B.clientWidth;
        if (x1 < 8 || x0 > w - 8) return out;
        for (let i = Math.max(0, Math.floor(y0 / ROW_H)); i <= Math.min(n - 1, Math.floor(y1 / ROW_H)); i++) out.push(i);
      }
      return out;
    };
    const update = () => {
      raf = 0;
      onPane(pi, () => {
        const p1 = bodyPt(last.x, last.y);
        const x0 = Math.min(p0.x, p1.x), y0 = Math.min(p0.y, p1.y), x1 = Math.max(p0.x, p1.x), y1 = Math.max(p0.y, p1.y);
        if (!band) {
          if (Math.abs(p1.x - p0.x) < 4 && Math.abs(p1.y - p0.y) < 4) return;
          band = document.createElement('div');
          band.className = 'rubber';
          B.append(band);
          document.body.classList.add('rubbering');
        }
        Object.assign(band.style, { left: x0 + 'px', top: y0 + 'px', width: (x1 - x0) + 'px', height: (y1 - y0) + 'px' });
        const sel = new Set(base);
        let focus = null;
        for (const i of hit(x0, y0, x1, y1)) {
          const pth = S.view[i].path;
          if (toggle && base.has(pth)) sel.delete(pth); else sel.add(pth);
          focus = pth;
        }
        S.sel = sel;
        if (focus) { S.focus = focus; if (!S.anchor || !toggle) S.anchor = focus; }
        updateSelectionUI();
      });
    };
    const autoScroll = () => {
      const r = L.getBoundingClientRect();
      const edge = 28;
      let dy = 0;
      if (last.y < r.top + edge + (isGrid() ? 0 : 30)) dy = -Math.ceil((r.top + edge - last.y) / 3) - 4;
      else if (last.y > r.bottom - edge) dy = Math.ceil((last.y - (r.bottom - edge)) / 3) + 4;
      if (dy) { L.scrollTop += dy; if (!raf) raf = requestAnimationFrame(update); }
    };
    const move = (ev) => { last = { x: ev.clientX, y: ev.clientY }; if (!raf) raf = requestAnimationFrame(update); };
    const up = () => {
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      clearInterval(scrollTimer);
      if (raf) { cancelAnimationFrame(raf); update(); }
      if (band) { band.remove(); suppressNextClick = true; setTimeout(() => { suppressNextClick = false; }, 0); }
      document.body.classList.remove('rubbering');
    };
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
    scrollTimer = setInterval(autoScroll, 30);
  }
  let suppressNextClick = false;

  // ------------------------------------------------------------------ status & chrome
  let sizesProgress = null;   // {pane, done, total}
  function updateStatus() {
    const n = S.view.length;
    let h = '';
    if (readOnly()) h += `<span class="st-part st-ro">${ui('i-lock')}Archive – read-only</span>`;
    h += `<span class="st-part">${esc(itemsText(n))}${(S.search && S.search.truncated) || (S.branch && S.branchTruncated) ? ' (showing the first results only)' : ''}</span>`;
    if (S.filter) h += `<span class="st-part st-filter">${ui('i-filter')}Filter: ${esc(S.filter)} (${fmtNum(S.view.length)} of ${fmtNum(S.entries.length)})</span>`;
    if (S.branch && !S.search) h += `<span class="st-part st-dim">${ui('i-branch')}Flat view</span>`;
    if (sizesProgress && sizesProgress.pane === inS) h += `<span class="st-part st-dim">Calculating sizes ${sizesProgress.done}/${sizesProgress.total}…</span>`;
    const sel = selectedEntries();
    if (sel.length) {
      const files = sel.filter((e) => !e.isDir);
      const size = files.reduce((s, e) => s + (e.size || 0), 0);
      h += `<span class="st-part">${esc(selText(sel.length))}${files.length ? ' (' + esc(fmtSize(size)) + ')' : ''}</span>`;
    }
    if (S.clip && S.clip.paths.length) {
      h += `<span class="st-part st-dim">${S.clip.mode === 'cut' ? 'Cut' : 'Copied'}: ${esc(itemsText(S.clip.paths.length))}</span>`;
    }
    el.status.innerHTML = h;
  }
  function updateCommands() {
    if (bg) return;
    const n = S.sel.size, ro = readOnly();
    const selRo = n > 0 && [...S.sel].some(isArchivePath);
    cmd.cut.disabled = n === 0 || ro || selRo;
    cmd.copy.disabled = n === 0;
    cmd.rename.disabled = n !== 1 || ro || selRo;
    cmd.trash.disabled = n === 0 || ro || selRo;
    cmd.paste.disabled = !canPaste() || ro;
    cmd['new-folder'].disabled = ro;
    cmd['new-file'].disabled = ro;
    cmd['new-template'].disabled = ro;
    cmd.multirename.disabled = ro;
    cmd.undo.disabled = !S.undo.length;
    cmd.undo.title = S.undo.length ? `Undo ${S.undo[0].label} (⌘Z)` : 'Undo (⌘Z) — nothing to undo';
    cmd.dual.setAttribute('aria-pressed', S.dual ? 'true' : 'false');
    cmd.branch.setAttribute('aria-checked', S.branch ? 'true' : 'false');
    cmd.branch.classList.toggle('checked', !!S.branch);
  }
  function updateChrome() {
    scheduleWatch();
    renderPaneHead();
    if (bg) return;
    el.back.disabled = !(S.hIndex > 0 || S.search);
    el.forward.disabled = !(S.hIndex < S.history.length - 1);
    el.up.disabled = !S.parent && !S.search;
    cmd.hidden.setAttribute('aria-pressed', showHidden() ? 'true' : 'false');
    cmd.preview.setAttribute('aria-pressed', S.preview ? 'true' : 'false');
    const name = displayName(S.cur);
    document.title = name;
    renderScope();
    updateScopeVisibility();
    el.addrIcon.innerHTML = I.svg(S.search ? (S.search.virtual ? (S.search.virtual.icon || 'ft-search') : 'ft-search') : folderIcon(S.cur));
    el.address.title = S.cur;
    el.address.classList.toggle('readonly', readOnly());
    updateCommands();
    markQuickCurrent();
    renderTabs();
    scheduleSaveTabs();
    document.dispatchEvent(new CustomEvent('strom:view', { detail: { virtual: S.search && S.search.virtual ? S.search.virtual : null, cur: S.cur } }));
  }

  // ------------------------------------------------------------------ navigation
  async function navigate(path, opts = {}) {
    if (!path) return false;
    const pi = opts.pane !== undefined && P[opts.pane] ? opts.pane : inS;
    const seq = onPane(pi, () => ++S.navSeq);
    setLoading(true);
    let data;
    try {
      // visit=1: a user navigation (Strom Mind learns where you work, §19.18) — not for
      // walking up after a folder vanished or for tabs restored at launch
      const q = { path, hidden: hiddenParam() };
      if (opts.visit !== false && opts.history !== false) q.visit = '1';
      data = await apiGet('/api/list', q);
    } catch (e) {
      setLoading(false);
      return onPane(pi, () => {
        if (seq !== S.navSeq) return null;   // superseded by a newer navigation
        S.lastNavError = e;
        if (!opts.quiet) toastError(e);
        return false;
      });
    }
    setLoading(false);
    return onPane(pi, () => applyNav(data, seq, opts));
  }
  // "New windows open: Last folder" (settings key lastPath), written a moment after you stop navigating
  let lastPathTimer = 0;
  function rememberLastPath(path) {
    clearTimeout(lastPathTimer);
    if (!path || path.charAt(0) !== '/' || isArchivePath(path)) return;
    lastPathTimer = setTimeout(() => {
      if (S.cur !== path || S.search || settingVal('lastPath') === path) return;
      setSettings({ lastPath: path }, { quiet: true });
    }, 2000);
  }
  // synchronous tail of navigate(); runs with the target pane swapped in
  function applyNav(data, seq, opts) {
    if (seq !== S.navSeq) return null;
    if (!bg) closeMenus();
    const prev = S.cur;
    const leftSearch = !!(S.search && S.hIndex >= 0 && opts.hIndex === undefined);
    if (S.search && S.hIndex >= 0) S.hq[S.hIndex] = S.search.q;   // Back returns to these results
    if (S.search) { S.search = null; S.searchSeq++; }
    if (!bg) { if (el.search.value) { S.searchSeq++; el.search.value = ''; } el.searchClear.hidden = true; }
    else if (activeTab()) activeTab().searchText = '';
    S.cur = data.path; S.parent = data.parent; S.entries = data.entries || [];
    if (prev !== S.cur) { S.branch = false; setFilter('', false); }
    if (activeTab()) { activeTab().loaded = true; activeTab().cur = S.cur; }
    if (opts.hIndex !== undefined) S.hIndex = opts.hIndex;
    else if (opts.history !== false && (S.history[S.hIndex] !== S.cur || leftSearch)) {
      S.history.splice(S.hIndex + 1);
      for (const k of Object.keys(S.hq)) if (+k > S.hIndex) delete S.hq[k];
      S.history.push(S.cur);
      S.hIndex = S.history.length - 1;
    }
    S.sel = new Set(); S.anchor = null; S.focus = null;
    let select = opts.select;
    if (!select && prev && dirname(prev) === S.cur) select = [prev];
    if (select) {
      const ok = select.filter((p) => S.entries.some((e) => e.path === p));
      if (ok.length) { S.sel = new Set(ok); S.focus = S.anchor = ok[0]; }
    }
    renderList(opts.scroll !== undefined ? { scroll: opts.scroll } : { resetScroll: true });
    if (S.focus) scrollRowIntoView(S.focus);
    addRecent(S.cur);
    renderBreadcrumb();
    updateChrome();
    if (!bg) {
      if (prev !== S.cur) announce(`${displayName(S.cur)}, ${itemsText(S.entries.length)}`);
      rememberLastPath(S.cur);
      syncTree(S.cur);
      if (opts.focusList !== false && !el.nav.contains(document.activeElement) && document.activeElement !== el.addrInput && !modalOpen()) el.list.focus({ preventScroll: true });
    }
    return true;
  }

  function goBack() {
    if (S.search) { exitSearch(); return; }
    if (S.hIndex > 0) histGo(S.hIndex - 1);
  }
  function goForward() {
    if (S.hIndex < S.history.length - 1) histGo(S.hIndex + 1);
  }
  // history step; re-runs the search that was active at that entry
  async function histGo(i) {
    const q = S.hq[i];
    const ok = await navigate(S.history[i], { hIndex: i });
    if (ok && q && S.hIndex === i) {
      el.search.value = q;
      el.searchClear.hidden = false;
      runSearch(q);
    }
  }
  function goUp() {
    if (S.search) { exitSearch(); return; }
    if (S.parent) navigate(S.parent);
  }

  // query for the current listing mode (plain folder, branch view or search)
  function listRequest() {
    if (S.search && S.search.virtual) return ['virtual', S.search.virtual];
    if (S.search && S.search.smart) return ['/api/smart/run', Object.assign({}, S.search.smart)];
    if (S.search) return ['/api/search', searchParams(S.search.q, S.search.content)];
    if (S.branch) return ['/api/list', { path: S.cur, hidden: hiddenParam(), recursive: '1', limit: 20000 }];
    return ['/api/list', { path: S.cur, hidden: hiddenParam() }];
  }
  const entriesSig = (arr) => { let h = arr.length + ':'; for (const e of arr) h += e.path + '|' + e.mtime + '|' + e.size + '|' + (e.cloud || '') + '\n'; return h; };

  async function refresh(opts = {}) {
    const pi = opts.pane !== undefined && P[opts.pane] ? opts.pane : inS;
    if (onPane(pi, () => !!(S.search && S.search.tag))) return;   // tag results are a snapshot (re-run from the sidebar)
    const st = onPane(pi, () => S.cur ? {
      seq: S.navSeq, req: listRequest(), search: !!S.search, branch: !!S.branch, cur: S.cur,
      keep: opts.select ? new Set(opts.select) : new Set(S.sel),
      focus: opts.select ? opts.select[0] : S.focus
    } : null);
    if (!st) return;
    let d;
    try {
      d = st.req[0] === 'virtual' ? await st.req[1].load() : await apiGet(st.req[0], st.req[1]);
    } catch (e) {
      if (onPane(pi, () => st.seq !== S.navSeq || st.cur !== S.cur)) return;
      if ((e.status === 404 || e.status === 400) && !st.search) {
        // current folder disappeared: walk up to the nearest existing ancestor
        let p = dirname(st.cur);
        while (p) { if ((await navigate(p, { history: false, pane: pi, quiet: true })) !== false) return; p = dirname(p); }
      }
      if (!opts.silent) toastError(e);
      return;
    }
    onPane(pi, () => {
      // st.cur check: a refresh started while a navigation was in flight saw the old folder
      // with the new seq; its late answer must not overwrite the new folder's listing
      if (st.seq !== S.navSeq || st.cur !== S.cur || st.search !== !!S.search || st.branch !== !!S.branch) return;
      const entries = d.entries || [];
      if (!st.search && !st.branch) S.parent = d.parent;
      if (st.search) { S.search.truncated = !!d.truncated; if (d.engine) S.search.engine = d.engine; }
      if (st.branch) S.branchTruncated = !!d.truncated;
      // live refreshes (SSE / focus) of an unchanged folder must not disturb the view or an inline rename
      if (opts.silent && !opts.select && entriesSig(entries) === entriesSig(S.entries)) return;
      if (S.renaming && opts.silent) { S.renaming.stale = true; return; }
      const scroll = el.list.scrollTop;
      S.entries = entries;
      const present = new Set(entries.map((e) => e.path));
      S.sel = new Set([...st.keep].filter((p) => present.has(p)));
      S.focus = st.focus && present.has(st.focus) ? st.focus : (S.sel.size ? [...S.sel][0] : null);
      if (opts.select) S.anchor = S.focus;
      else if (S.anchor && !present.has(S.anchor)) S.anchor = S.focus;
      renderList({ scroll });
      if (opts.select && S.focus) scrollRowIntoView(S.focus);
      updateChrome();
    });
  }

  async function fullRefresh() {
    await Promise.all(P.map((p) => (p.i === inS || S.dual ? refresh({ pane: p.i }) : null)));
    reloadTreeNodes([S.cur]);
  }
  // refresh every visible pane except `except` (after a mutation in the active pane)
  function refreshOthers(except = inS) {
    if (!S.dual) return;
    for (const p of P) if (p.i !== except) refresh({ pane: p.i, silent: true });
  }

  // ------------------------------------------------------------------ open
  async function openEntries(entries) {
    if (!entries.length) return;
    if (entries.length === 1 && entries[0].archive && !isArchivePath(entries[0].path)) { navigate(entries[0].path + '!/'); return; }
    // QA2-20: an archive inside an archive can't be browsed in place
    if (entries.length === 1 && !entries[0].isDir && isArchivePath(entries[0].path) && (entries[0].archive || isArcFile(entries[0].name))) {
      toast('Nested archives can’t be browsed — copy it out of the archive first', 'info', 5000);
      return;
    }
    const files = entries.filter((e) => !e.isDir);
    if (!files.length) { navigate(entries[0].path); return; }
    for (const f of files) {
      try { await apiPost('/api/open', { path: f.path }); } catch (e) { toastError(e); break; }
    }
  }

  // ------------------------------------------------------------------ breadcrumb
  function renderBreadcrumb() {
    if (bg) return;
    closeMenu(el.crumbMenu);
    const bc = el.bc;
    bc.textContent = '';
    if (S.search) {
      const c = document.createElement('span');
      c.className = 'crumb search-crumb';
      c.dataset.path = S.cur;
      c.innerHTML = `<span>${S.search.virtual ? esc(S.search.virtual.crumb || S.search.virtual.name || '') : S.search.smart ? `${I.svg('ft-smart')}Smart Folder “${esc(S.search.smartName || '')}”` : S.search.tag ? `Tagged “${esc(S.search.tag)}”` : `${S.search.content ? 'Files containing' : 'Search results for'} “${esc(S.search.q)}” in ${esc(displayName(S.cur))}`}</span>` +
        (!S.search.tag && S.search.engine === 'spotlight' ? `<span class="search-engine" title="Results from the Spotlight index">via Spotlight</span>` : '');
      bc.append(c);
      if (!S.search.tag && !S.search.smart && !S.search.virtual && smartApi) {
        // §17.5: keep this search as a Smart Folder
        const b = document.createElement('button');
        b.type = 'button'; b.id = 'search-save'; b.className = 'search-save';
        b.title = 'Save this search as a Smart Folder';
        b.innerHTML = ui('i-smart') + '<span>Save</span>';
        b.setAttribute('aria-label', 'Save as Smart Folder');
        bc.append(b);
      }
      if (S.search.smart || S.search.tag || S.search.virtual) {
        // a visible way out of a Smart Folder / tag / meaning view (Esc does the same)
        const x = document.createElement('button');
        x.type = 'button'; x.id = 'search-close'; x.className = 'search-close';
        const what = S.search.smart ? 'Smart Folder' : S.search.tag ? 'tag view' : 'this view';
        x.title = `Close ${what} (Esc)`;
        x.setAttribute('aria-label', `Close ${what}`);
        x.innerHTML = ui('i-close') + '<span>Close</span>';
        bc.append(x);
      }
      const ro = $('.crumb-ro', el.address);
      if (ro) ro.remove();
      return;
    }
    for (const p of ancestors(S.cur)) {
      const c = document.createElement('button');
      c.type = 'button'; c.tabIndex = -1;
      c.className = 'crumb' + (isArchiveRoot(p) ? ' crumb-archive' : ''); c.dataset.path = p; c.title = p;
      c.innerHTML = (isArchiveRoot(p) ? I.svg('ft-archive') : '') + `<span>${esc(displayName(p))}</span>`;
      const s = document.createElement('button');
      s.type = 'button'; s.tabIndex = -1;
      s.className = 'crumb-sep'; s.dataset.path = p;
      s.setAttribute('aria-label', `Subfolders of ${displayName(p)}`);
      s.title = `Subfolders of ${displayName(p)}`;
      s.innerHTML = ui('i-chev-right');
      bc.append(c, s);
    }
    collapseBreadcrumb();
  }
  function collapseBreadcrumb() {
    const bc = el.bc;
    const ro = $('.crumb-ro', el.address);
    if (readOnly() && !S.search) {
      if (!ro) { const b = document.createElement('span'); b.className = 'crumb-ro'; b.title = 'Archives are read-only'; b.innerHTML = ui('i-lock') + '<span>Read-only</span>'; el.bc.after(b); }
    } else if (ro) ro.remove();
    const old = $('.crumb-overflow', bc);
    if (old) old.remove();
    $$('.crumb, .crumb-sep', bc).forEach((n) => { n.hidden = false; });
    if (bc.scrollWidth <= bc.clientWidth + 1) return;
    const ov = document.createElement('button');
    ov.type = 'button'; ov.tabIndex = -1; ov.className = 'crumb-overflow'; ov.title = 'More locations';
    ov.innerHTML = ui('i-chev-left2');
    bc.prepend(ov);
    const crumbs = $$('.crumb', bc);
    const hiddenPaths = [];
    for (let i = 0; i < crumbs.length - 1 && bc.scrollWidth > bc.clientWidth + 1; i++) {
      crumbs[i].hidden = true;
      crumbs[i].nextElementSibling.hidden = true;
      hiddenPaths.push(crumbs[i].dataset.path);
    }
    ov.dataset.paths = JSON.stringify(hiddenPaths);
  }

  async function openCrumbMenu(sep) {
    if (sep.classList.contains('open')) { closeMenus(); return; }
    closeMenus();
    const path = sep.dataset.path;
    sep.classList.add('open');
    let data;
    try { data = await apiGet('/api/tree', { path, hidden: hiddenParam() }); } catch (e) { sep.classList.remove('open'); toastError(e); return; }
    if (!sep.isConnected || !sep.classList.contains('open')) return;
    const onPath = S.cur;
    const items = sortByDisplay(data.children || []).map((c) => ({
      path: c.path, label: displayName(c.path), icon: folderIcon(c.path), colored: true,
      bold: isUnder(onPath, c.path)
    }));
    const r = sep.getBoundingClientRect();
    showMenu(el.crumbMenu, items.length ? items : [{ empty: 'No subfolders' }], r.left - 4, r.bottom + 4, {
      itemClass: 'crumb-menu-item', onClose: () => sep.classList.remove('open'),
      onPick: (it) => navigate(it.path)
    });
  }
  function openOverflowMenu(btn) {
    if (btn.classList.contains('open')) { closeMenus(); return; }
    closeMenus();
    const paths = JSON.parse(btn.dataset.paths || '[]').reverse();
    btn.classList.add('open');
    const r = btn.getBoundingClientRect();
    showMenu(el.crumbMenu, paths.map((p) => ({ path: p, label: displayName(p), icon: folderIcon(p), colored: true })), r.left - 4, r.bottom + 4, {
      itemClass: 'crumb-menu-item', onClose: () => btn.classList.remove('open'), onPick: (it) => navigate(it.path)
    });
  }

  el.bc.addEventListener('click', (e) => {
    if (e.target.closest('#search-save')) { e.stopPropagation(); saveSearchAsSmart(); return; }
    if (e.target.closest('#search-close')) { e.stopPropagation(); closeResultView(); el.list.focus({ preventScroll: true }); return; }
    const sep = e.target.closest('.crumb-sep');
    if (sep) { e.stopPropagation(); openCrumbMenu(sep); return; }
    const ov = e.target.closest('.crumb-overflow');
    if (ov) { e.stopPropagation(); openOverflowMenu(ov); return; }
    const c = e.target.closest('.crumb');
    if (c) {
      e.stopPropagation();
      if (c.classList.contains('search-crumb')) return;
      if (c.dataset.path === S.cur && !S.search) refresh(); else navigate(c.dataset.path);
    }
  });
  el.address.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.crumb, .crumb-sep, .crumb-overflow, #address-input, .addr-icon, #search-save, #search-close')) return;
    e.preventDefault();
    editAddress();
  });

  // ------------------------------------------------------------------ address editing
  let addrBusy = false;
  function editAddress() {
    closeMenus();
    cancelRename();
    el.address.classList.add('editing');
    el.addrInput.hidden = false;
    el.addrInput.value = S.cur || '';
    el.addrInput.focus();
    el.addrInput.select();
  }
  function cancelAddress() {
    el.address.classList.remove('editing');
    el.addrInput.hidden = true;
  }
  el.addrInput.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = el.addrInput.value.trim();
      if (!v) return;
      addrBusy = true;
      const ok = await navigateAddress(resolveAddress(v));
      addrBusy = false;
      if (ok) { cancelAddress(); el.list.focus({ preventScroll: true }); }
      else { el.addrInput.focus(); el.addrInput.select(); }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelAddress();
      el.list.focus({ preventScroll: true });
    }
  });
  // relative input (sub, ./sub, ../x) resolves against the current folder (QA-09)
  function resolveAddress(v) {
    if (v.charAt(0) === '/' || v === '~' || v.startsWith('~/') || !S.cur) return v;
    const out = [];
    for (const seg of (S.cur + '/' + v).split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop(); else out.push(seg);
    }
    return '/' + out.join('/');
  }
  // a file path opens its folder with the file selected (QA-09)
  async function navigateAddress(p) {
    const r = await navigate(p, { focusList: false, quiet: true });
    if (r !== false) return r;
    const err = S.lastNavError;
    let info = null;
    try { info = await apiGet('/api/info', { path: p }); } catch (e) { info = null; }
    if (info && info.entry && !info.entry.isDir && dirname(info.entry.path)) {
      return navigate(dirname(info.entry.path), { focusList: false, select: [info.entry.path] });
    }
    if (err) toastError(err);
    return false;
  }
  el.addrInput.addEventListener('blur', () => { if (!addrBusy) cancelAddress(); });

  // ------------------------------------------------------------------ search
  let searchTimer = null;
  el.search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = el.search.value.trim();
    el.searchClear.hidden = !el.search.value;
    if (searchScope === 'ask') return;   // §19.5 Ask runs on Enter only (it may call a model)
    if (q.length < 2) { if (S.search) exitSearch({ keepInput: true }); else S.searchSeq++; return; }
    searchTimer = setTimeout(() => runSearch(q), 300);
  });
  el.search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeResultView(); el.list.focus({ preventScroll: true }); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(searchTimer);
      const q = el.search.value.trim();
      if (q.length >= 2 || (searchScope === 'ask' && q)) runSearch(q);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault(); el.list.focus({ preventScroll: true });
      if (S.view.length && !S.sel.size) moveFocusTo(0);
    }
  });
  el.searchClear.addEventListener('click', () => { exitSearch(); el.search.focus(); });

  // ---- search scope: file names or contents (Spotlight), remembered (§15.4)
  function searchParams(q, content) {
    const o = { path: S.cur, q, hidden: hiddenParam(), limit: 500 };
    if (content) o.content = '1';
    return o;
  }
  function renderScope() {
    for (const b of $$('#search-scope .scope-opt')) {
      const on = b.dataset.scope === searchScope;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    }
    el.search.placeholder = searchScope === 'ask' ? 'Ask about your files…' : S.cur ? `${searchScope === 'contents' ? 'Search contents of' : 'Search'} ${displayName(S.cur)}` : 'Search';
    el.search.setAttribute('aria-label', searchScope === 'ask' ? 'Ask' : 'Search');
    renderAskMode();
  }
  // §20.5 Ask mode: "Answer" (Chat with sources) vs "Find files" (virtual folder of matches); shown with Ask when Chat exists
  let askMode = store.get('askMode', 'find') === 'answer' ? 'answer' : 'find';
  const chatAvailable = () => !!(window.StromChat && StromChat.available && StromChat.available());
  function renderAskMode() {
    const g = $('#ask-mode');
    if (!g) return;
    g.hidden = !(searchScope === 'ask' && chatAvailable());
    for (const b of $$('.scope-opt', g)) {
      const on = b.dataset.mode === askMode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    }
    if (searchScope === 'ask') el.search.placeholder = askMode === 'answer' && chatAvailable() ? 'Ask a question about your files…' : 'Ask about your files…';
  }
  function setAskMode(m) {
    askMode = m === 'answer' ? 'answer' : 'find';
    store.set('askMode', askMode);
    renderAskMode();
    return askMode;
  }
  (function bindAskMode() {
    const g = $('#ask-mode');
    if (!g) return;
    g.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });   // keep focus in the search field
    g.addEventListener('click', (e) => { const b = e.target.closest('.scope-opt'); if (b) { e.stopPropagation(); setAskMode(b.dataset.mode); } });
    g.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      setAskMode(askMode === 'answer' ? 'find' : 'answer');
      const on = $('.scope-opt.on', g); if (on) on.focus();
    });
    const later = () => setTimeout(updateScopeVisibility, 0);
    g.addEventListener('focusin', later); g.addEventListener('focusout', later);
  })();
  function updateScopeVisibility() {
    const sc = $('#search-scope');
    if (!sc) return;
    const a = document.activeElement;
    const am = $('#ask-mode');
    const focused = a === el.search || sc.contains(a) || !!(am && am.contains(a));
    el.address.classList.toggle('scoped', !!((S.search && !S.search.tag && !S.search.virtual && !S.search.smart) || focused || el.search.value));
  }
  const askAvailable = () => { const b = $('#search-scope .scope-opt[data-scope="ask"]'); return !!(b && !b.hidden && window.StromMind); };
  function setSearchScope(v) {
    v = v === 'contents' ? 'contents' : v === 'ask' && askAvailable() ? 'ask' : 'names';
    if (v === searchScope) return searchScope;
    searchScope = v;
    if (v !== 'ask') store.set('searchScope', v);   // Ask is a mode for one question, not a remembered scope
    renderScope();
    if (v === 'ask') return searchScope;
    const q = (S.search && !S.search.tag && !S.search.virtual ? S.search.q : el.search.value.trim());
    if (q && q.length >= 2) { clearTimeout(searchTimer); runSearch(q); }
    return searchScope;
  }
  (function bindScope() {
    searchScope = store.get('searchScope', 'names') === 'contents' ? 'contents' : 'names';
    const sc = $('#search-scope');
    if (!sc) return;
    sc.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });   // keep focus in the search field
    sc.addEventListener('click', (e) => {
      const b = e.target.closest('.scope-opt');
      if (b) { e.stopPropagation(); setSearchScope(b.dataset.scope); }
    });
    sc.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      const opts = $$('.scope-opt', sc).filter((b) => !b.hidden).map((b) => b.dataset.scope);
      const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
      setSearchScope(opts[(opts.indexOf(searchScope) + step + opts.length) % opts.length]);
      const on = $('.scope-opt.on', sc);
      if (on) on.focus();
    });
    const later = () => setTimeout(updateScopeVisibility, 0);
    for (const n of [el.search, sc]) { n.addEventListener('focusin', later); n.addEventListener('focusout', later); }
    renderScope();
  })();

  async function runSearch(q) {
    if (!S.cur) return;
    const sm = /^smart:(id|file):([\s\S]+)$/.exec(q);   // a Smart Folder in the tab history (§17.5)
    if (sm) { runSmart(sm[1] === 'id' ? { id: sm[2] } : { file: sm[2] }); return; }
    if (/^mind:/.test(q)) { if (window.StromMind && StromMind.restore) StromMind.restore(q); return; }   // §19.5 virtual folder in the tab history
    if (searchScope === 'ask' && askMode === 'answer' && chatAvailable()) { StromChat.command('ask', { question: q }); return; }   // §20.5 Answer → Chat
    if (searchScope === 'ask' && window.StromMind && StromMind.ask) { StromMind.ask(q); return; }        // §19.5 Ask mode
    const seq = ++S.searchSeq;
    const navSeq = S.navSeq, navCur = S.cur;
    // content search without Spotlight answers 501 — remember it for this page instead of asking again
    if (searchScope === 'contents' && contentSearchError) { toast(contentSearchError, 'error'); return; }
    setLoading(true);
    let d;
    try {
      d = await apiGet('/api/search', searchParams(q, searchScope === 'contents'));
    } catch (e) {
      setLoading(false);
      if (searchScope === 'contents' && e.status === 501) contentSearchError = e.message || 'Content search needs Spotlight';
      if (seq === S.searchSeq) toast(e.status === 501 ? (e.message || 'Content search needs Spotlight') : ((e && e.message) || String(e)), 'error');
      return;
    }
    setLoading(false);
    if (seq !== S.searchSeq || navSeq !== S.navSeq || navCur !== S.cur) return;
    S.search = { q, truncated: !!d.truncated, content: searchScope === 'contents', engine: d.engine || '' };
    S.entries = d.entries || [];
    S.sel = new Set(); S.focus = S.anchor = null;
    renderList({ resetScroll: true });
    announce(S.entries.length ? `${fmtNum(S.entries.length)} ${plural(S.entries.length, 'result', 'results')} for “${q}”` : `No results for “${q}”`);
    renderBreadcrumb();
    updateChrome();
  }
  // Close a result view (Esc, the × in the address bar): a Smart Folder returns to the folder you came from
  function closeResultView() {
    const s0 = S.search;
    if (!s0) return;
    const from = s0.smart ? s0.from : null;
    exitSearch();
    if (from && from !== S.cur) navigate(from, { focusList: true });
  }
  function exitSearch(opts = {}) {
    clearTimeout(searchTimer);
    S.searchSeq++;
    if (!opts.keepInput) { el.search.value = ''; el.searchClear.hidden = true; }
    if (!S.search) return;
    S.search = null;
    delete S.hq[S.hIndex];
    S.sel = new Set(); S.focus = S.anchor = null;
    renderBreadcrumb();
    updateChrome();
    refresh();
  }

  // ------------------------------------------------------------------ navigation pane / tree
  function treeNodeEl(item, depth, icon) {
    const wrap = document.createElement('div');
    wrap.className = 'tree-item';
    const n = document.createElement('div');
    n.className = 'tree-node' + (item.hasChildren === false ? ' leaf' : '') + (basename(item.path).startsWith('.') ? ' is-hidden' : '');
    n.dataset.path = item.path;
    n.style.setProperty('--depth', depth);
    // indentation compresses after 7 levels so deep labels stay readable (QA-06)
    n.style.setProperty('--indent', (6 + Math.min(depth, 7) * 14 + Math.max(0, depth - 7) * 5) + 'px');
    n.setAttribute('role', 'treeitem');
    if (item.hasChildren !== false) n.setAttribute('aria-expanded', 'false');
    n.setAttribute('aria-level', String(depth + 1));
    n.id = 'tn' + (++treeIdSeq);
    n.innerHTML = `<span class="tree-toggle">${ui('i-chev-right')}</span><span class="tree-icon">${I.svg(icon || folderIcon(item.path))}</span>` +
      `<span class="tree-label">${esc(item.label || displayName(item.path))}</span>`;
    const g = document.createElement('div');
    g.className = 'tree-group';
    g.setAttribute('role', 'group');
    wrap.append(n, g);
    return wrap;
  }
  const childGroup = (node) => node.nextElementSibling;
  function directChild(node, path) {
    for (const w of childGroup(node).children) { const c = w.firstElementChild; if (c && c.dataset.path === path) return c; }
    return null;
  }

  function loadChildren(node, inherited) {
    if (node._loading) return node._loading;
    node.classList.add('loading');
    node._loading = (async () => {
      try {
        const data = await apiGet('/api/tree', { path: node.dataset.path, hidden: hiddenParam() });
        const g = childGroup(node);
        const prevExpanded = inherited || new Set($$('.tree-node.expanded', g).map((x) => x.dataset.path));
        const focusedPath = ($('.tree-node.focused', g) || {}).dataset;
        g.textContent = '';
        const depth = (+node.style.getPropertyValue('--depth') || 0) + 1;
        const frag = document.createDocumentFragment();
        for (const c of sortByDisplay(data.children || [])) frag.append(treeNodeEl(c, depth));
        g.append(frag);
        node.dataset.loaded = '1';
        node.classList.toggle('leaf', !(data.children || []).length);
        if (!(data.children || []).length) { node.classList.remove('expanded'); node.removeAttribute('aria-expanded'); }
        else if (!node.hasAttribute('aria-expanded')) node.setAttribute('aria-expanded', 'false');
        if (focusedPath && focusedPath.path) { const f = $$('.tree-node', g).find((x) => x.dataset.path === focusedPath.path); if (f) f.classList.add('focused'); }
        for (const w of g.children) {
          const c = w.firstElementChild;
          if (prevExpanded.has(c.dataset.path)) {
            c.classList.add('expanded');
            c.setAttribute('aria-expanded', 'true');
            await loadChildren(c, prevExpanded);
          }
        }
      } catch (e) {
        node.classList.remove('expanded');
        toastError(e);
      } finally {
        node.classList.remove('loading');
        node._loading = null;
      }
    })();
    return node._loading;
  }
  async function expandNode(node) {
    if (!node.dataset.loaded) await loadChildren(node);
    if (node.classList.contains('leaf')) return;
    node.classList.add('expanded');
    node.setAttribute('aria-expanded', 'true');
  }
  function collapseNode(node) {
    node.classList.remove('expanded');
    node.setAttribute('aria-expanded', 'false');
  }
  function toggleNode(node) {
    if (node.classList.contains('expanded')) collapseNode(node); else expandNode(node);
  }
  function reloadTreeNodes(paths) {
    const want = new Set(paths.filter(Boolean));
    for (const n of $$('.tree-node', el.nav)) {
      if (want.has(n.dataset.path) && n.dataset.loaded) loadChildren(n).then(() => markCurrent());
    }
  }
  function markCurrent() {
    // after a reload the current node may have been rebuilt; re-apply class without scrolling
    if (!S.cur || $('.tree-node.current', el.nav)) return;
    const root = pickRoot(S.cur);
    if (!root) return;
    let node = root.node;
    for (const a of ancestors(S.cur).filter((x) => isUnder(x, root.path) && x !== root.path)) {
      if (!node.classList.contains('expanded')) return;
      node = directChild(node, a);
      if (!node) return;
    }
    node.classList.add('current');
  }

  function pickRoot(path) {
    let best = null;
    for (const r of S.roots) {
      if (!r.node.isConnected) continue;
      if (isUnder(path, r.path) && (!best || r.path.length > best.path.length)) best = r;
    }
    return best;
  }

  let syncSeq = 0;
  async function syncTree(path) {
    if (bg) return;
    if (isArchivePath(path)) path = dirname(archiveFile(path)) || '/';   // archives aren't in the tree: mark the containing folder
    const seq = ++syncSeq;
    $$('.tree-node.current', el.nav).forEach((n) => { n.classList.remove('current'); n.removeAttribute('aria-current'); });
    const root = pickRoot(path);
    if (!root) return;
    let node = root.node;
    const chain = ancestors(path).filter((a) => isUnder(a, root.path) && a !== root.path);
    for (const a of chain) {
      await expandNode(node);
      if (seq !== syncSeq) return;
      let child = directChild(node, a);
      if (!child && node.dataset.loaded) {
        // the folder may be new (or hidden toggled) — reload once
        await loadChildren(node);
        if (seq !== syncSeq) return;
        if (!node.classList.contains('leaf')) { node.classList.add('expanded'); node.setAttribute('aria-expanded', 'true'); }
        child = directChild(node, a);
      }
      if (!child) { node = null; break; }
      node = child;
    }
    if (!node || seq !== syncSeq) return;
    node.classList.add('current');
    node.setAttribute('aria-current', 'location');
    setTreeFocus(node);
    scrollNavTo(node);
  }
  function scrollNavTo(node) {
    const nr = node.getBoundingClientRect(), cr = el.nav.getBoundingClientRect();
    if (nr.top < cr.top + 4 || nr.bottom > cr.bottom - 4) {
      el.nav.scrollTop += (nr.top - cr.top) - cr.height / 2 + nr.height / 2;
    }
    // keep the icon+label visible in deep trees instead of forcing scrollLeft = 0 (QA-06)
    const ic = node.querySelector('.tree-icon') || node;
    const ir = ic.getBoundingClientRect();
    const lr = (node.querySelector('.tree-label') || node).getBoundingClientRect();
    const usable = el.nav.clientWidth;
    if (ir.left - cr.left < 4 || lr.right > cr.left + usable - 4) {
      el.nav.scrollLeft = Math.max(0, el.nav.scrollLeft + (ir.left - cr.left) - 28);
    } else if (ir.left - cr.left > 28 + (+node.style.getPropertyValue('--depth') || 0) * 14 && el.nav.scrollLeft) {
      el.nav.scrollLeft = 0;
    }
  }
  function setTreeFocus(node) {
    $$('.focused', el.nav).forEach((n) => { n.classList.remove('focused'); n.removeAttribute('aria-selected'); });
    if (node) {
      node.classList.add('focused');
      node.setAttribute('aria-selected', 'true');
      if (!node.id) node.id = 'tn' + (++treeIdSeq);
      el.nav.setAttribute('aria-activedescendant', node.id);
    }
  }
  let treeIdSeq = 0;

  async function loadPlaces() {
    let data;
    try { data = await apiGet('/api/places'); } catch (e) { toastError(e); data = { home: null, sections: [] }; }
    S.places = data;
    S.home = data.home || null;
    buildNav();
  }
  const SECTION_TITLES = { quick: 'Quick access', workspaces: 'Workspaces', smart: 'Smart Folders', mac: 'This Mac', volumes: 'Volumes', tags: 'Tags' };
  const HOME_PLACE_ICONS = { Desktop: 'desktop', Documents: 'documents', Downloads: 'downloads', Pictures: 'pictures', Music: 'music', Movies: 'movies' };
  const SPECIAL_LABELS = { airdrop: 'AirDrop', recents: 'Recents', icloud: 'iCloud Drive', network: 'Network', computer: 'Computer', applications: 'Applications', home: 'Home' };
  const finderOn = () => !!(FINDER && FINDER.available !== false && Array.isArray(FINDER.favorites) && FINDER.favorites.length && settingVal('showFinderFavorites') !== false);
  const canWriteFinder = () => !!(FINDER && FINDER.available !== false && (FINDER.canWriteFavorites || FINDER.helper === true));
  function placeIconFor(p) {
    if (!p) return 'folder';
    if (p === '/') return 'disk';
    if (S.home && p === S.home) return 'home';
    if (S.home && dirname(p) === S.home && HOME_PLACE_ICONS[basename(p)]) return HOME_PLACE_ICONS[basename(p)];
    if (p === '/Applications') return 'applications';
    return 'folder';
  }
  // Finder favorite -> Quick access item (special entries mapped or greyed out, §11.2)
  function mapFavorite(f) {
    if (!f) return null;
    const sp = String(f.special || '').toLowerCase();
    const name = f.name || SPECIAL_LABELS[sp] || (f.path ? displayName(f.path) : '');
    if (f.kind === 'special' || !f.path) {
      // iCloud Drive maps to its folder when Finder reports one; AirDrop / Recents / Network aren't folders
      if (sp === 'icloud' && f.path) return { name: name || 'iCloud Drive', path: f.path, icon: 'icloud', finder: true, special: 'icloud' };
      return null;   // AirDrop, Recents, Network and the like are not folders Strom can show: left out
    }
    if (f.kind === 'file') return { name, path: f.path, icon: 'file', finder: true, file: true };
    const icon = f.kind === 'volume' ? 'volume' : ({ applications: 'applications', desktop: 'desktop', documents: 'documents', downloads: 'downloads', home: 'home', movies: 'movies', music: 'music', pictures: 'pictures', icloud: 'icloud' }[sp] || placeIconFor(f.path));
    return { name, path: f.path, icon, finder: true };
  }
  function quickItems() {
    const sec = quickSection();
    const base = (sec && sec.items) || [];
    if (!finderOn()) return base.map((i) => Object.assign({}, i, { name: i.pinned ? i.name : (i.path ? displayName(i.path) : i.name) }));
    const out = [], seen = new Set();
    for (const f of FINDER.favorites) {
      const it = mapFavorite(f);
      if (!it) continue;
      if (it.path && seen.has(it.path)) continue;
      if (it.path) seen.add(it.path);
      if (it.path && base.some((p) => p.pinned && p.path === it.path)) it.pinned = true;   // also a Strom pin
      out.push(it);
    }
    for (const p of base) if (p.pinned && !seen.has(p.path)) { seen.add(p.path); out.push(p); }
    return out;
  }
  function quickItemEl(it) {
    const n = document.createElement('div');
    n.className = 'nav-item' + (it.disabled ? ' disabled' : '');
    if (it.path) n.dataset.place = it.path;
    if (it.pinned) n.dataset.pinned = '1';
    if (it.finder) n.dataset.finder = '1';
    if (it.file) n.dataset.file = '1';
    if (it.special) n.dataset.special = it.special;
    n.title = it.disabled ? `${it.name} isn’t available in Strom` : (it.path || '');
    n.setAttribute('role', 'treeitem');
    n.setAttribute('aria-level', '1');
    n.id = 'qi' + (++treeIdSeq);
    if (it.disabled) n.setAttribute('aria-disabled', 'true');
    n.innerHTML = `<span class="tree-icon">${I.svg(I.place(it.icon))}</span><span class="nav-label"></span>` +
      (it.pinned && !it.finder ? `<span class="nav-pin" title="Pinned in Strom">${ui('i-pin')}</span>` : '');
    $('.nav-label', n).textContent = it.name || displayName(it.path);
    if (S.cur && it.path === S.cur) n.classList.add('current');
    return n;
  }
  function tagItems() {
    const t = (FINDER && FINDER.available !== false && Array.isArray(FINDER.tags)) ? FINDER.tags.map(normTag).filter((x) => x && x.name) : [];
    return t;
  }
  // ---- sidebar section headers (C-01 to C-04): real buttons, hide / show, no rebuild under the pointer
  const SECTION_LABELS = Object.assign({ mind: 'Meaning', 'smart-finder': 'Finder saved searches' }, SECTION_TITLES);
  const hiddenSections = () => { const v = store.get('hiddenSections', []); return Array.isArray(v) ? v : []; };
  const isSectionHidden = (id) => hiddenSections().includes(id);
  function setSectionHidden(id, hide) {
    const list = hiddenSections().filter((x) => x !== id);
    if (hide) list.push(id);
    store.set('hiddenSections', list);
    if (S.places) { buildNav(); if (S.cur) syncTree(S.cur); }
    emit('sections', list.slice());
  }
  // one header = one button with the section name and a chevron (the chevron is always visible)
  function setHeadState(h, collapsed) {
    h.classList.toggle('collapsed', !!collapsed);
    h.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  function decorateHead(h, id, title) {
    h.className = 'nav-section';
    h.dataset.section = id;
    h.setAttribute('aria-label', title);
    h.tabIndex = -1;
    if (h.tagName !== 'BUTTON') h.setAttribute('role', 'button');
    else h.type = 'button';
    h.setAttribute('aria-expanded', 'true');
    return h;
  }
  function sectionHead(id, title) {
    const h = document.createElement('button');
    decorateHead(h, id, title);
    h.innerHTML = `<span></span>${ui('i-chev-right')}`;
    h.firstChild.textContent = title;
    return h;
  }
  function toggleSection(h) {
    const c = store.get('navCollapsed', {});
    const now = !h.classList.contains('collapsed');
    setHeadState(h, now);
    c[h.dataset.section] = now;
    store.set('navCollapsed', c);
    return now;
  }
  // The sidebar must not be rebuilt under the user's hand: while a pointer is down in it, a menu is open or a
  // name is being edited, rebuilds wait (and then run once).
  let navPointerAt = 0, navDeferTimer = 0, navDeferred = null;
  const navBusy = () => (navPointerAt && Date.now() - navPointerAt < 8000) ||
    !el.ctx.hidden || !!$('input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, [contenteditable="true"]', el.nav);
  function deferNav(kind) {
    if (kind === 'build') navDeferred = 'build'; else if (!navDeferred) navDeferred = 'user';
    if (navDeferTimer) return;
    navDeferTimer = setTimeout(() => {
      navDeferTimer = 0;
      if (navBusy()) { deferNav(navDeferred); return; }
      const k = navDeferred; navDeferred = null;
      if (k === 'build') { buildNav(); if (S.cur) syncTree(S.cur); } else renderUserSections();
    }, 150);
  }
  el.nav.addEventListener('mousedown', () => { navPointerAt = Date.now(); }, true);
  const navPointerUp = () => { if (navPointerAt) { navPointerAt = 0; if (navDeferred) { if (navDeferTimer) clearTimeout(navDeferTimer); navDeferTimer = 0; deferNav(navDeferred); } } };
  window.addEventListener('mouseup', () => setTimeout(navPointerUp, 0), true);
  window.addEventListener('dragend', navPointerUp, true);
  window.addEventListener('blur', navPointerUp);

  function buildNav() {
    emit('quick');   // pins may have changed (native.js: Dock menu)
    if (navBusy()) { deferNav('build'); return; }
    const nav = el.nav;
    nav.textContent = '';
    S.roots = [];
    const collapsed = store.get('navCollapsed', {});
    const sections = ((S.places && S.places.sections) || []).filter((sec) => sec.id !== 'volumes' || (settingVal('showVolumes') !== false && finderPref('showDevices', true) !== false)).slice();
    if (tagsOn() && tagItems().length) sections.push({ id: 'tags', items: tagItems() });
    for (const sec of sections) {
      const items = sec.id === 'quick' ? quickItems() : (sec.items || []);
      if (!items.length && sec.id !== 'quick') continue;
      if (isSectionHidden(sec.id)) continue;
      const h = sectionHead(sec.id, SECTION_TITLES[sec.id] || sec.title || '');
      setHeadState(h, collapsed[sec.id]);
      const body = document.createElement('div');
      body.className = 'nav-section-body';
      body.dataset.section = sec.id;
      for (const it of items) {
        if (sec.id === 'quick') body.append(quickItemEl(it));
        else if (sec.id === 'tags') body.append(tagItemEl(it));
        else {
          const icon = I.place(it.icon);
          const w = treeNodeEl({ path: it.path, label: it.path === '/' ? 'Macintosh HD' : it.name, hasChildren: true }, 0, icon);
          if (it.ejectable && it.path && it.path !== '/') {
            const n = w.firstElementChild;
            const label = it.name || displayName(it.path);
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'nav-eject';
            b.tabIndex = -1;   // keyboard: ⌘E on the focused volume, or its context menu
            b.dataset.eject = it.path;
            b.title = `Eject “${label}” (⌘E)`;
            b.setAttribute('aria-label', `Eject ${label}`);
            b.innerHTML = ui('i-eject');
            n.append(b);
            n.classList.add('ejectable');
            n.setAttribute('aria-keyshortcuts', 'Meta+E');
          }
          body.append(w);
          S.roots.push({ path: it.path, node: w.firstElementChild, icon });
        }
      }
      nav.append(h, body);
    }
    renderUserSections();
  }
  function tagItemEl(t) {
    const n = document.createElement('div');
    n.className = 'nav-item nav-tag';
    n.dataset.tag = t.name;
    n.setAttribute('role', 'treeitem');
    n.setAttribute('aria-level', '1');
    n.title = `Show items tagged “${t.name}”`;
    n.innerHTML = `<span class="tree-icon"><i class="tag-dot big tc-${t.color}"></i></span><span class="nav-label"></span>`;
    $('.nav-label', n).textContent = t.name;
    if (S.search && S.search.tag === t.name) n.classList.add('current');
    return n;
  }
  function quickSection() { return ((S.places && S.places.sections) || []).find((s) => s.id === 'quick'); }
  function renderQuick() {
    emit('quick');   // pins changed (native.js: Dock menu)
    const body = $('.nav-section-body[data-section="quick"]', el.nav);
    if (!quickSection() || !body) { buildNav(); if (S.cur) syncTree(S.cur); return; }
    body.textContent = '';
    for (const it of quickItems()) body.append(quickItemEl(it));
  }
  function markQuickCurrent() {
    const sm = S.search && S.search.smart;
    const vk = S.search && S.search.virtual ? S.search.virtual.key : null;
    for (const n of $$('.nav-item', el.nav)) {
      if (n.dataset.ws) continue;
      if (n.dataset.mindKey !== undefined) { n.classList.toggle('current', !!vk && n.dataset.mindKey === vk); continue; }
      if (n.dataset.smart || n.dataset.smartFile) n.classList.toggle('current', !!sm && (n.dataset.smart ? sm.id === n.dataset.smart : sm.file === n.dataset.smartFile));
      else if (n.dataset.tag) n.classList.toggle('current', !!(S.search && S.search.tag === n.dataset.tag));
      else n.classList.toggle('current', !!S.cur && !S.search && n.dataset.place === S.cur);
    }
  }


  // ------------------------------------------------------------------ workspaces (§17.4) and smart folders (§17.5) in the sidebar
  let WORKSPACES = [], wsApi = true;
  let SMART = [], SMART_FINDER = [], smartApi = true;
  const wsById = (id) => WORKSPACES.find((w) => w.id === id) || null;
  const smartById = (id) => SMART.find((x) => x.id === id) || null;
  const expandTilde = (p) => (p === '~' ? S.home : p && p.startsWith('~/') && S.home ? S.home + p.slice(1) : p);
  function navItemEl(cls, icon, label, title) {
    const n = document.createElement('div');
    n.className = 'nav-item ' + cls;
    n.setAttribute('role', 'treeitem');
    n.setAttribute('aria-level', '1');
    n.id = 'qi' + (++treeIdSeq);
    n.title = title || '';
    n.innerHTML = `<span class="tree-icon">${I.svg(icon)}</span><span class="nav-label"></span>`;
    $('.nav-label', n).textContent = label;
    return n;
  }
  function wsTabCount(w) { return (w.panes || []).reduce((a, p) => a + ((p && p.tabs) || []).length, 0); }
  function userSectionNodes(id) {
    let items = [];
    if (id === 'workspaces') {
      items = WORKSPACES.map((w) => {
        const n = navItemEl('ws-item', 'ft-workspace', w.name, `${w.name} — ${itemsText(wsTabCount(w)).replace(/items?/, (m) => (m === 'item' ? 'tab' : 'tabs'))}${w.dual ? ', dual pane' : ''}`);
        n.dataset.ws = w.id;
        return n;
      });
    } else {
      items = SMART.map((x) => {
        const n = navItemEl('smart-item', 'ft-smart', x.name, `${x.name}${x.query ? ` — “${x.query}”` : ''}${x.scope ? ` in ${prettyPath(expandTilde(x.scope))}` : ''}`);
        n.dataset.smart = x.id;
        return n;
      }).concat((isSectionHidden('smart-finder') ? [] : SMART_FINDER).map((f) => {
        const n = navItemEl('smart-item smart-finder', 'ft-smart', f.name, `${f.name} — saved search from Finder (read-only)`);
        n.dataset.smartFile = f.path;
        const b = document.createElement('span');
        b.className = 'nav-badge';
        b.textContent = 'Finder';
        n.append(b);
        return n;
      }));
    }
    if (!items.length) return [];
    const h = sectionHead(id, SECTION_TITLES[id]);
    const body = document.createElement('div');
    body.className = 'nav-section-body';
    body.dataset.section = id;
    body.append(...items);
    return [h, body];
  }
  function renderUserSections() {
    if (navBusy()) { deferNav('user'); return; }
    const ids = ['workspaces', 'smart', 'mind'];
    const collapsed = store.get('navCollapsed', {});
    const focused = $('.focused', el.nav);
    const keep = focused && (focused.dataset.ws || focused.dataset.smart || focused.dataset.smartFile || (focused.dataset.mindKey ? 'mind:' + focused.dataset.mindKey : ''));
    const navFocused = el.nav.contains(document.activeElement) && document.activeElement !== el.nav ? document.activeElement : null;
    const quickBody = $('.nav-section-body[data-section="quick"]', el.nav);
    let prev = quickBody;   // sections are placed after this node, in order
    let replaced = false;
    for (const id of ids) {
      const old = Array.from(el.nav.children).filter((x) => x.dataset.section === id);
      let nodes = isSectionHidden(id) ? [] : (id === 'mind' ? mindSectionNodes() : userSectionNodes(id));
      if (nodes.length) {
        // signature of what would be drawn (without the collapsed state, which lives on the live header)
        const sig = nodes.map((x) => x.outerHTML).join('').replace(/ id="[^"]*"/g, '');
        if (old.length && old[0]._sig === sig) {
          setHeadState(old[0], collapsed[id]);
          prev = old[old.length - 1];
          continue;
        }
        nodes[0]._sig = sig;
        setHeadState(nodes[0], collapsed[id]);
      }
      old.forEach((x) => x.remove());
      if (nodes.length) {
        if (prev && prev.isConnected) prev.after(...nodes); else el.nav.prepend(...nodes);
        prev = nodes[nodes.length - 1];
        replaced = true;
      }
    }
    if (!replaced) { markQuickCurrent(); return; }
    if (keep) { const n = $$('.ws-item, .smart-item, .mind-node', el.nav).find((x) => (x.dataset.ws || x.dataset.smart || x.dataset.smartFile || (x.dataset.mindKey ? 'mind:' + x.dataset.mindKey : '')) === keep); if (n) setTreeFocus(n); }
    if (navFocused && !navFocused.isConnected) el.nav.focus({ preventScroll: true });
    markQuickCurrent();
  }
  // §19.5 "Meaning" sidebar section (built by mind.js; collapsible like the others)
  function mindSectionNodes() {
    const M = window.StromMind;
    let nodes = [];
    try { nodes = M && typeof M.navSection === 'function' ? (M.navSection() || []) : []; } catch (e) { console.warn('[mind] sidebar', e); nodes = []; }
    if (!nodes.length) return [];
    decorateHead(nodes[0], 'mind', 'Meaning');
    return nodes;
  }
  async function loadWorkspaces() {
    if (!wsApi) return;
    try { const d = await apiGet('/api/workspaces'); WORKSPACES = Array.isArray(d && d.workspaces) ? d.workspaces : []; }
    catch (e) { if (e.status === 404 || e.status === 405) wsApi = false; return; }
    renderUserSections();
  }
  async function saveWorkspaces(list) {
    const d = await apiPost('/api/workspaces', { workspaces: list });
    WORKSPACES = Array.isArray(d && d.workspaces) ? d.workspaces : list;
    renderUserSections();
    return WORKSPACES.slice();
  }
  async function loadSmart() {
    if (!smartApi) return;
    try {
      const d = await apiGet('/api/smart');
      SMART = Array.isArray(d && d.smart) ? d.smart : [];
      SMART_FINDER = Array.isArray(d && d.finder) ? d.finder : [];
    } catch (e) { if (e.status === 404 || e.status === 405) { smartApi = false; if (S.search) renderBreadcrumb(); } return; }
    renderUserSections();
  }
  async function saveSmart(list) {
    const d = await apiPost('/api/smart', { smart: list });
    SMART = Array.isArray(d && d.smart) ? d.smart : list;
    if (d && Array.isArray(d.finder)) SMART_FINDER = d.finder;
    renderUserSections();
    if (S.search && S.search.smart && S.search.smart.id) {
      const x = smartById(S.search.smart.id);
      if (!x) exitSearch(); else if (x.name !== S.search.smartName) { S.search.smartName = x.name; renderBreadcrumb(); updateChrome(); }
    }
    return SMART.slice();
  }

  // current tabs as a workspace body {dual, panes:[{tabs:[{path, view}], active}]}
  function tabSet() {
    const panes = [];
    for (const p of P) {
      if (p.i > 0 && !S.dual) break;
      panes.push(onPane(p.i, () => {
        const tabs = [];
        let active = 0;
        S.tabs.forEach((t, k) => {
          const path = k === S.active ? S.cur : t.cur;
          if (!path || path.charAt(0) !== '/' || tabs.length >= 20) return;
          if (k === S.active) active = tabs.length;
          tabs.push({ path, view: S.viewMode || 'details' });
        });
        return { tabs, active };
      }));
    }
    return { dual: S.dual && panes.length > 1, panes };
  }
  async function openWorkspace(ws, mode = 'replace') {
    if (!ws || inS !== AP) return;
    const panes = (ws.panes || []).map((p) => ({ tabs: ((p && p.tabs) || []).filter((t) => t && typeof t.path === 'string' && t.path.charAt(0) === '/').slice(0, 20), active: (p && p.active) | 0 }));
    if (!panes.length || !panes[0].tabs.length) { toast(`“${ws.name}” has no tabs`); return; }
    const mk = (t) => makeTab(expandTilde(t.path));
    if (mode === 'add') {
      const add = panes.flatMap((p) => p.tabs).slice(0, 40).map(mk);
      S.tabs.splice(S.active + 1, 0, ...add);
      await switchTab(S.active + 1);
      toast(`Opened ${fmtNum(add.length)} ${plural(add.length, 'tab', 'tabs')} from “${ws.name}”`);
      return;
    }
    const openTabs = P.reduce((n, p) => n + (p.i === 0 || S.dual ? onPane(p.i, () => S.tabs.length) : 0), 0);
    if (openTabs > 1 && !(await strConfirm({ title: `Open workspace “${ws.name}”?`, text: 'Its tabs replace the tabs that are open now. Use “Open in Addition” to keep them.', okLabel: 'Open', icon: 'i-workspace' }))) return;
    const dual = !!ws.dual && panes.length > 1 && panes[1].tabs.length > 0;
    if (!dual && S.dual) await toggleDual(false);
    if (AP !== 0) activatePane(0);
    const setPane = (i, p) => onPane(i, () => {
      S.tabs = p.tabs.map(mk);
      S.active = clamp(p.active, 0, S.tabs.length - 1);
      loadTab(S.tabs[S.active]);
    });
    setPane(0, panes[0]);
    const v = panes[0].tabs[clamp(panes[0].active, 0, panes[0].tabs.length - 1)].view;
    if (VIEWS.includes(v)) setView(v);
    await switchTab(S.active, { force: true });
    if (dual) {
      setPane(1, panes[1]);
      if (!S.dual) await toggleDual(true);
      else await openFresh(onPane(1, () => activeTab()), 1);
    }
    scheduleSaveTabs();
    toast(`Opened workspace “${ws.name}”`);
  }
  function openWorkspaceNamed(name) {
    const n = String(name || '').trim().toLowerCase();
    const w = WORKSPACES.find((x) => x.id === name) || WORKSPACES.find((x) => String(x.name).toLowerCase() === n);
    if (!w) { toast(n ? `There’s no workspace called “${name}”` : 'No workspace name given', 'error'); return false; }
    openWorkspace(w);
    return true;
  }
  function workspaceMenu(ws, x, y) {
    if (!ws) return;
    showMenu(el.ctx, [
      { action: 'ws-open', label: 'Open', icon: 'i-workspace' },
      { action: 'ws-add', label: 'Open in Addition', icon: 'i-tab' },
      { sep: true },
      { action: 'ws-update', label: 'Update with Current Tabs', icon: 'i-refresh' },
      { action: 'ws-rename', label: 'Rename…', icon: 'i-rename' },
      { action: 'ws-delete', label: 'Delete', icon: 'i-trash' }
    ], x, y, {
      onPick: async (it) => {
        if (it.action === 'ws-open') openWorkspace(ws);
        else if (it.action === 'ws-add') openWorkspace(ws, 'add');
        else if (it.action === 'ws-rename') openTool('workspace', { id: ws.id });
        else if (it.action === 'ws-update') {
          const body = tabSet();
          try { await saveWorkspaces(WORKSPACES.map((w) => (w.id === ws.id ? Object.assign({}, w, body) : w))); toast(`Updated “${ws.name}” with the current tabs`, 'success'); }
          catch (e) { toastError(e); }
        } else if (it.action === 'ws-delete') {
          if (!(await strConfirm({ title: `Delete workspace “${ws.name}”?`, text: 'Only the saved tab set is deleted; no files or folders are touched.', okLabel: 'Delete', icon: 'i-trash' }))) return;
          try { await saveWorkspaces(WORKSPACES.filter((w) => w.id !== ws.id)); toast(`Deleted workspace “${ws.name}”`); }
          catch (e) { toastError(e); }
        }
      }
    });
  }
  function smartMenu(n, x, y) {
    const id = n.dataset.smart, file = n.dataset.smartFile;
    const items = [{ action: 'sm-open', label: 'Open', icon: 'i-smart' }, { action: 'sm-tab', label: 'Open in new tab', icon: 'i-tab' }];
    if (id) items.push({ sep: true }, { action: 'sm-edit', label: 'Edit Smart Folder…', icon: 'i-rename' }, { action: 'sm-delete', label: 'Delete', icon: 'i-trash' });
    else items.push({ sep: true }, { action: 'sm-reveal', label: 'Show in Finder', icon: 'i-finder' }, { action: 'sm-hide', label: 'Hide Finder saved searches', icon: 'i-eye' });
    const ref = id ? { id } : { file };
    showMenu(el.ctx, items, x, y, {
      onPick: async (it) => {
        if (it.action === 'sm-open') runSmart(ref);
        else if (it.action === 'sm-tab') { const x2 = id && smartById(id); newTab(x2 && x2.scope ? expandTilde(x2.scope) : S.home || S.cur, { activate: true }); setTimeout(() => runSmart(ref), 0); }
        else if (it.action === 'sm-edit') openTool('smart', { id });
        else if (it.action === 'sm-reveal') apiPost('/api/reveal', { path: file }).catch(toastError);
        else if (it.action === 'sm-hide') { setSectionHidden('smart-finder', true); toast('Hid Finder saved searches. Show them again in Settings › Sidebar.', 'info', 5000); }
        else if (it.action === 'sm-delete') {
          const sf = smartById(id);
          if (!sf || !(await strConfirm({ title: `Delete Smart Folder “${sf.name}”?`, text: 'Only the saved search is deleted; the files it finds are not touched.', okLabel: 'Delete', icon: 'i-trash' }))) return;
          try { await saveSmart(SMART.filter((x2) => x2.id !== id)); toast(`Deleted Smart Folder “${sf.name}”`); }
          catch (e) { toastError(e); }
        }
      }
    });
  }
  // show a Smart Folder's results in the search view (read-only listing with a location column)
  let smartSeq = 0;
  async function runSmart(ref) {
    if (!ref || !(ref.id || ref.file)) return;
    const sf = ref.id ? smartById(ref.id) : null;
    if (ref.id && !sf && SMART.length) { toast('This Smart Folder no longer exists', 'error'); return; }
    const name = sf ? sf.name : ref.file ? basename(ref.file).replace(/\.savedSearch$/i, '') : 'Smart Folder';
    const root = (sf && sf.scope && expandTilde(sf.scope)) || S.home || S.cur;
    const seq = ++smartSeq; tagSearchSeq++;
    const from = S.search && S.search.smart && S.search.from ? S.search.from : S.cur;   // where Close returns to
    if (S.cur !== root || S.search) {
      const ok = await navigate(root, { focusList: false, quiet: true });
      if (ok === null || seq !== smartSeq) return;
      if (!ok && !(await navigate(S.home || '/', { focusList: false }))) return;
    }
    if (seq !== smartSeq) return;
    const navSeq = S.navSeq, navCur = S.cur;
    setLoading(true);
    let d;
    try { d = await apiGet('/api/smart/run', ref.id ? { id: ref.id } : { file: ref.file }); }
    catch (e) { setLoading(false); if (seq === smartSeq) toastError(e); return; }
    setLoading(false);
    if (seq !== smartSeq || navSeq !== S.navSeq || navCur !== S.cur) return;
    el.search.value = ''; el.searchClear.hidden = true;
    const r = ref.id ? { id: ref.id } : { file: ref.file };
    S.search = { q: ref.id ? 'smart:id:' + ref.id : 'smart:file:' + ref.file, smart: r, smartName: name, from, truncated: !!d.truncated, engine: d.engine || '' };
    S.entries = d.entries || [];
    S.sel = new Set(); S.focus = S.anchor = null;
    renderList({ resetScroll: true });
    renderBreadcrumb();
    updateChrome();
    announce(`${name}, ${itemsText(S.entries.length)}`);
    el.list.focus({ preventScroll: true });
  }
  // §19.5 virtual folders (entity pages, clusters, Ask results): a read-only listing of real files from many
  // places, shown with the search-results machinery. spec = {key, name, icon, crumb?, empty?, load: () => Promise<{entries, truncated}>}.
  // File operations act on the real paths. The tab history keeps 'mind:<key>' (re-run through StromMind.restore).
  let virtualSeq = 0;
  async function showVirtual(spec, opts = {}) {
    if (!spec || typeof spec.load !== 'function') return false;
    const seq = ++virtualSeq; tagSearchSeq++; smartSeq++;
    if (!S.cur) { const ok = await navigate(S.home || '/', { focusList: false, quiet: true }); if (!ok || seq !== virtualSeq) return false; }
    const navSeq = S.navSeq, navCur = S.cur;
    setLoading(true);
    let d;
    try { d = await spec.load(); }
    catch (e) { setLoading(false); if (seq === virtualSeq) toastError(e); return false; }
    setLoading(false);
    if (seq !== virtualSeq || navSeq !== S.navSeq || navCur !== S.cur) return false;
    if (!opts.keepInput) { el.search.value = ''; el.searchClear.hidden = true; }
    clearTimeout(searchTimer); S.searchSeq++;
    const wasVirtual = !!(S.search && S.search.virtual);
    if (S.search && S.hIndex >= 0 && !wasVirtual && opts.history !== false) S.hq[S.hIndex] = S.search.q;
    S.search = { q: 'mind:' + spec.key, virtual: spec, truncated: !!(d && d.truncated), engine: '' };
    if (S.hIndex >= 0) S.hq[S.hIndex] = S.search.q;
    S.entries = (d && d.entries) || [];
    S.sel = new Set(); S.focus = S.anchor = null;
    if (opts.select) { const ok = opts.select.filter((p) => S.entries.some((e) => e.path === p)); if (ok.length) { S.sel = new Set(ok); S.focus = S.anchor = ok[0]; } }
    renderList({ resetScroll: true });
    if (S.focus) scrollRowIntoView(S.focus);
    renderBreadcrumb();
    updateChrome();
    announce(`${spec.name}, ${itemsText(S.entries.length)}`);
    if (opts.focusList !== false) el.list.focus({ preventScroll: true });
    return true;
  }
  // entity page filters (month / doctype chips): fn(entry) → bool, or null
  function setVirtualFilter(fn) {
    if (!S.search || !S.search.virtual) return;
    S.search.vfilter = typeof fn === 'function' ? fn : null;
    renderList({ resetScroll: true });
    updateChrome();
  }
  function saveSearchAsSmart() {
    if (!S.search || S.search.tag || S.search.smart || S.search.virtual) return;
    openTool('smart', { query: S.search.q, scope: S.cur, contents: !!S.search.content });
  }

  // ------------------------------------------------------------------ pins (Quick access): Strom pins + Finder favorites
  const isPinned = (p) => { const q = quickSection(); return !!(q && (q.items || []).some((i) => i.pinned && i.path === p)); };
  const isFinderFav = (p) => finderOn() && FINDER.favorites.some((f) => { const m = mapFavorite(f); return m && m.path === p; });
  const inQuick = (p) => quickItems().some((i) => i.path === p);
  function currentPins() {
    const q = quickSection();
    return ((q && q.items) || []).filter((i) => i.pinned).map((i) => ({ name: i.name, path: i.path }));
  }
  async function savePins(pins) {
    try { await apiPost('/api/pins', { pins }); }
    catch (e) { toastError(e); return false; }
    try {
      const data = await apiGet('/api/places');
      S.places = data;
      if (data.home) S.home = data.home;
    } catch (e) {
      // places failed: patch the quick section locally
      const q = quickSection();
      if (q) q.items = (q.items || []).filter((i) => !i.pinned).concat(pins.map((p) => ({ name: p.name, path: p.path, icon: 'folder', pinned: true })));
    }
    renderQuick();
    return true;
  }
  async function finderFavorites(body) {
    try { await apiPost('/api/finder/favorites', body); await loadFinder(true); renderQuick(); return true; }
    catch (e) { return false; }
  }
  async function addPins(paths) {
    const pins = currentPins();
    const add = paths.filter((p) => !inQuick(p) && !pins.some((x) => x.path === p));
    if (!add.length) { toast('This folder is already in Quick access'); return; }
    for (const p of add) pins.push({ name: displayName(p), path: p });
    if (!(await savePins(pins))) return;
    let finderSynced = false;
    if (canWriteFinder()) {
      finderSynced = true;
      for (const p of add) if (!(await finderFavorites({ add: p }))) finderSynced = false;
    }
    const what = add.length === 1 ? displayName(add[0]) : itemsText(add.length);
    if (!finderSynced && FINDER && FINDER.available !== false && !store.get('finderPinInfo', false)) {
      store.set('finderPinInfo', true);
      toast(`Pinned to Quick access: ${what}. Strom can’t add it to Finder’s sidebar, so the pin only appears in Strom.`, 'info', 7000);
    } else toast(`Pinned to Quick access: ${what}`);
  }
  async function removePin(path) {
    let ok = false;
    if (isPinned(path)) ok = await savePins(currentPins().filter((x) => x.path !== path));
    if (isFinderFav(path)) {
      if (canWriteFinder()) ok = (await finderFavorites({ remove: path })) || ok;
      else if (!ok) { toast('This is a Finder favorite. Remove it in Finder’s sidebar.', 'info', 5000); return; }
    }
    if (ok) toast(`Removed from Quick access: ${displayName(path)}`);
  }
  function pinMenuItem(p) {
    if (isPinned(p) || (isFinderFav(p) && canWriteFinder())) return { action: 'unpin', label: 'Unpin from Quick access', icon: 'i-unpin' };
    if (inQuick(p)) return null;
    return { action: 'pin', label: 'Pin to Quick access', icon: 'i-pin' };
  }

  el.nav.addEventListener('mousedown', (e) => {
    if (e.button === 1 && e.target.closest('.tree-node, .nav-item')) { e.preventDefault(); return; } // no autoscroll
    if (e.button !== 0) return;
    const t = e.target.closest('.tree-toggle');
    if (t) { e.preventDefault(); el.nav.focus({ preventScroll: true }); const n = t.closest('.tree-node'); setTreeFocus(n); toggleNode(n); return; }
    // section headers toggle on mousedown (like the tree toggles) so a rebuild between press and release cannot lose the click
    const sh = e.target.closest('.nav-section');
    if (sh) { e.preventDefault(); el.nav.focus({ preventScroll: true }); setTreeFocus(sh); toggleSection(sh); }
  });
  el.nav.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const n = e.target.closest('.tree-node, .nav-item');
    if (!n || !(n.dataset.path || n.dataset.place)) return;
    e.preventDefault();
    newTab(n.dataset.path || n.dataset.place, { activate: false });
  });
  el.nav.addEventListener('click', (e) => {
    const ej = e.target.closest('.nav-eject');
    if (ej) { e.preventDefault(); e.stopPropagation(); ejectVolume(ejectableVolume(ej.dataset.eject)); return; }
    if (e.target.closest('.tree-toggle')) return;
    const sec = e.target.closest('.nav-section');
    if (sec) {
      // a mouse click was already handled on mousedown; keyboard / assistive "click" (detail 0) toggles here
      if (e.detail === 0) { setTreeFocus(sec); toggleSection(sec); }
      return;
    }
    const n = e.target.closest('.tree-node, .nav-item');
    if (!n) return;
    setTreeFocus(n);
    if (n.classList.contains('mind-node')) { if (window.StromMind) StromMind.navActivate(n, e); return; }
    if (n.dataset.tag) { runTagSearch(n.dataset.tag); return; }
    if (n.dataset.ws) { openWorkspace(wsById(n.dataset.ws)); return; }
    if (n.dataset.smart || n.dataset.smartFile) { runSmart(n.dataset.smart ? { id: n.dataset.smart } : { file: n.dataset.smartFile }); return; }
    if (n.classList.contains('disabled')) { toast(`${$('.nav-label', n).textContent} isn’t available in Strom`); return; }
    const p = n.dataset.path || n.dataset.place;
    if (!p) return;
    if (n.dataset.file) { apiPost('/api/open', { path: p }).catch(toastError); return; }   // Finder favorites can be files
    if (p === S.cur && !S.search) { if (n.classList.contains('tree-node')) syncTree(p); return; }
    navigate(p, { focusList: false });
  });
  el.nav.addEventListener('dblclick', (e) => {
    if (e.target.closest('.nav-eject')) return;
    const n = e.target.closest('.tree-node');
    if (n && !e.target.closest('.tree-toggle')) toggleNode(n);
  });
  function sectionMenu(h, x, y) {
    const id = h.dataset.section;
    const collapsed = h.classList.contains('collapsed');
    const items = [{ action: 'toggle', label: collapsed ? 'Expand' : 'Collapse', icon: 'i-chev-down' }, { action: 'hide', label: 'Hide section', icon: 'i-eye' }];
    if (id === 'smart' && SMART_FINDER.length && !isSectionHidden('smart-finder')) items.push({ action: 'hide-finder', label: 'Hide Finder saved searches', icon: 'i-eye' });
    items.push({ sep: true }, { action: 'settings', label: 'Hidden sections…', icon: 'i-gear' });
    showMenu(el.ctx, items, x, y, {
      onPick: (it) => {
        if (it.action === 'toggle') { const cur = $(`.nav-section[data-section="${id}"]`, el.nav); if (cur) toggleSection(cur); }
        else if (it.action === 'hide') { setSectionHidden(id, true); toast(`Hid “${SECTION_LABELS[id] || id}”. Show it again in Settings › Sidebar.`, 'info', 5000); }
        else if (it.action === 'hide-finder') { setSectionHidden('smart-finder', true); toast('Hid Finder saved searches. Show them again in Settings › Sidebar.', 'info', 5000); }
        else if (it.action === 'settings') openTool('settings', { pane: 'sidebar' });
      }
    });
  }
  el.nav.addEventListener('contextmenu', (e) => {
    const sh = e.target.closest('.nav-section');
    if (sh) { e.preventDefault(); setTreeFocus(sh); sectionMenu(sh, e.clientX, e.clientY); return; }
    const n = e.target.closest('.tree-node, .nav-item');
    e.preventDefault();
    if (!n) return;
    if (n.classList.contains('mind-node')) { setTreeFocus(n); if (window.StromMind) StromMind.navMenu(n, e.clientX, e.clientY); return; }
    const p = n.dataset.path || n.dataset.place;
    if (n.dataset.tag) {
      showMenu(el.ctx, [{ action: 'tag-search', label: `Show items tagged “${n.dataset.tag}”`, icon: 'i-tag' }], e.clientX, e.clientY, { onPick: () => runTagSearch(n.dataset.tag) });
      return;
    }
    if (n.dataset.ws) { workspaceMenu(wsById(n.dataset.ws), e.clientX, e.clientY); return; }
    if (n.dataset.smart || n.dataset.smartFile) { smartMenu(n, e.clientX, e.clientY); return; }
    if (!p) return;
    const items = [
      { action: 'open', label: 'Open', icon: 'i-folder-line' },
      { action: 'open-tab', label: 'Open in new tab', icon: 'i-tab' },
      { action: 'reveal', label: 'Show in Finder', icon: 'i-finder' },
      { action: 'terminal', label: 'Open in Terminal', icon: 'i-terminal' },
      { sep: true }
    ];
    const pin = pinMenuItem(p);
    if (pin) items.push(pin, { sep: true });
    const vol = ejectableVolume(p);
    if (vol) items.push({ action: 'eject', label: `Eject “${vol.name || displayName(p)}”`, icon: 'i-eject', key: '⌘E' }, { sep: true });
    checkPasteboard();
    items.push(
      { action: 'paste', label: 'Paste', icon: 'i-paste', key: '⌘V', disabled: !canPaste() },
      { action: 'copy-path', label: 'Copy path', icon: 'i-link', sub: () => copyPathSub().filter((x) => x.action !== 'copy-name') }
    );
    showMenu(el.ctx, items, e.clientX, e.clientY, {
      onPick: (it) => {
        if (it.action === 'open') navigate(p);
        else if (it.action === 'open-tab') newTab(p, { activate: false });
        else if (it.action === 'reveal') apiPost('/api/reveal', { path: p }).catch(toastError);
        else if (it.action === 'terminal') apiPost('/api/terminal', { path: p }).catch(toastError);
        else if (it.action === 'pin') addPins([p]);
        else if (it.action === 'unpin') removePin(p);
        else if (it.action === 'paste') paste(p);
        else if (it.action === 'eject') ejectVolume(vol);
        else if (it.action === 'copy-path' || it.action === 'copy-path-posix') copyText(p);
        else if (it.action === 'copy-path-quoted') copyText(shellQuote(p));
        else if (it.action === 'copy-path-tilde') copyText(prettyPath(p));
        else if (it.action === 'copy-path-url') copyText(fileUrl(p));
      }
    });
  });

  function visibleTreeNodes() {
    return $$('.tree-node, .nav-item, .nav-section', el.nav).filter((n) => n.offsetParent !== null);
  }
  function treeKeydown(e) {
    const nodes = visibleTreeNodes();
    if (!nodes.length) return false;
    let cur = $('.focused', el.nav);
    if (!cur || cur.offsetParent === null) cur = $('.tree-node.current', el.nav) || nodes[0];
    let i = nodes.indexOf(cur);
    const isTree = cur.classList.contains('tree-node');
    if (cur.classList.contains('nav-section')) {
      // header: Left collapses, Right expands, Enter / Space toggle (C-02)
      const closed = cur.classList.contains('collapsed');
      if (e.key === 'ArrowLeft') { if (!closed) toggleSection(cur); return true; }
      if (e.key === 'ArrowRight') { if (closed) toggleSection(cur); return true; }
      if (e.key === 'Enter' || e.key === ' ') { toggleSection(cur); return true; }
    }
    if (cur.classList.contains('mind-node') && window.StromMind && StromMind.navKey(cur, e)) return true;
    switch (e.key) {
      case 'ArrowDown': i = Math.min(nodes.length - 1, i + 1); break;
      case 'ArrowUp': i = Math.max(0, i - 1); break;
      case 'Home': i = 0; break;
      case 'End': i = nodes.length - 1; break;
      case 'ArrowRight':
        if (isTree && !cur.classList.contains('leaf')) {
          if (!cur.classList.contains('expanded')) { expandNode(cur); return true; }
          const first = childGroup(cur).querySelector('.tree-node');
          if (first) { setTreeFocus(first); scrollNavTo(first); }
        }
        return true;
      case 'ArrowLeft':
        if (isTree && cur.classList.contains('expanded')) { collapseNode(cur); return true; }
        if (isTree) {
          const pg = cur.parentElement.parentElement; // .tree-group
          if (pg && pg.classList.contains('tree-group')) { const pn = pg.previousElementSibling; setTreeFocus(pn); scrollNavTo(pn); }
        }
        return true;
      case 'Enter': {
        if (cur.dataset.tag) { runTagSearch(cur.dataset.tag); return true; }
        if (cur.dataset.ws) { openWorkspace(wsById(cur.dataset.ws)); return true; }
        if (cur.dataset.smart || cur.dataset.smartFile) { runSmart(cur.dataset.smart ? { id: cur.dataset.smart } : { file: cur.dataset.smartFile }); return true; }
        const p = cur.dataset.path || cur.dataset.place;
        if (p && !cur.classList.contains('disabled')) navigate(p, { focusList: false });
        return true;
      }
      default: return false;
    }
    setTreeFocus(nodes[i]);
    scrollNavTo(nodes[i]);
    return true;
  }

  // ------------------------------------------------------------------ list mouse interaction
  let pendingCollapse = null;  // path of an already-selected row clicked without modifiers
  let suppressHeaderClick = false;
  function bindPane(pp) {
    const L = pp.el;
    L.body.addEventListener('dragstart', onDragStart);
    L.list.addEventListener('mousedown', (e) => {
      document.body.classList.remove('kbd');
      if (e.target.closest('.rename-input')) return;
      if (e.target.closest('.list-header')) return;
      const row = e.target.closest(ITEM);
      if (e.button === 1) { if (row) e.preventDefault(); return; }
      if (e.button === 2) {
        if (row && !S.sel.has(row.dataset.path)) setSelection([row.dataset.path], row.dataset.path, row.dataset.path);
        if (!row) setSelection([], null, null);
        return;
      }
      if (e.button !== 0) return;
      if (!row) {
        // click into empty area (but not on the scrollbar or the status bar): clear + rubber band
        const lr = el.list.getBoundingClientRect();
        if (e.clientX - lr.left <= el.list.clientWidth && e.clientY - lr.top <= el.list.clientHeight && !e.target.closest('.pane-status')) {
          if (!(e.metaKey || e.ctrlKey || e.shiftKey)) setSelection([], null, null);
          e.preventDefault();
          el.list.focus({ preventScroll: true });
          startRubber(e);
        }
        return;
      }
      const p = row.dataset.path;
      pendingCollapse = null;
      if (e.shiftKey) {
        e.preventDefault();
        selectRange(S.anchor && S.index.has(S.anchor) ? S.anchor : p, p, e.metaKey || e.ctrlKey);
      } else if (e.metaKey || e.ctrlKey) {
        const s = new Set(S.sel);
        if (s.has(p)) s.delete(p); else s.add(p);
        S.sel = s; S.focus = p; S.anchor = p;
        updateSelectionUI();
      } else if (S.sel.has(p) && S.sel.size > 1) {
        pendingCollapse = p;   // allow dragging a multi-selection; collapse on click
        S.focus = p; S.anchor = p;
        updateSelectionUI();
      } else {
        setSelection([p], p, p);
      }
    });
    L.list.addEventListener('click', (e) => {
      if (suppressNextClick) { suppressNextClick = false; return; }
      if (nativeClickBlock) { nativeClickBlock = false; pendingCollapse = null; return; }   // end of a native drag
      const row = e.target.closest(ITEM);
      const plain = !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);
      if (row && pendingCollapse === row.dataset.path && plain) {
        setSelection([row.dataset.path], row.dataset.path, row.dataset.path);
      }
      pendingCollapse = null;
      // single-click to open (setting): plain click on an item opens it, like Explorer's "single-click" mode
      if (row && plain && e.button === 0 && settingVal('singleClick') && !e.target.closest('.rename-input')) {
        const ent = entryOf(row.dataset.path);
        if (ent) openEntries([ent]);
      }
    });
    L.list.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const row = e.target.closest('.row[data-dir="1"], .tile[data-dir="1"]');
      if (!row) return;
      e.preventDefault();
      newTab(row.dataset.path, { activate: false });
    });
    L.list.addEventListener('dblclick', (e) => {
      if (e.target.closest('.rename-input, .list-header')) return;
      const row = e.target.closest(ITEM);
      if (!row || settingVal('singleClick')) return;
      const ent = entryOf(row.dataset.path);
      if (ent) openEntries([ent]);
    });
    L.list.addEventListener('contextmenu', (e) => {
      if (e.target.closest('.rename-input')) return;
      e.preventDefault();
      if (e.target.closest('.list-header')) return;
      const row = e.target.closest(ITEM);
      if (row) openRowMenu(row, e.clientX, e.clientY);
      else openBackgroundMenu(e.clientX, e.clientY);
    });
    L.list.addEventListener('scroll', () => onPane(pp.i, () => {
      el.list.classList.toggle('scrolled', el.list.scrollTop > 0);
      // scroll events are already frame-aligned; rendering synchronously avoids blank flashes
      if (S.view.length > VIRTUAL_MIN) renderWindow();
      else scheduleTags();
      scheduleSaveTabs();
    }), { passive: true });

    // header: sort + resize
    L.head.addEventListener('click', (e) => {
      if (suppressHeaderClick) { suppressHeaderClick = false; return; }
      if (e.target.closest('.col-resizer')) return;
      const h = e.target.closest('.col-head');
      if (!h) return;
      const col = h.dataset.col;
      if (S.sort.col === col) S.sort.dir = -S.sort.dir; else S.sort = { col, dir: window.StromSort.firstDir(col) };
      store.set('sort', S.sort);
      rerenderKeepSelection();
    });
    L.head.addEventListener('pointerdown', (e) => {
      const rz = e.target.closest('.col-resizer');
      if (!rz || e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const col = rz.dataset.col;
      const startX = e.clientX, startW = W()[col];
      rz.setPointerCapture(e.pointerId);
      document.body.classList.add('resizing');
      let moved = false;
      const move = (ev) => {
        moved = true;
        W()[col] = Math.round(clamp(startW + ev.clientX - startX, MIN_W[col], 1200));
        applyColumnWidths();
      };
      const up = () => {
        rz.removeEventListener('pointermove', move);
        rz.removeEventListener('pointerup', up);
        rz.removeEventListener('pointercancel', up);
        document.body.classList.remove('resizing');
        if (moved) { suppressHeaderClick = true; setTimeout(() => { suppressHeaderClick = false; }, 0); store.set(S.dual ? 'colsDual' : 'cols', W()); for (const q of P) onPane(q.i, applyColumnWidths); }
      };
      rz.addEventListener('pointermove', move);
      rz.addEventListener('pointerup', up);
      rz.addEventListener('pointercancel', up);
    });
    L.head.addEventListener('dblclick', (e) => {
      const rz = e.target.closest('.col-resizer');
      if (!rz) return;
      // auto-fit column to content
      const col = rz.dataset.col;
      const cls = { name: 'c-name', loc: 'c-loc', mtime: 'c-mtime', kind: 'c-kind', size: 'c-size' }[col];
      // measure from data (rows may be virtualised), not from the DOM
      const sample = $('.' + cls, el.body) || el.body;
      const ctx2d = document.createElement('canvas').getContext('2d');
      ctx2d.font = getComputedStyle(sample).font;
      const text = {
        name: (e) => e.name, loc: (e) => locLabel(dirname(e.path) || '/'), mtime: (e) => fmtDate(e.mtime),
        kind: (e) => e.kind || '', size: (e) => (e.isDir ? '' : fmtSize(e.size))
      }[col];
      let max = 0;
      for (const e of S.view.slice(0, 5000)) max = Math.max(max, ctx2d.measureText(text(e)).width);
      max = Math.ceil(max);
      W()[col] = Math.round(clamp(max + (col === 'name' ? 48 : 24), MIN_W[col], 900));
      applyColumnWidths();
      store.set(S.dual ? 'colsDual' : 'cols', W());
    });
  }

  function rerenderKeepSelection() {
    renderList({ scroll: el.list.scrollTop });
    if (S.focus) scrollRowIntoView(S.focus);
  }

  // ------------------------------------------------------------------ splitter
  (function initSplitter() {
    const w = store.get('navWidth', 248);
    rootStyle.setProperty('--nav-w', clamp(w, 150, 600) + 'px');
    el.splitter.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.splitter.setPointerCapture(e.pointerId);
      el.splitter.classList.add('dragging');
      document.body.classList.add('resizing');
      const left = el.nav.getBoundingClientRect().left;
      let cur = el.nav.getBoundingClientRect().width;
      const move = (ev) => {
        cur = Math.round(clamp(ev.clientX - left, 150, Math.min(600, window.innerWidth - 320)));
        rootStyle.setProperty('--nav-w', cur + 'px');
      };
      const up = () => {
        el.splitter.removeEventListener('pointermove', move);
        el.splitter.removeEventListener('pointerup', up);
        el.splitter.removeEventListener('pointercancel', up);
        el.splitter.classList.remove('dragging');
        document.body.classList.remove('resizing');
        store.set('navWidth', cur);
        collapseBreadcrumb();
      };
      el.splitter.addEventListener('pointermove', move);
      el.splitter.addEventListener('pointerup', up);
      el.splitter.addEventListener('pointercancel', up);
    });
    el.splitter.addEventListener('dblclick', () => { rootStyle.setProperty('--nav-w', '248px'); store.set('navWidth', 248); });
  })();

  // ------------------------------------------------------------------ menus
  // Items: {action, label, icon, colored, key, disabled, checked, bold, path, data:{k:v}, actionId,
  //         sub: items[] | () => items[] | Promise<items[]>}, {sep}, {title}, {empty}
  let openMenuState = null;   // {menu, opts}
  let subState = null;        // {parent (menu-item el), opts}
  function fillMenu(menu, items, opts) {
    menu.innerHTML = '';
    const frag = document.createDocumentFragment();
    items.forEach((it) => {
      if (it.sep) { const s2 = document.createElement('div'); s2.className = 'menu-sep'; frag.append(s2); return; }
      if (it.title) { const t = document.createElement('div'); t.className = 'menu-title'; t.textContent = it.title; frag.append(t); return; }
      if (it.empty) { const t = document.createElement('div'); t.className = 'menu-empty'; t.textContent = it.empty; frag.append(t); return; }
      const m = document.createElement('div');
      m.className = (opts.itemClass ? opts.itemClass + ' ' : '') + (it.cls ? it.cls + ' ' : '') + 'menu-item' + (it.disabled ? ' disabled' : '') + (it.bold ? ' bold' : '') + (it.sub ? ' has-sub' : '');
      m.setAttribute('role', 'menuitem');
      if (it.action) m.dataset.action = it.action;
      if (it.path) m.dataset.path = it.path;
      if (it.actionId) m.dataset.actionId = it.actionId;
      if (it.data) for (const [k, v] of Object.entries(it.data)) m.dataset[k] = v;
      if (it.disabled) m.setAttribute('aria-disabled', 'true');
      if (it.sub) m.setAttribute('aria-haspopup', 'menu');
      let icon = '';
      if (it.checked !== undefined) icon = it.checked ? ui('i-check', 'i mi-check') : '';
      else if (it.img) icon = `<img class="mi-img" src="${esc(it.img)}" alt="" draggable="false">`;
      else if (it.icon) icon = it.colored ? I.svg(it.icon) : ui(it.icon);
      if (it.checked !== undefined) { m.setAttribute('role', 'menuitemcheckbox'); m.setAttribute('aria-checked', it.checked ? 'true' : 'false'); }
      if (it.disabled) m.tabIndex = -1;
      m.innerHTML = `<span class="mi-ico">${icon}</span><span class="mi-label">${esc(it.label)}</span>` +
        (it.action === 'tag-toggle' && it.data ? `<i class="tag-dot tc-${esc(it.data.color || 'none')}"></i>` : '') +
        (it.key ? `<span class="mi-key">${esc(it.key)}</span>` : '') + (it.sub ? `<span class="mi-sub">${ui('i-chev-right')}</span>` : '');
      m._item = it;
      frag.append(m);
    });
    menu.append(frag);
  }
  function placeMenu(menu, x, y, opts = {}) {
    menu.hidden = false;
    const vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = '0px'; menu.style.top = '0px';
    const r = menu.getBoundingClientRect();
    let left = x, top = y;
    if (left + r.width > vw - 6) left = opts.flipX !== undefined ? Math.max(6, opts.flipX - r.width) : Math.max(6, vw - r.width - 6);
    if (top + r.height > vh - 6) top = opts.flipY !== undefined ? opts.flipY - r.height : Math.max(6, vh - r.height - 6);
    if (top < 6) top = 6;
    menu.style.left = left + 'px'; menu.style.top = top + 'px';
  }
  function showMenu(menu, items, x, y, opts = {}) {
    closeMenus();
    fillMenu(menu, items, opts);
    placeMenu(menu, x, y, opts);
    openMenuState = { menu, opts };
    const bold = $('.menu-item.bold', menu);
    if (bold) bold.scrollIntoView({ block: 'nearest' });
  }
  // static menu (#more-menu): items are real elements with ids
  function showStaticMenu(menu, x, y, opts = {}) {
    closeMenus();
    $$('.menu-item.active', menu).forEach((n) => n.classList.remove('active'));
    placeMenu(menu, x, y, opts);
    openMenuState = { menu, opts };
  }
  let subTimer = 0, subSeq = 0;
  async function openSub(m) {
    if (subState && subState.parent === m) return;
    closeSub();
    const it = m._item;
    if (!it || !it.sub || it.disabled) return;
    const seq = ++subSeq;
    subState = { parent: m };
    m.classList.add('sub-open');
    const show = (items) => {
      if (seq !== subSeq) return;
      fillMenu(el.subMenu, items && items.length ? items : [{ empty: it.subEmpty || 'No items' }], {});
      const r = m.getBoundingClientRect();
      placeMenu(el.subMenu, r.right + 2, r.top - 5, { flipX: r.left - 2 });
    };
    let items = typeof it.sub === 'function' ? it.sub() : it.sub;
    if (items && typeof items.then === 'function') {
      show([{ empty: 'Loading…' }]);
      try { items = await items; } catch (e) { items = []; }
    }
    show(items);
  }
  function closeSub() {
    clearTimeout(subTimer);
    subSeq++;
    if (subState) { subState.parent.classList.remove('sub-open'); subState = null; }
    el.subMenu.hidden = true;
  }
  function closeMenu(menu) {
    if (menu.hidden) return;
    menu.hidden = true;
    if (openMenuState && openMenuState.menu === menu) {
      closeSub();
      const st = openMenuState;
      openMenuState = null;
      if (st.opts.onClose) st.opts.onClose();
    }
  }
  const ALL_MENUS = [el.ctx, el.crumbMenu, el.sortMenu, el.moreMenu, $('#view-menu')];
  function closeMenus() { closeSub(); ALL_MENUS.forEach(closeMenu); }
  for (const menu of [...ALL_MENUS, el.subMenu]) {
    menu.addEventListener('mousedown', (e) => { if (!e.target.closest('input')) e.preventDefault(); });
    menu.addEventListener('mousemove', (e) => {
      const m = e.target.closest('.menu-item');
      $$('.menu-item.active', menu).forEach((x) => { if (x !== m) x.classList.remove('active'); });
      if (m && !m.classList.contains('disabled')) m.classList.add('active');
      if (menu === el.subMenu) return;
      if (m && m.classList.contains('has-sub')) { clearTimeout(subTimer); subTimer = setTimeout(() => openSub(m), 120); }
      else if (subState && m && m !== subState.parent) { clearTimeout(subTimer); subTimer = setTimeout(closeSub, 200); }
    });
    menu.addEventListener('mouseleave', () => $$('.menu-item.active', menu).forEach((x) => { if (!x.classList.contains('sub-open')) x.classList.remove('active'); }));
    menu.addEventListener('click', (e) => {
      const m = e.target.closest('.menu-item');
      if (!m || m.classList.contains('disabled')) return;
      if (m.classList.contains('has-sub')) { openSub(m); return; }
      pickMenuItem(menu, m);
    });
    menu.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  el.subMenu.addEventListener('mouseenter', () => clearTimeout(subTimer));
  function pickMenuItem(menu, m) {
    const st = openMenuState;
    closeMenus();
    if (st && st.opts.onPick) st.opts.onPick(m._item || { el: m, id: m.id }, m);
  }
  function menuKeydown(e) {
    if (!openMenuState) return false;
    const inSub = !!subState && !el.subMenu.hidden && $('.menu-item.active', el.subMenu);
    const menu = inSub ? el.subMenu : openMenuState.menu;
    const items = $$('.menu-item:not(.disabled)', menu);
    let i = items.findIndex((x) => x.classList.contains('active'));
    if (e.key === 'Escape') { if (inSub) { closeSub(); return true; } closeMenus(); return true; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return true;
      i = e.key === 'ArrowDown' ? (i + 1) % items.length : (i <= 0 ? items.length - 1 : i - 1);
      items.forEach((x) => x.classList.remove('active'));
      items[i].classList.add('active');
      items[i].scrollIntoView({ block: 'nearest' });
      if (!inSub && subState && items[i] !== subState.parent) closeSub();
      return true;
    }
    if (e.key === 'ArrowRight' && !inSub && i >= 0 && items[i].classList.contains('has-sub')) {
      openSub(items[i]).then(() => { const f = $('.menu-item:not(.disabled)', el.subMenu); if (f) f.classList.add('active'); });
      return true;
    }
    if (e.key === 'ArrowLeft' && inSub) { closeSub(); return true; }
    if (e.key === 'Enter') {
      if (i < 0) { closeMenus(); return true; }
      if (items[i].classList.contains('has-sub')) { e.key === 'Enter' && openSub(items[i]).then(() => { const f = $('.menu-item:not(.disabled)', el.subMenu); if (f) f.classList.add('active'); }); return true; }
      pickMenuItem(menu, items[i]);
      return true;
    }
    if (e.key === 'Tab') { closeMenus(); return true; }
    return true; // swallow other keys while a menu is open
  }
  document.addEventListener('mousedown', (e) => {
    if (!openMenuState) return;
    if (e.target.closest('.menu')) return;
    if (e.target.closest('.crumb-sep.open, .crumb-overflow.open, #cmd-sort.open, #cmd-view.open, #cmd-more.open, #cmd-new-template.open')) return; // toggle handled by click
    closeMenus();
  }, true);
  window.addEventListener('blur', closeMenus);
  window.addEventListener('resize', () => { closeMenus(); collapseBreadcrumb(); });

  function copyPathSub() {
    return [
      { action: 'copy-path-posix', label: 'Path', icon: 'i-link' },
      { action: 'copy-path-quoted', label: 'Path for shell (quoted)', icon: 'i-terminal' },
      { action: 'copy-path-tilde', label: 'Path with ~', icon: 'i-folder-line' },
      { action: 'copy-path-url', label: 'file:// URL', icon: 'i-open' },
      { action: 'copy-name', label: 'Name only', icon: 'i-file-line' }
    ];
  }
  function actionsSub(entries) {
    const T = tools();
    const build = () => {
      const list = T && typeof T.actionsFor === 'function' ? (T.actionsFor(entries) || []) : [];
      const items = list.map((a) => ({ action: 'run-action', actionId: a.id, label: a.name, icon: 'i-bolt', key: a.key || undefined, entries }));
      items.push({ sep: true }, { action: 'tool-actions', label: 'Manage actions…', icon: 'i-command' });
      if (items.length === 2) items.unshift({ empty: 'No actions for this selection' });
      return items;
    };
    if (T && typeof T.loadActions === 'function' && !actionsLoaded) {
      return Promise.resolve(T.loadActions()).catch(() => null).then(() => { actionsLoaded = true; return build(); });
    }
    return build();
  }
  let actionsLoaded = false;
  function refreshActionsCache() {
    const T = tools();
    if (T && typeof T.loadActions === 'function') Promise.resolve(T.loadActions()).then(() => { actionsLoaded = true; }).catch(() => null);
  }
  function viewSub() {
    return [
      { action: 'view:icons', label: 'Large icons', checked: S.viewMode === 'icons', key: '⌥⌘1' },
      { action: 'view:list', label: 'List', checked: S.viewMode === 'list', key: '⌥⌘2' },
      { action: 'view:details', label: 'Details', checked: S.viewMode === 'details', key: '⌥⌘3' }
    ];
  }
  // context-menu "Tags" submenu: known Finder tags, checked when every selected item has the tag
  function tagsSub(entries) {
    const known = tagItems();
    const have = (name) => entries.length > 0 && entries.every((e) => (tagCache.get(e.path) || []).some((t) => t.name === name));
    const items = known.map((t) => ({ action: 'tag-toggle', label: t.name, checked: have(t.name), data: { tag: t.name, color: t.color }, entries }));
    if (!items.length) items.push({ empty: 'No tags' });
    return items;
  }
  async function toggleTag(name, color, entries) {
    if (!entries.length) return;
    const paths = entries.map((e) => e.path);
    const on = entries.every((e) => (tagCache.get(e.path) || []).some((t) => t.name === name));
    try {
      const d = await apiPost('/api/tags/set', on ? { paths, remove: [name] } : { paths, add: [{ name, color: color || 'none' }] });
      if (d && d.tags && !Array.isArray(d.tags)) for (const [k, v] of Object.entries(d.tags)) tagCache.set(k, (v || []).map(normTag).filter((x) => x && x.name));
      else for (const p of paths) tagCache.delete(p);
      if (d && d.errors && Object.keys(d.errors).length) toast(Object.values(d.errors)[0], 'error');
      for (const p of paths) paintTags(p);
      scheduleTags();
      toast(on ? `Removed tag “${name}”` : `Tagged “${name}”`);
    } catch (e) { toastError(e); }
  }
  function runMenuItem(it, ctx) {
    if (it.action === 'tag-toggle') { toggleTag(it.data.tag, it.data.color, it.entries || selectedEntries()); return; }
    if (it.action && it.action.startsWith('view:')) { setView(it.action.slice(5)); return; }
    if (it.action === 'run-action') {
      const T = tools();
      if (T && typeof T.runAction === 'function') T.runAction(it.actionId, it.entries || selectedEntries());
      return;
    }
    if (it.action === 'new-template') { run('new-file', { ext: it.data.ext }); return; }
    if (it.action === 'open-with-app') { openWith(it.entries || ctx.entries || selectedEntries(), it.data.app); return; }
    run(it.action, ctx);
  }

  function openRowMenu(row, x, y) {
    const p = row.dataset.path;
    if (!S.sel.has(p)) setSelection([p], p, p);
    const sel = selectedEntries();
    const single = sel.length === 1 ? sel[0] : null;
    const ro = readOnly() || sel.some((e) => isArchivePath(e.path));
    refreshActionsCache();
    checkPasteboard();
    const onDisk = sel.length > 0 && !sel.some((e) => isArchivePath(e.path));   // real files (not archive members)
    const nb = onDisk ? bridge() : null;
    const items = [{ action: 'open', label: 'Open', icon: 'i-open', key: '↩' }];
    if (nb) items.push({ action: 'open-with', label: 'Open With', icon: 'i-apps', sub: () => openWithSub(sel), subEmpty: 'No apps found' });
    else if (single && single.archive) items.push({ action: 'open-external', label: 'Open with default app', icon: 'i-archive' });
    if (single && (single.isDir || single.archive)) items.push({ action: 'open-tab', label: 'Open in new tab', icon: 'i-tab' });
    if (single && (single.isDir || single.archive) && S.dual) items.push({ action: 'open-other', label: 'Open in other pane', icon: 'i-dual' });
    if ((S.search || S.branch) && single) items.push({ action: 'open-location', label: 'Open file location', icon: 'i-folder-line' });
    items.push({ action: 'quicklook', label: 'Quick Look', icon: 'i-quicklook', key: '⌘Y' },
      { action: 'info', label: 'Get Info', icon: 'i-info', key: '⌘I' },
      { action: 'reveal', label: 'Show in Finder', icon: 'i-finder' });
    if (nb) items.push({ action: 'share', label: 'Share…', icon: 'i-share' });
    if (single && single.isDir && !ro) { const pin = pinMenuItem(single.path); if (pin) items.push(pin); }
    if (single && single.isDir && !ro && onDisk && canImportPhone()) items.push({ action: 'import-iphone', label: 'Import from iPhone…', icon: 'i-cloud-down' });
    if (single && ejectableVolume(single.path)) items.push({ action: 'eject', label: 'Eject', icon: 'i-eject', key: '⌘E' });
    if (onDisk && sel.some((e) => e.cloud === 'cloud')) items.push({ action: 'cloud-download', label: 'Download Now', icon: 'i-cloud-down' });
    if (onDisk && sel.some((e) => e.cloud === 'local')) items.push({ action: 'cloud-evict', label: 'Remove Download', icon: 'i-cloud' });
    items.push(
      { sep: true },
      { action: 'cut', label: 'Cut', icon: 'i-cut', key: '⌘X', disabled: ro },
      { action: 'copy', label: 'Copy', icon: 'i-copy', key: '⌘C' }
    );
    if (single && single.isDir) items.push({ action: 'paste', label: 'Paste', icon: 'i-paste', key: '⌘V', disabled: !canPaste() || ro });
    items.push({ action: 'duplicate', label: 'Duplicate', icon: 'i-duplicate', key: '⌘D', disabled: ro });
    if (S.dual) {
      items.push({ action: 'copy-other', label: 'Copy to other pane', icon: 'i-copy', key: 'F5' },
        { action: 'move-other', label: 'Move to other pane', icon: 'i-swap', key: 'F6', disabled: ro });
    }
    items.push(
      { sep: true },
      { action: 'rename', label: 'Rename', icon: 'i-rename', key: 'F2', disabled: !single || ro },
      { action: 'tool-rename', label: 'Multi-rename…', icon: 'i-rename', key: keyLabel('tool-rename'), disabled: ro },
      { action: 'trash', label: 'Move to Trash', icon: 'i-trash', key: '⌘⌫', disabled: ro },
      { sep: true }
    );
    if (single && single.archive) {
      const base = single.name.replace(/\.(tar\.gz|tar\.bz2|tar\.xz|[^.]+)$/i, '');
      items.push({ action: 'extract-here', label: 'Extract here', icon: 'i-extract', disabled: readOnly() },
        { action: 'extract-folder', label: `Extract to “${base}”`, icon: 'i-extract', disabled: readOnly() });
    }
    items.push({ action: 'compress', label: sel.length > 1 ? `Compress ${sel.length} items to ZIP` : 'Compress to ZIP', icon: 'i-compress', disabled: ro });
    items.push(
      { action: 'tags', label: 'Tags', icon: 'i-tag', sub: () => tagsSub(sel), disabled: !tagsOn() || ro },
      { action: 'actions', label: 'Actions', icon: 'i-bolt', sub: () => actionsSub(sel) },
      { action: 'tool-checksum', label: 'Checksums…', icon: 'i-hash', disabled: !sel.some((e) => !e.isDir) },
      { sep: true },
      { action: 'copy-path', label: sel.length > 1 ? 'Copy paths' : 'Copy path', icon: 'i-link', sub: copyPathSub }
    );
    if (onDisk && window.StromMind && StromMind.available && StromMind.available()) {   // §19.5/§19.6
      items.push({ sep: true },
        { action: 'mind-related', label: 'Show Related', icon: 'i-mind', key: '⌥⌘R' },
        { action: 'mind-why', label: 'Why Is This Here?', icon: 'i-info', disabled: !single },
        { action: 'mind-pack', label: 'Make Context Pack…', icon: 'i-pack' });
      if (window.StromChat && StromChat.available && StromChat.available()) items.push({ action: 'mind-chat-selection', label: sel.length > 1 ? 'Ask About These Files…' : 'Ask About This File…', icon: 'i-chat' });
    }
    const ctx = { pasteTarget: single && single.isDir ? single.path : null, target: single, entries: sel, x, y };
    showMenu(el.ctx, items, x, y, { onPick: (it) => runMenuItem(it, ctx) });
  }
  function templateItems() {
    return TEMPLATES.map((t) => ({ action: 'new-template', cls: 'new-template', data: { ext: t.ext }, label: t.label, icon: t.icon, colored: true, key: t.ext ? '.' + t.ext : '' }));
  }
  function openBackgroundMenu(x, y) {
    setSelection([], null, null);
    checkPasteboard();
    const ro = readOnly();
    refreshActionsCache();
    const items = [
      { action: 'new-folder', label: 'New folder', icon: 'i-new-folder', colored: true, key: '⌘⇧N', disabled: ro },
      { action: 'new-file', label: 'New file', icon: 'i-new-file', colored: true, disabled: ro, sub: ro ? null : templateItems },
      { sep: true },
      { action: 'paste', label: 'Paste', icon: 'i-paste', key: '⌘V', disabled: !canPaste() || ro },
      { action: 'undo', label: S.undo.length ? `Undo ${S.undo[0].label}` : 'Undo', icon: 'i-undo', key: '⌘Z', disabled: !S.undo.length },
      { action: 'refresh', label: 'Refresh', icon: 'i-refresh', key: '⌘R' },
      { sep: true },
      { action: 'view', label: 'View', icon: 'i-view-' + (S.viewMode || 'details'), sub: viewSub },
      { action: 'toggle-branch', label: 'Flat view', checked: !!S.branch, key: '⌘B' },
      { action: 'quick-filter', label: 'Quick filter', icon: 'i-filter', key: '⌘S' },
      { action: 'sizes', label: 'Calculate folder sizes', icon: 'i-sizes' },
      { action: 'toggle-hidden', label: 'Show hidden items', checked: showHidden(), key: '⌘⇧.' },
      { sep: true },
      { action: 'terminal', label: 'Open in Terminal', icon: 'i-terminal' },
      { action: 'actions', label: 'Actions', icon: 'i-bolt', sub: () => actionsSub([]) },
      { action: 'tool-rules', label: 'Folder rules…', icon: 'i-bolt' },
      { action: 'tool-duplicates', label: 'Find duplicates…', icon: 'i-duplicates' }
    ];
    if (S.dual) items.push({ action: 'tool-compare', label: 'Compare folders…', icon: 'i-compare' });
    if (canImportPhone() && S.cur && !S.search && !ro) items.push({ sep: true }, { action: 'import-iphone', label: 'Import from iPhone…', icon: 'i-cloud-down' });
    items.push({ sep: true }, { action: 'copy-path', label: 'Copy path', icon: 'i-link', sub: copyPathSub });
    showMenu(el.ctx, items, x, y, { onPick: (it) => runMenuItem(it, { target: S.cur ? { path: S.cur, isDir: true } : null, x, y }) });
  }
  const canImportPhone = () => document.documentElement.classList.contains('native-shell') && !!(window.stromNative && typeof window.stromNative.importFromiPhone === 'function');
  function openTemplateMenu() {
    const b = cmd['new-template'];
    if (b.classList.contains('open')) { closeMenus(); return; }
    const r = cmd['new-file'].getBoundingClientRect();
    b.classList.add('open');
    showMenu(el.sortMenu, templateItems(), r.left, r.bottom + 4, {
      onClose: () => b.classList.remove('open'),
      onPick: (it) => run('new-file', { ext: it.data.ext })
    });
  }
  function openMoreMenu() {
    const b = cmd.more;
    if (b.classList.contains('open')) { closeMenus(); return; }
    updateCommands();
    cmd.compare.disabled = false;
    b.classList.add('open');
    const r = b.getBoundingClientRect();
    showStaticMenu(el.moreMenu, r.right, r.bottom + 4, { flipX: r.right,
      onClose: () => b.classList.remove('open'),
      onPick: (it) => { const id = it.id || (it.el && it.el.id); const btn = id && $('#' + id); if (btn) runCommandButton(btn); }
    });
    // right-align with the button
    const mr = el.moreMenu.getBoundingClientRect();
    el.moreMenu.style.left = Math.max(6, r.right - mr.width) + 'px';
  }
  function openSortMenu() {
    if (cmd.sort.classList.contains('open')) { closeMenus(); return; }
    const r = cmd.sort.getBoundingClientRect();
    const cols = activeCols();
    const items = cols.map((c) => ({ action: 'sort:' + c, label: COLS[c], checked: S.sort.col === c }));
    const dl = window.StromSort.dirLabels(S.sort.col);
    items.push({ sep: true },
      { action: 'dir:1', label: dl.asc, checked: S.sort.dir > 0 },
      { action: 'dir:-1', label: dl.desc, checked: S.sort.dir < 0 },
      { sep: true },
      { action: 'folders:top', label: 'Keep Folders on Top', checked: !!settingVal('foldersFirst') });
    cmd.sort.classList.add('open');
    showMenu(el.sortMenu, items, r.left, r.bottom + 4, {
      onClose: () => cmd.sort.classList.remove('open'),
      onPick: (it) => {
        const [k, v] = it.action.split(':');
        if (k === 'folders') { setSettings({ foldersFirst: !settingVal('foldersFirst') }); return; }   // saved in Settings; re-renders every pane
        if (k === 'sort') S.sort = { col: v, dir: S.sort.col === v ? S.sort.dir : window.StromSort.firstDir(v) };
        else S.sort.dir = +v;
        store.set('sort', S.sort);
        rerenderKeepSelection();
      }
    });
  }

  // ------------------------------------------------------------------ commands
  const ROERR = 'Archives are read-only';
  const tools = () => window.StromTools || null;
  function openTool(name, opts) {
    const T = tools();
    if (T && typeof T.open === 'function') T.open(name, opts);
    else toast('Tools aren’t available', 'error');
  }

  async function run(action, ctx = {}) {
    const ro = readOnly();
    const sel = () => (ctx.entries || selectedEntries());
    switch (action) {
      case 'open': openEntries(selectedEntries()); break;
      case 'open-external': {
        const t = ctx.target || selectedEntries()[0];
        if (t) apiPost('/api/open', { path: t.path }).catch(toastError);
        break;
      }
      case 'reveal': {
        const s2 = selectedEntries();
        const p = s2.length ? s2[0].path : S.cur;
        apiPost('/api/reveal', { path: p }).catch(toastError);
        break;
      }
      case 'terminal': {
        const s2 = selectedEntries();
        let p = ctx.fromCommandBar && s2.length === 1 && s2[0].isDir ? s2[0].path : S.cur;
        if (isArchivePath(p)) p = dirname(archiveFile(p));
        apiPost('/api/terminal', { path: p }).catch(toastError);
        break;
      }
      case 'cut': case 'copy': {
        const paths = selectedEntries().map((e) => e.path);
        if (!paths.length) return;
        if (action === 'cut' && (ro || paths.some(isArchivePath))) { toast(ROERR, 'error'); return; }
        S.clip = { mode: action, paths, set: new Set(paths) };
        markCutAll();
        updateStatus(); updateCommands();
        writePasteboard(paths);   // native app: Finder, Mail, Slack… can paste the files (§15.1)
        break;
      }
      case 'paste': if (ro && !ctx.pasteTarget) { toast(ROERR, 'error'); return; } paste(ctx.pasteTarget || S.cur); break;
      case 'open-tab': {
        const t = ctx.target || (selectedEntries().length === 1 ? selectedEntries()[0] : null);
        if (t && (t.isDir || t.archive)) newTab(t.archive ? t.path + '!/' : t.path, { activate: false });
        break;
      }
      case 'open-other': {
        const t = ctx.target || (selectedEntries().length === 1 ? selectedEntries()[0] : null);
        if (t && (t.isDir || t.archive) && S.dual) { const o = 1 - AP; navigate(t.archive ? t.path + '!/' : t.path, { pane: o }); }
        break;
      }
      case 'open-location': {
        const t = ctx.target || (selectedEntries().length === 1 ? selectedEntries()[0] : null);
        if (t && dirname(t.path)) navigate(dirname(t.path), { select: [t.path] });
        break;
      }
      case 'pin': { const t = ctx.target; if (t && t.isDir) addPins([t.path]); break; }
      case 'unpin': { const t = ctx.target; if (t) removePin(t.path); break; }
      case 'toggle-preview': togglePreview(); break;
      case 'rename': {
        const s2 = selectedEntries();
        if (s2.length === 1) { if (ro) { toast(ROERR, 'error'); return; } startRename(s2[0].path); }
        break;
      }
      case 'trash': trashSelection(); break;
      case 'quicklook': quickLook(); break;
      case 'info': openInfo(ctx.target || (selectedEntries().length ? selectedEntries() : null)); break;
      case 'settings': openTool('settings'); break;
      case 'help': openTool('help'); break;
      case 'about': openTool('about'); break;
      case 'quit': quitApp(); break;
      case 'copy-path': case 'copy-path-posix': copyText(selectedEntries().map((e) => e.path).join('\n') || S.cur); break;
      case 'copy-path-quoted': copyText((selectedEntries().length ? selectedEntries().map((e) => e.path) : [S.cur]).map(shellQuote).join(' ')); break;
      case 'copy-path-tilde': copyText((selectedEntries().length ? selectedEntries().map((e) => e.path) : [S.cur]).map(prettyPath).join('\n')); break;
      case 'copy-path-url': copyText((selectedEntries().length ? selectedEntries().map((e) => e.path) : [S.cur]).map(fileUrl).join('\n')); break;
      case 'copy-name': copyText((selectedEntries().length ? selectedEntries().map((e) => e.name) : [basename(S.cur)]).join('\n'), 'Name copied to clipboard'); break;
      case 'new-folder': if (ro) { toast(ROERR, 'error'); return; } createNew('mkdir', 'New folder'); break;
      case 'new-file': if (ro) { toast(ROERR, 'error'); return; } createNew('newfile', templateName(ctx.ext !== undefined ? ctx.ext : 'txt')); break;
      case 'refresh': fullRefresh(); break;
      case 'toggle-hidden': toggleHidden(); break;
      case 'undo': undo(); break;
      case 'duplicate': duplicateSelection(); break;
      case 'compress': compressSelection(sel()); break;
      case 'extract-here': case 'extract-folder': {
        const t = ctx.target || (selectedEntries().length === 1 ? selectedEntries()[0] : null);
        if (t && t.archive) extractArchive(t, action === 'extract-here' ? 'here' : 'folder');
        break;
      }
      case 'toggle-branch': toggleBranch(); break;
      case 'sizes': computeFolderSizes(); break;
      case 'toggle-dual': toggleDual(); break;
      case 'quick-filter': openFilter(); break;
      case 'copy-other': transferToOther('copy'); break;
      case 'move-other': transferToOther('move'); break;
      case 'swap-panes': swapPanes(); break;
      case 'tool-rename': if (ro) { toast(ROERR, 'error'); return; } openTool('rename'); break;
      case 'tool-compare': openTool('compare'); break;
      case 'tool-duplicates': openTool('duplicates'); break;
      case 'tool-checksum': openTool('checksum'); break;
      case 'tool-actions': openTool('actions'); break;
      case 'tool-rules': openTool('rules'); break;
      case 'undo-history': openTool('history'); break;
      case 'workspace-save': openTool('workspace'); break;
      case 'tool-smart': openTool('smart', S.search && !S.search.tag && !S.search.smart ? { query: S.search.q, scope: S.cur, contents: !!S.search.content } : { scope: S.cur && !isArchivePath(S.cur) ? S.cur : S.home }); break;
      case 'tool-sync': openTool('compare', { sync: true }); break;
      case 'tool-usage': {
        const t = ctx.target && ctx.target.isDir ? ctx.target.path : S.cur;
        openTool('usage', { path: t && !isArchivePath(t) ? t : S.home });
        break;
      }
      case 'tool-palette': openTool('palette'); break;
      case 'connect': openTool('connect'); break;
      case 'eject': ejectVolume(ctx.target && ejectableVolume(ctx.target.path) ? ejectableVolume(ctx.target.path) : ejectTarget()); break;
      case 'cloud-download': case 'cloud-evict': cloudAction(action === 'cloud-download' ? 'download' : 'evict', sel()); break;
      case 'share': shareEntries(sel(), ctx.x, ctx.y); break;
      case 'open-with-other': openWithOther(ctx.entries || selectedEntries()); break;
      case 'import-iphone': {   // §19.11 Continuity Camera (native shell)
        const t = ctx.target && ctx.target.isDir ? ctx.target.path : S.cur;
        if (t && canImportPhone()) window.stromNative.importFromiPhone(t, ctx.x || 0, ctx.y || 0);
        break;
      }
      case 'mind-ask': case 'mind-chat': case 'mind-chat-open': case 'mind-chat-selection': {   // §20.5 Chat (chat.js); Ask without Chat falls back to Strom Mind
        const C = window.StromChat;
        const inAsk = action === 'mind-ask' && searchScope === 'ask' && document.activeElement === el.search;
        if (C && typeof C.command === 'function' && (action !== 'mind-ask' || inAsk || C.isOpen())) {
          C.command(action === 'mind-ask' ? 'ask' : action === 'mind-chat' ? 'toggle' : action === 'mind-chat-open' ? 'open' : 'selection', Object.assign({ entries: ctx.entries || selectedEntries(), question: inAsk ? el.search.value.trim() : '' }, ctx));
          break;
        }
        if (action !== 'mind-ask') { toast('Chat isn’t available', 'error'); break; }
        const M = window.StromMind;
        if (M && typeof M.command === 'function') M.command('ask', Object.assign({ entries: ctx.entries || selectedEntries() }, ctx));
        else toast('Strom Mind isn’t available', 'error');
        break;
      }
      case 'mind-related': case 'mind-inbox': case 'mind-pack': case 'mind-garden': case 'mind-settings': case 'mind-why': case 'mind-reindex': {
        const M = window.StromMind;
        if (M && typeof M.command === 'function') M.command(action.slice(5), Object.assign({ entries: ctx.entries || selectedEntries() }, ctx));
        else toast('Strom Mind isn’t available', 'error');
        break;
      }
      default: break;
    }
  }

  // ---- macOS integration (§15.3)
  function volumeItems() {
    const out = [];
    for (const sec of ((S.places && S.places.sections) || [])) if (sec && sec.id === 'volumes' && Array.isArray(sec.items)) out.push(...sec.items);
    return out;
  }
  function ejectableVolume(p) {
    return (p && p !== '/' && volumeItems().find((v) => v && v.ejectable && v.path === p)) || null;
  }
  // ⌘E: the focused sidebar volume, a selected volume, or the volume the current folder is on
  function ejectTarget() {
    if (el.nav.contains(document.activeElement)) {
      const n = $('.focused', el.nav);
      const v = n && ejectableVolume(n.dataset.path || n.dataset.place);
      if (v) return v;
    }
    const sel = selectedEntries();
    if (sel.length === 1 && ejectableVolume(sel[0].path)) return ejectableVolume(sel[0].path);
    const cur = S.cur ? (archiveFile(S.cur) || S.cur) : '';
    let best = null;
    for (const v of volumeItems()) {
      if (v && v.ejectable && v.path && v.path !== '/' && isUnder(cur, v.path) && (!best || v.path.length > best.path.length)) best = v;
    }
    return best;
  }
  async function ejectVolume(v) {
    if (!v || !v.path) return;
    const name = v.name || displayName(v.path);
    toast(`Ejecting “${name}”…`);
    try { await apiPost('/api/eject', { path: v.path }); }
    catch (e) {
      toast(e.status === 501 ? 'Ejecting is only available on macOS' : (/^Eject failed/i.test(e.message || '') ? e.message : `Couldn’t eject “${name}”: ${e.message}`), 'error', 0);
      return;
    }
    toast(`“${name}” was ejected`, 'success');
    // panes that showed the volume go home (other tabs walk up when they're refreshed)
    for (const p of P) {
      if (p.i !== AP && !S.dual) continue;
      const c = paneCur(p.i);
      if (c && isUnder(archiveFile(c) || c, v.path)) navigate(S.home || '/', { pane: p.i });
    }
    reloadPlaces(true);
  }
  async function cloudAction(action, entries) {
    const want = action === 'download' ? 'cloud' : 'local';
    const paths = entries.filter((e) => e.cloud === want && !isArchivePath(e.path)).map((e) => e.path);
    if (!paths.length) return;
    let r;
    try { r = await apiPost('/api/cloud', { action, paths }); }
    catch (e) { toast(e.status === 501 ? 'iCloud Drive is only available on macOS' : e.message, 'error'); return; }
    const errs = ((r && r.results) || []).filter((x) => x && x.error);
    if (errs.length) { toast(errs.length === 1 ? errs[0].error : `${errs[0].error} (and ${errs.length - 1} more)`, 'error'); }
    else toast(action === 'download' ? `Downloading ${itemsText(paths.length)} from iCloud…` : `Removed the download of ${itemsText(paths.length)} — still in iCloud`, 'success');
    const pi = inS;
    for (const ms of [700, 2500, 7000]) setTimeout(() => refresh({ pane: pi, silent: true }), ms);
  }
  const DATA_PNG = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;
  async function openWithSub(entries) {
    const b = bridge();
    const files = entries.filter((e) => !isArchivePath(e.path));
    if (!b || !files.length) return [];
    let r;
    try { r = await b.call('open-with-list', { path: files[0].path }, { timeout: 8000 }); }
    catch (e) { return [{ empty: 'Couldn’t list the apps' }, { sep: true }, { action: 'open-with-other', label: 'Other…', entries: files }]; }
    const apps = (r && Array.isArray(r.apps) ? r.apps : []).filter((a) => a && typeof a.path === 'string' && a.path);
    const items = apps.map((a) => {
      const name = String(a.name || basename(a.path).replace(/\.app$/i, ''));
      return {
        action: 'open-with-app', label: a.isDefault ? `${name} (default)` : name, data: { app: a.path }, entries: files,
        img: typeof a.icon === 'string' && DATA_PNG.test(a.icon) ? a.icon : '', icon: 'i-apps'
      };
    });
    if (items.length) items.push({ sep: true });
    items.push({ action: 'open-with-other', label: 'Other…', entries: files });
    return items;
  }
  async function openWith(entries, app) {
    const b = bridge();
    const paths = entries.filter((e) => !isArchivePath(e.path)).map((e) => e.path);
    if (!b || !paths.length || !app) return;
    try {
      const r = await b.call('open-with', { paths, app }, { timeout: 120000 });
      if (r && r.ok === false) toast(r.error || 'Couldn’t open the item', 'error');
    } catch (e) { toastError(e); }
  }
  async function openWithOther(entries) {
    const b = bridge();
    const paths = entries.filter((e) => !isArchivePath(e.path)).map((e) => e.path);
    if (!b || !paths.length) return;
    try {
      const r = await b.call('open-with-other', { paths }, { timeout: 0 });   // waits for the user's choice
      if (r && r.ok === false && r.error) toast(r.error, 'error');
    } catch (e) { toastError(e); }
  }
  async function shareEntries(entries, x, y) {
    const b = bridge();
    const paths = entries.filter((e) => !isArchivePath(e.path)).map((e) => e.path);
    if (!b || !paths.length) return;
    if (x === undefined || y === undefined) {
      // keyboard / palette: next to the first selected item
      const r = S.rows.get(paths[0]);
      const box = r ? r.getBoundingClientRect() : el.list.getBoundingClientRect();
      x = box.left + 24; y = box.top + box.height / 2;
    }
    try { await b.call('share', { paths, x: Math.round(x), y: Math.round(y) }, { timeout: 10000 }); }
    catch (e) { toastError(e); }
  }

  const shellQuote = (p) => (/^[\w@%+=:,./-]+$/.test(p) ? p : "'" + p.replace(/'/g, "'\\''") + "'");
  const fileUrl = (p) => 'file://' + p.split('/').map((seg) => encodeURIComponent(seg).replace(/%21/g, '!')).join('/');
  const TEMPLATES = [
    { ext: 'txt', label: 'Text document', name: 'New text document.txt', icon: 'ft-text' },
    { ext: 'md', label: 'Markdown document', name: 'New document.md', icon: 'ft-text' },
    { ext: 'rtf', label: 'Rich Text document', name: 'New document.rtf', icon: 'ft-doc' },
    { ext: 'html', label: 'HTML page', name: 'New page.html', icon: 'ft-code' },
    { ext: '', label: 'Empty file', name: 'New file', icon: 'ft-file' }
  ];
  const templateName = (ext) => (TEMPLATES.find((t) => t.ext === ext) || TEMPLATES[0]).name;

  // shows errors / warnings from {results:[{source,target,error?,warning?}]}; returns the error list
  function reportResults(r, okMsg) {
    const results = (r && r.results) || [];
    const errs = results.filter((x) => x.error);
    const warns = results.filter((x) => !x.error && x.warning);
    if (errs.length) toast(errs.length === 1 ? errs[0].error : `${errs[0].error} (and ${errs.length - 1} more ${plural(errs.length - 1, 'error', 'errors')})`, 'error');
    else if (warns.length) toast(warns[0].warning, 'warning', 6000);
    else if (okMsg) toast(okMsg, 'success');
    return errs;
  }
  // bookkeeping after any mutating API call
  function afterMutation() { scheduleUndoRefresh(0); }

  // ---- macOS pasteboard (native app only, §15.1). The internal clipboard (S.clip) keeps
  // copy/cut semantics; the pasteboard additionally carries the files' URLs to other apps.
  function canPaste() { return !!(S.clip && S.clip.paths.length) || pbExternal; }
  async function writePasteboard(paths) {
    const b = bridge();
    if (!b) return;
    const real = paths.filter((p) => !isArchivePath(p));   // archive members aren't files on disk
    try {
      // nothing writable: remember the current changeCount so ⌘V still pastes Strom's own clipboard
      const r = real.length ? await b.call('pasteboard-write', { paths: real }, { timeout: 4000 })
        : await b.call('pasteboard-read', {}, { timeout: 4000 });
      if (r && r.changeCount !== undefined) pbCount = r.changeCount;
      pbExternal = false;
      updateCommands();
    } catch (e) { /* app busy or gone: internal clipboard still works */ }
  }
  // → paths of files another app put on the pasteboard since Strom's last copy, else null
  async function externalPasteboardFiles() {
    const b = bridge();
    if (!b) return null;
    let r;
    try { r = await b.call('pasteboard-read', {}, { timeout: 2000 }); } catch (e) { return null; }
    const paths = r && Array.isArray(r.paths) ? r.paths.filter((x) => typeof x === 'string' && x.charAt(0) === '/') : [];
    pbExternal = !!(r && r.changeCount !== pbCount && paths.length);
    return pbExternal ? paths : null;
  }
  let pbCheckAt = 0;
  function checkPasteboard() {
    if (!bridge() || Date.now() - pbCheckAt < 400) return;
    pbCheckAt = Date.now();
    const was = pbExternal;
    externalPasteboardFiles().then(() => { if (was !== pbExternal) updateCommands(); });
  }

  function markCutAll() {
    for (const p of P) onPane(p.i, () => { for (const [path, r] of S.rows) r.classList.toggle('cut', isCut(path)); });
  }

  // ---- copy / move through a job (conflict:"ask"), falling back to the sync endpoints
  // opts: {label, pane (pane index to select targets in), clip (update clipboard after a move)}
  async function transfer(op, sources, dest, opts = {}) {
    if (!sources.length || !dest) return;
    if (isArchivePath(dest)) { toast(ROERR, 'error'); return; }
    const fromArchive = sources.some(isArchivePath);
    const label = opts.label || `${fromArchive ? 'Extracting' : op === 'copy' ? 'Copying' : 'Moving'} ${itemsText(sources.length)} to “${displayName(dest)}”`;
    const done = (results, state) => finishTransfer(op, sources, dest, results || [], Object.assign({ state }, opts));
    let id = null;
    try {
      id = await startJob({ kind: op, sources, dest }, { label, count: sources.length, onDone: (j) => done(j.results, j.state) });
    } catch (e) { toastError(e); return; }
    if (id) return;
    // synchronous fallback (jobs API unavailable): conflicts become "name 2"
    setLoading(true);
    let r;
    try { r = await apiPost('/api/' + op, { sources, dest }); }
    catch (e) { setLoading(false); toastError(e); return; }
    setLoading(false);
    done(r && r.results, 'done');
  }
  async function finishTransfer(op, sources, dest, results, opts) {
    const errs = reportResults({ results });
    const ok = results.filter((x) => !x.error && !x.skipped && x.target);
    const skipped = results.filter((x) => x.skipped).length;
    if (op === 'move' && S.clip) {
      const moved = new Set(ok.map((x) => x.source));
      if (opts.clip) {
        const failed = errs.map((x) => x.source).filter(Boolean);   // keep what could not be moved (QA-07)
        S.clip = failed.length ? { mode: 'cut', paths: failed, set: new Set(failed) } : null;
      } else { S.clip.paths = S.clip.paths.filter((p) => !moved.has(p)); S.clip.set = new Set(S.clip.paths); if (!S.clip.paths.length) S.clip = null; }
      markCutAll();
    }
    // select the new items in every pane that shows the destination
    const targets = ok.map((x) => x.target);
    await Promise.all(P.map((p) => {
      if (p.i !== AP && !S.dual) return null;
      const cur = paneCur(p.i);
      const sel = targets.filter((t) => dirname(t) === cur);
      return refresh({ pane: p.i, select: sel.length && (p.i === opts.pane || cur === dest) ? sel : undefined, silent: !sel.length });
    }));
    const parents = new Set([dest]);
    if (op === 'move') sources.forEach((p) => parents.add(dirname(p)));
    reloadTreeNodes([...parents]);
    afterMutation();
    if (!errs.length && opts.state !== 'cancelled' && (ok.length || skipped)) {
      const verb = sources.some(isArchivePath) ? 'Extracted' : op === 'copy' ? 'Copied' : 'Moved';
      const okText = opts.doneMsg ? opts.doneMsg(ok.length) : `${verb} ${itemsText(ok.length)}`;
      toast(ok.length ? `${okText}${skipped ? `, skipped ${fmtNum(skipped)}` : ''}` : `Skipped ${itemsText(skipped)}`, ok.length ? 'success' : 'info');
    } else if (opts.state === 'cancelled') toast(ok.length ? `Cancelled after ${itemsText(ok.length)}` : 'Cancelled');
    updateStatus(); updateCommands();
  }

  async function paste(dest) {
    if (!dest) return;
    // native app: files copied in another app (pasteboard changed since Strom wrote it) win (§15.1)
    const ext = await externalPasteboardFiles();
    // a clipboard manager rewriting Strom's own Cut must not turn the move into a copy
    const sameAsClip = ext && S.clip && S.clip.paths && ext.length === S.clip.paths.length && ext.every((p) => S.clip.paths.includes(p));
    if (ext && ext.length && !sameAsClip) {
      if (isArchivePath(dest)) { toast(ROERR, 'error'); return; }
      await transfer('copy', ext, dest, {
        pane: inS,
        label: `Pasting ${itemsText(ext.length)} from the clipboard`,
        doneMsg: (n) => `Pasted ${itemsText(n)} from the clipboard`
      });
      return;
    }
    if (!S.clip || !S.clip.paths.length) return;
    if (isArchivePath(dest)) { toast(ROERR, 'error'); return; }
    const { mode, paths } = S.clip;
    await transfer(mode === 'cut' ? 'move' : 'copy', paths.slice(), dest, { pane: inS, clip: mode === 'cut' });
  }

  async function trashSelection() {
    const sel = selectedEntries();
    if (!sel.length) return;
    if (readOnly() || sel.some((e) => isArchivePath(e.path))) { toast(ROERR, 'error'); return; }
    if (settingVal('confirmTrash')) {
      const ok = await strConfirm({
        title: 'Move to Trash?',
        text: sel.length === 1 ? `Are you sure you want to move “${sel[0].name}” to the Trash?` : `Are you sure you want to move these ${itemsText(sel.length)} to the Trash?`,
        icon: 'i-trash', danger: true, okLabel: 'Move to Trash'
      });
      if (!ok) return;
    }
    const firstIdx = Math.min(...sel.map((e) => S.index.get(e.path)).filter((i) => i !== undefined));
    const paths = sel.map((e) => e.path);
    const pi = inS;
    const done = async (results) => {
      const errs = results.filter((x) => x.error);
      const warns = results.filter((x) => !x.error && x.warning);
      const ok = results.filter((x) => !x.error && !x.skipped).length;
      if (S.clip) {
        S.clip.paths = S.clip.paths.filter((p) => !paths.includes(p));
        S.clip.set = new Set(S.clip.paths);
        if (!S.clip.paths.length) S.clip = null;
      }
      if (errs.length) toast((ok ? `Moved to Trash (${ok}). ` : '') + errs[0].error, 'error');
      else if (warns.length) toast(`Moved to Trash (${ok}). ${warns[0].warning}`, 'warning', 6000);
      else toast(`Moved to Trash (${ok})`);
      await refresh({ pane: pi, select: [] });
      onPane(pi, () => {
        if (S.view.length && isFinite(firstIdx)) {
          const p = S.view[clamp(firstIdx, 0, S.view.length - 1)].path;
          setSelection([p], p, p);
          scrollRowIntoView(p);
        }
      });
      refreshOthers(pi);
      const dirs = sel.filter((e) => e.isDir);
      if (dirs.length) reloadTreeNodes([...new Set(dirs.map((e) => dirname(e.path)))]);
      afterMutation();
    };
    // many items or folders: background job with progress (§10.5)
    if (paths.length > 20 || sel.some((e) => e.isDir)) {
      try {
        const id = await startJob({ kind: 'trash', sources: paths, paths }, { label: `Moving ${itemsText(paths.length)} to the Trash`, onDone: (j) => done(j.results || []) });
        if (id) return;
      } catch (e) { toastError(e); return; }
    }
    setLoading(true);
    let r;
    try { r = await apiPost('/api/trash', { paths }); }
    catch (e) { setLoading(false); toastError(e); return; }
    setLoading(false);
    done((r && r.results) || []);
  }

  async function createNew(kind, name) {
    if (!S.cur) return;
    if (readOnly()) { toast(ROERR, 'error'); return; }
    if (S.search) exitSearch();
    if (S.filter) setFilter('', false);
    let r;
    try { r = await apiPost('/api/' + kind, { path: S.cur, name }); }
    catch (e) { toastError(e); return; }
    await refresh({ select: [r.path] });
    if (kind === 'mkdir') reloadTreeNodes([S.cur]);
    refreshOthers();
    afterMutation();
    if (S.index.has(r.path)) { el.list.focus({ preventScroll: true }); startRename(r.path); }
  }

  async function duplicateSelection() {
    const sel = selectedEntries();
    if (!sel.length || !S.cur) return;
    if (readOnly() || S.search || S.branch) {
      if (readOnly()) { toast(ROERR, 'error'); return; }
    }
    // duplicates go next to their originals (search/branch rows can live in different folders)
    const byDir = new Map();
    for (const e of sel) { const d = dirname(e.path); if (!byDir.has(d)) byDir.set(d, []); byDir.get(d).push(e.path); }
    setLoading(true);
    const targets = [];
    try {
      for (const [dest, sources] of byDir) {
        const r = await apiPost('/api/copy', { sources, dest });
        reportResults(r);
        for (const x of (r && r.results) || []) if (!x.error && x.target) targets.push(x.target);
      }
    } catch (e) { toastError(e); }
    setLoading(false);
    await refresh(targets.length ? { select: targets } : {});
    refreshOthers();
    if (sel.some((e) => e.isDir)) reloadTreeNodes([...byDir.keys()]);
    afterMutation();
    if (targets.length) toast(targets.length === 1 ? `Duplicated: ${basename(targets[0])}` : `Duplicated ${itemsText(targets.length)}`, 'success');
  }

  async function compressSelection(sel) {
    if (!sel.length || !S.cur) return;
    if (readOnly()) { toast(ROERR, 'error'); return; }
    const dest = dirname(sel[0].path);
    let name = 'Archive.zip';
    if (sel.length === 1) {
      const e = sel[0];
      const dot = e.name.lastIndexOf('.');
      name = (!e.isDir && dot > 0 ? e.name.slice(0, dot) : e.name) + '.zip';
    }
    const pi = inS;
    const done = async (path) => {
      if (!path) return;
      onPane(pi, () => { if (S.search) exitSearch(); });
      await refresh({ pane: pi, select: [path] });
      refreshOthers(pi);
      afterMutation();
      const ok = pi === AP && onPane(pi, () => S.index.has(path));
      if (ok && !modalOpen()) { el.list.focus({ preventScroll: true }); startRename(path); }
      else toast(`Created ${basename(path)}`, 'success');
    };
    const body = { sources: sel.map((e) => e.path), dest, name };
    try {
      const id = await startJob(Object.assign({ kind: 'compress' }, body), {
        label: `Compressing ${itemsText(sel.length)}`,
        onDone: (j) => { if (j.state === 'done') done(jobTarget(j)); }
      });
      if (id) return;
    } catch (e) { toastError(e); return; }
    setLoading(true);
    let r;
    try { r = await apiPost('/api/compress', body); }
    catch (e) { setLoading(false); toastError(e); return; }
    setLoading(false);
    done(r.path);
  }
  const jobTarget = (j) => j.path || j.target || ((j.results || []).find((x) => x.target && !x.error && !x.skipped) || {}).target || '';

  async function extractArchive(entry, mode) {
    const dest = dirname(entry.path);
    if (isArchivePath(dest)) { toast(ROERR, 'error'); return; }
    const pi = inS;
    const done = async (path, count) => {
      const sel = mode === 'folder' && path ? [path] : undefined;
      await refresh(sel ? { pane: pi, select: sel } : { pane: pi });
      refreshOthers(pi);
      reloadTreeNodes([dest]);
      afterMutation();
      toast(mode === 'folder' && path ? `Extracted to “${basename(path)}”` : `Extracted ${itemsText(count || 0)}`, 'success');
    };
    try {
      const id = await startJob({ kind: 'extract', archive: entry.path, dest, mode }, {
        label: `Extracting “${entry.name}”`,
        onDone: (j) => { if (j.state === 'done') done(jobTarget(j), (j.results || []).filter((x) => !x.error && !x.skipped).length || (j.done && j.done.items)); else if (j.state !== 'failed') refresh({ pane: pi, silent: true }); }
      });
      if (id) return;
    } catch (e) { toastError(e); return; }
    setLoading(true);
    let r;
    try { r = await apiPost('/api/extract', { archive: entry.path, dest, mode }); }
    catch (e) { setLoading(false); toastError(e); return; }
    setLoading(false);
    done(r.path, r.count);
  }

  // ------------------------------------------------------------------ jobs: progress panel + conflicts (DESIGN §10.2, §10.5)
  // Long operations run as backend jobs with conflict:"ask". Progress arrives as SSE {"type":"job"} events;
  // a poll of GET /api/jobs/{id} covers missed events. When the jobs API is missing (404), callers fall
  // back to the synchronous endpoints.
  const JOBS = new Map();     // id -> {job, el, meta, finalized, shown, lastEvent}
  let jobsApi = true;
  const TERMINAL = new Set(['done', 'failed', 'cancelled']);
  const jobsEl = $('#jobs'), jobsList = $('#jobs .jobs-list'), jobsTitle = $('#jobs .jobs-title'), jobsBar = $('#jobs .jobs-sumbar > span');
  let jobsHideTimer = 0;
  async function startJob(body, meta = {}) {
    if (!jobsApi) return null;
    let r;
    const t0 = Date.now();
    try { r = await apiPost('/api/jobs', Object.assign({ conflict: 'ask' }, body)); }
    catch (e) {
      if (e.status === 404 || e.status === 405 || e.status === 501) { jobsApi = false; return null; }
      throw e;
    }
    const id = r && (r.id || (r.job && r.job.id));
    if (!id) return null;
    const ent = jobEntry(id);
    ent.meta = meta;
    ent.started = Date.now();
    if (r.job) onJobEvent(r.job, t0);
    else if (!ent.job) onJobEvent({ id, kind: body.kind, state: 'queued', total: { bytes: 0, items: 0 }, done: { bytes: 0, items: 0 } });
    setTimeout(() => pollJob(id), 700);
    if (ent.terminalPending) finalizeJob(ent);
    return id;
  }
  function jobEntry(id) {
    let ent = JOBS.get(id);
    if (!ent) { ent = { id, job: null, el: null, meta: null, finalized: false, shown: false, lastEvent: 0 }; JOBS.set(id, ent); }
    return ent;
  }
  // poll while no SSE progress arrives (EventSource may be unavailable or late)
  async function pollJob(id) {
    const ent = JOBS.get(id);
    if (!ent || ent.finalized) return;
    if (Date.now() - ent.lastEvent > 900) {
      const t0 = Date.now();
      try { onJobEvent(await apiGet('/api/jobs/' + encodeURIComponent(id)), t0); }
      catch (e) { if (e.status === 404 && ent.job && !TERMINAL.has(ent.job.state)) { ent.job.state = 'failed'; ent.job.error = ent.job.error || 'The operation is no longer available.'; renderJob(ent); finalizeJob(ent); return; } }
    }
    if (!ent.finalized) setTimeout(() => pollJob(id), 600);
  }
  // `since`: time an HTTP request for this snapshot started; SSE events that arrived meanwhile are newer
  function onJobEvent(job, since) {
    if (!job || !job.id) return;
    const ent = jobEntry(job.id);
    if (ent.finalized && ent.job && TERMINAL.has(ent.job.state)) return;
    if (since && ent.sse > since && !TERMINAL.has(job.state)) return;
    if (!since) ent.sse = Date.now();
    ent.job = job;
    ent.lastEvent = Date.now();
    if (!ent.created) ent.created = Date.now();
    renderJob(ent);
    if (job.state === 'waiting' && job.conflict) queueConflict(ent);
    else if (cfState && cfState.id === job.id && job.state !== 'waiting') closeConflict();
    if (TERMINAL.has(job.state)) {
      if (ent.meta || !ent.ownedHint) finalizeLater(ent);
    }
  }
  function finalizeLater(ent) {
    if (ent.meta) { finalizeJob(ent); return; }
    // a job we started may report completion before POST /api/jobs returned: give startJob a moment
    ent.terminalPending = true;
    setTimeout(() => finalizeJob(ent), 400);
  }
  function jobLabel(ent) {
    const j = ent.job || {};
    if (ent.meta && ent.meta.label) return ent.meta.label;
    if (j.label) return j.label;
    const n = (j.total && j.total.items) || 0;
    return ({ copy: 'Copying', move: 'Moving', trash: 'Moving to Trash', extract: 'Extracting', compress: 'Compressing', duplicates: 'Finding duplicates', sync: 'Synchronizing' }[j.kind] || 'Working') + (n ? ` ${itemsText(n)}` : '');
  }
  function etaText(s) {
    if (!(s > 0) || !isFinite(s)) return '';
    if (s < 5) return 'A few seconds remaining';
    if (s < 60) return `About ${Math.round(s / 5) * 5 || 5} seconds remaining`;
    if (s < 3600) { const m = Math.round(s / 60); return `About ${m} ${plural(m, 'minute', 'minutes')} remaining`; }
    const h = Math.round(s / 360) / 10;
    return `About ${NF1.format(h)} ${plural(h, 'hour', 'hours')} remaining`;
  }
  function jobPct(j) {
    if (!j) return 0;
    const tb = (j.total && j.total.bytes) || 0, ti = (j.total && j.total.items) || 0;
    if (j.state === 'done') return 100;
    if (tb > 0) return clamp(Math.floor(100 * ((j.done && j.done.bytes) || 0) / tb), 0, 100);
    if (ti > 0) return clamp(Math.floor(100 * ((j.done && j.done.items) || 0) / ti), 0, 100);
    return 0;
  }
  const JOB_ICONS = { copy: 'i-copy', move: 'i-swap', trash: 'i-trash', extract: 'i-extract', compress: 'i-compress', duplicates: 'i-duplicates', sync: 'i-sync' };
  function renderJob(ent) {
    const j = ent.job;
    if (!j) return;
    if (!ent.el) {
      const n = document.createElement('div');
      n.className = 'job';
      n.dataset.id = j.id;
      n.innerHTML = `<div class="job-top"><span class="job-ico">${ui(JOB_ICONS[j.kind] || 'i-copy')}</span><span class="job-label"></span><span class="job-pct"></span>` +
        `<span class="job-btns"><button class="job-pause" type="button" title="Pause" aria-label="Pause">${ui('i-pause')}</button>` +
        `<button class="job-resume" type="button" title="Resume" aria-label="Resume">${ui('i-play')}</button>` +
        `<button class="job-cancel" type="button" title="Cancel" aria-label="Cancel">${ui('i-close')}</button></span></div>` +
        '<div class="job-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><span></span></div>' +
        '<div class="job-meta"><span class="job-status"></span><span class="job-speed"></span><span class="job-eta"></span></div>' +
        '<div class="job-current"></div>';
      ent.el = n;
      jobsList.append(n);
    }
    const n = ent.el;
    n.dataset.state = j.state;
    const pct = jobPct(j);
    $('.job-label', n).textContent = jobLabel(ent);
    $('.job-pct', n).textContent = TERMINAL.has(j.state) ? '' : (j.total && (j.total.bytes || j.total.items) ? pct + '%' : '');
    const bar = $('.job-bar', n);
    bar.setAttribute('aria-valuenow', String(pct));
    bar.classList.toggle('indeterminate', !TERMINAL.has(j.state) && !(j.total && (j.total.bytes || j.total.items)));
    $('.job-bar > span', n).style.width = pct + '%';
    const t = j.total || {}, d = j.done || {};
    let status = '';
    if (j.state === 'paused') status = 'Paused';
    else if (j.state === 'waiting') status = 'Waiting for your decision…';
    else if (j.state === 'queued') status = 'Preparing…';
    else if (j.state === 'cancelled') status = 'Cancelled';
    else if (j.state === 'failed') status = j.error || 'Failed';
    else if (j.state === 'done') status = jobDoneText(ent);
    else if (t.items) status = `${fmtNum(d.items || 0)} of ${itemsText(t.items)}` + (t.bytes ? ` · ${fmtSize(d.bytes || 0)} of ${fmtSize(t.bytes)}` : '');
    else status = 'Calculating…';
    $('.job-status', n).textContent = status;
    const running = j.state === 'running';
    $('.job-speed', n).textContent = running && j.speed > 0 ? fmtSize(j.speed) + '/s' : '';
    $('.job-eta', n).textContent = running ? etaText(j.eta) : '';
    $('.job-current', n).textContent = running && j.current ? basename(j.current) : '';
    $('.job-current', n).title = j.current || '';
    $('.job-pause', n).hidden = !(running || j.state === 'queued');
    $('.job-resume', n).hidden = j.state !== 'paused';
    $('.job-cancel', n).hidden = TERMINAL.has(j.state);
    // show immediately when paused / waiting, after 600 ms otherwise (quick jobs never flash)
    if (!ent.shown) {
      if (['paused', 'waiting'].includes(j.state) || Date.now() - (ent.created || Date.now()) > 600) ent.shown = true;
      else if (!TERMINAL.has(j.state)) setTimeout(() => { if (ent.el && !ent.finalized) { ent.shown = true; ent.el.hidden = false; updateJobsPanel(); } }, 620);
    }
    n.hidden = !ent.shown;
    updateJobsPanel();
  }
  function jobDoneText(ent) {
    const j = ent.job || {};
    const res = j.results || [];
    const skipped = res.filter((r) => r.skipped).length, errs = res.filter((r) => r.error).length;
    let s = 'Done';
    if (res.length) s = `${itemsText(res.length - skipped - errs)} done` + (skipped ? `, ${fmtNum(skipped)} skipped` : '') + (errs ? `, ${fmtNum(errs)} failed` : '');
    return s;
  }
  function updateJobsPanel() {
    const shown = [...JOBS.values()].filter((e) => e.el && e.shown);
    const active = shown.filter((e) => e.job && !TERMINAL.has(e.job.state));
    jobsEl.hidden = !shown.length;
    if (!shown.length) return;
    jobsTitle.textContent = active.length ? `${fmtNum(active.length)} ${plural(active.length, 'operation', 'operations')} in progress` : 'All operations finished';
    const pcts = active.map((e) => jobPct(e.job));
    jobsBar.style.width = (pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : 100) + '%';
    jobsEl.classList.toggle('all-done', !active.length);
    clearTimeout(jobsHideTimer);
    if (!active.length) jobsHideTimer = setTimeout(hideFinishedJobs, 4000);
  }
  function hideFinishedJobs() {
    for (const [id, e] of JOBS) {
      if (e.job && TERMINAL.has(e.job.state)) { if (e.el) e.el.remove(); e.el = null; e.shown = false; if (e.finalized) JOBS.delete(id); }
    }
    updateJobsPanel();
  }
  async function jobControl(id, op) {
    const t0 = Date.now();
    try { onJobEvent(await apiPost(`/api/jobs/${encodeURIComponent(id)}/${op}`, {}), t0); }
    catch (e) { toastError(e); }
  }
  jobsEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.classList.contains('jobs-min')) { jobsEl.classList.toggle('min'); b.setAttribute('aria-expanded', jobsEl.classList.contains('min') ? 'false' : 'true'); return; }
    if (b.classList.contains('jobs-close')) { hideFinishedJobs(); return; }
    const n = b.closest('.job');
    if (!n) return;
    if (b.classList.contains('job-pause')) jobControl(n.dataset.id, 'pause');
    else if (b.classList.contains('job-resume')) jobControl(n.dataset.id, 'resume');
    else if (b.classList.contains('job-cancel')) jobControl(n.dataset.id, 'cancel');
  });
  jobsEl.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  $('#jobs .jobs-head').addEventListener('dblclick', () => jobsEl.classList.toggle('min'));

  function finalizeJob(ent) {
    if (ent.finalized || !ent.job || !TERMINAL.has(ent.job.state)) return;
    ent.finalized = true;
    ent.terminalPending = false;
    if (cfState && cfState.id === ent.id) closeConflict();
    cfQueue = cfQueue.filter((x) => x.id !== ent.id);
    renderJob(ent);
    const j = ent.job;
    try {
      if (ent.meta && ent.meta.onDone) ent.meta.onDone(j);
      else {
        // a job we didn't start (CLI, tests, another window): just refresh affected folders
        const dirs = new Set();
        for (const r of j.results || []) { if (r.source) dirs.add(dirname(r.source)); if (r.target) dirs.add(dirname(r.target)); }
        for (const d of dirs) if (d) onChanged(d);
      }
    } catch (e) { console.warn(e); }
    if (j.state === 'failed' && !(ent.meta && ent.meta.handlesErrors)) toast(j.error || 'The operation failed', 'error');
    updateJobsPanel();
  }

  // ---- conflict dialog (.modal[data-modal="conflict"]), Windows "Replace or Skip Files"
  let cfQueue = [], cfState = null;
  const conflictOpen = () => !!cfState;
  function queueConflict(ent) {
    if ((cfState && cfState.id === ent.id) || cfQueue.some((x) => x.id === ent.id)) return;
    cfQueue.push({ id: ent.id });
    if (!cfState) nextConflict();
  }
  function nextConflict() {
    while (cfQueue.length) {
      const { id } = cfQueue.shift();
      const ent = JOBS.get(id);
      if (ent && ent.job && ent.job.state === 'waiting' && ent.job.conflict) { showConflict(ent); return; }
    }
  }
  function cfCard(e, role, other, place) {
    const newer = other && e.mtime > other.mtime + 2000, larger = other && !e.isDir && !other.isDir && e.size > other.size;
    const img = !e.isDir && THUMB_EXT_PLAIN.has(String(e.ext || '').toLowerCase()) && !isArchivePath(e.path)
      ? `<img class="cf-thumb" alt="" src="${esc('/api/thumb?' + new URLSearchParams({ path: e.path, size: 128, t: TOKEN, m: e.mtime || 0 }).toString())}">` : '';
    return `<div class="cf-card" data-role="${role}"><div class="cf-card-h">${esc(place)}</div>` +
      `<div class="cf-card-b"><span class="cf-ico">${I.svg(e.isDir ? 'ft-folder' : I.forEntry(e), 'fi')}${img}</span><div class="cf-info">` +
      `<div class="cf-name" title="${esc(e.path || '')}">${esc(StromText.safe(e.name || ''))}</div>` +
      `<div class="cf-prop${newer ? ' hi' : ''}">${esc(fmtDateAbs(e.mtime))}${newer ? ' <b>Newer</b>' : ''}</div>` +
      `<div class="cf-prop${larger ? ' hi' : ''}">${e.isDir ? 'Folder' : esc(fmtSize(e.size || 0))}${larger ? ' <b>Larger</b>' : ''}</div></div></div></div>`;
  }
  function showConflict(ent) {
    const j = ent.job, c = j.conflict;
    const src = c.source || {}, tgt = c.target || {};
    const remaining = Math.max(0, +c.remaining || 0);
    const both = src.isDir && tgt.isDir, mismatch = c.canReplace === false || !!src.isDir !== !!tgt.isDir;
    const verb = { move: 'Moving', copy: 'Copying', extract: 'Extracting' }[j.kind] || 'Copying';
    const n = (j.total && j.total.items) || (ent.meta && ent.meta.count) || 0;
    const fromDir = src.path ? dirname(src.path) : '', toDir = tgt.path ? dirname(tgt.path) : '';
    const what = tgt.isDir ? 'folder' : 'file';
    const back = document.createElement('div');
    back.className = 'cf-backdrop';
    back.innerHTML = `<div class="modal cf" data-modal="conflict" role="dialog" aria-modal="true" aria-labelledby="cf-title">` +
      `<div class="cf-head"><h2 id="cf-title">Replace or Skip ${both ? 'Folders' : 'Files'}</h2>` +
      `<button class="cf-close" type="button" title="Cancel the operation" aria-label="Cancel the operation">${ui('i-close')}</button></div>` +
      `<div class="cf-body"><p class="cf-sub">${esc(verb)} ${n ? esc(itemsText(n)) + ' ' : ''}from <b>${esc(fromDir ? displayName(fromDir) : '?')}</b> to <b>${esc(toDir ? displayName(toDir) : '?')}</b></p>` +
      `<p class="cf-q">The destination already has a ${what} named “${esc(StromText.safe(tgt.name || src.name || ''))}”</p>` +
      `<div class="cf-opts">` +
      `<button id="cf-replace" class="cf-opt" type="button"${mismatch ? ' disabled' : ''}>${ui('i-check')}<span><b>${both ? 'Merge the folders' : 'Replace the file in the destination'}</b>` +
      `<small>${mismatch ? 'A file and a folder can’t replace each other' : both ? 'Files with the same name will ask again' : 'The old file is moved to the Trash'}</small></span></button>` +
      `<button id="cf-skip" class="cf-opt" type="button">${ui('i-skip')}<span><b>Skip this ${what}</b><small>Leave the destination unchanged</small></span></button>` +
      `<button id="cf-keepboth" class="cf-opt" type="button">${ui('i-duplicate')}<span><b>Keep both ${what}s</b><small>The ${what} you’re ${verb.toLowerCase()} gets a number added to its name</small></span></button>` +
      `</div><div class="cf-compare">${cfCard(src, 'source', tgt, 'From ' + (fromDir ? displayName(fromDir) : 'source'))}${cfCard(tgt, 'target', src, 'In ' + (toDir ? displayName(toDir) : 'destination'))}</div></div>` +
      `<div class="cf-foot">${remaining > 0 ? `<label class="cf-all"><input type="checkbox" id="cf-all"> Do this for the next ${fmtNum(remaining)} ${plural(remaining, 'conflict', 'conflicts')}</label>` : '<span></span>'}` +
      `<button class="btn cf-cancel" type="button">Cancel operation</button></div></div>`;
    $$('img.cf-thumb', back).forEach((im) => im.addEventListener('error', () => im.remove(), { once: true }));
    const prevFocus = document.activeElement;
    cfState = { id: ent.id, el: back, prevFocus, busy: false };
    closeMenus();
    document.body.append(back);
    void back.offsetWidth;
    back.classList.add('show');
    ($('#cf-replace:not(:disabled)', back) || $('#cf-skip', back)).focus();
    const pick = (action) => resolveConflict(action);
    $('#cf-replace', back).addEventListener('click', () => pick('replace'));
    $('#cf-skip', back).addEventListener('click', () => pick('skip'));
    $('#cf-keepboth', back).addEventListener('click', () => pick('keepboth'));
    $('.cf-close', back).addEventListener('click', () => cancelConflictJob());
    $('.cf-cancel', back).addEventListener('click', () => cancelConflictJob());
  }
  async function resolveConflict(action) {
    if (!cfState || cfState.busy) return;
    const st = cfState;
    st.busy = true;
    const all = $('#cf-all', st.el);
    const applyAll = !!(all && all.checked);
    const t0 = Date.now();
    try { onJobEvent(await apiPost(`/api/jobs/${encodeURIComponent(st.id)}/resolve`, { action, applyAll }), t0); }
    catch (e) { toastError(e); }
    if (cfState === st) closeConflict();
  }
  async function cancelConflictJob() {
    if (!cfState) return;
    const id = cfState.id;
    closeConflict();
    await jobControl(id, 'cancel');
  }
  function closeConflict() {
    const st = cfState;
    if (!st) return;
    cfState = null;
    st.el.remove();   // detached, so a later conflict builds a fresh dialog
    const f = st.prevFocus;
    if (f && f.isConnected && typeof f.focus === 'function') f.focus({ preventScroll: true });
    setTimeout(nextConflict, 0);
  }
  function conflictKeydown(e) {
    const st = cfState;
    if (e.key === 'Escape') { e.preventDefault(); resolveConflict('skip'); return; }
    if (e.key === 'Enter' && document.activeElement && document.activeElement.id === 'cf-all') { e.preventDefault(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab') {
      const items = $$('.cf-opt:not(:disabled), #cf-all, .cf-cancel', st.el);
      let i = items.indexOf(document.activeElement);
      e.preventDefault();
      i = (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) ? (i <= 0 ? items.length - 1 : i - 1) : (i + 1) % items.length;
      items[i].focus();
    }
  }
  window.addEventListener('keydown', (e) => { if (cfState && !confirmState) { conflictKeydown(e); if (!['Enter', ' '].includes(e.key) || !e.target.closest('.cf')) e.stopImmediatePropagation(); } }, true);

  // ---- Quick Look (⌘Y), tag search, Get Info, Quit
  async function quickLook() {
    const sel = selectedEntries();
    if (!sel.length) { toast('Select an item to Quick Look'); return; }
    // native app (§17.2): QLPreviewPanel via the bridge; false → fall back to qlmanage
    if (window.stromNative && window.stromNative.quicklook &&
        window.stromNative.quicklook(sel.map((e) => e.path), Math.max(0, sel.findIndex((e) => e.path === S.focus)))) return;
    try { await apiPost('/api/quicklook', { paths: sel.map((e) => e.path) }); }
    catch (e) { toastError(e); }
  }
  // Tags sidebar: client-side filter of a recursive listing of the home folder (Finder uses Spotlight)
  let tagSearchSeq = 0;
  async function runTagSearch(tag) {
    const root = S.home || S.cur;
    if (!root) return;
    const seq = ++tagSearchSeq;
    if (S.cur !== root || S.search) { if (!(await navigate(root, { focusList: false }))) return; }
    if (seq !== tagSearchSeq) return;
    const navSeq = S.navSeq, navCur = S.cur;
    setLoading(true);
    let entries = [], truncated = false;
    try {
      const d = await apiGet('/api/list', { path: root, hidden: hiddenParam(), recursive: '1', limit: 20000 });
      truncated = !!d.truncated;
      const all = d.entries || [];
      // folders aren't in the recursive listing: include the visible top-level folders too
      for (const e of S.entries) if (e.isDir) all.push(e);
      for (let i = 0; i < all.length; i += 2000) {
        const chunk = all.slice(i, i + 2000);
        const r = await apiPost('/api/tags', { paths: chunk.map((e) => e.path) });
        const map = (r && r.tags) || {};
        for (const e of chunk) {
          const t = (map[e.path] || []).map(normTag).filter((x) => x && x.name);
          tagCache.set(e.path, t);
          if (t.some((x) => x.name === tag)) entries.push(e);
        }
        if (seq !== tagSearchSeq) break;
      }
    } catch (e) { setLoading(false); toastError(e); return; }
    setLoading(false);
    if (seq !== tagSearchSeq || navSeq !== S.navSeq || navCur !== S.cur) return;
    el.search.value = ''; el.searchClear.hidden = true;
    S.search = { q: 'tag:' + tag, tag, truncated };
    S.entries = entries;
    S.sel = new Set(); S.focus = S.anchor = null;
    renderList({ resetScroll: true });
    renderBreadcrumb();
    updateChrome();
    el.list.focus({ preventScroll: true });
  }

  // Get Info (⌘I): core-owned modal data-modal="info"
  let infoState = null;
  const infoOpen = () => !!infoState;
  async function openInfo(target) {
    let ents = Array.isArray(target) ? target : target ? [target] : [];
    if (!ents.length && S.cur) {
      try { const d = await apiGet('/api/info', { path: S.cur }); if (d && d.entry) ents = [d.entry]; } catch (e) { toastError(e); return; }
    }
    if (!ents.length) return;
    closeInfo();
    const e = ents[0];
    const multi = ents.length > 1;
    const back = document.createElement('div');
    back.className = 'cf-backdrop info-backdrop';
    const rows = (pairs) => pairs.filter((x) => x[1] !== '' && x[1] != null).map(([k, v, cls]) => `<div class="inf-row${cls ? ' ' + cls : ''}"><dt>${esc(k)}</dt><dd data-k="${esc(k)}">${esc(v)}</dd></div>`).join('');
    const tags = multi ? [] : (tagCache.get(e.path) || []);
    const files = ents.filter((x) => !x.isDir);
    back.innerHTML = `<div class="modal info" data-modal="info" role="dialog" aria-modal="true" aria-labelledby="inf-title">` +
      `<div class="cf-head"><span class="inf-ico">${multi ? I.svg('ft-file', 'fi') : I.svg(e.isDir ? folderIcon(e.path) : (e.archive ? 'ft-archive' : I.forEntry(e)), 'fi')}</span>` +
      `<div class="inf-titles"><h2 id="inf-title"></h2><div class="inf-kind"></div></div>` +
      `<button class="cf-close modal-close" type="button" title="Close" aria-label="Close">${ui('i-close')}</button></div>` +
      `<dl class="inf-props">${rows(multi ? [
        ['Items', itemsText(ents.length)],
        ['Size', files.length ? bytesText(files.reduce((a, x) => a + (x.size || 0), 0)) + (ents.length > files.length ? ' (folders: calculating…)' : '') : 'Calculating…'],
        ['Where', dirname(e.path) || '/', 'inf-path']
      ] : [
        ['Kind', e.kind || (e.isDir ? 'Folder' : 'File')],
        ['Size', e.isDir ? 'Calculating…' : bytesText(e.size || 0)],
        ['Contains', e.isDir ? 'Calculating…' : ''],
        ['Created', e.ctime || e.btime || e.created ? fmtDateAbs(e.ctime || e.btime || e.created) : ''],
        ['Modified', fmtDateAbs(e.mtime)],
        ['Where', dirname(e.path) || '/', 'inf-path'],
        ['Link', e.isSymlink ? 'Symbolic link' : ''],
        ['Tags', tags.length ? tags.map((t) => t.name).join(', ') : '']
      ])}</dl>` +
      `<div class="cf-foot"><span></span><button class="btn primary inf-ok" type="button">Done</button></div></div>`;
    $('#inf-title', back).textContent = multi ? `${itemsText(ents.length)}` : StromText.safe(e.name);
    $('.inf-kind', back).textContent = multi ? 'Multiple items' : (e.kind || (e.isDir ? 'Folder' : 'File'));
    if (tags.length) {
      const dd = $('dd[data-k="Tags"]', back);
      dd.innerHTML = tags.map((t) => `<span class="inf-tag"><i class="tag-dot tc-${esc(t.color)}"></i>${esc(t.name)}</span>`).join('');
    }
    const prevFocus = document.activeElement;
    infoState = { el: back, prevFocus };
    closeMenus();
    document.body.append(back);
    void back.offsetWidth;
    back.classList.add('show');
    $('.inf-ok', back).focus();
    $('.inf-ok', back).addEventListener('click', closeInfo);
    $('.modal-close', back).addEventListener('click', closeInfo);
    back.addEventListener('mousedown', (ev) => { if (ev.target === back) { ev.preventDefault(); closeInfo(); } });
    const st = infoState;
    const set = (k, v) => { const dd = $(`dd[data-k="${k}"]`, back); if (dd) dd.textContent = v; };
    // sizes via /api/info (folders: recursive with time budget); created date if the backend reports it
    let total = 0, items = 0, trunc = false;
    for (const x of ents) {
      if (!x.isDir && multi) { total += x.size || 0; items++; continue; }
      try {
        const d = await apiGet('/api/info', { path: x.path });
        if (infoState !== st) return;
        total += d.size || 0; items += d.items || 0; trunc = trunc || !!d.truncated;
        if (!multi && d.entry && (d.entry.ctime || d.entry.btime || d.entry.created) && !$('dd[data-k="Created"]', back)) {
          const c = d.entry.ctime || d.entry.btime || d.entry.created;
          const row = document.createElement('div'); row.className = 'inf-row';
          row.innerHTML = `<dt>Created</dt><dd data-k="Created">${esc(fmtDateAbs(c))}</dd>`;
          const mod = $('dd[data-k="Modified"]', back);
          if (mod) mod.parentElement.before(row);
        }
      } catch (err) { if (infoState !== st) return; trunc = true; }
    }
    if (infoState !== st) return;
    const more = trunc ? 'more than ' : '';
    if (multi || e.isDir) set('Size', more + bytesText(total));
    if (!multi && e.isDir) set('Contains', more + itemsText(Math.max(0, items)));
  }
  function closeInfo() {
    const st = infoState;
    if (!st) return;
    infoState = null;
    st.el.remove();
    if (st.prevFocus && st.prevFocus.isConnected) st.prevFocus.focus({ preventScroll: true });
  }
  window.addEventListener('keydown', (e) => {
    if (!infoState || confirmState || cfState) return;
    if (e.key === 'Escape' || (e.key === 'Enter' && !e.target.closest('input')) || ((e.metaKey || e.ctrlKey) && (e.code === 'KeyI' || e.code === 'KeyW'))) { e.preventDefault(); closeInfo(); }
    else if (e.key === 'Tab') { e.preventDefault(); const f = $$('button', infoState.el); const i = f.indexOf(document.activeElement); f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus(); }
    e.stopImmediatePropagation();
  }, true);

  // Quit Strom (HIG / App Review 2.4.5(iii)): stop the server, then show a closing screen
  let quitting = false;
  async function quitApp() {
    if (quitting) return;
    quitting = true;
    try { if (es) es.close(); } catch (e) { /* ignore */ }
    try { await api('POST', '/api/quit', {}); } catch (e) { /* the server may already be gone */ }
    saveTabs();
    document.body.classList.add('quit');
    const q = document.createElement('div');
    q.id = 'quit-screen';
    q.setAttribute('role', 'alert');
    q.innerHTML = `<div class="qs-box"><div class="qs-icon">${I.svg('ft-folder', 'fi')}</div><h1>Strom has quit</h1><p>You can close this window.</p></div>`;
    document.body.append(q);
    try { window.close(); } catch (e) { /* only works for script-opened windows */ }
  }

  // ---- undo
  let undoTimer = 0;
  function scheduleUndoRefresh(ms = 250) {
    clearTimeout(undoTimer);
    undoTimer = setTimeout(refreshUndo, ms);
  }
  async function refreshUndo() {
    try {
      const d = await apiGet('/api/undo');
      S.undo = (d && d.items) || [];
    } catch (e) { S.undo = []; }
    updateCommands();
    emit('undo', S.undo.slice());   // Undo History panel (§17.3)
  }
  let undoBusy = false;
  async function undo() {
    if (undoBusy) return;
    undoBusy = true;
    cancelRename();
    let r;
    try { r = await apiPost('/api/undo', {}); }
    catch (e) { undoBusy = false; toast(e.status === 409 && !S.undo.length ? 'Nothing to undo' : e.message, 'error'); refreshUndo(); return; }
    undoBusy = false;
    toast(`Undone: ${(r && r.label) || 'last action'}`, 'success');
    await afterUndo();
  }
  async function afterUndo() {
    await Promise.all(P.map((p) => (p.i === inS || S.dual ? refresh({ pane: p.i }) : null)));
    for (const r2 of S.roots) if (r2.node.dataset.loaded) loadChildren(r2.node).then(() => markCurrent());
    refreshUndo();
  }
  // Undo History (§17.3): undo entry `id` and everything newer, newest first → {ok, undone, error?}
  async function undoTo(id) {
    if (undoBusy) return { ok: false, undone: [], error: 'An undo is already running' };
    undoBusy = true;
    cancelRename();
    let r;
    try { r = await apiPost('/api/undo', { id: +id }); }
    catch (e) { r = Object.assign({ undone: [] }, e.data || {}, { ok: false, error: e.message }); }
    undoBusy = false;
    const n = (r.undone || []).length;
    if (r.ok) toast(n === 1 ? `Undone: ${r.undone[0]}` : `Undone ${fmtNum(n)} steps`, 'success');
    else toast(r.error || 'Undo failed', 'error');
    await afterUndo();
    return r;
  }

  // ---- branch view / folder sizes
  function toggleBranch(force) {
    if (!S.cur) return;
    if (S.search) exitSearch({ keepInput: false });
    S.branch = force === undefined ? !S.branch : !!force;
    S.sel = new Set(); S.focus = S.anchor = null;
    updateCommands();
    renderPaneHead();
    refresh({ select: [] });
  }
  let sizesSeq = 0;
  async function computeFolderSizes() {
    const dirs = S.view.filter((e) => e.isDir);
    if (!dirs.length) { toast('There are no folders in this list'); return; }
    const seq = ++sizesSeq, pi = inS;
    for (const e of dirs) dirSizes.set(dirSizeKey(e), 'pending');
    const repaint = () => onPane(pi, () => {
      for (const e of dirs) { const r = S.rows.get(e.path); if (r) { const c = $('.c-size', r); if (c) c.innerHTML = sizeCell(e); } }
      updateStatus();
    });
    sizesProgress = { pane: pi, done: 0, total: dirs.length };
    repaint();
    for (const e of dirs) {
      if (seq !== sizesSeq) return;
      try {
        const d = await apiGet('/api/info', { path: e.path });
        dirSizes.set(dirSizeKey(e), { size: d.size || 0, truncated: !!d.truncated });
      } catch (err) { dirSizes.delete(dirSizeKey(e)); }
      sizesProgress.done++;
      repaint();
    }
    sizesProgress = null;
    onPane(pi, () => { if (S.sort.col === 'size') rerenderKeepSelection(); else updateStatus(); });
  }

  function toggleHidden() {
    S.hidden = !showHidden();
    try { sessionStorage.setItem('strom.hidden', S.hidden ? '1' : '0'); } catch (e) { /* ignore */ }
    updateChrome();
    refresh();
    refreshOthers();
    // reload every loaded tree node (roots first; loadChildren keeps expansion)
    for (const r of S.roots) if (r.node.dataset.loaded) loadChildren(r.node).then(() => { if (!$('.tree-node.current', el.nav)) syncTree(S.cur); });
  }

  async function copyText(text, okMsg) {
    let ok = false;
    try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; } } catch (e) { ok = false; }
    if (!ok) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.append(ta); ta.select();
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
    }
    toast(ok ? (okMsg || (text.includes('\n') ? 'Paths copied to clipboard' : 'Path copied to clipboard')) : 'Couldn’t copy to the clipboard', ok ? 'info' : 'error');
  }

  // ------------------------------------------------------------------ rename
  function startRename(path) {
    cancelRename(true);
    const ent = entryOf(path);
    if (!ent) return;
    setSelection([path], path, path);
    scrollRowIntoView(path);
    const row = S.rows.get(path);
    if (!row) return;
    const cell = $('.c-name', row), nameEl = $('.name', row);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'rename-input';
    input.value = ent.name;
    input.spellcheck = false;
    input.setAttribute('aria-label', 'New name');
    nameEl.hidden = true;
    cell.append(input);
    row.draggable = false;
    row.classList.add('renaming');
    S.renaming = { path, entry: ent, input, row, nameEl, busy: false };
    input.focus();
    const dot = ent.name.lastIndexOf('.');
    if (!ent.isDir && !ent.isPackage && dot > 0) input.setSelectionRange(0, dot);
    else if (ent.isPackage && dot > 0) input.setSelectionRange(0, dot);
    else input.select();
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelRename(); el.list.focus({ preventScroll: true }); }
    });
    input.addEventListener('blur', () => { if (S.renaming && S.renaming.input === input && !S.renaming.busy) commitRename(true); });
    input.addEventListener('mousedown', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
  }
  function cancelRename(silent) {
    const r = S.renaming;
    if (!r) return;
    S.renaming = null;
    r.input.remove();
    r.nameEl.hidden = false;
    r.row.draggable = true;
    r.row.classList.remove('renaming');
    void silent;
    if (r.row.isConnected) renderWindow(true);  // drop the row if it was only kept alive for the rename
    if (r.stale && !silent) { const pi = inS; setTimeout(() => refresh({ pane: pi, silent: true }), 0); }   // a live refresh was deferred
  }
  async function commitRename(fromBlur) {
    const r = S.renaming;
    if (!r || r.busy) return;
    let v = r.input.value.trim();
    if (!v || v.normalize('NFC') === nfcName(r.entry)) { cancelRename(); if (!fromBlur) el.list.focus({ preventScroll: true }); return; }
    r.busy = true;
    // Finder's "Show warning before changing an extension" (FXEnableExtensionChangeWarning / setting)
    const extOf = (n) => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1) : ''; };
    const oldExt = extOf(r.entry.name), newExt = extOf(v);
    if (!r.entry.isDir && !r.entry.isPackage && settingVal('extensionWarning') && oldExt.toLowerCase() !== newExt.toLowerCase()) {
      const use = await strConfirm({
        title: newExt ? `Use “.${newExt}” as the extension?` : `Remove the extension “.${oldExt}”?`,
        text: (oldExt ? `If you change the extension from “.${oldExt}”` : 'If you add an extension') + (newExt ? ` to “.${newExt}”` : '') + ', the file might open in a different app or become unusable.',
        icon: 'i-warn',
        okLabel: newExt ? `Use .${newExt}` : 'Remove',
        cancelLabel: oldExt ? `Keep .${oldExt}` : 'Don’t add'
      });
      if (S.renaming !== r) return;
      if (!use) {
        const base = newExt ? v.slice(0, v.length - newExt.length - 1) : v;
        v = oldExt ? `${base}.${oldExt}` : base;
        if (v.normalize('NFC') === nfcName(r.entry)) { r.busy = false; cancelRename(); el.list.focus({ preventScroll: true }); return; }
      }
    }
    let d;
    try { d = await apiPost('/api/rename', { path: r.path, newName: v }); }
    catch (e) {
      r.busy = false;
      toastError(e);
      if (e.status === 404) {   // item vanished meanwhile: drop the ghost row (QA-14)
        if (S.renaming === r) cancelRename();
        await refresh({ silent: true });
        el.list.focus({ preventScroll: true });
        return;
      }
      if (S.renaming === r) { r.input.focus(); r.input.select(); }
      return;
    }
    if (S.renaming === r) cancelRename();
    if (S.clip) { S.clip.paths = S.clip.paths.map((p) => (p === r.path ? d.path : p)); S.clip.set = new Set(S.clip.paths); }
    await refresh({ select: [d.path] });
    refreshOthers();
    afterMutation();
    if (r.entry.isDir) reloadTreeNodes([dirname(r.path)]);
    if (!fromBlur || document.activeElement === document.body) el.list.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ drag & drop
  let dragPaths = null, dropEl = null, hoverExpandTimer = null, hoverExpandNode = null;
  function onDragStart(e) {
    const row = e.target.closest(ITEM);
    if (!row || S.renaming) { e.preventDefault(); return; }
    const p = row.dataset.path;
    if (!S.sel.has(p)) setSelection([p], p, p);
    pendingCollapse = null;
    dragPaths = selectedEntries().map((x) => x.path);
    // native app: a real macOS drag session (Finder, Mail, Desktop… and back into Strom) replaces
    // the HTML5 drag. Archive members aren't files on disk, so they keep the in-page drag (§15.1).
    const nb = bridge();
    if (nb && dragPaths.length && !dragPaths.some(isArchivePath)) {
      e.preventDefault();
      nativeDragPaths = dragPaths;
      dragPaths = null;
      nb.post({ cmd: 'drag-out', paths: nativeDragPaths.slice() });
      for (const dp of nativeDragPaths) { const r = S.rows.get(dp); if (r) r.classList.add('dragging'); }
      return;
    }
    S.dragSrc = [p];   // keep the source row in the DOM so dragend still fires after virtual scrolling
    e.dataTransfer.effectAllowed = 'copyMove';
    try {
      e.dataTransfer.setData('application/x-strom-paths', JSON.stringify(dragPaths));
      e.dataTransfer.setData('text/plain', dragPaths.join('\n'));
    } catch (err) { /* ignore */ }
    // drag ghost
    const ent = entryOf(p);
    const g = document.createElement('div');
    g.className = 'drag-ghost';
    g.innerHTML = I.svg(I.forEntry(ent)) + `<span>${esc(dragPaths.length > 1 ? itemsText(dragPaths.length) : StromText.safe(ent.name))}</span>` + (dragPaths.length > 1 ? `<span class="badge">${dragPaths.length}</span>` : '');
    document.body.append(g);
    try { e.dataTransfer.setDragImage(g, 14, 14); } catch (err) { /* ignore */ }
    setTimeout(() => g.remove(), 0);
    for (const dp of dragPaths) { const r = S.rows.get(dp); if (r) r.classList.add('dragging'); }
  }
  function endDrag() {
    $$('.row.dragging, .tile.dragging').forEach((r) => r.classList.remove('dragging'));
    setDropTarget(null);
    dragPaths = null;
    if (S.dragSrc) { S.dragSrc = null; renderWindow(true); }
  }
  document.addEventListener('dragend', endDrag);
  function dropTargetFrom(target) {
    const q = target.closest && target.closest('.nav-section[data-section="quick"]');
    if (q) return { el: q, path: null, pin: true };
    const t = target.closest && target.closest('.row[data-dir="1"], .tile[data-dir="1"], .tree-node, .nav-item:not(.disabled):not(.nav-tag)');
    if (t && (t.dataset.path || t.dataset.place)) return { el: t, path: t.dataset.path || t.dataset.place };
    // background of a pane = that pane's folder (drag between panes, TC style)
    const pane = target.closest && target.closest('.pane');
    if (pane) {
      const i = +pane.dataset.pane;
      const st = onPane(i, () => ({ cur: S.cur, plain: !S.search && !S.branch }));
      if (st.cur && st.plain) return { el: P[i].el.list, path: st.cur, paneBg: true };
    }
    return null;
  }
  function dragFolders(paths) {
    return (paths || []).filter((p) => { const e = entryOf(p); return e && e.isDir; });
  }
  function canDropInto(dest, sources) {
    if (!dest || !sources || !sources.length || isArchivePath(dest)) return false;
    if (sources.every((s) => dirname(s) === dest)) return false;   // already there
    for (const s of sources) {
      if (dest === s || isUnder(dest, s)) return false;
    }
    return true;
  }
  function hoverExpand(node) {
    if (node.classList.contains('tree-node') && !node.classList.contains('expanded') && !node.classList.contains('leaf') && hoverExpandNode !== node) {
      clearTimeout(hoverExpandTimer);
      hoverExpandNode = node;
      hoverExpandTimer = setTimeout(() => { if (hoverExpandNode === node) expandNode(node); }, 750);
    }
  }
  function setDropTarget(t) {
    if (dropEl && (!t || t !== dropEl)) dropEl.classList.remove('drop-target');
    dropEl = t;
    if (t) t.classList.add('drop-target');
    if (!t || t !== hoverExpandNode) { clearTimeout(hoverExpandTimer); hoverExpandNode = null; }
  }
  function onDragOver(e) {
    if (!dragPaths) {
      const types = e.dataTransfer && e.dataTransfer.types;
      if (!types || !Array.from(types).includes('application/x-strom-paths')) return;
    }
    const t = dropTargetFrom(e.target);
    if (t && t.pin) {
      if (dragPaths && !dragFolders(dragPaths).length) { setDropTarget(null); return; }
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';   // effectAllowed is copyMove, so 'link' would cancel the drop
      setDropTarget(t.el);
      return;
    }
    if (!t || (dragPaths && !canDropInto(t.path, dragPaths))) { setDropTarget(null); return; }
    e.preventDefault();
    e.dataTransfer.dropEffect = e.altKey || (dragPaths && dragPaths.some(isArchivePath)) ? 'copy' : 'move';
    setDropTarget(t.el);
    hoverExpand(t.el);
  }
  function onDragLeave(e) {
    if (dropEl && !dropEl.contains(e.relatedTarget)) setDropTarget(null);
  }
  async function onDrop(e) {
    const t = dropTargetFrom(e.target);
    let sources = dragPaths;
    if (!sources) {
      try { sources = JSON.parse(e.dataTransfer.getData('application/x-strom-paths') || 'null'); } catch (err) { sources = null; }
    }
    setDropTarget(null);
    if (t && t.pin && sources) {
      e.preventDefault();
      const dirs = dragFolders(sources);
      endDrag();
      if (dirs.length) addPins(dirs);
      return;
    }
    if (!t || !sources || !canDropInto(t.path, sources)) return;
    e.preventDefault();
    const copy = e.altKey || sources.some(isArchivePath);   // dragging out of an archive extracts
    const op = copy ? 'copy' : 'move';
    dragPaths = null;
    const paneEl = t.paneBg ? t.el.closest('.pane') : null;
    await transfer(op, sources, t.path, { pane: paneEl ? +paneEl.dataset.pane : -1 });
  }
  // ---- native drag & drop (Swift StromWebView → stromNative.dragOver/drop, §15.1/§15.5)
  let nativeDragPaths = null;     // rows being dragged out through the native session
  let nativeClickBlock = false;  // swallow the one click the synthetic mouseUp produces when the session ends
  function nativeTargetAt(x, y) {
    if (modalOpen() || S.renaming) return null;
    const at = document.elementFromPoint(x, y);
    if (!at || at.closest('.menu, #jobs, #toast, #modal-root')) return null;
    const t = dropTargetFrom(at);
    if (!t) return null;
    if (t.el.dataset && (t.el.dataset.file || t.el.dataset.tag)) return null;   // Finder favorite files, tags
    return t;
  }
  function clearNativeDrag() {
    $$('.row.dragging, .tile.dragging').forEach((r) => r.classList.remove('dragging'));
    setDropTarget(null);
    nativeDragPaths = null;
  }
  // 1.1.1: files dropped on the open Chat panel are attached to the question (any source: Strom's rows, Finder, other apps)
  const chatDropAt = (x, y) => !modalOpen() && !!(window.StromChat && StromChat.dropTargetAt && StromChat.dropTargetAt(x, y));
  const nativeDrag = {
    // → {dir} (or {pin:true}, {chat:true}) when the point is a valid drop target, else null
    over(x, y, internal) {
      if (chatDropAt(x, y)) { setDropTarget(null); StromChat.dropHighlight(true); return { chat: true }; }
      if (window.StromChat && StromChat.dropHighlight) StromChat.dropHighlight(false);
      const t = nativeTargetAt(x, y);
      const srcs = internal ? nativeDragPaths : null;
      if (t && t.pin) {
        if (srcs && dragFolders(srcs).length) { setDropTarget(t.el); return { pin: true }; }
        setDropTarget(null); return null;
      }
      if (!t || !t.path || isArchivePath(t.path) || (srcs && !canDropInto(t.path, srcs))) { setDropTarget(null); return null; }
      setDropTarget(t.el);
      hoverExpand(t.el);
      return { dir: t.path };
    },
    exit() { setDropTarget(null); if (window.StromChat && StromChat.dropHighlight) StromChat.dropHighlight(false); },
    // files dropped on the window: copy from other apps, move inside Strom (⌥ = copy); → started?
    drop(paths, x, y, internal, copy) {
      if (chatDropAt(x, y)) {   // attach, never copy/move
        const real = (paths || []).filter((p) => typeof p === 'string' && p.charAt(0) === '/');
        clearNativeDrag();
        return real.length ? !!StromChat.dropPaths(real) : false;
      }
      const t = nativeTargetAt(x, y);
      setDropTarget(null);
      const sources = (paths || []).filter((p) => typeof p === 'string' && p.charAt(0) === '/');
      if (!t || !sources.length) return false;
      if (t.pin) {
        const dirs = internal ? dragFolders(sources) : [];
        if (!dirs.length) return false;
        addPins(dirs);
        return true;
      }
      if (!t.path || !canDropInto(t.path, sources)) return false;
      const op = !internal || copy ? 'copy' : 'move';
      const paneEl = t.paneBg ? t.el.closest('.pane') : null;
      transfer(op, sources, t.path, { pane: paneEl ? +paneEl.dataset.pane : -1 });
      return true;
    },
    end() {
      clearNativeDrag();
      nativeClickBlock = true;
    }
  };
  document.addEventListener('mousedown', () => { nativeClickBlock = false; if (nativeDragPaths) clearNativeDrag(); }, true);
  // drag-out posted but the button was released before a session started
  document.addEventListener('mouseup', () => { if (nativeDragPaths) clearNativeDrag(); }, true);

  for (const target of [...P.map((p) => p.el.list), el.nav]) {
    target.addEventListener('dragover', onDragOver);
    target.addEventListener('dragleave', onDragLeave);
    target.addEventListener('drop', onDrop);
  }

  // ------------------------------------------------------------------ toolbar wiring
  el.back.addEventListener('click', goBack);
  el.forward.addEventListener('click', goForward);
  el.up.addEventListener('click', goUp);
  el.refresh.addEventListener('click', fullRefresh);
  const cmdActions = {
    'new-folder': 'new-folder', 'new-file': 'new-file', cut: 'cut', copy: 'copy', paste: 'paste',
    rename: 'rename', trash: 'trash', undo: 'undo', hidden: 'toggle-hidden', preview: 'toggle-preview', dual: 'toggle-dual',
    terminal: 'terminal', reveal: 'reveal', branch: 'toggle-branch', sizes: 'sizes',
    multirename: 'tool-rename', compare: 'tool-compare', duplicates: 'tool-duplicates', checksum: 'tool-checksum',
    actions: 'tool-actions', palette: 'tool-palette', quicklook: 'quicklook', settings: 'settings', help: 'help', about: 'about', quit: 'quit', info: 'info'
  };
  const cmdById = new Map(Object.entries(cmdActions).map(([id, action]) => [cmd[id], action]));
  function runCommandButton(btn) {
    if (btn.disabled) return;
    const action = cmdById.get(btn);
    if (action) run(action, { fromCommandBar: true });
  }
  for (const [id] of Object.entries(cmdActions)) {
    const b = cmd[id];
    if (!b || el.moreMenu.contains(b)) continue;   // overflow items go through the menu's onPick
    b.addEventListener('click', () => runCommandButton(b));
  }
  cmd.sort.addEventListener('click', openSortMenu);
  cmd.view.addEventListener('click', openViewMenu);
  const viewMenu = $('#view-menu');
  viewMenu.addEventListener('input', (e) => {
    if (e.target.id !== 'icon-size') return;
    const v = +e.target.value;
    SETTINGS.iconSize = v;   // live preview while dragging; saved on change
    if (S.viewMode !== 'icons') setView('icons');
    for (const p of P) onPane(p.i, () => { if (S.cur) rerenderKeepSelection(); });
  });
  viewMenu.addEventListener('change', (e) => { if (e.target.id === 'icon-size') setSettings({ iconSize: +e.target.value }); });
  function openViewMenu() {
    const b = cmd.view;
    if (b.classList.contains('open')) { closeMenus(); return; }
    updateViewMenu();
    applyIconSize();
    b.classList.add('open');
    const r = b.getBoundingClientRect();
    showStaticMenu(viewMenu, r.left, r.bottom + 4, {
      onClose: () => b.classList.remove('open'),
      onPick: (it) => { const m = it.el || (it.id && $('#' + it.id)); const v = m && m.dataset && m.dataset.view; if (v) setView(v); }
    });
  }
  cmd['new-template'].addEventListener('click', openTemplateMenu);
  cmd.more.addEventListener('click', openMoreMenu);
  for (const b of [...Object.values(cmd), el.back, el.forward, el.up, el.refresh]) {
    // keep keyboard focus (and selection highlight) in the list
    b.addEventListener('mousedown', (e) => { if (!S.renaming) e.preventDefault(); });
  }

  // ------------------------------------------------------------------ focus areas (F6, §17.9)
  function focusAreas() {
    const a = ['address', 'nav'];
    for (const p of P) if (p.i === 0 || S.dual) a.push('pane' + p.i);
    if (S.preview && !el.preview.hidden) a.push('preview');
    if (sidePanel()) a.push('side');
    return a;
  }
  // the right-hand panel (Related or Chat, §19.5/§20.5) when one is shown
  const sidePanel = () => ['#chat', '#related'].map((q) => $(q)).find((x) => x && !x.hidden) || null;
  function currentArea() {
    const f = document.activeElement;
    if (!f || f === document.body) return null;
    if (el.address.contains(f) || el.search === f || $('#search').contains(f)) return 'address';
    if (el.nav.contains(f)) return 'nav';
    for (const p of P) if (p.root.contains(f)) return 'pane' + p.i;
    if (el.preview.contains(f)) return 'preview';
    if (sidePanel() && sidePanel().contains(f)) return 'side';
    return null;
  }
  const AREA_NAMES = { address: 'Address bar', nav: 'Sidebar', pane0: 'File list', pane1: 'Second file list', preview: 'Preview', side: '' };
  function cycleArea(dir) {
    const areas = focusAreas();
    const cur = currentArea() || 'pane' + AP;
    const next = areas[(areas.indexOf(cur) + dir + areas.length) % areas.length] || 'pane' + AP;
    if (cur === 'address' && next !== 'address') cancelAddress();
    if (next === 'address') editAddress();
    else if (next === 'nav') {
      el.nav.focus({ preventScroll: true });
      if (!$('.focused', el.nav)) { const n = $('.tree-node.current', el.nav) || visibleTreeNodes()[0]; if (n) setTreeFocus(n); }
    } else if (next === 'preview') el.preview.focus({ preventScroll: true });
    else if (next === 'side') {
      const sp = sidePanel();
      const t = sp && (sp.id === 'chat' ? $('#chat-input') : null);
      (t || sp).focus({ preventScroll: true });
      document.body.classList.add('kbd');
      announce(sp ? (sp.getAttribute('aria-label') || '') : '');
      return;
    } else {
      const i = +next.slice(4);
      if (i !== AP) activatePane(i, { focus: true }); else el.list.focus({ preventScroll: true });
      if (!S.focus && S.view.length) moveFocusTo(0);
    }
    document.body.classList.add('kbd');
    announce(AREA_NAMES[next] || '');
  }

  // ------------------------------------------------------------------ keyboard
  let typeBuf = '', typeTime = 0;
  function typeAhead(ch) {
    const now = Date.now();
    if (now - typeTime > 800) typeBuf = '';
    typeTime = now;
    const c = ch.normalize('NFC').toLowerCase();
    const repeat = typeBuf.length === 1 && typeBuf === c;
    if (!repeat) typeBuf = (typeBuf + c).normalize('NFC');
    if (!S.view.length) return;
    const start = S.focus && S.index.has(S.focus) ? S.index.get(S.focus) : -1;
    const n = S.view.length;
    const needle = typeBuf;
    const from = (needle.length === 1) ? start + 1 : Math.max(start, 0);
    for (let k = 0; k < n; k++) {
      const i = (from + k) % n;
      const name = nfcName(S.view[i]);
      if (collator.compare(name.slice(0, needle.length), needle) === 0) { moveFocusTo(i); return; }
    }
  }

  const isTyping = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);

  const toolsOpen = () => { const T = tools(); try { return !!(T && typeof T.isOpen === 'function' && T.isOpen()); } catch (e) { return false; } };
  const modalOpen = () => confirmOpen() || toolsOpen() || conflictOpen() || infoOpen() || quitting;

  const nativeShell = () => document.documentElement.classList.contains('native-shell');
  // One table for the keys whose labels are shown in menus, Help and the palette: the key handler tests them with
  // keyHit() and the visible label comes from keyLabel(), so the two cannot drift apart (C-05).
  const KEYMAP = {
    'view-icons': { label: '⌥⌘1', hit: (e, m) => m && e.altKey && !e.shiftKey && e.code === 'Digit1' },
    'view-list': { label: '⌥⌘2', hit: (e, m) => m && e.altKey && !e.shiftKey && e.code === 'Digit2' },
    'view-details': { label: '⌥⌘3', hit: (e, m) => m && e.altKey && !e.shiftKey && e.code === 'Digit3' },
    'toggle-dual': { label: '⌥⌘U', hit: (e, m) => m && e.altKey && !e.shiftKey && e.code === 'KeyU' },
    // ⌘M is Minimize in the native app; Ctrl+M opens Multi-Rename everywhere (⌥⌘R is Related)
    'tool-rename': { label: '⌃M', hit: (e, m) => m && !e.shiftKey && !e.altKey && e.code === 'KeyM' && !(e.metaKey && nativeShell()) }
  };
  const keyLabel = (id) => (KEYMAP[id] ? KEYMAP[id].label : '');
  for (const n of $$('[data-keymap]')) n.textContent = keyLabel(n.dataset.keymap);
  const keyHit = (id, e) => !!(KEYMAP[id] && KEYMAP[id].hit(e, e.metaKey || e.ctrlKey));
  // the Swift bridge (native.js) — null in a regular browser
  const bridge = () => (nativeShell() && window.stromNative && typeof window.stromNative.call === 'function' ? window.stromNative : null);
  document.addEventListener('keydown', (e) => {
    if (confirmOpen()) { confirmKeydown(e); return; }
    if (quitting || conflictOpen() || infoOpen()) return;
    if (toolsOpen()) return;   // the Tools modal handles its own keys
    if (openMenuState && menuKeydown(e)) { e.preventDefault(); return; }
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key, code = e.code;
    const typing = isTyping(e.target);

    // shortcuts that also work from inputs
    if (mod && !e.shiftKey && (code === 'KeyL')) { e.preventDefault(); editAddress(); return; }
    if ((mod && !e.shiftKey && code === 'KeyF') || (k === 'F3' && !S.dual)) { e.preventDefault(); el.search.focus(); el.search.select(); return; }
    if (mod && e.altKey && !e.shiftKey && code === 'KeyR') { e.preventDefault(); run('mind-related'); return; }      // §19.5 Related panel
    if (mod && e.shiftKey && !e.altKey && (code === 'Space' || k === ' ')) { e.preventDefault(); run('mind-ask'); return; }   // §19.5 Ask (§20.5: → Chat)
    if (mod && e.altKey && !e.shiftKey && code === 'KeyJ') { e.preventDefault(); run('mind-chat'); return; }       // §20.5 Chat panel
    if (mod && !e.shiftKey && code === 'KeyR') { e.preventDefault(); if (!typing) fullRefresh(); return; }
    if (k === 'F5' && !S.dual) { e.preventDefault(); if (!typing) fullRefresh(); return; }
    if (mod && e.shiftKey && !e.altKey && code === 'KeyP') { e.preventDefault(); openTool('palette'); return; }
    if (mod && !e.shiftKey && !e.altKey && (code === 'Comma' || k === ',')) { e.preventDefault(); openTool('settings'); return; }
    if (k === 'F1') { e.preventDefault(); openTool('help'); return; }
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyQ') { e.preventDefault(); quitApp(); return; }
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyK') { e.preventDefault(); openTool('connect'); return; }
    // action keys ⌃⌥1…9 (§16.6; Mac only — on other systems Ctrl is the command key)
    if (THUMB_ANY && e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && /^Digit[1-9]$/.test(code) && !typing) {
      e.preventDefault();
      const T = tools();
      if (T && typeof T.runSlot === 'function') T.runSlot(+code.slice(5), selectedEntries());
      return;
    }
    // views ⌥⌘1/2/3 (⇧⌘5 and ⇧⌘6 are macOS screenshot shortcuts)
    for (const v of ['icons', 'list', 'details']) if (keyHit('view-' + v, e)) { e.preventDefault(); setView(v); return; }
    // dual pane ⌥⌘U (⌥⌘D is the system Dock hiding shortcut)
    if (keyHit('toggle-dual', e)) { e.preventDefault(); toggleDual(); return; }
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyS') { e.preventDefault(); openFilter(); return; }
    if (mod && !e.shiftKey && e.altKey && code === 'KeyS') { e.preventDefault(); run('workspace-save'); return; }
    // tabs
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyT') { e.preventDefault(); newTab(S.cur, { activate: true }); return; }
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyW') { e.preventDefault(); closeTab(S.active); return; }
    if (e.ctrlKey && k === 'Tab') { e.preventDefault(); switchTab((S.active + (e.shiftKey ? -1 : 1) + S.tabs.length) % S.tabs.length); return; }
    if (mod && !e.shiftKey && !e.altKey && /^Digit[1-9]$/.test(code) && !typing) {
      e.preventDefault();
      const n = +code.slice(5);
      switchTab(n === 9 ? S.tabs.length - 1 : Math.min(n - 1, S.tabs.length - 1));
      return;
    }
    // preview pane: ⌘⌥P anywhere, Alt+P outside inputs (on macOS ⌥P types π, hence code)
    if (e.altKey && code === 'KeyP' && !e.shiftKey && (mod || !typing)) { e.preventDefault(); togglePreview(); return; }
    // F6 / ⇧F6 move focus between areas (address bar → sidebar → list(s) → preview); ⌃F6 also in dual
    // mode, where plain F6 moves files to the other pane (§17.9)
    if (k === 'F6' && !e.altKey && !e.metaKey && (e.ctrlKey || !S.dual)) { e.preventDefault(); cycleArea(e.shiftKey ? -1 : 1); return; }
    if (typing) return;
    if (e.target && e.target.closest && e.target.closest('.mind-card, #related, #chat')) return;   // buttons in the onboarding card / Related / Chat panel
    if (e.altKey && !mod && code === 'KeyD') { e.preventDefault(); editAddress(); return; }
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyE') { e.preventDefault(); const v = ejectTarget(); if (v) ejectVolume(v); return; }

    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Tab'].includes(k)) document.body.classList.add('kbd');

    // dual pane: Tab switches the active pane
    if (k === 'Tab' && !mod && !e.altKey && S.dual && (el.list.contains(document.activeElement) || document.activeElement === document.body || P.some((p) => p.el.list === document.activeElement))) {
      e.preventDefault();
      activatePane(1 - AP, { focus: true });
      return;
    }

    // navigation
    if ((e.altKey && k === 'ArrowLeft') || (mod && (k === '[' || code === 'BracketLeft'))) { e.preventDefault(); goBack(); return; }
    if ((e.altKey && k === 'ArrowRight') || (mod && (k === ']' || code === 'BracketRight'))) { e.preventDefault(); goForward(); return; }
    if ((e.altKey || mod) && k === 'ArrowUp') { e.preventDefault(); goUp(); return; }
    if (mod && k === 'ArrowDown') { e.preventDefault(); run('open'); return; }
    if (k === 'Backspace' && !mod) { e.preventDefault(); goUp(); return; }
    if (k === 'Escape') {
      if (S.search) { closeResultView(); return; }
      if (S.filter || S.filterOpen) { setFilter('', false); return; }
      if (S.clip && S.clip.mode === 'cut') { S.clip = null; markCutAll(); updateStatus(); updateCommands(); }
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyZ') { e.preventDefault(); undo(); return; }
    if (mod && !e.shiftKey && e.altKey && code === 'KeyZ') { e.preventDefault(); run('undo-history'); return; }
    if (mod && !e.shiftKey && !e.altKey && code === 'KeyB') { e.preventDefault(); toggleBranch(); return; }
    if (k === 'F7' && !mod) { e.preventDefault(); run('new-folder'); return; }

    // tree keyboard: list commands must not act on the (invisible) list selection (QA-03)
    if (el.nav.contains(document.activeElement)) {
      if (mod && e.shiftKey && code === 'KeyN') { e.preventDefault(); run('new-folder'); return; }
      if (mod && e.shiftKey && (code === 'Period' || k === '.' || k === '>')) { e.preventDefault(); toggleHidden(); return; }
      if (!mod && !e.altKey && treeKeydown(e)) { e.preventDefault(); return; }
      if (mod && ['KeyC', 'KeyX', 'KeyV', 'KeyA', 'KeyD'].includes(code)) e.preventDefault();
      if (code === 'KeyM' && e.ctrlKey) e.preventDefault();
      return;
    }

    // commands
    if (k === 'F2') { e.preventDefault(); run('rename'); return; }
    if (k === 'Delete' || k === 'F8' || (mod && k === 'Backspace')) { e.preventDefault(); run('trash'); return; }
    if (S.dual && (k === 'F5' || k === 'F6') && !mod) { e.preventDefault(); transferToOther(k === 'F5' ? 'copy' : 'move'); return; }
    if (mod && e.shiftKey && code === 'KeyN') { e.preventDefault(); run('new-folder'); return; }
    if (mod && e.shiftKey && (code === 'Period' || k === '.' || k === '>')) { e.preventDefault(); toggleHidden(); return; }
    if (mod && !e.shiftKey && !e.altKey) {
      if (code === 'KeyC') { e.preventDefault(); run('copy'); return; }
      if (code === 'KeyX') { e.preventDefault(); run('cut'); return; }
      if (code === 'KeyV') { e.preventDefault(); run('paste'); return; }
      if (code === 'KeyD') { e.preventDefault(); run('duplicate'); return; }
      // ⌘M is Minimize in the native app's Window menu; Ctrl+M (⌃M, also in the native menu) still opens Multi-Rename (⌥⌘R is Related, §19.5)
      if (keyHit('tool-rename', e)) { e.preventDefault(); run('tool-rename'); return; }
      if (code === 'KeyA') {
        e.preventDefault();
        if (S.view.length) setSelection(S.view.map((x) => x.path), S.focus || S.view[0].path, S.anchor || S.view[0].path);
        return;
      }
    }
    if (k === '/' && !mod && !e.altKey) { e.preventDefault(); openFilter(); return; }
    if (k === '?' && !mod) { e.preventDefault(); openTool('help'); return; }
    if (mod && !e.altKey && !e.shiftKey && code === 'KeyY') { e.preventDefault(); quickLook(); return; }
    if (mod && !e.altKey && !e.shiftKey && code === 'KeyI') { e.preventDefault(); run('info'); return; }
    if (mod && !e.altKey && (code === 'Equal' || code === 'NumpadAdd' || k === '+')) { e.preventDefault(); stepIconSize(1); return; }
    if (mod && !e.altKey && (code === 'Minus' || code === 'NumpadSubtract')) { e.preventDefault(); stepIconSize(-1); return; }

    // list keyboard
    const idx = S.focus && S.index.has(S.focus) ? S.index.get(S.focus) : -1;
    let page = Math.max(1, Math.floor((el.list.clientHeight - el.head.offsetHeight - (el.status ? el.status.offsetHeight : 0)) / 29) - 1);
    if (isGrid()) {
      // 2D navigation in the list / icons grid
      const gm = gridMetrics();
      page = Math.max(1, Math.floor((el.list.clientHeight - (el.status ? el.status.offsetHeight : 0)) / gm.th) - 1) * gm.cols;
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -gm.cols, ArrowDown: gm.cols }[k];
      if (step !== undefined && !e.altKey && !mod) {
        e.preventDefault();
        if (idx < 0) { moveFocusTo(0, e.shiftKey); return; }
        const to = idx + step;
        if (to < 0 || to >= S.view.length) { if (k === 'ArrowDown' && Math.floor(idx / gm.cols) < Math.floor((S.view.length - 1) / gm.cols)) moveFocusTo(S.view.length - 1, e.shiftKey); return; }
        moveFocusTo(to, e.shiftKey);
        return;
      }
    }
    switch (k) {
      case 'ArrowDown': e.preventDefault(); moveFocusTo(idx < 0 ? 0 : idx + 1, e.shiftKey); return;
      case 'ArrowUp': e.preventDefault(); moveFocusTo(idx < 0 ? 0 : idx - 1, e.shiftKey); return;
      case 'Home': e.preventDefault(); moveFocusTo(0, e.shiftKey); return;
      case 'End': e.preventDefault(); moveFocusTo(S.view.length - 1, e.shiftKey); return;
      case 'PageDown': e.preventDefault(); moveFocusTo(idx < 0 ? 0 : idx + page, e.shiftKey); return;
      case 'PageUp': e.preventDefault(); moveFocusTo(idx < 0 ? 0 : idx - page, e.shiftKey); return;
      case 'Enter': e.preventDefault(); run('open'); return;
      default: break;
    }
    if (k === ' ' && !mod && !e.altKey && el.list.contains(document.activeElement)) {
      e.preventDefault();
      if (typeBuf && Date.now() - typeTime < 800) typeAhead(' ');   // "my fi…" type-ahead continues
      else if (!e.repeat) togglePreview();
      return;
    }
    if (!mod && !e.altKey && k.length === 1 && k !== ' ' && el.list.contains(document.activeElement)) {
      typeAhead(k);
      e.preventDefault();
    } else if (!mod && !e.altKey && k.length === 1 && k !== ' ' && document.activeElement === document.body) {
      el.list.focus({ preventScroll: true });
      typeAhead(k);
      e.preventDefault();
    }
  });
  document.addEventListener('mousedown', () => document.body.classList.remove('kbd'), true);

  // refresh silently when the window regains focus or shows again (external changes)
  let lastFocusRefresh = 0;
  function refreshShown() {
    const now = Date.now();
    if (now - lastFocusRefresh < 1500 || S.renaming || !S.cur) return;
    lastFocusRefresh = now;
    for (const p of P) if (p.i === AP || S.dual) refresh({ pane: p.i, silent: true });
    scheduleUndoRefresh(0);
    loadFinder(true);
  }
  window.addEventListener('focus', () => {
    checkPasteboard();
    refreshShown();
  });

  // ------------------------------------------------------------------ heartbeat
  // Browser only, and only while the tab is visible: it keeps the server's
  // idle exit away and notices a lost server. Inside Strom.app the server
  // lives as long as the app (no idle exit) and the event stream notices a
  // restart, so the app doesn't wake up every 5 s for it.
  let pingFails = 0;
  const inAppShell = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.strom);
  if (!inAppShell) setInterval(async () => {
    if (document.hidden) return;
    try {
      await apiGet('/api/ping');
      if (quitting) return;
      if (pingFails >= 2) toast('Reconnected to the Strom server');
      pingFails = 0;
    } catch (e) {
      pingFails++;
      if (quitting) return;
      if (e && e.status === 403) return;   // token rejected: banner already shown
      if (pingFails === 2) toast('Lost connection to the Strom server', 'error', 8000);
    }
  }, 5000);

  // ------------------------------------------------------------------ tabs
  // Per-tab fields live in S while the tab is active and are swapped out on switch.
  const TAB_KEYS = ['cur', 'parent', 'entries', 'history', 'hIndex', 'sel', 'anchor', 'focus', 'sort', 'search', 'hq', 'branch', 'branchTruncated'];
  let tabSeq = 0;
  function makeTab(path, extra) {
    return Object.assign({
      id: ++tabSeq, cur: path, parent: null, entries: [], loaded: false, history: [], hIndex: -1,
      sel: new Set(), anchor: null, focus: null, sort: Object.assign({}, S.sort), search: null,
      searchText: '', scroll: 0, pendingQ: '', hq: {}, branch: false, branchTruncated: false
    }, extra || {});
  }
  const activeTab = () => S.tabs[S.active];
  function saveActiveTab(isBg = bg) {
    const t = activeTab();
    if (!t) return;
    for (const k of TAB_KEYS) t[k] = S[k];
    if (!isBg) t.searchText = el.search.value;
    t.scroll = el.list.scrollTop;
  }
  function loadTab(t) { if (t) for (const k of TAB_KEYS) S[k] = t[k]; }

  // ---- pane swapping (see PANE_KEYS)
  function swapOut(i) {
    saveActiveTab(i !== AP);
    const p = P[i];
    for (const k of PANE_KEYS) p[k] = S[k];
    p.win = win;
  }
  function swapIn(i) {
    const p = P[i];
    for (const k of PANE_KEYS) S[k] = p[k];
    win = p.win;
    Object.assign(el, p.el);
    loadTab(S.tabs[S.active]);
  }
  // run fn synchronously with pane i's state in S / el
  function onPane(i, fn) {
    if (i === inS || !P[i]) return fn();
    const prev = inS, prevBg = bg;
    swapOut(prev); swapIn(i); inS = i; bg = i !== AP;
    try { return fn(); } finally { swapOut(i); swapIn(prev); inS = prev; bg = prevBg; }
  }
  const paneCur = (i) => onPane(i, () => S.cur);
  function assignPaneIds() {
    for (const p of P) {
      const a = p.i === AP;
      p.root.classList.toggle('active', a && S.dual);
      p.root.classList.toggle('inactive', !a && S.dual);
      for (const [node, id] of [[p.el.list, 'file-list'], [p.el.status, 'status'], [p.el.qf, 'quick-filter']]) {
        if (a) node.id = id; else node.removeAttribute('id');
      }
    }
  }
  function activatePane(i, opts = {}) {
    if (!P[i] || inS !== AP) return;
    if (i === AP) { if (opts.focus) el.list.focus({ preventScroll: true }); return; }
    cancelRename();
    closeMenus();
    cancelAddress();
    swapOut(AP); swapIn(i); AP = inS = i;
    assignPaneIds();
    el.search.value = (activeTab() && activeTab().searchText) || '';
    el.searchClear.hidden = !el.search.value;
    store.set('activePane', AP);
    renderTabs();
    renderBreadcrumb();
    updateChrome();
    for (const p of P) onPane(p.i, renderPaneHead);
    syncTree(S.cur);
    pvKey = '';
    schedulePreview(true);
    if (opts.focus) el.list.focus({ preventScroll: true });
    if (activeTab() && !activeTab().loaded && !activeTab().loading) openFresh(activeTab(), AP);
  }
  function applyDualLayout() {
    document.body.classList.toggle('dual', S.dual);
    P[1].root.hidden = !S.dual;
    el.divider.hidden = !S.dual;
    assignPaneIds();
    for (const p of P) onPane(p.i, renderPaneHead);
    updateCommands();
  }
  async function toggleDual(force) {
    const on = force === undefined ? !S.dual : !!force;
    if (on === S.dual) return;
    if (!on && AP !== 0) activatePane(0);
    S.dual = on;
    store.set('dual', on);
    applyDualLayout();
    for (const p of P) onPane(p.i, () => { if (S.cur) rerenderKeepSelection(); });
    collapseBreadcrumb();
    if (on) {
      const t = onPane(1, () => {
        if (!S.tabs.length) { S.tabs = [makeTab(paneCur(0))]; S.active = 0; loadTab(S.tabs[0]); }
        return activeTab();
      });
      if (!t.loaded) await openFresh(t, 1);
      else refresh({ pane: 1, silent: true });
    }
    scheduleSaveTabs();
    el.list.focus({ preventScroll: true });
  }
  function swapPanes() {
    if (!S.dual) return;
    const a = paneCur(0), b = paneCur(1);
    navigate(b, { pane: 0 });
    navigate(a, { pane: 1 });
  }
  // F5 / F6: copy or move the selection to the other pane's folder
  async function transferToOther(op) {
    if (!S.dual) return;
    const sel = selectedEntries();
    if (!sel.length) { toast('No items are selected'); return; }
    const o = 1 - AP;
    const dest = onPane(o, () => (S.cur && !S.search ? S.cur : null));
    if (!dest) { toast(onPane(o, () => !!S.search) ? 'The other pane shows search results — open a folder there first' : 'The other pane has no folder open'); return; }
    if (isArchivePath(dest)) { toast(ROERR, 'error'); return; }
    if (op === 'move' && (readOnly() || sel.some((e) => isArchivePath(e.path)))) { toast(ROERR, 'error'); return; }
    if (sel.every((e) => dirname(e.path) === dest)) { toast('The items are already in the destination folder'); return; }
    const what = sel.length === 1 ? `“${sel[0].name}”` : itemsText(sel.length);
    const ok = await strConfirm({
      title: op === 'copy' ? 'Copy to other pane' : 'Move to other pane',
      text: `${op === 'copy' ? 'Copy' : 'Move'} ${what} to this folder?`,
      path: dest,
      icon: op === 'copy' ? 'i-copy' : 'i-swap',
      okLabel: op === 'copy' ? 'Copy' : 'Move'
    });
    if (!ok) return;
    await transfer(op, sel.map((e) => e.path), dest, { pane: o });
    el.list.focus({ preventScroll: true });
  }

  async function switchTab(i, opts = {}) {
    if (i < 0 || i >= S.tabs.length || (i === S.active && !opts.force)) return;
    cancelRename();
    closeMenus();
    cancelAddress();
    saveActiveTab();
    S.navSeq++; S.searchSeq++; clearTimeout(searchTimer);   // drop in-flight loads of the old tab
    S.active = i;
    const t = S.tabs[i];
    loadTab(t);
    el.search.value = t.searchText || '';
    el.searchClear.hidden = !el.search.value;
    renderTabs();
    if (t.loaded) {
      renderList({ scroll: t.scroll });
      renderBreadcrumb();
      updateChrome();
      syncTree(S.cur);
      if (opts.focus !== false) el.list.focus({ preventScroll: true });
      refresh({ silent: true });
    } else {
      S.entries = [];
      renderList({ resetScroll: true });
      el.empty.hidden = true;
      await openFresh(t);
    }
    scheduleSaveTabs();
  }

  // first load of a tab (new background tab or restored from localStorage)
  async function openFresh(t, pi = inS, o = {}) {
    const restoreHist = t.hIndex >= 0 && t.history[t.hIndex] === t.cur;
    t.loading = true;
    try {
      const ok = await navigate(t.cur, {
        visit: o.visit,
        pane: pi,
        hIndex: restoreHist ? t.hIndex : undefined,
        select: t.sel.size ? [...t.sel] : undefined,
        scroll: t.scroll || 0,
        focusList: pi === AP
      });
      if (ok === null) return false;   // another navigation took over
      if (!ok) {
        if (onPane(pi, () => activeTab() !== t)) return false;
        onPane(pi, () => { S.history = []; S.hIndex = -1; });
        const fallbacks = [START, S.home, '/'].filter((p, k, a) => p && p !== t.cur && a.indexOf(p) === k);
        let done = false;
        for (const p of fallbacks) {
          const r = await navigate(p, { pane: pi });
          if (r === null) return false;
          if (r) { done = true; break; }
        }
        if (!done) return false;
      }
      if (t.pendingQ && pi === AP && activeTab() === t) {
        const q = t.pendingQ;
        t.pendingQ = '';
        el.search.value = q;
        el.searchClear.hidden = false;
        runSearch(q);
      }
      return true;
    } finally { t.loading = false; }
  }

  function newTab(path, opts = {}) {
    if (!path) return;
    const t = makeTab(path);
    S.tabs.splice(S.active + 1, 0, t);
    if (opts.activate) switchTab(S.active + 1);
    else {
      renderTabs();
      scheduleSaveTabs();
      const n = $(`.tab[data-id="${t.id}"]`, el.tabList);
      if (n) { n.classList.add('flash'); setTimeout(() => n.classList.remove('flash'), 600); }
    }
  }

  function closeTab(i) {
    if (S.tabs.length <= 1 || i < 0 || i >= S.tabs.length) return;
    if (i === S.active) {
      const next = i < S.tabs.length - 1 ? i : i - 1;  // index after removal: right neighbour, else left
      S.tabs.splice(i, 1);
      S.active = -1;
      switchTab(next, { force: true });
    } else {
      S.tabs.splice(i, 1);
      if (i < S.active) S.active--;
      renderTabs();
      scheduleSaveTabs();
    }
  }

  function tabLabel(t, i) {
    const path = i === S.active ? S.cur : t.cur;
    const search = i === S.active ? S.search : t.search;
    if (!path) return { path: '', title: 'New tab', icon: 'ft-folder' };
    if (search) return { path, title: search.virtual ? search.virtual.name : search.smart ? search.smartName || 'Smart Folder' : search.tag ? `Tag: ${search.tag}` : `Search: ${search.q}`, icon: search.virtual ? (search.virtual.icon || 'ft-search') : search.smart ? 'ft-smart' : search.tag ? 'ft-tag' : 'ft-search' };
    return { path, title: displayName(path), icon: folderIcon(path) };
  }
  function renderTabs() {
    const list = el.tabList;
    if (!list || bg) return;
    const existing = new Map();
    for (const n of list.children) existing.set(+n.dataset.id, n);
    const solo = S.tabs.length <= 1;
    el.tabs.classList.toggle('solo', solo);
    S.tabs.forEach((t, i) => {
      let n = existing.get(t.id);
      if (!n) {
        n = document.createElement('div');
        n.className = 'tab';
        n.dataset.id = t.id;
        n.setAttribute('role', 'tab');
        n.innerHTML = '<span class="tab-icon"></span><span class="tab-title"></span>' +
          `<button class="tab-close" type="button" tabindex="-1" title="Close tab (⌘W)" aria-label="Close tab">${ui('i-close')}</button>`;
      }
      existing.delete(t.id);
      const lb = tabLabel(t, i);
      const active = i === S.active;
      n.dataset.path = lb.path;
      n.title = lb.path;
      n.classList.toggle('active', active);
      n.setAttribute('aria-selected', active ? 'true' : 'false');
      const ic = $('.tab-icon', n);
      if (ic.dataset.icon !== lb.icon) { ic.dataset.icon = lb.icon; ic.innerHTML = I.svg(lb.icon); }
      const tt = $('.tab-title', n);
      if (tt.textContent !== lb.title) tt.textContent = lb.title;
      if (list.children[i] !== n) list.insertBefore(n, list.children[i] || null);
    });
    for (const n of existing.values()) n.remove();
  }

  // tab strip interaction (click, middle-click close, drag to reorder, context menu)
  let tabDrag = null;
  el.tabs.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  el.tabs.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const n = e.target.closest('.tab');
    if (!n || e.target.closest('.tab-close')) return;
    const i = S.tabs.findIndex((t) => t.id === +n.dataset.id);
    if (i < 0) return;
    if (i !== S.active) switchTab(i);
    tabDrag = { id: +n.dataset.id, x: e.clientX, moved: false, pid: e.pointerId, el: n };
  });
  el.tabs.addEventListener('pointermove', (e) => {
    if (!tabDrag || e.pointerId !== tabDrag.pid) return;
    if (!tabDrag.moved && Math.abs(e.clientX - tabDrag.x) < 6) return;
    if (!tabDrag.moved) { tabDrag.moved = true; el.tabs.setPointerCapture(e.pointerId); tabDrag.el.classList.add('dragging'); }
    const from = S.tabs.findIndex((t) => t.id === tabDrag.id);
    const nodes = Array.from(el.tabList.children);
    let to = nodes.length - 1;
    for (let k = 0; k < nodes.length; k++) {
      const r = nodes[k].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) { to = k; break; }
    }
    if (to > from) to--;  // index after removing the dragged tab
    if (to !== from && to >= 0) {
      const activeId = activeTab() && activeTab().id;
      const [t] = S.tabs.splice(from, 1);
      S.tabs.splice(to, 0, t);
      S.active = S.tabs.findIndex((x) => x.id === activeId);
      renderTabs();
    }
  });
  const endTabDrag = () => {
    if (!tabDrag) return;
    if (tabDrag.moved) { tabDrag.el.classList.remove('dragging'); scheduleSaveTabs(); }
    tabDrag = null;
  };
  el.tabs.addEventListener('pointerup', endTabDrag);
  el.tabs.addEventListener('pointercancel', endTabDrag);
  el.tabs.addEventListener('click', (e) => {
    const c = e.target.closest('.tab-close');
    if (c) { e.stopPropagation(); closeTab(S.tabs.findIndex((t) => t.id === +c.closest('.tab').dataset.id)); }
  });
  el.tabs.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const n = e.target.closest('.tab');
    if (n) { e.preventDefault(); closeTab(S.tabs.findIndex((t) => t.id === +n.dataset.id)); }
  });
  el.tabs.addEventListener('dblclick', (e) => {
    if (!e.target.closest('.tab, #tab-new')) newTab(S.cur, { activate: true });
  });
  el.tabNew.addEventListener('click', () => newTab(S.cur, { activate: true }));
  el.tabNew.addEventListener('mousedown', (e) => e.preventDefault());
  el.tabs.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const n = e.target.closest('.tab');
    const i = n ? S.tabs.findIndex((t) => t.id === +n.dataset.id) : -1;
    const items = [{ action: 'new', label: 'New tab', icon: 'i-plus', key: '⌘T' }];
    if (i >= 0) {
      items.push(
        { action: 'dup', label: 'Duplicate tab', icon: 'i-tab' },
        { sep: true },
        { action: 'close', label: 'Close tab', icon: 'i-close', key: '⌘W', disabled: S.tabs.length <= 1 },
        { action: 'close-others', label: 'Close other tabs', disabled: S.tabs.length <= 1 },
        { action: 'close-right', label: 'Close tabs to the right', disabled: i >= S.tabs.length - 1 }
      );
    }
    showMenu(el.ctx, items, e.clientX, e.clientY, {
      onPick: (it) => {
        const t = S.tabs[i];
        if (it.action === 'new') newTab(S.cur, { activate: true });
        else if (it.action === 'dup') {
          if (i === S.active) saveActiveTab();
          const d = makeTab(t.cur, { history: t.history.slice(), hIndex: t.hIndex, sort: Object.assign({}, t.sort) });
          S.tabs.splice(i + 1, 0, d);
          if (i < S.active) S.active++;  // never true, kept for clarity
          switchTab(i + 1);
        } else if (it.action === 'close') closeTab(i);
        else if (it.action === 'close-others' || it.action === 'close-right') {
          const keepTo = it.action === 'close-right' ? i : -1;
          const keep = S.tabs.filter((x, k) => k === i || (keepTo >= 0 && k <= keepTo));
          if (i !== S.active && !keep.includes(activeTab())) { switchTab(i).then(() => { S.tabs = keep; S.active = S.tabs.indexOf(t); renderTabs(); scheduleSaveTabs(); }); return; }
          const at = activeTab();
          S.tabs = keep;
          S.active = S.tabs.indexOf(at);
          renderTabs();
          scheduleSaveTabs();
        }
      }
    });
  });

  // persistence
  let saveTabsTimer = 0;
  function scheduleSaveTabs() {
    if (!S.tabs.length) return;
    clearTimeout(saveTabsTimer);
    saveTabsTimer = setTimeout(saveTabs, 400);
  }
  function serializeTabs(tabs, active) {
    return {
      v: 1, active,
      tabs: tabs.map((t) => {
        let h = (t.history || []).slice(), hi = t.hIndex;
        if (h.length > 30) { const from = clamp(hi - 15, 0, h.length - 30); h = h.slice(from, from + 30); hi -= from; }
        return {
          cur: t.cur, history: h, hIndex: hi, sort: t.sort,
          sel: Array.from(t.sel || []).slice(0, 200), focus: t.focus || null,
          scroll: Math.round(t.scroll || 0), q: t.search ? t.search.q : (t.pendingQ || '')
        };
      })
    };
  }
  function saveTabs() {
    if (!S.tabs.length || !activeTab() || inS !== AP) return;
    saveActiveTab();
    for (const p of P) {
      const data = onPane(p.i, () => (S.tabs.length ? serializeTabs(S.tabs, S.active) : null));
      if (data) store.set(p.i === 0 ? 'tabs' : 'tabs' + p.i, data);
    }
  }
  window.addEventListener('pagehide', () => { clearTimeout(saveTabsTimer); saveTabs(); });
  function parseTabs(saved) {
    const tabs = [];
    if (saved && Array.isArray(saved.tabs)) {
      for (const x of saved.tabs.slice(0, 50)) {
        if (!x || typeof x.cur !== 'string' || x.cur.charAt(0) !== '/') continue;
        let history = Array.isArray(x.history) ? x.history.filter((p) => typeof p === 'string' && p.charAt(0) === '/') : [];
        let hIndex = Number.isInteger(x.hIndex) ? x.hIndex : -1;
        if (history[hIndex] !== x.cur) { history = [x.cur]; hIndex = 0; }
        const sort = x.sort && COLS[x.sort.col] && (x.sort.dir === 1 || x.sort.dir === -1) ? { col: x.sort.col, dir: x.sort.dir } : Object.assign({}, S.sort);
        const sel = new Set(Array.isArray(x.sel) ? x.sel.filter((p) => typeof p === 'string') : []);
        const focus = typeof x.focus === 'string' ? x.focus : null;
        tabs.push(makeTab(x.cur, {
          history, hIndex, sort, sel, focus, anchor: focus,
          scroll: +x.scroll || 0, pendingQ: typeof x.q === 'string' ? x.q : ''
        }));
      }
    }
    return { tabs, active: tabs.length ? clamp(saved && Number.isInteger(saved.active) ? saved.active : 0, 0, tabs.length - 1) : 0 };
  }
  function restoreTabs() {
    const a = parseTabs(store.get('tabs', null));
    if (!a.tabs.length) { a.tabs = [makeTab(START || S.home || '/')]; a.active = 0; }
    S.tabs = a.tabs; S.active = a.active;
    loadTab(activeTab());
    // second pane (loaded lazily when dual mode is on)
    const b = parseTabs(store.get('tabs1', null));
    if (!b.tabs.length) { b.tabs = [makeTab(S.cur)]; b.active = 0; }
    P[1].tabs = b.tabs; P[1].active = b.active;
  }

  // ------------------------------------------------------------------ preview pane
  const IMG_EXT = new Set('png jpg jpeg jpe gif webp bmp svg ico avif apng'.split(' '));
  const VIDEO_EXT = new Set('mp4 m4v mov webm ogv'.split(' '));
  const AUDIO_EXT = new Set('mp3 m4a aac wav ogg oga opus flac'.split(' '));
  const TEXT_EXT = new Set(('txt md markdown rst log csv tsv json jsonc yaml yml toml xml ini cfg conf env plist sql graphql proto ' +
    'gradle make cmake mk lock js mjs cjs ts tsx jsx go py rb java kt kts c h cc cpp hpp m mm swift rs php cs scala lua pl r dart ' +
    'vue svelte html htm css scss sass less sh bash zsh fish command bat cmd ps1 srt vtt tex nfo text abap properties diff patch ' +
    'gitignore gitattributes editorconfig dockerfile makefile mod sum').split(' '));
  const MAYBE_TEXT_ICONS = new Set(['ft-file', 'ft-exec', 'ft-text', 'ft-code']);
  function previewKind(e) {
    if (e.isDir) return 'folder';
    if (e.isPackage) return 'none';
    const x = (e.ext || '').toLowerCase();
    if (IMG_EXT.has(x)) return 'image';
    if (x === 'pdf') return 'pdf';
    if (VIDEO_EXT.has(x)) return 'video';
    if (AUDIO_EXT.has(x)) return 'audio';
    if (TEXT_EXT.has(x)) return 'text';
    if (MAYBE_TEXT_ICONS.has(I.forEntry(e)) && e.size <= 8e6) return 'text';  // let /api/text decide (binary flag)
    return 'none';
  }

  let pvTimer = 0, pvAbort = null, pvKey = '';
  let pvPassage = null;   // §20.5 cited passage {path, text, loc, label, terms[]} shown above the preview of that file
  function schedulePreview(immediate) {
    if (!S.preview || bg) return;
    clearTimeout(pvTimer);
    pvTimer = setTimeout(updatePreview, immediate ? 0 : 150);
  }
  function stopPreviewLoads() {
    if (pvAbort) { pvAbort.abort(); pvAbort = null; }
    for (const m of $$('img, video, audio', el.pvStage)) {
      m.removeAttribute('src');
      if (m.load) { try { m.load(); } catch (e) { /* ignore */ } }
    }
    el.pvStage.textContent = '';   // removing the iframe stops the PDF load
  }
  function updatePreview() {
    if (!S.preview || !S.cur || inS !== AP) return;
    let key, target = null;
    if (S.sel.size === 1) {
      target = entryOf(S.sel.values().next().value);
      if (target) key = `e|${target.path}|${target.mtime}|${target.size}`;
    }
    if (!target) key = S.sel.size > 1 ? `m|${S.cur}|${S.sel.size}|${S.view.length}` : `c|${S.cur}|${S.view.length}|${S.search ? S.search.q : ''}`;
    if (key === pvKey) return;
    pvKey = key;
    stopPreviewLoads();
    if (pvPassage && !(target && target.path === pvPassage.path)) pvPassage = null;
    renderPassageCard(target);
    el.preview.dataset.kind = '';
    if (target) previewEntry(target);
    else if (S.sel.size > 1) previewMulti();
    else previewCurrent();
  }

  function pvEl(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function pvPlaceholder(iconId, msg, sub) {
    const w = pvEl('div', 'pv-placeholder');
    const ic = pvEl('div', 'pv-bigicon');
    ic.innerHTML = I.svg(iconId, 'fi');
    w.append(ic);
    if (msg) w.append(pvEl('div', 'pv-msg', msg));
    if (sub) w.append(pvEl('div', 'pv-sub', sub));
    return w;
  }
  // meta card: head (icon, name, kind) + property rows [label, value, cls]
  function pvMeta(iconId, name, kind, rows) {
    const m = el.pvMeta;
    m.textContent = '';
    const head = pvEl('div', 'pv-head');
    const ic = pvEl('span', 'pv-head-icon');
    ic.innerHTML = I.svg(iconId);
    const t = pvEl('div', 'pv-titles');
    const nm = pvEl('div', 'pv-name', StromText.safe(name));
    nm.title = name;
    t.append(nm, pvEl('div', 'pv-kind', kind || ''));
    head.append(ic, t);
    const dl = pvEl('dl', 'pv-props');
    for (const [label, value, cls] of rows) {
      if (value === undefined || value === null || value === '') continue;
      const row = pvEl('div', 'pv-prop' + (cls ? ' ' + cls : ''));
      row.append(pvEl('dt', '', label), pvEl('dd', '', value));
      dl.append(row);
    }
    m.append(head, dl);
    return dl;
  }
  function setPropValue(dl, label, value, cls) {
    let row = Array.from(dl.children).find((r) => r.firstChild.textContent === label);
    if (!row) {
      row = pvEl('div', 'pv-prop' + (cls ? ' ' + cls : ''));
      row.append(pvEl('dt', '', label), pvEl('dd', '', ''));
      const pathRow = dl.querySelector('.pv-path');
      dl.insertBefore(row, pathRow);
    }
    row.lastChild.textContent = value;
  }
  const bytesText = (n) => `${fmtSize(n)}${n >= 1000 ? ` (${fmtNum(n)} bytes)` : ''}`;

  function previewEntry(e) {
    const kind = previewKind(e);
    el.preview.dataset.kind = kind;
    const loc = dirname(e.path) || '/';
    const dl = pvMeta(I.forEntry(e), e.name, e.kind || (e.isDir ? 'Folder' : 'File'), [
      ['Size', e.isDir ? '' : bytesText(e.size || 0)],
      ['Contains', e.isDir ? '…' : ''],
      ['Modified', fmtDate(e.mtime)],
      ['Link', e.isSymlink ? 'Symbolic link' : ''],
      ['Location', loc, 'pv-path']
    ]);
    const stage = el.pvStage;
    const ac = new AbortController();
    pvAbort = ac;
    const fail = (msg) => { if (pvAbort !== ac) return; stopPreviewLoads(); stage.append(pvPlaceholder(I.forEntry(e), 'No preview available', msg)); };
    // iCloud file that is not downloaded: a calm placeholder with the Download action, no request for its content
    const cloudOnly = () => {
      if (pvAbort !== ac) return;
      stage.textContent = '';
      el.preview.dataset.kind = 'none';
      const ph = pvPlaceholder(I.forEntry(e), 'In the cloud — not downloaded');
      ph.classList.add('pv-cloud');
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'pv-download'; b.textContent = 'Download';
      b.addEventListener('click', () => { b.disabled = true; cloudAction('download', [Object.assign({}, e, { cloud: 'cloud' })]); });
      ph.append(b);
      stage.append(ph);
    };
    if (e.cloud === 'cloud' && !e.isDir && kind !== 'folder' && kind !== 'none') { cloudOnly(); return; }
    if (kind === 'image') {
      const box = pvEl('div', 'pv-image');
      const img = document.createElement('img');
      img.id = 'preview-img';
      img.alt = e.name;
      img.decoding = 'async';
      img.addEventListener('load', () => {
        box.classList.add('loaded');
        if (img.naturalWidth) setPropValue(dl, 'Dimensions', `${img.naturalWidth} × ${img.naturalHeight} px`);
      });
      img.addEventListener('error', () => { if (img.getAttribute('src')) fail('The image couldn’t be loaded.'); });
      img.src = rawUrl(e.path);
      box.append(img);
      stage.append(box);
    } else if (kind === 'pdf') {
      const f = document.createElement('iframe');
      f.id = 'preview-pdf';
      f.title = e.name;
      const pg = pvPassage && pvPassage.path === e.path && pvPassage.page ? 'page=' + (+pvPassage.page || 1) + '&' : '';
      f.src = rawUrl(e.path) + '#' + pg + 'view=FitH&toolbar=0';
      stage.append(f);
    } else if (kind === 'video' || kind === 'audio') {
      const m = document.createElement(kind);
      m.id = 'preview-media';
      m.controls = true;
      m.preload = 'metadata';
      m.addEventListener('loadedmetadata', () => {
        if (isFinite(m.duration) && m.duration > 0) {
          const d = Math.round(m.duration);
          setPropValue(dl, 'Duration', `${Math.floor(d / 3600) ? Math.floor(d / 3600) + ':' : ''}${pad(Math.floor(d / 60) % 60)}:${pad(d % 60)}`);
        }
        if (kind === 'video' && m.videoWidth) setPropValue(dl, 'Dimensions', `${m.videoWidth} × ${m.videoHeight} px`);
      });
      m.addEventListener('error', () => { if (m.getAttribute('src')) fail('This file can’t be played in the preview.'); });
      m.src = rawUrl(e.path);
      if (kind === 'audio') {
        const w = pvEl('div', 'pv-audio');
        const ic = pvEl('div', 'pv-bigicon');
        ic.innerHTML = I.svg('ft-audio');
        w.append(ic, m);
        stage.append(w);
      } else {
        const w = pvEl('div', 'pv-video');
        w.append(m);
        stage.append(w);
      }
    } else if (kind === 'text') {
      const loading = setTimeout(() => { if (pvAbort === ac) { stage.textContent = ''; stage.append(pvEl('div', 'pv-loading', 'Loading…')); } }, 250);
      apiGet('/api/text', { path: e.path, max: 65536 }, ac.signal).then((d) => {
        clearTimeout(loading);
        if (pvAbort !== ac) return;
        stage.textContent = '';
        if (d && d.cloudOnly) { cloudOnly(); return; }
        if (!d || d.binary) { el.preview.dataset.kind = 'none'; stage.append(pvPlaceholder(I.forEntry(e), 'No preview available', 'Binary file')); return; }
        const pre = pvEl('pre', 'pv-text');
        pre.id = 'preview-text';
        pre.tabIndex = 0;
        pre.textContent = d.text || '';
        if (!d.text) { stage.append(pvPlaceholder(I.forEntry(e), 'Empty file')); return; }
        const wrap = pvEl('div', 'pv-textwrap');
        wrap.append(pre);
        if (d.truncated) wrap.append(pvEl('div', 'pv-note', 'Only the beginning of the file is shown.'));
        stage.append(wrap);
        if (pvPassage && pvPassage.path === e.path) markPassageIn(pre, pvPassage);
        const lines = (d.text.match(/\n/g) || []).length + (d.text.endsWith('\n') ? 0 : 1);
        if (!d.truncated) setPropValue(dl, 'Lines', fmtNum(lines));
      }).catch((err) => {
        clearTimeout(loading);
        if (err && err.name === 'AbortError') return;
        if (err && err.status === 409) { cloudOnly(); return; }
        fail(err && err.message);
      });
    } else if (kind === 'folder') {
      const ic = pvPlaceholder(folderIcon(e.path));
      stage.append(ic);
      apiGet('/api/info', { path: e.path }, ac.signal).then((d) => {
        if (pvAbort !== ac || !d) return;
        const more = d.truncated ? 'more than ' : '';
        setPropValue(dl, 'Contains', more + itemsText(d.items || 0));
        setPropValue(dl, 'Size', more + fmtSize(d.size || 0));
      }).catch((err) => {
        if (err && err.name === 'AbortError') return;
        if (pvAbort === ac) setPropValue(dl, 'Contains', 'unknown');
      });
    } else {
      stage.append(pvPlaceholder(I.forEntry(e), 'No preview available'));
    }
  }
  // §20.5: the passage a chat citation points to — a card above the preview (all kinds) + a highlight inside text previews
  function passageTermsRe(terms) {
    const t = (terms || []).map((x) => String(x).trim()).filter((x) => x.length >= 2).slice(0, 12)
      .sort((a, b) => b.length - a.length).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return t.length ? new RegExp('(^|[^\\p{L}\\p{N}])(' + t.join('|') + ')', 'giu') : null;   // word starts only
  }
  function appendMarked(node, text, re) {
    if (!re) { node.append(text); return; }
    let last = 0, m;
    while ((m = re.exec(text))) {
      const at = m.index + m[1].length;
      if (at > last) node.append(text.slice(last, at));
      const k = document.createElement('mark'); k.textContent = m[2]; node.append(k);
      last = at + m[2].length;
      if (!m[0].length) re.lastIndex++;
    }
    if (last < text.length) node.append(text.slice(last));
  }
  function renderPassageCard(target) {
    let card = $('#preview-passage');
    if (!pvPassage || !target || target.path !== pvPassage.path) { if (card) card.remove(); return; }
    if (!card) {
      card = pvEl('section', 'pv-passage');
      card.id = 'preview-passage';
      card.setAttribute('aria-labelledby', 'preview-passage-title');
      el.preview.insertBefore(card, el.pvStage);
    }
    card.textContent = '';
    const head = pvEl('div', 'pv-passage-head');
    const title = pvEl('span', 'pv-passage-title', pvPassage.label ? `Cited passage · ${pvPassage.label}` : 'Cited passage');
    title.id = 'preview-passage-title';
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'pv-passage-close'; close.title = 'Hide passage'; close.setAttribute('aria-label', 'Hide cited passage');
    close.innerHTML = ui('i-close');
    close.addEventListener('click', () => { pvPassage = null; card.remove(); const m = $('#preview-mark'); if (m) m.replaceWith(...m.childNodes); });
    head.append(title, close);
    const body = pvEl('blockquote', 'pv-passage-text');
    body.tabIndex = 0;
    appendMarked(body, String(pvPassage.text || '').trim() || 'The passage text isn’t available.', passageTermsRe(pvPassage.terms));
    card.append(head, body);
  }
  // find the passage in the text preview (whitespace-insensitive, first ~80 chars) and wrap it in <mark id="preview-mark">
  function markPassageIn(pre, pas) {
    const full = pre.textContent || '';
    const want = String(pas.text || '').replace(/\s+/g, ' ').trim();
    if (!want) return;
    const map = []; let norm = ''; let sp = false;
    for (let i = 0; i < full.length; i++) {
      const ch = full[i];
      if (/\s/.test(ch)) { if (!sp && norm) { norm += ' '; map.push(i); } sp = true; continue; }
      sp = false; norm += ch; map.push(i);
    }
    let probe = want.slice(0, 80), at = norm.indexOf(probe);
    if (at < 0 && pas.offset >= 0 && pas.offset < full.length) { at = -2; }
    if (at < 0 && at !== -2) { probe = want.slice(0, 32); at = norm.indexOf(probe); }
    let start, end;
    if (at >= 0) {
      const endN = Math.min(norm.length - 1, at + want.length - 1);
      start = map[at]; end = (map[endN] === undefined ? full.length - 1 : map[endN]) + 1;
    } else if (at === -2) { start = pas.offset; end = Math.min(full.length, pas.offset + want.length); }
    else return;
    const mark = document.createElement('mark');
    mark.id = 'preview-mark';
    mark.className = 'pv-mark';
    mark.textContent = full.slice(start, end);
    pre.textContent = '';
    pre.append(full.slice(0, start), mark, full.slice(end));
    requestAnimationFrame(() => { try { mark.scrollIntoView({ block: 'center' }); } catch (_) { /* ignore */ } });
  }
  function previewMulti() {
    el.preview.dataset.kind = 'multi';
    const sel = selectedEntries();
    const files = sel.filter((x) => !x.isDir);
    const dirs = sel.length - files.length;
    const size = files.reduce((a, x) => a + (x.size || 0), 0);
    const w = pvEl('div', 'pv-placeholder');
    const stack = pvEl('div', 'pv-stack');
    for (const x of sel.slice(0, 3).reverse()) { const s = pvEl('span'); s.innerHTML = I.svg(I.forEntry(x)); stack.append(s); }
    w.append(stack, pvEl('div', 'pv-msg', selText(sel.length)));
    el.pvStage.append(w);
    const parts = [];
    if (dirs) parts.push(`${fmtNum(dirs)} ${plural(dirs, 'folder', 'folders')}`);
    if (files.length) parts.push(`${fmtNum(files.length)} ${plural(files.length, 'file', 'files')}`);
    pvMeta(sel.length ? I.forEntry(sel[0]) : 'ft-file', selText(sel.length), parts.join(', '), [
      ['Size', files.length ? bytesText(size) : ''],
      ['Location', S.search ? '' : S.cur, 'pv-path']
    ]);
  }
  function previewCurrent() {
    el.preview.dataset.kind = 'empty';
    el.pvStage.append(pvPlaceholder(S.search ? 'ft-search' : folderIcon(S.cur), 'Select a file to preview.'));
    if (S.search && S.search.virtual) pvMeta(S.search.virtual.icon || 'ft-search', S.search.virtual.name, S.search.virtual.kind === 'ask' ? 'Strom Mind answers' : 'Strom Mind virtual folder', [['Found', itemsText(S.view.length)]]);
    else if (S.search && S.search.smart) pvMeta('ft-smart', S.search.smartName || 'Smart Folder', 'Smart Folder', [['Found', itemsText(S.view.length)]]);
    else if (S.search) pvMeta('ft-search', S.search.tag ? `Tagged “${S.search.tag}”` : `Search results for “${S.search.q}”`, `in ${displayName(S.cur)}`, [['Found', itemsText(S.view.length)], ['Location', S.cur, 'pv-path']]);
    else pvMeta(folderIcon(S.cur), displayName(S.cur), 'Folder', [['Contains', itemsText(S.view.length)], ['Location', S.cur, 'pv-path']]);
  }

  function applyPreviewVisibility() {
    el.preview.hidden = !S.preview;
    el.pvSplitter.hidden = !S.preview;
    el.main.classList.toggle('with-preview', S.preview);
    cmd.preview.setAttribute('aria-pressed', S.preview ? 'true' : 'false');
  }
  function togglePreview(force) {
    S.preview = force === undefined ? !S.preview : !!force;
    store.set('preview', S.preview);
    applyPreviewVisibility();
    clearTimeout(pvTimer);
    pvKey = '';
    if (S.preview) updatePreview();
    else { stopPreviewLoads(); el.pvMeta.textContent = ''; }
    renderWindow();
  }

  (function initPreviewSplitter() {
    const w = store.get('previewWidth', 340);
    rootStyle.setProperty('--pv-w', clamp(w, 220, 900) + 'px');
    el.pvSplitter.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.pvSplitter.setPointerCapture(e.pointerId);
      el.pvSplitter.classList.add('dragging');
      document.body.classList.add('resizing');
      const right = el.preview.getBoundingClientRect().right;      // #main has display: contents in the Tahoe layout (glass.css)
      let cur = el.preview.getBoundingClientRect().width;
      const navW = el.nav.getBoundingClientRect().width;
      const move = (ev) => {
        cur = Math.round(clamp(right - ev.clientX, 220, Math.max(220, Math.min(900, window.innerWidth - navW - 300))));
        rootStyle.setProperty('--pv-w', cur + 'px');
      };
      const up = () => {
        el.pvSplitter.removeEventListener('pointermove', move);
        el.pvSplitter.removeEventListener('pointerup', up);
        el.pvSplitter.removeEventListener('pointercancel', up);
        el.pvSplitter.classList.remove('dragging');
        document.body.classList.remove('resizing');
        store.set('previewWidth', cur);
      };
      el.pvSplitter.addEventListener('pointermove', move);
      el.pvSplitter.addEventListener('pointerup', up);
      el.pvSplitter.addEventListener('pointercancel', up);
    });
    el.pvSplitter.addEventListener('dblclick', () => { rootStyle.setProperty('--pv-w', '340px'); store.set('previewWidth', 340); });
  })();
  // keep keyboard focus in the list when clicking empty parts of the pane
  el.preview.addEventListener('mousedown', (e) => {
    if (e.target.closest('video, audio, iframe, pre, .pv-path dd, .pv-name')) return;
    e.preventDefault();
  });

  window.addEventListener('resize', () => renderWindow());

  // ------------------------------------------------------------------ pane header, quick filter, pane chrome
  function renderPaneHead() {
    const h = el.paneHead;
    if (!h || !S.dual) return;
    const cur = S.cur;
    if (!cur) { h.textContent = ''; return; }
    const icon = S.search ? (S.search.virtual ? (S.search.virtual.icon || 'ft-search') : S.search.smart ? 'ft-smart' : 'ft-search') : folderIcon(cur);
    const title = S.search ? (S.search.virtual ? S.search.virtual.name : S.search.smart ? S.search.smartName || 'Smart Folder' : S.search.tag ? `Tag: ${S.search.tag}` : `Search: ${S.search.q}`) : displayName(cur);
    const tags = (readOnly() ? `<span class="ph-tag">${ui('i-lock')}Read-only</span>` : '') + (S.branch ? `<span class="ph-tag">${ui('i-branch')}Flat</span>` : '');
    h.innerHTML = `<span class="ph-icon">${I.svg(icon)}</span><span class="ph-title">${esc(title)}</span>` +
      `<span class="ph-path">${esc('\u200E' + prettyPath(cur) + '\u200E')}</span>${tags}<span class="ph-count">${esc(itemsText(S.view.length))}</span>`;
    h.title = cur;
  }

  function setFilter(q, open) {
    S.filter = q || '';
    if (open !== undefined) S.filterOpen = !!open || !!S.filter;
    if (el.qfBar) {
      el.qfBar.hidden = !(S.filterOpen || S.filter);
      if (el.qf.value !== S.filter) el.qf.value = S.filter;
      el.qfBar.classList.toggle('has-text', !!S.filter);
    }
    if (S.cur) {
      const keepFocus = S.focus;
      renderList({ scroll: S.filter ? 0 : el.list.scrollTop });
      if (keepFocus && S.index.has(keepFocus)) scrollRowIntoView(keepFocus);
      renderPaneHead();
    }
    if (el.qfCount) el.qfCount.textContent = S.filter ? `${fmtNum(S.view.length)} / ${fmtNum(S.entries.length)}` : '';
  }
  function openFilter() {
    if (!S.cur) return;
    S.filterOpen = true;
    el.qfBar.hidden = false;
    el.qf.focus();
    el.qf.select();
  }
  function bindFilter(pp) {
    const q = pp.el.qf;
    q.addEventListener('input', () => onPane(pp.i, () => setFilter(q.value)));
    q.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); onPane(pp.i, () => setFilter('', false)); el.list.focus({ preventScroll: true }); }
      else if (e.key === 'Enter' || e.key === 'ArrowDown') {
        e.preventDefault();
        el.list.focus({ preventScroll: true });
        if (!S.sel.size && S.view.length) moveFocusTo(0);
        if (e.key === 'Enter' && S.view.length === 1) run('open');
      }
    });
    q.addEventListener('blur', () => onPane(pp.i, () => { if (!S.filter) { S.filterOpen = false; if (el.qfBar) el.qfBar.hidden = true; } }));
    $('.qf-clear', pp.el.qfBar).addEventListener('click', () => { onPane(pp.i, () => setFilter('', false)); el.list.focus({ preventScroll: true }); });
    $('.qf-clear', pp.el.qfBar).addEventListener('mousedown', (e) => e.preventDefault());
  }

  // ------------------------------------------------------------------ confirm dialog (#confirm)
  let confirmState = null;
  const confirmOpen = () => !!confirmState;
  function strConfirm(o = {}) {
    if (confirmState) confirmState.resolve(false);
    return new Promise((resolve) => {
      const prevFocus = document.activeElement;
      confirmState = { resolve: (v) => { finish(v); }, prevFocus };
      function finish(v) {
        if (!confirmState) return;
        confirmState = null;
        el.confirm.classList.remove('show');
        el.confirm.hidden = true;
        if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true });
        resolve(v);
      }
      closeMenus();
      el.confirmTitle.textContent = o.title || 'Confirm';
      el.confirmText.textContent = '';
      if (o.text) { const t = document.createElement('p'); t.textContent = o.text; el.confirmText.append(t); }
      if (o.code) {   // preformatted detail, e.g. the config diff of "Add to Claude Desktop" (§19.7); +/- lines tinted
        const pre = document.createElement('pre');
        pre.className = 'confirm-code';
        pre.tabIndex = 0;
        pre.setAttribute('aria-label', o.codeLabel || 'Details');
        for (const line of String(o.code).split('\n')) {
          const s = document.createElement('span');
          s.className = line.startsWith('+ ') ? 'add' : line.startsWith('- ') ? 'del' : '';
          s.textContent = line + '\n';
          pre.append(s);
        }
        el.confirmText.append(pre);
      }
      if (o.path) {
        const pth = document.createElement('div');
        pth.className = 'confirm-path';
        pth.innerHTML = I.svg(folderIcon(o.path)) + '<span></span>';
        pth.lastChild.textContent = '\u200E' + prettyPath(o.path) + '\u200E';
        pth.title = o.path;
        el.confirmText.append(pth);
      }
      el.confirmIcon.innerHTML = ui(o.icon || (o.danger ? 'i-warn' : 'i-info'));
      el.confirm.classList.toggle('danger', !!o.danger);
      el.confirmOk.textContent = o.okLabel || 'OK';
      el.confirmCancel.textContent = o.cancelLabel || 'Cancel';
      el.confirm.hidden = false;
      void el.confirm.offsetWidth;
      el.confirm.classList.add('show');
      el.confirmOk.focus();
    });
  }
  function confirmKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); confirmState.resolve(false); }
    else if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      confirmState.resolve(document.activeElement !== el.confirmCancel);
    } else if (e.key === 'Tab' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      (document.activeElement === el.confirmOk ? el.confirmCancel : el.confirmOk).focus();
    } else if (!(e.metaKey || e.ctrlKey)) e.preventDefault();
  }
  el.confirmOk.addEventListener('click', () => confirmState && confirmState.resolve(true));
  el.confirmCancel.addEventListener('click', () => confirmState && confirmState.resolve(false));
  el.confirm.addEventListener('mousedown', (e) => { if (e.target === el.confirm) { e.preventDefault(); } });
  // capture so a Tools modal underneath never sees keys meant for the dialog
  window.addEventListener('keydown', (e) => { if (confirmState) { confirmKeydown(e); e.stopImmediatePropagation(); } }, true);

  // ------------------------------------------------------------------ recent folders
  let recent = (store.get('recent', []) || []).filter((p) => typeof p === 'string');
  let recentTimer = 0;
  function addRecent(p) {
    if (!p || isArchivePath(p)) return;
    recent = [p, ...recent.filter((x) => x !== p)].slice(0, 20);
    emit('recent');   // native.js: Dock menu
    clearTimeout(recentTimer);
    recentTimer = setTimeout(() => store.set('recent', recent), 500);
  }

  // ------------------------------------------------------------------ pane activation + divider
  for (const pp of P) {
    bindPane(pp);
    bindFilter(pp);
    // any pointer interaction inside a pane makes it active (before the list handlers run)
    pp.root.addEventListener('mousedown', () => { if (pp.i !== AP) activatePane(pp.i); }, true);
    pp.root.addEventListener('contextmenu', () => { if (pp.i !== AP) activatePane(pp.i); }, true);
    pp.el.paneHead.addEventListener('mousedown', (e) => { e.preventDefault(); activatePane(pp.i, { focus: true }); });
  }
  (function initDivider() {
    const apply = (r) => el.content.style.setProperty('--pane-ratio', String(clamp(r, 0.2, 0.8)));
    apply(store.get('paneRatio', 0.5));
    el.divider.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.divider.setPointerCapture(e.pointerId);
      el.divider.classList.add('dragging');
      document.body.classList.add('resizing');
      const r = el.content.getBoundingClientRect();
      let ratio = 0.5;
      const move = (ev) => { ratio = clamp((ev.clientX - r.left) / r.width, 0.2, 0.8); apply(ratio); };
      const up = () => {
        el.divider.removeEventListener('pointermove', move);
        el.divider.removeEventListener('pointerup', up);
        el.divider.removeEventListener('pointercancel', up);
        el.divider.classList.remove('dragging');
        document.body.classList.remove('resizing');
        store.set('paneRatio', ratio);
        collapseBreadcrumb();
        for (const p of P) onPane(p.i, () => renderWindow());
      };
      el.divider.addEventListener('pointermove', move);
      el.divider.addEventListener('pointerup', up);
      el.divider.addEventListener('pointercancel', up);
    });
    el.divider.addEventListener('dblclick', () => { apply(0.5); store.set('paneRatio', 0.5); });
  })();
  window.addEventListener('resize', () => { for (const p of P) if (p.i !== AP) onPane(p.i, () => renderWindow()); });

  // ------------------------------------------------------------------ live refresh (SSE)
  const paneRefreshTimers = new Map();
  function scheduleRefresh(i, ms = 120) {
    clearTimeout(paneRefreshTimers.get(i));
    paneRefreshTimers.set(i, setTimeout(() => { paneRefreshTimers.delete(i); refresh({ pane: i, silent: true }); }, ms));
  }
  let treeReloadDirs = new Set(), treeReloadTimer = 0;
  function onChanged(dir) {
    if (!dir) return;
    for (const p of P) {
      if (p.i !== AP && !S.dual) continue;
      const st = onPane(p.i, () => ({ cur: S.cur, deep: !!(S.search || S.branch) }));
      if (!st.cur) continue;
      if (st.cur === dir || (st.deep && isUnder(dir, st.cur)) || isUnder(st.cur, dir)) scheduleRefresh(p.i);
    }
    treeReloadDirs.add(dir);
    clearTimeout(treeReloadTimer);
    treeReloadTimer = setTimeout(() => { const d = [...treeReloadDirs]; treeReloadDirs = new Set(); reloadTreeNodes(d); }, 300);
    scheduleUndoRefresh();
  }
  // ---- external changes: tell the server which folders this page shows (§15.2). The set is
  // replaced on every POST and expires 90 s after the last one, so re-post every 30 s.
  const WATCH_ID = (() => {
    try { const a = new Uint32Array(4); crypto.getRandomValues(a); return 'p' + Array.from(a, (x) => x.toString(36)).join(''); }
    catch (e) { return 'p' + Math.random().toString(36).slice(2) + Date.now().toString(36); }
  })();
  function watchDirs() {
    const out = [];
    for (const p of P) {
      if (p.i !== AP && !S.dual) continue;
      const c = paneCur(p.i);
      if (c && !isArchivePath(c) && !out.includes(c)) out.push(c);
    }
    return out;
  }
  // deferred so it never runs inside a pane swap (onPane)
  function scheduleWatch(force) {
    if (!watchApi) return;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => postWatch(force), 120);
  }
  async function postWatch(force) {
    if (!watchApi || !TOKEN || quitting || restartShown) return;
    if (document.hidden) return;   // released while hidden; posted again when the window shows
    const dirs = watchDirs();
    const sig = dirs.join('\n');
    if (!force && sig === watchSig && Date.now() - watchAt < 25000) return;
    watchSig = sig; watchAt = Date.now();
    try { await apiPost('/api/watch', { id: WATCH_ID, dirs }); }
    catch (e) {
      if (e.status === 404 || e.status === 405 || e.status === 501) watchApi = false;   // older server: SSE + focus refresh only
      else watchSig = null;
    }
  }
  // While the window is hidden (other app in front with the window covered,
  // minimized, app hidden, browser tab in the background) the page releases
  // its folders, so the server stops watching them and every window-only
  // check pauses; when it shows again it watches again and reloads what it
  // shows, which also picks up what changed in the meantime.
  setInterval(() => { if (!document.hidden) postWatch(true); }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(watchTimer);
      if (!watchApi || !TOKEN || quitting || restartShown) return;
      watchReleased = true; watchSig = null;
      apiPost('/api/watch', { id: WATCH_ID, dirs: [] }).catch(() => {});
      return;
    }
    postWatch(true);
    if (!watchReleased) return;
    watchReleased = false;
    refreshShown();
  });

  // ---- volumes mounted / ejected (SSE "places"): rebuild the sidebar only if something changed
  let placesTimer = 0;
  function reloadPlaces(now) {
    clearTimeout(placesTimer);
    placesTimer = setTimeout(async () => {
      let data;
      try { data = await apiGet('/api/places'); } catch (e) { return; }
      if (JSON.stringify(data) === JSON.stringify(S.places)) return;
      S.places = data;
      S.home = data.home || S.home;
      buildNav();
      if (S.cur) syncTree(S.cur);
    }, now ? 0 : 250);
  }

  let es = null;
  function connectEvents() {
    if (!window.EventSource || !TOKEN) return;
    try { if (es) es.close(); } catch (e) { /* ignore */ }
    try { es = new EventSource('/api/events?t=' + encodeURIComponent(TOKEN)); } catch (e) { return; }
    es.onerror = () => {
      if (quitting || restartShown) return;
      // EventSource retries by itself, but after a restart the old token is rejected for good
      setTimeout(() => { if (es && es.readyState === 2 && !quitting) { checkRestart().then((r) => { if (!r) setTimeout(connectEvents, 3000); }); } else checkRestart(); }, 1500);
    };
    es.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || !m.type) return;
      if (m.type === 'changed') { onChanged(m.dir); if (m.dir) for (const k of [...tagCache.keys()]) if (dirname(k) === m.dir) tagCache.delete(k); }
      else if (m.type === 'job' && m.job) onJobEvent(m.job);
      else if (m.type === 'finder') loadFinder(true);
      else if (m.type === 'places') reloadPlaces();
      else if (m.type === 'rule') { scheduleUndoRefresh(0); if (m.count) toast(`Rule “${m.rule || 'Folder rule'}” processed ${m.count === 1 ? '1 item' : fmtNum(m.count) + ' items'} (⌘Z to undo)`, 'success'); }
      else if (m.type === 'settings') { reloadSettings(); loadWorkspaces(); loadSmart(); }
      else if (m.type === 'open' && m.path) remoteOpen(m.path);
      else if (m.type === 'mind') document.dispatchEvent(new CustomEvent('strom:mind', { detail: m }));   // §19.10
      else if (m.type === 'reveal' && m.path) { try { window.focus(); } catch (e) { /* ignore */ } reveal(m.path); }
    };
  }
  async function remoteOpen(path) {
    try { window.focus(); } catch (e) { /* ignore */ }
    if (inS !== AP) return;
    let info = null;
    try { info = await apiGet('/api/info', { path }); } catch (e) { info = null; }
    if (info && info.entry && !info.entry.isDir && !info.entry.archive && dirname(info.entry.path)) {
      newTab(dirname(info.entry.path), { activate: true });
      setTimeout(() => reveal(info.entry.path), 300);
      return;
    }
    newTab(info && info.entry && info.entry.archive ? info.entry.path + '!/' : path, { activate: true });
  }

  // ------------------------------------------------------------------ commands for the palette
  function commandList() {
    const sel = () => selectedEntries();
    const ro = () => readOnly();
    const c = (id, label, shortcut, icon, runFn, enabled) => ({
      id, label, shortcut: shortcut || '', icon, iconHtml: ui(icon), run: runFn, enabled: enabled || (() => true)
    });
    const R = (a, ctx) => () => run(a, ctx || {});
    return [
      c('open', 'Open', '↩', 'i-open', R('open'), () => sel().length > 0),
      c('new-folder', 'New folder', '⌘⇧N', 'i-new-folder', R('new-folder'), () => !ro()),
      ...TEMPLATES.map((t) => c('new-file-' + (t.ext || 'empty'), `New ${t.label.charAt(0).toLowerCase() + t.label.slice(1)}`, '', 'i-new-file', R('new-file', { ext: t.ext }), () => !ro())),
      c('cut', 'Cut', '⌘X', 'i-cut', R('cut'), () => sel().length > 0 && !ro()),
      c('copy', 'Copy', '⌘C', 'i-copy', R('copy'), () => sel().length > 0),
      c('paste', 'Paste', '⌘V', 'i-paste', R('paste'), () => canPaste() && !ro()),
      c('duplicate', 'Duplicate', '⌘D', 'i-duplicate', R('duplicate'), () => sel().length > 0 && !ro()),
      c('rename', 'Rename', 'F2', 'i-rename', R('rename'), () => sel().length === 1 && !ro()),
      c('trash', 'Move to Trash', '⌘⌫', 'i-trash', R('trash'), () => sel().length > 0 && !ro()),
      c('undo', 'Undo', '⌘Z', 'i-undo', R('undo'), () => S.undo.length > 0),
      c('undo-history', 'Undo History…', '⌥⌘Z', 'i-undo', R('undo-history')),
      c('quicklook', 'Quick Look', '⌘Y', 'i-quicklook', R('quicklook'), () => sel().length > 0),
      c('compress', 'Compress to ZIP', '', 'i-compress', () => run('compress', { entries: selectedEntries() }), () => sel().length > 0 && !ro()),
      c('extract-here', 'Extract here', '', 'i-extract', R('extract-here'), () => sel().length === 1 && !!sel()[0].archive && !ro()),
      c('extract-folder', 'Extract to folder', '', 'i-extract', R('extract-folder'), () => sel().length === 1 && !!sel()[0].archive && !ro()),
      c('copy-path', 'Copy path', '', 'i-link', R('copy-path-posix')),
      c('copy-path-quoted', 'Copy path for shell', '', 'i-terminal', R('copy-path-quoted')),
      c('copy-path-tilde', 'Copy path with ~', '', 'i-folder-line', R('copy-path-tilde')),
      c('copy-path-url', 'Copy file:// URL', '', 'i-open', R('copy-path-url')),
      c('copy-name', 'Copy name', '', 'i-file-line', R('copy-name')),
      c('refresh', 'Refresh', '⌘R', 'i-refresh', R('refresh')),
      c('view-details', 'View: Details', keyLabel('view-details'), 'i-view-details', () => setView('details')),
      c('view-list', 'View: List', keyLabel('view-list'), 'i-view-list', () => setView('list')),
      c('view-icons', 'View: Large icons', keyLabel('view-icons'), 'i-view-icons', () => setView('icons')),
      c('icons-bigger', 'Larger icons', '⌘+', 'i-view-icons', () => stepIconSize(1)),
      c('icons-smaller', 'Smaller icons', '⌘−', 'i-view-icons', () => stepIconSize(-1)),
      c('toggle-hidden', 'Show hidden items', '⌘⇧.', 'i-eye', R('toggle-hidden')),
      c('toggle-preview', 'Preview pane', '⌘⌥P', 'i-preview', R('toggle-preview')),
      c('toggle-dual', 'Dual pane', keyLabel('toggle-dual'), 'i-dual', R('toggle-dual')),
      c('copy-other', 'Copy to other pane', 'F5', 'i-copy', R('copy-other'), () => S.dual && sel().length > 0),
      c('move-other', 'Move to other pane', 'F6', 'i-swap', R('move-other'), () => S.dual && sel().length > 0 && !ro()),
      c('swap-panes', 'Swap panes', '', 'i-swap', R('swap-panes'), () => S.dual),
      c('toggle-branch', 'Flat view (all files in subfolders)', '⌘B', 'i-branch', R('toggle-branch')),
      c('quick-filter', 'Quick filter', '⌘S', 'i-filter', R('quick-filter')),
      c('sizes', 'Calculate folder sizes', '', 'i-sizes', R('sizes')),
      c('new-tab', 'New tab', '⌘T', 'i-tab', () => newTab(S.cur, { activate: true })),
      c('close-tab', 'Close tab', '⌘W', 'i-close', () => closeTab(S.active), () => S.tabs.length > 1),
      c('go-up', 'Up one level', '⌘↑', 'i-up', () => goUp(), () => !!S.parent),
      c('go-back', 'Back', '⌘[', 'i-back', () => goBack(), () => S.hIndex > 0 || !!S.search),
      c('go-forward', 'Forward', '⌘]', 'i-forward', () => goForward(), () => S.hIndex < S.history.length - 1),
      c('edit-address', 'Edit address', '⌘L', 'i-link', () => editAddress()),
      c('search', 'Search in folder', '⌘F', 'i-search', () => { el.search.focus(); el.search.select(); }),
      c('terminal', 'Open in Terminal', '', 'i-terminal', R('terminal')),
      c('reveal', 'Show in Finder', '', 'i-finder', R('reveal')),
      c('eject', 'Eject', '⌘E', 'i-eject', R('eject'), () => !!ejectTarget()),
      c('connect', 'Connect to Server…', '⌘K', 'i-server', R('connect')),
      ...(bridge() ? [c('share', 'Share…', '', 'i-share', R('share'), () => sel().length > 0 && !sel().some((e) => isArchivePath(e.path)))] : []),
      c('tool-rename', 'Multi-rename', keyLabel('tool-rename'), 'i-rename', R('tool-rename'), () => !ro()),
      c('tool-compare', 'Compare folders', '', 'i-compare', R('tool-compare')),
      c('tool-duplicates', 'Find duplicates', '', 'i-duplicates', R('tool-duplicates')),
      c('tool-checksum', 'Checksums', '', 'i-hash', R('tool-checksum'), () => sel().some((e) => !e.isDir)),
      c('tool-actions', 'Actions', '', 'i-bolt', R('tool-actions')),
      c('tool-rules', 'Folder rules…', '', 'i-bolt', R('tool-rules')),
      c('tool-smart', 'New Smart Folder…', '', 'i-smart', R('tool-smart')),
      c('tool-sync', 'Synchronize folders…', '', 'i-sync', R('tool-sync')),
      c('tool-usage', 'Disk usage', '', 'i-usage', R('tool-usage'), () => !!S.cur),
      c('workspace-save', 'Save tabs as workspace…', '⌥⌘S', 'i-workspace', R('workspace-save')),
      // strom://workspace?name=… (native): stromNative.run('open-workspace', name)
      c('open-workspace', 'Open workspace…', '', 'i-workspace', (arg) => (arg ? openWorkspaceNamed(arg) : openTool('palette', { query: 'Workspace: ' })), () => WORKSPACES.length > 0),
      ...WORKSPACES.map((w) => c('workspace-open:' + w.id, `Workspace: ${w.name}`, '', 'i-workspace', () => openWorkspace(w))),
      ...SMART.map((x) => c('smart-open:' + x.id, `Smart Folder: ${x.name}`, '', 'i-smart', () => runSmart({ id: x.id }))),
      // §19 Strom Mind (native menus: stromNative.run(id))
      c('mind-related', 'Related Items', '⌥⌘R', 'i-mind', R('mind-related')),
      c('mind-inbox', 'Proposals Inbox', '', 'i-inbox', R('mind-inbox')),
      c('mind-ask', 'Ask…', '⌘⇧Space', 'i-sparkle', R('mind-ask')),
      c('mind-chat', 'Chat with Your Files', '⌥⌘J', 'i-chat', R('mind-chat')),
      c('mind-chat-open', 'Open Chat', '', 'i-chat', R('mind-chat-open')),   // Dock menu: always opens (never toggles closed)
      c('mind-pack', 'Make Context Pack…', '', 'i-pack', R('mind-pack')),
      c('mind-garden', 'Run Gardener Now', '', 'i-mind', R('mind-garden')),
      c('mind-why', 'Why Is This Here?', '', 'i-info', R('mind-why'), () => sel().length > 0),
      c('mind-reindex', 'Reindex Meaning', '', 'i-refresh', R('mind-reindex')),
      c('mind-settings', 'Intelligence Settings…', '', 'i-gear', R('mind-settings')),
      c('palette', 'Command palette', '⌘⇧P', 'i-command', R('tool-palette')),
      c('settings', 'Settings…', '⌘,', 'i-gear', R('settings')),
      c('help', 'Keyboard shortcuts', 'F1', 'i-keyboard', R('help'))
    ];
  }

  // ------------------------------------------------------------------ init
  async function reveal(path) {
    if (!path) return false;
    if (!S.index.has(path)) {
      const parent = dirname(path);
      if (!parent) return false;
      if (S.search || parent !== S.cur) { if (!(await navigate(parent, { select: [path] }))) return false; }
      else await refresh({ silent: true, select: [path] });
      if (!S.index.has(path)) return false;
    }
    setSelection([path], path, path);
    scrollRowIntoView(path);
    if (document.activeElement !== el.list && !isTyping(document.activeElement)) el.list.focus({ preventScroll: true });
    return true;
  }

  async function selectPaths(paths, pi = inS) {
    paths = (paths || []).filter(Boolean);
    if (!paths.length) { onPane(pi, () => setSelection([], null, null)); return true; }
    const missing = onPane(pi, () => paths.filter((p) => !S.index.has(p)));
    if (missing.length) {
      const parent = dirname(paths[0]);
      const st = onPane(pi, () => ({ cur: S.cur, search: !!S.search, filter: S.filter }));
      if (st.filter) onPane(pi, () => setFilter('', false));
      if (parent && (st.search || parent !== st.cur) && missing.length === paths.length) await navigate(parent, { pane: pi, select: paths });
      else await refresh({ pane: pi, silent: false, select: paths });
    }
    return onPane(pi, () => {
      const ok = paths.filter((p) => S.index.has(p));
      if (!ok.length) return false;
      setSelection(ok, ok[0], ok[0]);
      scrollRowIntoView(ok[0]);
      return true;
    });
  }

  window.strom = {
    // v0.1 / v0.2
    navigate: (p, o) => navigate(p, o && o.pane !== undefined ? { pane: o.pane } : {}),
    current: () => S.cur,
    refresh: (which) => (which === undefined || which === 'all' ? fullRefresh() : refresh({ pane: +which })),
    selection: () => selectedEntries(),
    reveal: (p) => reveal(p),
    tabs: () => S.tabs.map((t, i) => (i === S.active ? S.cur : t.cur)),
    activeTab: () => S.active,
    newTab: (p, activate = true) => newTab(p || S.cur, { activate }),
    switchTab: (i) => switchTab(i),
    closeTab: (i) => closeTab(i === undefined ? S.active : i),
    togglePreview: (on) => togglePreview(on),
    perf: () => ({ lastRenderMs: Math.round(lastRenderMs * 10) / 10, rows: S.view.length, domRows: S.rows.size }),
    // v0.3 hook interface (DESIGN 9.7)
    api: (method, path, body) => api(String(method || 'GET').toUpperCase(), path, body),
    token: () => TOKEN,
    entries: () => S.view.slice(),
    otherPane: () => (S.dual ? paneCur(1 - AP) : null),
    select: (paths) => selectPaths(paths),
    toast: (msg, kind) => toast(msg, kind || 'info'),
    confirm: (o) => strConfirm(o || {}),
    commands: () => commandList(),
    recentFolders: () => recent.slice(),
    pins: () => currentPins(),
    formatSize: (n) => fmtSize(n),
    formatDate: (ms) => fmtDate(ms),
    icon: (entry) => I.svg(entry && entry.archive ? 'ft-archive' : I.forEntry(entry || {})),
    isArchivePath: (p) => isArchivePath(p),
    modalOpen: () => modalOpen(),
    // dual pane
    dual: (on) => { if (on !== undefined) toggleDual(!!on); return S.dual; },
    activePane: () => AP,
    setActivePane: (i) => activatePane(i, { focus: true }),
    pane: (i) => ({
      current: () => paneCur(i),
      select: (paths) => selectPaths(paths, i),
      entries: () => onPane(i, () => S.view.slice())
    }),
    undo: () => undo(),
    undoItems: () => S.undo.slice(),                            // §17.3 newest first
    undoTo: (id) => undoTo(id),
    // v0.8 workspaces (§17.4) and smart folders (§17.5)
    workspaces: () => WORKSPACES.map((w) => JSON.parse(JSON.stringify(w))),
    saveWorkspaces: (list) => saveWorkspaces(list),            // → Promise<normalized list>
    tabSet: () => tabSet(),
    openWorkspace: (nameOrId, mode) => { const w = wsById(nameOrId); if (w) { openWorkspace(w, mode); return true; } return openWorkspaceNamed(nameOrId); },
    hiddenSections: () => hiddenSections().map((id) => ({ id, label: SECTION_LABELS[id] || id })),   // sidebar sections the user hid
    showSection: (id) => setSectionHidden(String(id), false),
    smartFolders: () => SMART.map((x) => Object.assign({}, x)),
    saveSmartFolders: (list) => saveSmart(list),               // → Promise<normalized list>
    openSmart: (id) => runSmart({ id }),
    reloadUserSections: () => Promise.all([loadWorkspaces(), loadSmart()]),
    // v0.4 hooks for the Tools module (Settings window, Help, About)
    settings: () => Object.assign({}, SETTINGS),                // effective settings (sync)
    setSettings: (patch) => setSettings(patch),                // → Promise<settings>; applies live
    resetSettings: () => resetSettings(),                      // → Promise<settings>
    settingDefault: (k) => SET_DEFAULTS[k],
    view: (v) => (v === undefined ? S.viewMode : setView(v)),
    system: () => loadSystem(),                                // → Promise<GET /api/system> (cached)
    finder: () => loadFinder(),                                // → Promise<GET /api/finder> (cached ≤5 s)
    jobs: () => [...JOBS.values()].map((e) => e.job).filter(Boolean),
    quicklook: () => quickLook(),
    info: (p) => openInfo(p ? (entryOf(p) || { path: p, name: basename(p) }) : null),
    quit: () => quitApp(),
    formatDateRelative: (ms) => fmtDateRel(ms),
    home: () => S.home,
    pin: (p) => addPins([p]),
    openURL: (url) => openSystemURL(url),
    dismissToast: () => { clearTimeout(toastTimer); el.toast.classList.remove('show'); },
    unpin: (p) => removePin(p),                                 // live sidebar update (Strom pin and/or Finder favorite)
    removePin: (p) => removePin(p),
    locale: () => LOCALE,
    // v0.6 (§15)
    transfer: (paths, dest, o) => transfer(o && o.move ? 'move' : 'copy', (paths || []).slice(), dest, {}),
    nativeDrag,                                                 // used by native.js (Swift drag & drop)
    connect: () => openTool('connect'),
    eject: (p) => ejectVolume(p ? ejectableVolume(p) : ejectTarget()),
    reloadPlaces: () => reloadPlaces(true),
    searchScope: (v) => (v === undefined ? searchScope : setSearchScope(v)),
    // v0.7 (§16.1 strom:// URLs, Finder Service, Dock menu)
    openExternal: (p) => remoteOpen(p),
    searchIn: (dir, q, contents) => searchIn(dir, q, contents),
    // v1.0 Strom Mind (§19.5): virtual folders, sidebar section, Ask
    showVirtual: (spec, o) => showVirtual(spec, o || {}),
    setVirtualFilter: (fn) => setVirtualFilter(fn),
    virtual: () => (S.search && S.search.virtual ? S.search.virtual : null),
    virtualEntries: () => (S.search && S.search.virtual ? S.entries.slice() : []),
    renderMindSection: () => renderUserSections(),
    focusSearch: (mode) => { if (mode) setSearchScope(mode); el.search.focus(); el.search.select(); },
    exitSearch: () => exitSearch(),
    navigateSelect: (dir, paths) => navigate(dir, { select: paths || [] }),
    menu: (items, x, y, onPick) => showMenu(el.ctx, items, x, y, { onPick }),
    openTool: (name, o) => openTool(name, o),
    announce: (msg) => announce(msg),
    // 1.1 Chat (§20.5)
    openPassage: (path, passage, o) => openPassage(path, passage, o || {}),
    askMode: (m) => (m === undefined ? askMode : setAskMode(m)),
    renderAskMode: () => renderAskMode(),
    newTabAt: (p) => newTab(p, { activate: true })
  };
  // §20.5 citation → the file in a tab (the current one when it already shows the folder), selected, preview open at the passage
  async function openPassage(path, passage, o) {
    if (!path) return false;
    const dir = dirname(path) || '/';
    pvPassage = passage ? Object.assign({}, passage, { path }) : null;
    if (S.search || S.cur !== dir) {
      if (o.sameTab) { if (!(await navigate(dir, { select: [path] }))) return false; }
      else {
        newTab(dir, { activate: true });
        const tabId = activeTab() && activeTab().id;
        for (let i = 0; i < 80 && !(activeTab() && activeTab().id === tabId && activeTab().loaded); i++) await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!S.index.has(path)) await refresh({ silent: true, select: [path] });
    if (!S.index.has(path)) { toast(`“${basename(path)}” isn’t there any more`, 'error'); return false; }
    setSelection([path], path, path);
    scrollRowIntoView(path);
    pvKey = '';
    if (!S.preview) togglePreview(true); else updatePreview();
    if (o.focus !== false && !isTyping(document.activeElement)) el.list.focus({ preventScroll: true });
    announce(`${basename(path)}${passage && passage.label ? ', ' + passage.label : ''}`);
    return true;
  }
  async function searchIn(dir, q, contents) {
    if (!dir) return;
    newTab(dir, { activate: true });
    const tabId = activeTab() && activeTab().id;
    for (let i = 0; i < 60 && !(activeTab() && activeTab().id === tabId && activeTab().loaded); i++) await new Promise((r) => setTimeout(r, 50));
    if (!(activeTab() && activeTab().id === tabId)) return;
    setSearchScope(contents ? 'contents' : 'names');
    q = String(q || '').trim();
    if (!q) { el.search.focus(); return; }
    el.search.value = q; el.searchClear.hidden = false;
    runSearch(q);
  }

  window.strom.whenReady = (async function init() {
    // settings + Finder prefs first: they decide view, hidden files, sidebar and sorting
    await Promise.all([loadSettings(), loadFinder()].map((p) => Promise.race([p, new Promise((r) => setTimeout(r, 1500))])));
    S.viewMode = VIEWS.includes(store.get('view', null)) ? store.get('view', null) : settingVal('view');
    document.body.dataset.view = S.viewMode;
    document.body.classList.toggle('single-click', !!settingVal('singleClick'));
    updateViewMenu();
    applyIconSize();
    loadSystem();
    if (gridRO) for (const p of P) gridRO.observe(p.el.list);
    applyColumnWidths();
    renderHeader();
    applyPreviewVisibility();
    await loadPlaces();
    loadWorkspaces();
    await Promise.race([loadSmart(), new Promise((r) => setTimeout(r, 1500))]);   // a restored smart-folder tab needs the list
    restoreTabs();
    AP = inS = 0;
    applyDualLayout();
    renderTabs();
    updateCommands();
    connectEvents();
    refreshUndo();
    await openFresh(activeTab(), 0, { visit: false });   // tabs restored at launch aren't visits
    if (S.dual) {
      const t = onPane(1, () => activeTab());
      openFresh(t, 1, { visit: false }).then(() => {
        const ap = clamp(+store.get('activePane', 0) || 0, 0, 1);
        if (ap !== AP) activatePane(ap, { focus: true });
      });
    }
    el.list.focus({ preventScroll: true });
    setTimeout(checkPasteboard, 0);   // native: enable Paste for files already copied in Finder
  })();
})();
