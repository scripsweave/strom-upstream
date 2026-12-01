/*
 * treeview.js: View > Tree. Opens the tree (Tree and Net) over the whole window, in a frame of its own. The tree has
 * the same white macOS look as the rest of Strom and its own toolbar; Folders in its view switch, ⌥⌘T or ⌥⌘1 goes back.
 * The tree is in every build. The Pilot (camera) exists only in a build made with STROM_EXPERIMENTAL=1: only then a
 * thin bar on top offers it and always shows when the camera is on; closing the tree always stops the Pilot.
 */
(function () {
  'use strict';
  var box = null, frame = null, pilotBtn = null, pilotNote = null, before = null;
  var pilotAllowed = false;      // the Pilot (camera) only in a build made with STROM_EXPERIMENTAL=1 (the engine says so)
  function isOpen() { return !!box; }
  function inApp() { try { return !!window.webkit.messageHandlers.strom; } catch (e) { return false; } }
  function btn(label, primary) {
    var b = document.createElement('button'); b.type = 'button'; b.textContent = label;
    b.style.cssText = 'font:500 13px system-ui;padding:4px 12px;border:0;border-radius:6px;cursor:default;' + (primary ? 'color:#fff;background:#0A64D8' : 'color:inherit;background:var(--field,#fff);box-shadow:inset 0 0 0 1px var(--field-border,#DCDDE1)');
    return b;
  }
  function pilotChanged(on) {
    if (!box) return;
    pilotBtn.textContent = on ? 'Stop Pilot' : 'Start Pilot';
    pilotBtn.style.background = on ? '#ff9500' : 'var(--field,#fff)'; pilotBtn.style.color = on ? '#1c1c1c' : 'inherit';
    pilotBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    pilotNote.textContent = on ? 'Camera is on' : '';
    pilotNote.style.display = on ? '' : 'none';
  }
  function open() {
    if (box) return true;
    before = document.activeElement;
    box = document.createElement('div'); box.id = 'strom-tree'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Tree');
    box.style.cssText = 'position:fixed;inset:0;z-index:9000;display:flex;flex-direction:column;background:var(--content,#fff);color:var(--text,#1c1c1c)';
    var bar = document.createElement('div');
    bar.style.cssText = 'flex:none;display:flex;align-items:center;gap:12px;height:36px;padding:0 12px;font:500 13px system-ui;background:var(--chrome,#F3F4F6);box-shadow:inset 0 -1px 0 var(--sep,#E4E5E8)';
    if (!inApp() || !pilotAllowed) bar.style.display = 'none';      // no Pilot in this build: the tree's own toolbar is all there is
    var title = document.createElement('strong'); title.textContent = 'Tree'; title.style.cssText = 'font:600 13px system-ui';
    var grow = document.createElement('span'); grow.style.flex = '1';
    pilotNote = document.createElement('span'); pilotNote.setAttribute('role', 'status'); pilotNote.style.cssText = 'color:#c93400;font-weight:600;display:none';
    pilotBtn = btn('Start Pilot'); pilotBtn.title = 'Steer the tree with your hands in front of the camera. The picture stays on this Mac.';
    pilotBtn.addEventListener('click', function () { if (window.stromPilot) window.stromPilot.toggle(); });
    if (!inApp() || !pilotAllowed) pilotBtn.style.display = 'none';
    var close = btn('Close', true); close.id = 'strom-tree-close'; close.title = 'Close the tree (Esc)';
    close.addEventListener('click', shut);
    bar.append(title, grow, pilotNote, pilotBtn, close);
    frame = document.createElement('iframe'); frame.src = 'tree/index.html'; frame.title = 'The files as a tree';
    frame.style.cssText = 'flex:1;width:100%;border:0;background:var(--content,#fff)';
    frame.addEventListener('load', function () { try { frame.contentWindow.focus(); } catch (e) { /* ignore */ } });
    box.append(bar, frame); document.body.appendChild(box);
    document.addEventListener('keydown', onKey, true);
    return true;
  }
  function onKey(e) { if (e.key === 'Escape' && box) { e.preventDefault(); e.stopPropagation(); shut(); } }      // the keyboard is outside the tree's frame: Esc closes the tree
  function shut() {
    if (!box) return;
    if (window.stromPilot && window.stromPilot.isOn()) window.stromPilot.toggle(false);     // no tree, no camera
    document.removeEventListener('keydown', onKey, true);
    box.remove(); box = frame = pilotBtn = pilotNote = null;
    try { if (before && before.focus) before.focus(); } catch (e) { /* ignore */ }
  }
  window.stromTree = { pilotAllowed: function () { return pilotAllowed; }, open: open, close: shut, isOpen: isOpen, toggle: function () { if (box) shut(); else open(); return !!box; },
    frame: function () { return frame; }, pilotChanged: pilotChanged };
  // a button in the toolbar, so the tree is found without the menu
  function addButton() {
    var tb = document.getElementById('toolbar'); if (!tb || document.getElementById('tree-btn')) return;
    var b = document.createElement('button'); b.id = 'tree-btn'; b.type = 'button'; b.className = 'tb-btn'; b.textContent = 'Tree';
    b.title = 'Show your files as a tree that learns from use (⌥⌘T)'; b.style.cssText = 'width:auto;padding:0 10px;font-weight:600';
    b.addEventListener('click', open); tb.appendChild(b);
  }
  // ⌥⌘T opens and closes the tree (the menu item does the same in the app)
  document.addEventListener('keydown', function (e) {
    if (e.metaKey && e.altKey && !e.shiftKey && !e.ctrlKey && e.code === 'KeyT' && !e.defaultPrevented) { e.preventDefault(); window.stromTree.toggle(); }
  });
  function ask(tries) {
    var s = window.strom; if (!s || !s.api) { if (tries > 0) setTimeout(function () { ask(tries - 1); }, 300); return; }
    s.api('GET', '/api/system').then(function (sys) { pilotAllowed = !!(sys && sys.experimental); }).catch(function () { /* the Pilot stays off */ });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { addButton(); ask(40); }); else { addButton(); ask(40); }
  // the menu command hooks into window.stromNative.run, which exists only in
  // Strom.app (native.js, loaded later): wait for it there, at most 10 s
  var shell = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.strom;
  var tries = 0;
  var wrap = shell && setInterval(function () {
    if (++tries > 50) { clearInterval(wrap); return; }
    var n = window.stromNative; if (!n || !n.run || n.run._tree) return;
    var run0 = n.run; n.run = function (id, arg, viaKey) { if (id === 'toggle-tree') { window.stromTree.toggle(); return 'ok'; } return run0.call(n, id, arg, viaKey); };
    n.run._tree = true; ['_pilot', '_diag'].forEach(function (k) { if (run0[k]) n.run[k] = true; }); clearInterval(wrap);
  }, 200);
})();
