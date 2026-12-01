/*
 * pilot.js: Pilot (experimental, off by default). Steer the tree with your hands in front of the camera.
 * The Mac shell only sends what it sees: the 21 points of each hand (Apple's on-device hand pose). Everything else is decided here, so it can be tested without a camera.
 * Nothing is recorded or stored and nothing leaves the Mac.
 *
 * Hands (points: x to the right, y down, 0..1, already mirrored; order: wrist, thumb 1-4, index 5-8, middle 9-12,
 * ring 13-16, little 17-20):
 *   point           a light follows your index finger
 *   pinch, let go   click what the light is on
 *   pinch and move  the list follows your hand
 *   pinch and pull toward you   open
 *   two hands pinched, apart or together   closer / further (for the tree)
 *   open palm pushed forward    back
 *   fist            freeze: nothing moves until you open the hand
 * There is no voice: Strom never uses the microphone.
 * The Pilot only runs while the tree is open (treeview.js): starting it opens the tree, closing the tree stops it.
 * Nothing that changes files happens from a gesture: such a button waits for a real click.
 */
(function (root) {
  'use strict';
  function d(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  // What one hand is doing right now.
  function pose(p) {
    var size = d(p[0], p[9]) || 1e-6, w = p[0];
    function out(tip, pip) { return d(w, p[tip]) > d(w, p[pip]) * 1.12; }
    var e = [out(8, 6), out(12, 10), out(16, 14), out(20, 18)], n = e[0] + e[1] + e[2] + e[3];
    var pinch = d(p[4], p[8]) / size;
    return { size: size, pinch: pinch, open: n >= 3 && pinch > 0.55, fist: n === 0 && pinch > 0.3, point: e[0] && n <= 2,
      tip: p[8], at: p[9], mid: [(p[4][0] + p[8][0]) / 2, (p[4][1] + p[8][1]) / 2] };
  }

  // Turns a stream of hands into events. feed(hands, tMs) -> [{ type, ... }].
  function recognizer() {
    var S = { cur: null, closed: false, t0: 0, p0: null, last: null, size0: 0, dragged: false, pulled: false, two: 0,
      fistAt: 0, frozen: false, sizes: [], pushAt: -1e9, seen: false };
    return { state: S, feed: function (hands, t) {
      var ev = [];
      if (!hands || !hands.length) {
        if (S.seen) { S.seen = false; if (S.closed) { S.closed = false; ev.push({ type: 'drop' }); } S.frozen = false; S.fistAt = 0; S.two = 0; S.sizes.length = 0; ev.push({ type: 'gone' }); }
        return ev;
      }
      S.seen = true;
      var ps = hands.map(pose).sort(function (a, b) { return b.size - a.size; }), h = ps[0];
      // fist: freeze
      if (h.fist) { if (!S.fistAt) S.fistAt = t || 0.001; if (!S.frozen && t - S.fistAt >= 300) { S.frozen = true; if (S.closed) { S.closed = false; ev.push({ type: 'drop' }); } ev.push({ type: 'freeze', on: true }); } }
      else { S.fistAt = 0; if (S.frozen) { S.frozen = false; ev.push({ type: 'freeze', on: false }); } }
      if (S.frozen) return ev;
      // the light: smoothed, with a little reach so the corners need no stretching
      var tx = clamp((h.tip[0] - 0.5) * 1.5 + 0.5, 0, 1), ty = clamp((h.tip[1] - 0.5) * 1.5 + 0.5, 0, 1);
      S.cur = S.cur ? [S.cur[0] + (tx - S.cur[0]) * 0.4, S.cur[1] + (ty - S.cur[1]) * 0.4] : [tx, ty];
      if (!S.closed) ev.push({ type: 'point', x: S.cur[0], y: S.cur[1] });
      // two hands pinched: closer or further
      if (ps.length > 1 && ps[0].pinch < 0.4 && ps[1].pinch < 0.4) {
        var gap = d(ps[0].mid, ps[1].mid);
        if (S.two > 0 && gap > 0.02) { var f = gap / S.two; if (Math.abs(f - 1) > 0.004) ev.push({ type: 'zoom', f: f }); }
        S.two = gap; S.dragged = true; S.last = h.at;
        if (!S.closed) { S.closed = true; S.t0 = t; S.p0 = h.at; S.size0 = h.size; S.pulled = false; }
        return ev;
      }
      S.two = 0;
      // pinch: close below 0.28, open above 0.42, so a trembling hand does not flicker
      if (!S.closed && h.pinch < 0.28) { S.closed = true; S.t0 = t; S.p0 = h.at; S.last = h.at; S.size0 = h.size; S.dragged = false; S.pulled = false; ev.push({ type: 'grab', x: S.cur[0], y: S.cur[1] }); }
      else if (S.closed && h.pinch > 0.42) {
        S.closed = false;
        ev.push(!S.dragged && !S.pulled && t - S.t0 < 500 ? { type: 'tap', x: S.cur[0], y: S.cur[1] } : { type: 'drop' });
      } else if (S.closed) {
        if (!S.dragged && d(h.at, S.p0) > 0.03) S.dragged = true;      // the hand itself moved, not only the fingers
        if (S.dragged) { var dx = h.at[0] - S.last[0], dy = h.at[1] - S.last[1]; if (dx || dy) ev.push({ type: 'move', dx: dx, dy: dy }); }
        else if (!S.pulled && h.size > S.size0 * 1.3) { S.pulled = true; ev.push({ type: 'pull', x: S.cur[0], y: S.cur[1] }); }
        S.last = h.at;
      }
      // open palm pushed forward: the hand grows quickly
      if (h.open && !S.closed) {
        S.sizes.push([t, h.size]); while (S.sizes.length && t - S.sizes[0][0] > 450) S.sizes.shift();
        if (t - S.pushAt > 1000 && h.size > S.sizes[0][1] * 1.35) { S.pushAt = t; S.sizes.length = 0; ev.push({ type: 'push' }); }
      } else S.sizes.length = 0;
      return ev;
    } };
  }

  var api = { pose: pose, recognizer: recognizer };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  if (!root.document) return;

  // ---- in the app ------------------------------------------------------------------------------------------------
  var on = false, rec = recognizer(), cv = null, chip = null, cur = null, lastHands = [], frozen = false;
  var RISKY = /trash|delete|remove|rename|move|empty|replace|compress|extract|duplicate|new[- ]?(folder|file)|paste|cut|accept|apply|collect/i;
  // What the Pilot saw and did, kept in memory only (numbers and event names, never pictures or sound), so that
  // Help > Export Diagnostics can show why a gesture or a word did not work.
  var trace = [], sec = { t: 0, frames: 0, hands: 0, pmin: 9, pmax: 0, size: 0, ev: {} }, live1 = '';
  function log(line) { trace.push(new Date().toISOString().slice(11, 19) + ' pilot ' + line); if (trace.length > 600) trace.shift(); }
  function tally(list, events, t) {
    if (!sec.t) sec.t = t;
    sec.frames++; sec.hands = Math.max(sec.hands, list.length);
    if (list.length) { var p = pose(list[0]); sec.pmin = Math.min(sec.pmin, p.pinch); sec.pmax = Math.max(sec.pmax, p.pinch); sec.size = p.size; live1 = (list.length === 1 ? '1 hand' : list.length + ' hands') + ', pinch ' + p.pinch.toFixed(2); } else live1 = 'no hand in view';
    events.forEach(function (e) { sec.ev[e.type] = (sec.ev[e.type] || 0) + 1; if (e.type !== 'point' && e.type !== 'move' && e.type !== 'zoom') log(e.type + (e.on != null ? ' ' + e.on : '') + (treeLive() ? ' (tree)' : '')); });
    if (t - sec.t >= 1000) {
      var evs = Object.keys(sec.ev).map(function (k) { return k + ' ' + sec.ev[k]; }).join(', ');
      log(sec.frames + ' frames/s, hands ' + sec.hands + (sec.hands ? ', pinch ' + sec.pmin.toFixed(2) + ' to ' + sec.pmax.toFixed(2) + ', size ' + sec.size.toFixed(2) : '') + (cur ? ', light at ' + Math.round(cur[0]) + ',' + Math.round(cur[1]) : '') + (evs ? ' | ' + evs : ''));
      if (chip) chip.textContent = 'Pilot: ' + live1 + ', ' + sec.frames + ' pictures a second';
      sec = { t: t, frames: 0, hands: 0, pmin: 9, pmax: 0, size: 0, ev: {} };
    }
  }
  function post(msg) { try { root.webkit.messageHandlers.strom.postMessage(msg); return true; } catch (e) { return false; } }
  function say(text, kind) { if (chip) chip.textContent = text; if (kind && root.strom && root.strom.toast) root.strom.toast(text, kind); }
  function run(id) { return root.stromNative && root.stromNative.run ? root.stromNative.run(id) : null; }
  function under() { if (!cur) return null; cv.style.display = 'none'; var el = document.elementFromPoint(cur[0], cur[1]); cv.style.display = ''; return el; }
  function fire(el, type) { el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: root, clientX: cur[0], clientY: cur[1], detail: type === 'dblclick' ? 2 : 1 })); }
  function risky(el) {
    var b = el && el.closest && el.closest('button, [role=button], [role=menuitem], [data-action], a');
    return !!b && RISKY.test((b.id || '') + ' ' + (b.dataset && b.dataset.action || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.title || '') + ' ' + (b.textContent || '').slice(0, 60));
  }
  function click(el) {
    if (!el) return;
    if (risky(el)) { say('This changes files. Click it yourself.'); return; }
    fire(el, 'mousedown'); fire(el, 'mouseup'); fire(el, 'click');
  }
  function scroller(el) {
    for (; el && el !== document.body; el = el.parentElement) {
      var st = getComputedStyle(el);
      if ((/auto|scroll/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 1) || (/auto|scroll/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 1)) return el;
    }
    return document.scrollingElement;
  }
  function act(e) {
    document.dispatchEvent(new CustomEvent('strom-pilot', { detail: e }));      // the tree listens to the same events
    if (e.type === 'freeze') { frozen = e.on; say(e.on ? 'Frozen. Open your hand to go on.' : 'Pilot'); return; }
    if (e.x != null) cur = [e.x * innerWidth, e.y * innerHeight];
    var live = treeLive();
    if (live && (!cur || cur[1] >= live.top)) {      // over the tree: the tree takes it; over the bar on top: the buttons there
      var fe = {}; for (var k in e) fe[k] = e[k];
      if (cur) { fe.x = cur[0] - live.left; fe.y = cur[1] - live.top; }
      if (e.type === 'gone') cur = null;
      live.api.pilot(fe); return;
    }
    if (e.type === 'gone') { cur = null; return; }
    if (e.type === 'tap') click(under());
    else if (e.type === 'pull') { var el = under(); if (el && !risky(el)) { fire(el, 'mousedown'); fire(el, 'mouseup'); fire(el, 'click'); fire(el, 'dblclick'); } }
    else if (e.type === 'move') { var sc = scroller(under()); if (sc) sc.scrollBy(-e.dx * innerWidth * 1.6, -e.dy * innerHeight * 1.6); }
    else if (e.type === 'push') run('go-back');
  }
  // the tree, when it is open and has grown: its steering and where its frame begins
  function treeLive() {
    var f = root.stromTree && root.stromTree.frame && root.stromTree.frame(); if (!f) return null;
    try { var api = f.contentWindow.StromLive; if (!api || !api.pilot) return null; var r = f.getBoundingClientRect(); return { api: api, left: r.left, top: r.top }; } catch (err) { return null; }
  }
  // ghost hands: what the Mac thinks your hands are doing, drawn as outlines of light
  var BONES = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [5, 9, 10, 11, 12], [9, 13, 14, 15, 16], [13, 17, 18, 19, 20], [0, 17]];
  function draw() {
    if (!cv) return;
    var g = cv.getContext('2d'), W = cv.width = innerWidth, H = cv.height = innerHeight;
    g.clearRect(0, 0, W, H);
    lastHands.forEach(function (p) {
      g.strokeStyle = frozen ? 'rgba(255,179,44,0.8)' : 'rgba(108,242,224,0.75)'; g.lineWidth = 2; g.shadowColor = g.strokeStyle; g.shadowBlur = 8;
      BONES.forEach(function (b) { g.beginPath(); b.forEach(function (i, k) { var x = W - 190 + p[i][0] * 170, y = H - 190 + p[i][1] * 130; if (k) g.lineTo(x, y); else g.moveTo(x, y); }); g.stroke(); });
    });
    if (cur && !frozen) { g.shadowBlur = 12; g.strokeStyle = rec.state.closed ? 'rgba(255,179,44,1)' : 'rgba(108,242,224,1)'; g.lineWidth = 2; g.beginPath(); g.arc(cur[0], cur[1], rec.state.closed ? 8 : 13, 0, 6.2832); g.stroke(); }
  }
  function hands(list, t) {
    if (!on) return;
    lastHands = list || [];
    var now = t || Date.now(), events = rec.feed(lastHands, now);
    tally(lastHands, events, now);
    events.forEach(act);
    draw();
  }
  // macOS said no: say where the switch is and take the user there
  var bars = {};
  function ask(what, text) {
    if (bars[what] || !document.body) return;
    var b = bars[what] = document.createElement('div'); b.setAttribute('role', 'alert'); b.dataset.pilotAsk = what;
    b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:' + (56 + Object.keys(bars).length * 46) + 'px;z-index:99999;display:flex;gap:12px;align-items:center;padding:8px 12px;font:500 13px system-ui;color:#e9f3f2;background:rgba(2,10,13,.94);box-shadow:inset 0 0 0 1px #ffb32c';
    var t = document.createElement('span'); t.textContent = text; b.appendChild(t);
    var go = document.createElement('button'); go.type = 'button'; go.textContent = 'Open System Settings'; go.style.cssText = 'font:inherit;padding:4px 10px;color:#020a0d;background:#ffb32c;border:0;cursor:pointer';
    go.addEventListener('click', function () { post({ cmd: 'open-privacy', what: what }); }); b.appendChild(go);
    var x = document.createElement('button'); x.type = 'button'; x.textContent = 'Close'; x.style.cssText = 'font:inherit;padding:4px 8px;color:#e9f3f2;background:none;border:0;cursor:pointer';
    x.addEventListener('click', function () { b.remove(); delete bars[what]; }); b.appendChild(x);
    document.body.appendChild(b);
  }
  function status(s) {
    if (!s) return;
    try { log('status ' + JSON.stringify(s)); } catch (err) { /* ignore */ }
    if (s.camera === 'denied') ask('camera', 'Pilot cannot see. Turn on Strom under Privacy & Security, Camera.');
    if (s.stopped) toggle(false, true);
  }
  function toggle(want, quiet) {
    var next = want == null ? !on : !!want;
    if (next === on) return on;
    if (next && root.stromTree && !root.stromTree.isOpen()) root.stromTree.open();      // the Pilot only runs with the tree
    if (next && !(root.stromTree && root.stromTree.pilotAllowed())) return false;            // not part of this build
    if (next && !post({ cmd: 'pilot-start' })) { if (root.strom && root.strom.toast) root.strom.toast('Pilot needs the Strom app on a Mac with a camera.', 'info'); return false; }
    on = next;
    if (on) {
      rec = recognizer(); frozen = false; log('started' + (treeLive() ? ' in the tree' : ''));
      Object.keys(bars).forEach(function (k) { bars[k].remove(); delete bars[k]; });
      cv = document.createElement('canvas'); cv.style.cssText = 'position:fixed;inset:0;z-index:99998;pointer-events:none'; document.body.appendChild(cv);
      chip = document.createElement('div'); chip.setAttribute('role', 'status');
      chip.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;padding:6px 12px;font:500 12px system-ui;color:#e9f3f2;background:rgba(2,10,13,.85);box-shadow:inset 0 0 0 1px #6cf2e0;pointer-events:none;max-width:60vw';
      document.body.appendChild(chip); say('Pilot. The camera is on.');
      if (root.stromTree) root.stromTree.pilotChanged(true);
    } else {
      log('stopped'); if (!quiet) post({ cmd: 'pilot-stop' });
      if (cv) cv.remove(); if (chip) chip.remove(); cv = chip = cur = null; lastHands = [];
      Object.keys(bars).forEach(function (k) { bars[k].remove(); delete bars[k]; });
      if (root.stromTree) root.stromTree.pilotChanged(false);
    }
    return on;
  }
  root.stromPilot = { hands: hands, status: status, toggle: toggle, isOn: function () { return on; }, trace: function () { return trace.slice(); } };
  // the menu item View > Pilot (Experimental) arrives as a command
  // the menu command hooks into window.stromNative.run, which exists only in
  // Strom.app (native.js, loaded later): wait for it there, at most 10 s
  var shell = root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.strom;
  var tries = 0;
  var wrap = shell && setInterval(function () {
    if (++tries > 50) { clearInterval(wrap); return; }
    var n = root.stromNative; if (!n || !n.run || n.run._pilot) return;
    var run0 = n.run; n.run = function (id, arg, viaKey) { if (id === 'toggle-pilot') { toggle(); return 'ok'; } return run0.call(n, id, arg, viaKey); }; n.run._pilot = true; ['_diag', '_tree'].forEach(function (k) { if (run0[k]) n.run[k] = true; }); clearInterval(wrap);
  }, 200);
})(typeof window !== 'undefined' ? window : globalThis);
