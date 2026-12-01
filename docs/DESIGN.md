# Strom — Explorer-style file manager for macOS

> "Strom" = tree. A Windows-Explorer-like file manager for people who prefer
> tree navigation and a breadcrumb address bar over Finder's columns.

## 1. Goals

| Must have (v1) | Nice to have (v1.x) |
|---|---|
| Left navigation pane with an expandable **folder tree** (lazy loaded, synced to current folder) | Tabs |
| **Breadcrumb address bar**: click a segment to jump, click `›` to pick a sibling subfolder, click empty space to type a path | Icon view with thumbnails |
| Back / Forward / Up / Refresh, full history | Quick Look preview pane (`qlmanage -p`) |
| **Details view**: Name · Date modified · Type · Size, sortable, resizable columns, folders first | Pin to Quick access persisted |
| Windows-style selection (click, Ctrl/⌘-click, Shift-click, ⌘A) | Rubber-band selection |
| Command bar: New folder/file, Cut, Copy, Paste, Rename, Move to Trash, Sort, Show hidden, Open in Terminal, Show in Finder | Archive/unarchive |
| Context menu on items and background | |
| Search in current folder (recursive, name contains) | |
| Status bar: item count, selection count + size | |
| Windows keyboard shortcuts, accepting **both Ctrl and ⌘** | |
| Drag & drop items onto folders (rows + tree), ⌥ = copy | |
| Light/dark mode, Czech UI | |

## 2. Architecture

No Swift toolchain is required to build: a **single Go binary** (stdlib only,
cross-compiled for `darwin/arm64` and `darwin/amd64`) embeds the web UI and
serves it on `127.0.0.1:<random port>`. It then opens the UI as a chromeless
app window (Chrome/Edge/Brave `--app=` mode, separate profile; Safari fallback).
When the window closes, heartbeats stop and the process exits.

```
Strom.app/Contents/MacOS/strom  (shell launcher → strom-arm64 | strom-amd64)
        │
        ├── HTTP server 127.0.0.1:port  (token + Host check)
        │     ├── /            embedded web UI (web/static)
        │     └── /api/*       JSON file-system API
        └── platform layer     open · open -R · Trash · Terminal
```

### Repository layout and ownership

```
strom/
  go.mod                      module strom          (backend agent)
  main.go                     flags, server, browser launch, idle exit
  internal/fsapi/             handlers + fs operations + tests
  internal/platform/          darwin / linux / test implementations
  web/embed.go                //go:embed static     (backend agent)
  web/static/                 index.html app.css app.js   (frontend agent)
  scripts/build-mac.sh        builds dist/Strom.app (+ zip)   (backend agent)
  scripts/smoke.py            Playwright smoke test (integration)
  docs/DESIGN.md
```

## 3. Security

* Listen on `127.0.0.1` only.
* A random 32-byte hex **token** is generated at start. `index.html` is served
  with the token injected as `<meta name="strom-token" content="...">`.
  Every `/api/*` request must send header `X-Strom-Token`; otherwise 403.
* Reject requests whose `Host` header is not `127.0.0.1:<port>` or
  `localhost:<port>` (DNS-rebinding protection).
* All paths are absolute and cleaned (`filepath.Clean`); `~` expanded server-side.

## 4. API contract (JSON)

All responses are JSON. Errors: non-2xx status with `{"error": "message"}`.
Times are Unix **milliseconds**. Paths are absolute POSIX paths.

### Entry object
```json
{ "name": "Report.pdf", "path": "/Users/h/Documents/Report.pdf",
  "isDir": false, "isSymlink": false, "hidden": false,
  "size": 12345, "mtime": 1763550000000,
  "ext": "pdf", "kind": "Dokument PDF" }
```
* `hidden` = name starts with `.`
* `kind` = Czech type label: `Složka`, `Aplikace` (dir ending `.app`, treated as
  a file, `isDir:false`, `isPackage:true`), `Dokument PDF`, `Obrázek PNG`,
  `Textový dokument`, … fallback `Soubor XYZ` / `Soubor`.
* `.app` bundles and other packages (`.app`, `.bundle`, `.framework`, `.pkg`
  dirs, `.photoslibrary`) are reported with `isDir:false, isPackage:true`
  so double-click opens them instead of navigating in.
* For directories `size` is `0`.

### Endpoints

| Method | Path | Request | Response |
|---|---|---|---|
| GET | `/api/ping` | – | `{"ok":true}` (heartbeat, also resets idle timer) |
| GET | `/api/places` | – | `{"home":"/Users/h","sections":[{"id":"quick","title":"Rychlý přístup","items":[{"name":"Plocha","path":"...","icon":"desktop"}]}, {"id":"mac","title":"Tento Mac","items":[{"name":"Macintosh HD","path":"/","icon":"disk"}, {"name":"h","path":"/Users/h","icon":"home"}]}, {"id":"volumes","title":"Svazky","items":[...]}]}` |
| GET | `/api/list?path=P&hidden=0\|1` | – | `{"path":P,"parent":"/x" or null,"entries":[Entry...]}` |
| GET | `/api/tree?path=P&hidden=0\|1` | – | `{"path":P,"children":[{"name","path","hasChildren":bool}]}` — directories only (no packages), sorted case-insensitively; `hasChildren` = contains ≥1 non-package subdirectory (scan max 2000 entries, else assume true) |
| GET | `/api/search?path=P&q=Q&hidden=0\|1&limit=500` | – | `{"path":P,"q":Q,"entries":[Entry...],"truncated":bool}` — recursive, case-insensitive substring on name, skips packages' insides, 5 s time budget |
| POST | `/api/mkdir` | `{"path":parent,"name":"Nová složka"}` | `{"path":created}` — if name exists, auto-suffix `Nová složka 2`, `3`… |
| POST | `/api/newfile` | `{"path":parent,"name":"Nový textový dokument.txt"}` | `{"path":created}` same suffixing (before extension) |
| POST | `/api/rename` | `{"path":P,"newName":"x"}` | `{"path":newPath}` — 409 if target exists; 400 if name contains `/` or is empty |
| POST | `/api/copy` | `{"sources":[...],"dest":dir}` | `{"results":[{"source","target","error"?}]}` — recursive, preserves mode & mtime; name conflict ⇒ `name 2.ext`; copying into itself ⇒ error |
| POST | `/api/move` | `{"sources":[...],"dest":dir}` | same shape; `os.Rename`, falls back to copy+delete across devices; moving to same dir is a no-op |
| POST | `/api/trash` | `{"paths":[...]}` | `{"results":[{"source","target","error"?}]}` |
| POST | `/api/open` | `{"path":P}` | `{"ok":true}` — open with default app |
| POST | `/api/reveal` | `{"path":P}` | `{"ok":true}` — show in Finder |
| POST | `/api/terminal` | `{"path":dir}` | `{"ok":true}` — open Terminal at dir |

### Platform layer
* **darwin**: open → `open P`; reveal → `open -R P`; terminal → `open -a Terminal P`;
  trash → `osascript -e 'tell application "Finder" to delete POSIX file "P"'`
  (enables *Put Back*), fallback rename into `~/.Trash` with unique name.
* **linux**: `xdg-open`; trash → `~/.local/share/Trash/files`.
* **test mode** (`--test` flag): open/reveal/terminal are logged no-ops;
  trash moves into `$STROM_TRASH` or `<tmp>/strom-trash`.

### Process flags
`--port 0` · `--start <path>` (initial folder, default home) · `--no-browser` ·
`--test` · `--idle 30s` (exit after no `/api/ping`; `0` disables; default 0 when `--no-browser`).
On start prints `STROM_URL=http://127.0.0.1:PORT/` to stdout.
`index.html` also gets `<meta name="strom-start" content="<start path>">`.

## 5. UI design

Visual language: Windows 11 Explorer structure, macOS typography
(`-apple-system`), accent `#0A64D8` (light) / `#4C9BFF` (dark), 8 px radii,
subtle hover `rgba(0,0,0,.05)`, selection `rgba(10,100,216,.16)`.
Yellow folder glyph like Windows. Inline SVG icons only — no external assets.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ← → ↑ ⟳ │ 🖥 > Uživatelé > hubert > Dokumenty >      │ 🔍 Hledat v Dok… │  toolbar
├──────────────────────────────────────────────────────────────────────────┤
│ + Nový ▾ │ ✂ ⧉ 📋 ✎ 🗑 │ ⇅ Seřadit ▾ │ 👁 Skryté │ >_ Terminál │ Finder   │  command bar
├───────────────┬──────────────────────────────────────────────────────────┤
│ ★ Rychlý příst│ Název ▲            Datum změny        Typ          Velik.│
│  🖥 Plocha    │ 📁 Faktury         18.11.2026 14:02   Složka             │
│  ⬇ Stažené    │ 📁 Projekty        02.11.2026 09:13   Složka             │
│ 💻 Tento Mac  │ 📄 report.pdf      17.11.2026 10:40   Dokument PDF  2,1 MB│
│ ▾ 💽 Macint.. │ 📝 poznamky.txt    16.11.2026 08:00   Textový dok.  4 kB  │
│   ▾ Uživatelé │                                                          │
│     ▾ hubert ◀│  (current folder highlighted + auto-expanded)            │
│ 🔌 Svazky     │                                                          │
├───────────────┴──────────────────────────────────────────────────────────┤
│ 4 položky │ vybrána 1 položka (2,1 MB)                                   │  status bar
└──────────────────────────────────────────────────────────────────────────┘
```

### Element IDs (contract for smoke tests — must exist)
| Element | Selector |
|---|---|
| Back / Forward / Up / Refresh | `#btn-back` `#btn-forward` `#btn-up` `#btn-refresh` |
| Breadcrumb container | `#breadcrumb`, segments `.crumb[data-path]`, separators `.crumb-sep[data-path]` (opens dropdown of subfolders of that path; items `.crumb-menu-item[data-path]`) |
| Address text input (shown in edit mode) | `#address-input` |
| Search input | `#search-input` |
| Command buttons | `#cmd-new-folder` `#cmd-new-file` `#cmd-cut` `#cmd-copy` `#cmd-paste` `#cmd-rename` `#cmd-trash` `#cmd-sort` `#cmd-hidden` `#cmd-terminal` `#cmd-reveal` |
| Navigation pane | `#nav`, section headers `.nav-section`, tree nodes `.tree-node[data-path]` with child `.tree-toggle` (chevron) and `.tree-label`; expanded nodes have class `expanded`; current folder node has class `current` |
| File list | `#file-list`; header cells `.col-head[data-col="name|mtime|kind|size"]`; rows `.row[data-path]` with class `selected` when selected and attribute `data-dir="1"` for folders |
| Inline rename input | `.rename-input` |
| Context menu | `#context-menu`, items `.menu-item[data-action]` |
| Status bar | `#status` (text contains item count, e.g. `5 položek`) |
| Toast / error area | `#toast` |

`window.strom` exposes `{ navigate(path), current() }` for debugging/tests.

### Behaviour
* **Navigation**: double-click folder / Enter → navigate; file → `/api/open`.
  History stack with back/forward. Up goes to parent. Window title = folder name.
* **Tree**: lazy-loads children via `/api/tree`; chevron toggles; clicking label
  navigates. On every navigation the tree expands the path from the matching
  root (`/` "Macintosh HD", or home) and marks the node `current`, scrolling it into view.
  Keyboard when tree focused: ↑/↓ move, → expand/enter child, ← collapse/parent, Enter navigate.
* **Address bar**: clicking empty space or ⌘L / Alt+D switches to `#address-input`
  with the full path selected. Enter navigates (supports `~`), Esc cancels,
  blur cancels. Invalid path → toast, stay.
* **Details view**: columns sortable (click header toggles asc/desc, arrow
  indicator; Date modified starts newest first), folders first unless
  `foldersFirst` is off (Settings › General or Sort › Keep Folders on Top;
  then folders and files interleave), natural case-insensitive name sort,
  ties broken by name A→Z (order in `web/static/sort.js`, tests in
  `web/jstest/sort.test.js`; the engine's `/api/list` order stays folders-first by name)
  (`localeCompare(..., 'cs', {numeric:true})`). Column widths draggable.
  Dates `dd.mm.yyyy hh:mm`; sizes `1,2 kB / 3,4 MB` (base 1000, like macOS) with `cs` locale.
* **Selection**: click = single; Ctrl/⌘-click toggle; Shift-click range; ⌘A all;
  click empty area clears; ↑/↓ moves selection (Shift extends); Home/End;
  type-ahead (letters within 800 ms).
* **Clipboard** (in-app): Cut marks rows dimmed; Paste into current folder or
  into the selected folder (when exactly one folder selected and context menu used).
* **Rename**: F2 or command → inline `.rename-input` over the name, name part
  pre-selected without extension; Enter commits, Esc cancels.
* **New folder/file**: created via API, list refreshes, new item selected and
  immediately enters rename mode.
* **Trash**: Delete / ⌘⌫ / Ctrl+D → `/api/trash` (no confirm, like Windows Recycle Bin), toast "Přesunuto do koše (n)".
* **Search**: typing in `#search-input` (debounce 300 ms, ≥2 chars) shows
  results from `/api/search` in the list with an extra muted "Umístění" column
  (parent path); Esc / clearing returns to folder. Breadcrumb shows
  `Výsledky hledání v <folder>`.
* **Context menu**: on row → Otevřít, Zobrazit ve Finderu, Vyjmout, Kopírovat,
  Vložit (if folder), Přejmenovat, Přesunout do koše, Kopírovat cestu.
  On background → Nová složka, Nový soubor, Vložit, Obnovit, Otevřít v Terminálu,
  Zobrazit skryté soubory. Esc / outside click closes.
* **Drag & drop**: rows draggable; drop onto folder row or tree node = move,
  holding ⌥/Alt = copy. Highlight drop target.
* **Hidden files**: toggle persisted in `localStorage` (wrapped in try/catch).
* **Splitter** between nav and list, width persisted.
* **Refresh**: F5 / ⌘R. Auto-refresh after every mutating operation.
* **Heartbeat**: `GET /api/ping` every 5 s, in a browser tab only and only while it is visible (inside Strom.app the server has no idle exit and the event stream notices a restart).

### Keyboard map (Ctrl and ⌘ both accepted)
| Key | Action |
|---|---|
| Enter | open | 
| Backspace, Alt+↑, ⌘↑ | up |
| Alt+←/→, ⌘[ / ⌘] | back / forward |
| F2 | rename |
| Delete, ⌘⌫ | move to trash |
| ⌘C ⌘X ⌘V | copy / cut / paste |
| ⌘⇧N | new folder |
| ⌘L, Alt+D | edit address |
| ⌘F, F3 | search |
| F5, ⌘R | refresh |
| ⌘A | select all |
| ⌘⇧. | toggle hidden files |

Shortcuts must not fire while typing in an input (except Esc/Enter handling of that input).

## 6. Build, run, test

```bash
go test ./...                       # backend unit tests
go run . --no-browser --start ~     # dev server, open printed URL
scripts/build-mac.sh                # → dist/Strom.app, dist/Strom-mac.zip
python3 scripts/smoke.py            # Playwright smoke test against a temp fixture tree
```

macOS first launch (unsigned app): right-click → Open, or
`xattr -dr com.apple.quarantine Strom.app`.

## 7. Delivery plan

1. Design + API contract (this document).
2. Parallel build: **backend agent** (Go server, fs ops, platform, packaging, unit tests)
   and **frontend agent** (web/static UI) against the contract.
3. Integration + Playwright smoke test on a fixture tree.
4. Phase 2 (later): native SwiftUI shell around the same UI via `WKWebView`
   for Dock icon, real menus, Quick Look and drag-out to other apps.

---

## 8. v0.2 — Evolution (contract addendum)

Chosen from the v1.x list: **preview pane**, **tabs**, **pinned Quick access**,
**large-folder performance** (virtual scrolling), plus fixes from QA.

### New / changed endpoints
| Method | Path | Request | Response |
|---|---|---|---|
| GET | `/api/raw?path=P&t=TOKEN` | – | file bytes via `http.ServeContent` (Range support, correct Content-Type by extension, `Content-Disposition: inline`, `Cache-Control: no-store`). **Only endpoint that accepts the token as `t` query param** (needed for `<img>`, `<video>`, `<iframe>` src). Host check still applies. Dirs → 400. |
| GET | `/api/text?path=P&max=65536` | – | `{"path":P,"text":"...","truncated":bool,"binary":bool,"encoding":"utf-8"}` — first `max` bytes (cap 1 MiB); `binary:true` (text empty) if NUL byte or invalid UTF-8 in first 8 KiB |
| GET | `/api/info?path=P` | – | `{"entry":Entry,"items":n,"size":bytes,"truncated":bool}` — for dirs: recursive count/size with 3 s budget; for files: items=1 |
| GET | `/api/pins` | – | `{"pins":[{"name","path"}]}` |
| POST | `/api/pins` | `{"pins":[{"name","path"}]}` | same — persisted to `os.UserConfigDir()/Strom/pins.json` (test mode: `$STROM_CONFIG` or temp dir) |
| GET | `/api/places` | – | quick section now = defaults **+ pins** (pinned items carry `"pinned":true`, icon `folder`) |
| GET | `/api/list` | – | must handle 20 000 entries in < 1 s (avoid per-entry extra syscalls beyond Lstat + Stat for symlinks) |

Backend notes (v0.2 implementation):
* `/api/raw` also accepts `HEAD`. Non-regular files (FIFOs, devices) → 400. Unknown extensions are served as
  `application/octet-stream`. Every raw response except PDF carries
  `Content-Security-Policy: default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox`.
* `/api/text`: `max` ≤ 0 or non-numeric → 400; a leading UTF-8 BOM is stripped; truncation never splits a rune.
* `/api/info`: items = all descendants (files, dirs, symlinks, package contents); size = sum of regular files;
  symlinks inside the tree are counted but not followed. If `path` itself is a symlink to a dir, its target is counted.
* Pins: `name` trimmed, empty → base name, ≤ 255 chars; paths absolute (`~` expanded) and cleaned; > 50 → 400;
  duplicate paths are dropped (first wins). In `/api/places` a pin whose path is not an existing dir has `"missing":true`.
  `$STROM_CONFIG` is the directory that contains `pins.json`.
* All responses: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. JSON bodies > 1 MiB → 413.
  `index.html` CSP: `default-src 'self'; img-src 'self' data: blob:; media-src 'self'; frame-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'`
  (no inline scripts or `on*=` handlers allowed in the UI).
* `--version` prints `0.2.0`.

### UI additions — element contract
| Feature | Selectors / behaviour |
|---|---|
| Tabs | `#tabs` strip above toolbar; `.tab[data-path]`, active has `.active`; `.tab-close`; `#tab-new`. Each tab has its own history, selection, sort, search. Ctrl/⌘+T new tab (current folder), Ctrl/⌘+W close (last tab can't close), Ctrl+Tab / Ctrl+Shift+Tab cycle, middle-click a folder row or tree node = open in new tab, context menu `open-tab`. Tabs persisted in localStorage (try/catch). Tab title = folder display name. |
| Preview pane | `#preview` right panel, toggled by `#cmd-preview` or Alt+P (Windows) / ⌘⌥P; state persisted. Shows selected single item: image (`#preview-img`, src `/api/raw`), PDF (`<iframe id="preview-pdf">`), audio/video (`<audio>/<video id="preview-media">`), text/code (`#preview-text` `<pre>` via `/api/text`), folder → `/api/info` counts. Always `#preview-meta` with name, kind, size, modified, path. Space = toggle preview pane (Quick-Look habit). Resizable splitter. |
| Pinning | Context menu on folder rows/tree nodes: `pin` "Připnout do Rychlého přístupu"; on pinned nav item: `unpin` "Odepnout". Pinned items are `.nav-item[data-place][data-pinned="1"]`. Drag a folder onto the Rychlý přístup header pins it. |
| Large folders | `#file-list` uses virtual scrolling when > 300 rows (only visible rows + buffer in DOM); selection, keyboard, type-ahead, rename, DnD must keep working; scroll selected row into view. Smoke tests address rows by `data-path`, so tests call `window.strom.reveal(path)` to scroll a row into DOM first. |
| Debug API | `window.strom` adds `reveal(path)` (select + scroll into view), `tabs()` (array of paths), `activeTab()` index. |

---

## 9. v0.3 — "Commander" release: what Finder users miss + Total Commander + automation

### 9.1 Feature set and rationale
| # | Feature | Why (gap) |
|---|---|---|
| A | **Archives as folders** — browse zip/tar/tgz/tbz2 (Go stdlib) and 7z/rar/xz/iso/dmg-less via `bsdtar` (ships with macOS) without extracting; preview & copy files out | Finder only extracts everything (Archive Utility); TC/Explorer browse inside |
| B | **Compress / Extract** — "Komprimovat do ZIP", "Rozbalit sem", "Rozbalit do složky…" | quicker than Archive Utility, choose target |
| C | **Undo** (⌘Z / Ctrl+Z) for rename, move, copy, new folder/file, trash | Explorer has it; Finder partial |
| D | **Dual-pane mode** (F3-style toggle `#cmd-dual`, ⌘⌥D) — two independent panes; Tab switches active pane; **F5 copy / F6 move to other pane, F7 new folder, F8 trash** | core Total Commander workflow |
| E | **Multi-rename tool** (Ctrl/⌘+M) — mask `[N]` name, `[E]` ext, `[C]` counter (start/step/digits), `[YMD]`/`[hms]` from mtime, `[P]` parent folder name, search/replace (plain or regex, case), upper/lower/title case, live preview table, conflicts highlighted, applied atomically, undoable | TC's most loved tool; Finder's rename is weak |
| F | **Compare & synchronize folders** — left vs right (dual pane) by name+size+mtime (optional SHA-256 content), recursive; show `=`, `≠`, `←`, `→`, only-left/right; select and copy direction | TC "Synchronize dirs" |
| G | **Find duplicates** in folder (recursive): group by size, then SHA-256; select all-but-first → trash | TC feature |
| H | **Checksums** — MD5/SHA-1/SHA-256 for selection, copy to clipboard, verify against pasted hash / `.sha256` file | TC feature, Finder none |
| I | **Quick filter** (Ctrl/⌘+S or typing `/`) — filters current list by substring/wildcard as you type | TC quick filter |
| J | **Branch view** (Ctrl/⌘+B) — flat list of all files in subfolders with Umístění column | TC branch view |
| K | **Calculate folder sizes** (Space on a folder in TC / command `#cmd-sizes`) — fills Size column for folders via /api/info | Finder needs a hidden option |
| L | **Copy path variants** — POSIX, quoted for shell, `~` form, file:// URL, name only | Finder hides behind ⌥ |
| M | **Duplicate** ⌘D, **New file from template** (txt, md, rtf, empty) | |
| N | **Automations / Actions** — user scripts + Apple Shortcuts in a context-menu submenu "Akce" and the command palette; built-in sample actions | Finder Quick Actions need Automator |
| O | **Command palette** (⌘⇧P / Ctrl+Shift+P) — fuzzy list of every command + action + recent folders | discoverability |
| P | **CLI + remote control** — `strom` command: `strom [path]` open in running window (new tab) or launch; `strom --reveal file`; events pushed via SSE | Terminal ↔ GUI round-trip; callable from Shortcuts "Run Shell Script" |

### 9.2 Archive virtual paths
* Syntax: `<archive file>!/<inner path>` e.g. `/Users/h/x.zip!/docs/a.pdf`; archive root is `/Users/h/x.zip!/`.
* Resolve by scanning for `!/` occurrences left→right; the first prefix that is an existing regular file with a supported archive extension wins. Supported: `.zip .jar .tar .tgz .tar.gz .tbz2 .tar.bz2` (stdlib), plus on darwin via `/usr/bin/bsdtar` (or `bsdtar` in PATH): `.7z .rar .xz .tar.xz .txz .iso .cpio`. Unsupported → 415.
* **Read-only**: `list`, `tree`, `text`, `raw`, `info`, `search` (search inside archive optional) work; `copy` with archive sources = extract into a real folder; all mutations whose target is inside an archive → 400 `Archiv je jen pro čtení`.
* `list` entries inside archives use the same Entry shape; `path` is the virtual path; `parent` of archive root = folder containing the archive. `Entry` gains optional `"archive": true` for supported archive files in normal listings (frontend: double-click enters it like a folder; Enter too; context menu "Otevřít v aplikaci" opens externally).
* Cache the parsed index per archive (path+size+mtime key, LRU ~8). Zip: `archive/zip` with `zip.Reader` (handles UTF-8 flag; for non-UTF-8 names try CP437→UTF-8 fallback = keep bytes as Latin-1). Guard against zip-slip (`..`), absolute names, and zip bombs (cap extracted size per file at 4 GiB, total entries 200k).

### 9.3 New endpoints (backend)
| Method | Path | Request → Response |
|---|---|---|
| POST | `/api/compress` | `{"sources":[...],"dest":dir,"name":"Archiv.zip"}` → `{"path":created}` (suffix on conflict, deflate, preserves dir structure relative to common parent, includes empty dirs, skips `.DS_Store`) |
| POST | `/api/extract` | `{"archive":p,"dest":dir,"mode":"here"\|"folder"}` → `{"path":targetDir,"count":n}` — `folder` creates `<name>` folder (suffixed); `here` extracts into dest with conflict suffixing per top-level item |
| GET | `/api/undo` | → `{"items":[{"id","label","time"}]}` newest first (max 50, in-memory) |
| POST | `/api/undo` | `{}` → undo newest: `{"label":"...","ok":true}`; 409 with message if no longer possible (target changed). Journal entries recorded by rename, move, copy (undo = trash the copies), mkdir/newfile (undo = trash if still empty / unchanged), trash (undo = put back from trash location returned by platform — darwin Finder trash returns no path → mark not undoable unless fallback used), batchrename, extract, compress. |
| GET | `/api/list?...&recursive=1&limit=20000` | branch view: all files (not dirs) under path, Entry + `"dir"` relative parent; `truncated` flag |
| POST | `/api/batchrename` | `{"items":[{"path","newName"}]}` → `{"results":[{"source","target","error"?}]}` — validates all first (no dup targets, no existing non-participant collisions, names valid); performs via temp names to allow swaps (a→b, b→a); all-or-nothing with rollback; one undo entry |
| POST | `/api/checksum` | `{"paths":[...],"algo":"md5"\|"sha1"\|"sha256"}` → `{"results":[{"path","hash","error"?}]}` (files only; streaming, 2 GiB+ fine) |
| POST | `/api/duplicates` | `{"path":dir,"hidden":bool,"minSize":1}` → `{"groups":[{"size","hash","paths":[...]}],"scanned":n,"truncated":bool}` — size bucket → SHA-256 of first 64 KiB → full SHA-256; 60 s budget |
| POST | `/api/compare` | `{"left":dirA,"right":dirB,"recursive":true,"content":false,"hidden":false}` → `{"items":[{"rel","left":Entry\|null,"right":Entry\|null,"status":"same"\|"newer-left"\|"newer-right"\|"differ"\|"only-left"\|"only-right"}],"truncated":bool}` — mtime tolerance 2 s (FAT/zip), content mode hashes same-size files |
| GET | `/api/actions` | → `{"actions":[{"id","name","icon","applies":"files"\|"folders"\|"any"\|"none","ext":["jpg",...],"source":"builtin"\|"script"\|"shortcut"}],"dir":actionsDir,"shortcutsAvailable":bool}` |
| POST | `/api/actions/run` | `{"id":..., "paths":[...], "cwd":dir}` → `{"ok":bool,"code":int,"stdout":"...","stderr":"...","ms":n}` (stdout/err capped 64 KiB, timeout 120 s) |
| POST | `/api/actions/reveal-dir` | `{}` → opens actions folder in Finder (creates it + README + sample script) |
| GET | `/api/events` | Server-Sent Events (`text/event-stream`), token via header **or** `t` query param (EventSource can't set headers — allow `t` on `/api/events` too). Events: `{"type":"open","path":P,"newTab":true}`, `{"type":"reveal","path":P}`, `{"type":"changed","dir":P}` (after any mutation by API, so other tabs/panes refresh). Keep-alive comment every 15 s. |
| POST | `/api/remote` | `{"cmd":"open"\|"reveal","path":P}` → broadcasts event; used by CLI |

### 9.4 Actions (automation) format
* Folder: `<config>/actions/` (`~/Library/Application Support/Strom/actions/`). Each executable file (or `*.sh`, `*.py`, `*.zsh`, run via interpreter by extension or shebang) is an action. Header comments (first 20 lines) configure it:
  ```sh
  #!/bin/zsh
  # strom-name: Zmenšit obrázky na 1600 px
  # strom-applies: files          # files | folders | any | none
  # strom-ext: jpg,jpeg,png,heic  # optional filter
  # strom-icon: image             # optional
  for f in "$@"; do sips -Z 1600 "$f" --out "${f%.*}-1600.${f##*.}"; done
  ```
* Invocation: argv = selected paths; cwd = current folder; env `STROM_DIR`, `STROM_SELECTION` (newline-separated), `PATH` extended with `/opt/homebrew/bin:/usr/local/bin` (fixes the classic minimal-PATH trap of Quick Actions).
* **Apple Shortcuts**: if `/usr/bin/shortcuts` exists, `shortcuts list` (cached 60 s) adds one action per shortcut, id `shortcut:<name>`, applies `any`; run as `shortcuts run "<name>" -i <path> [-i <path>…]`. Shortcuts whose name starts with `Strom:` are listed first (convention for users).
* **Built-in actions** (darwin uses system tools; on linux they may be disabled with `available:false`):
  `builtin:quarantine` "Odstranit karanténu" (`xattr -dr com.apple.quarantine`), `builtin:jpeg` "Převést na JPEG" (`sips -s format jpeg`), `builtin:resize` "Zmenšit obrázky na 1600 px" (`sips -Z 1600` to `-1600` copies), `builtin:vscode` "Otevřít ve VS Code" (`open -a "Visual Studio Code"`), `builtin:gitstatus` "Git status" (`git -C dir status -sb`), `builtin:copy-tree` "Kopírovat strom složky jako text".
* `--test` mode: actions dir = `$STROM_CONFIG/actions`; scripts really run (tests use harmless scripts); shortcuts disabled.

### 9.5 CLI / remote control
* On start the server writes `<config>/instance.json` (`{"port","token","pid"}`, mode 0600) and removes it on exit.
* `strom [--reveal] [path]` (same binary, also `Contents/MacOS/strom-cli` symlink-able to `/usr/local/bin/strom`): if instance.json exists and `/api/ping` answers → POST `/api/remote` and exit 0; else start normally with `--start path`.
* Use from Shortcuts: *Run Shell Script* → `/Applications/Strom.app/Contents/MacOS/strom "$1"` with input as arguments; README documents a "Open in Strom" Quick Action recipe.
* `build-mac.sh` adds `Contents/MacOS/strom-cli` wrapper and `scripts/install-cli.sh` (symlink to `/usr/local/bin/strom`, asks for sudo only if needed).

### 9.6 UI contract additions (frontend)
| Feature | Selectors / behaviour |
|---|---|
| Dual pane | `#cmd-dual` toggles; panes `.pane[data-pane="0\|1"]`, active pane `.pane.active`; each pane has its own breadcrumb/list/status (v0.1 IDs `#breadcrumb #file-list #status #address-input #search-input` refer to the **active** pane's elements: implement by giving the active pane those IDs or by keeping single toolbar bound to active pane — simplest: one shared toolbar/command bar + address bar bound to active pane, each pane = its own list + status; the active pane's list element has id `file-list`, its status `status`). Tab key (when list focused) switches active pane. F5/F6 copy/move selection to the other pane's folder with confirm dialog `#confirm` (`#confirm-ok`, `#confirm-cancel`), F7 new folder, F8 trash. Tabs belong to each pane (tab strip shows active pane's tabs). `window.strom.dual()` → bool, `window.strom.pane(i)` → `{current(), select(paths)}`, `window.strom.activePane()`. |
| Archives | entries with `archive:true` show an archive icon badge; double-click/Enter navigates into `path + "!/"`; breadcrumb shows archive as a segment with zip icon; inside archive mutating commands are disabled (greyed); copy/drag out = extract via `/api/copy`. Context menu: `extract-here`, `extract-folder`, `open-external`. |
| Compress | context menu / command `compress` → `/api/compress` with default name (`<item>.zip` for one item, `Archiv.zip` for many) then rename mode on the result. |
| Undo | ⌘Z/Ctrl+Z → POST /api/undo, toast "Vráceno: <label>"; command `#cmd-undo` (disabled when empty). |
| Modal framework | `#modal-root`; modals `.modal[data-modal="rename\|compare\|duplicates\|checksum\|actions\|palette"]`, close `.modal-close`, Esc closes. |
| Multi-rename | `data-modal="rename"`: inputs `#mr-mask` (default `[N]`), `#mr-ext` (default `[E]`), `#mr-search`, `#mr-replace`, `#mr-regex` (checkbox), `#mr-case` (select: keep/upper/lower/title), `#mr-start`, `#mr-step`, `#mr-digits`; preview table rows `.mr-row` with `.mr-old`, `.mr-new`, conflicts `.mr-row.conflict`; `#mr-apply`. Operates on selection (or all items if none selected). |
| Compare/sync | `data-modal="compare"`: needs dual pane (else asks to pick target folder via address input); rows `.cmp-row[data-status]`, filters `.cmp-filter[data-status]`, checkbox per row, buttons `#cmp-copy-right`, `#cmp-copy-left`, `#cmp-content` (toggle content compare), `#cmp-run`. |
| Duplicates | `data-modal="duplicates"`: groups `.dup-group`, rows `.dup-row[data-path]` with checkbox; `#dup-select-auto` (select all but newest in each group), `#dup-trash`. |
| Checksum | `data-modal="checksum"`: `#ck-algo`, results `.ck-row[data-path]` with `.ck-hash`, `#ck-copy`, `#ck-verify` input showing match/mismatch. |
| Actions | context menu submenu `.menu-item[data-action="actions"]` → submenu items `.menu-item[data-action-id]` filtered by selection type/ext; output shown in `data-modal="actions"` (`#act-output`) when stdout/stderr non-empty, else toast. Command `#cmd-actions` opens list + "Otevřít složku akcí". |
| Command palette | ⌘⇧P/Ctrl+Shift+P: `data-modal="palette"`, input `#palette-input`, items `.palette-item[data-cmd]`, ↑↓ Enter. Includes all commands, actions, recent folders, pinned folders. |
| Quick filter | ⌘S/Ctrl+S or `/`: `#quick-filter` input in the active pane above the list; filters rows (substring, `*`/`?` wildcards, case-insensitive); Esc clears; status shows "filtr: …". |
| Branch view | ⌘B/Ctrl+B toggles `#cmd-branch`; list shows recursive files with Umístění column. |
| Folder sizes | `#cmd-sizes` computes sizes of visible folders (sequential /api/info, progress in status), shows in Velikost column (italic until done). |
| Copy path menu | context menu `copy-path` becomes submenu: `copy-path-posix`, `copy-path-quoted`, `copy-path-tilde`, `copy-path-url`, `copy-name`. |
| Duplicate | ⌘D/Ctrl+D (**Ctrl+D no longer trash**; trash = Delete/⌘⌫) → copy to same folder (`name 2`). |
| New from template | `#cmd-new-file` becomes split: default txt; menu `.new-template[data-ext="txt\|md\|rtf\|html\|"]`. |
| Live refresh | EventSource `/api/events?t=TOKEN`: `changed` refreshes panes showing that dir; `open` → new tab in active pane (+ `window.focus()`); `reveal` → navigate to parent and select. |

### 9.7 Frontend module split and hook interface (v0.3)
Two frontend modules are developed in parallel:
* **Core** — `index.html`, `app.js`, `app.css`, `icons.js`: dual pane, archives, compress/extract, undo, quick filter, branch view, folder sizes, copy-path submenu, duplicate, templates, F5–F8, `#confirm`, SSE live refresh, and the hooks below.
* **Tools** — `tools.js`, `tools.css` only (already linked; `#modal-root` exists): modal framework + multi-rename, compare/sync, duplicates, checksum, actions (list/output), command palette.

**Core exposes on `window.strom`** (in addition to earlier methods):
```js
strom.api(method, path, body?)      // → Promise<json>; adds token; throws Error(msg) on non-2xx (err.status set)
strom.token()                       // for /api/raw?t= and /api/events?t=
strom.current()                     // active pane's folder path
strom.selection()                   // → Entry[] selected in active pane (all fields from API)
strom.entries()                     // → Entry[] currently listed in active pane (after filter)
strom.otherPane()                   // → folder path of inactive pane, or null when single pane
strom.navigate(path, {pane?})       // existing; pane index optional
strom.refresh(paneOrAll?)           // reload listing(s)
strom.select(paths)                 // select these in active pane (reveal first)
strom.toast(msg, kind?)             // kind: 'info'|'error'|'success'
strom.confirm({title, text, okLabel}) // → Promise<boolean> using #confirm
strom.commands()                    // → [{id, label, shortcut, icon, run(), enabled()}] for the palette
strom.recentFolders()               // → string[] (most recent first, max 20)
strom.pins()                        // → [{name,path}]
strom.formatSize(n), strom.formatDate(ms), strom.icon(entry) // → html string of icon <svg>
strom.isArchivePath(p)              // true if p contains an archive '!/' segment
```
**Tools exposes `window.StromTools`:**
```js
StromTools.open(name, opts?)        // name: 'rename'|'compare'|'duplicates'|'checksum'|'actions'|'palette'
StromTools.close()
StromTools.isOpen()                 // core suppresses its shortcuts while a modal is open
StromTools.actionsFor(entries)      // → [{id,name,icon}] applicable actions (uses cached /api/actions, refreshed on open of context menu via StromTools.loadActions())
StromTools.loadActions()            // → Promise; refreshes cache
StromTools.runAction(id, entries)   // runs, shows toast or #act-output modal, refreshes panes
```
Core wires: Ctrl/⌘+M → `open('rename')`, ⌘⇧P/Ctrl+Shift+P → `open('palette')`, context-menu "Akce ▸" submenu from `actionsFor`, command bar `#cmd-actions`, and menu entries "Porovnat složky", "Najít duplikáty", "Kontrolní součty", "Hromadné přejmenování". Core never touches `tools.*`; Tools never edits core files. Tools must work against the hook interface only (no reaching into core DOM except `#modal-root`, and reading CSS variables from app.css for theming).

### 9.8 As-built notes (v0.3 integration)
* Status bar is per pane (inside the list, bottom); the active pane's carries `#status`.
* F5 = refresh in single-pane mode, copy-to-other-pane in dual mode (⌘R always refreshes); Ctrl/⌘+D = duplicate (trash = Delete / ⌘⌫).
* Default port 47321–47330 (stable origin keeps tabs/settings), idle exit 90 s, paused while an SSE client is connected.
* Frame protection: `X-Frame-Options: DENY` + `frame-ancestors 'none'` everywhere except `/api/raw` (`SAMEORIGIN` / `'self'`).
* Copy/move/trash results may contain `warning`; permission errors are 403 with a message distinct from token failures.
* Sync "overwrite" = old target to Trash, then copy (no in-place overwrite).
* Verified: `go test ./...`, smoke 48/48 (Linux, headless Chrome). Not verified on real macOS: Finder trash, `open`, Shortcuts, `sips`, `bsdtar` formats (7z/rar/iso).

---

## 10. v0.4 — "Polish & robustness"

### 10.1 Scope
| # | Feature | Why |
|---|---|---|
| A | **Jobs with progress, pause and cancel** for copy, move, trash (many items), extract, compress, duplicates scan | long operations currently block one HTTP request with no feedback |
| B | **Conflict dialog** (Windows "Nahradit nebo přeskočit soubory"): replace / skip / keep both (`name 2`) / compare (size+date both sides), "apply to all" | today conflicts always become `name 2` |
| C | **Icon view with thumbnails** (`#cmd-view` → Podrobnosti / Seznam / Velké ikony), thumbnails via `/api/thumb` | Explorer/Finder parity |
| D | **Quick Look** (Space in macOS? — Space already toggles preview; use **⌘Y / Ctrl+Y** and context menu `quicklook`) → `qlmanage -p` | native previews for any format |
| E | **Settings modal** (`⌘,`): theme (system/light/dark), default view, start folder (home/last/custom), confirm trash (off by default), show hidden, show extensions always (on), single-click open (off), date format (relative/absolute), language note | |
| F | **Keyboard help** (F1 or `?`) — searchable list from `strom.commands()` | discoverability |
| G | **Experimental native shell** `macos/` — SwiftUI app with WKWebView that starts the Go server as a child process and shows the UI in a real Mac window (Dock icon, ⌘Q, real window tabs disabled, standard Edit menu for copy/paste in inputs). Built by the user with `swiftc` (Xcode Command Line Tools) via `macos/build.sh`; output `dist/Strom-native.app`. **Untested here (no Swift on Linux)** — clearly labelled experimental | removes the Chrome dependency |
| H | Fixes from QA round 2 (v0.3) | |

### 10.2 Jobs API (backend)
* `POST /api/jobs` `{"kind":"copy"|"move"|"trash"|"extract"|"compress","sources":[...],"dest":dir,"archive":p,"mode":"here"|"folder","name":"x.zip","conflict":"ask"|"replace"|"skip"|"keepboth"}` → `{"id":"j1"}` (202). Existing synchronous endpoints stay (they behave as `conflict:"keepboth"`).
* `GET /api/jobs` → `{"jobs":[Job...]}`; `GET /api/jobs/{id}` → Job.
  Job = `{"id","kind","label","state":"queued"|"running"|"paused"|"waiting"|"done"|"failed"|"cancelled","total":{"bytes","items"},"done":{"bytes","items"},"current":"path","speed":bytesPerSec,"eta":sec,"started","finished","results":[{"source","target","error"?,"warning"?,"skipped"?}],"conflict":Conflict|null,"error"}`.
  Totals are computed by a fast pre-scan (state `running`, `total` filled as soon as known).
* `POST /api/jobs/{id}/pause|resume|cancel` → Job. Cancel stops after the current file chunk, removes the partially written file, keeps completed items (and records undo for them).
* **Conflicts** with `conflict:"ask"`: job enters `waiting` with `conflict = {"source":Entry,"target":Entry,"remaining":n}`; `POST /api/jobs/{id}/resolve` `{"action":"replace"|"skip"|"keepboth","applyAll":bool}`. Replace moves the old target to Trash first (undoable), never deletes. Replacing a directory with a directory = merge (recurse with the same policy); file↔dir mismatch → only skip/keepboth allowed.
* Events: SSE `{"type":"job","job":Job}` on every state change and at most every 250 ms during progress. Finished jobs are kept 10 min (max 50).
* Copy throughput: 1 MiB buffers, `copy_file_range`/`clonefile` not required; preserve mode/mtime as today; progress updated per chunk.
* Each finished job records one undo entry (like the sync endpoints) and calls NotifyChanged.

### 10.3 Thumbnails & Quick Look (backend)
* `GET /api/thumb?path=P&size=128|256&t=TOKEN` (token via `t` allowed, like /api/raw) → PNG/JPEG. darwin: `qlmanage -t -s SIZE -o <cacheDir> P` (works for almost all types incl. PDF, video, Office); others & fallback: stdlib decode of png/jpeg/gif (+ `golang.org/x/image` NOT available → skip webp/heic), scale with a simple area-average/bilinear downscaler, encode JPEG q80 (PNG if alpha). Cache in `<config>/thumbs/` keyed by sha1(path+size+mtime+filesize); LRU cap 200 MB; 404 when no thumbnail possible (frontend shows the type icon). Concurrency limit 4. Inside archives: decode image entries from the archive reader (no qlmanage).
* `POST /api/quicklook` `{"paths":[...]}` → darwin `qlmanage -p` (detached), test/linux: logged no-op `{"ok":true}`.

### 10.4 Settings (backend)
* `GET/POST /api/settings` → `{"settings":{...}}` persisted as `<config>/settings.json` (atomic, 0600), arbitrary JSON object ≤ 64 KiB with known keys validated: `theme` (system|light|dark), `view` (details|list|icons), `startFolder` (home|last|custom), `startPath`, `confirmTrash` (bool), `showHidden` (bool), `singleClick` (bool), `dateFormat` (absolute|relative), `iconSize` (64..256). Unknown keys preserved. Frontend migrates localStorage values once.
* Server uses `startFolder`/`startPath` when `--start` is not given.

### 10.5 UI contract additions
| Feature | Selectors / behaviour |
|---|---|
| Progress | `#jobs` panel (bottom-right, Windows copy dialog style): `.job[data-id][data-state]` with `.job-label`, `.job-bar` (aria-valuenow %), `.job-speed`, `.job-eta`, buttons `.job-pause`, `.job-resume`, `.job-cancel`; collapses to a small pill when minimized; auto-hides 4 s after all done (toast summary). F5/F6, paste, drag-drop, trash of >20 items or any folder, extract, compress all go through jobs with `conflict:"ask"`. Small single-file ops may keep the sync endpoints. |
| Conflict dialog | `.modal[data-modal="conflict"]` owned by core (z-index 1500 like #confirm): shows both items (icon/thumb, size, date, newer highlighted), buttons `#cf-replace`, `#cf-skip`, `#cf-keepboth`, checkbox `#cf-all` "Provést pro všechny další konflikty (n)", Esc = skip. |
| Views | `#cmd-view` dropdown: `.view-opt[data-view="details"\|"list"\|"icons"]`; icons view: grid `.tile[data-path]` (keeps `.row`-like semantics: class `selected`, dblclick, keyboard arrows in 2D, rubber-band selection with mouse drag on empty space, DnD, rename `.rename-input`), thumbnails lazy-loaded via IntersectionObserver from `/api/thumb` (fallback icon), size slider `#icon-size` (⌘+ / ⌘−). **Smoke tests keep using details view.** Virtual scrolling also in icons view for >300 items (row-of-tiles virtualization). `window.strom.view(v?)`. |
| Quick Look | ⌘Y / Ctrl+Y and context menu `quicklook` → POST /api/quicklook with selection. |
| Settings | `.modal[data-modal="settings"]` opened by `⌘,` / Ctrl+, / palette / overflow `#cmd-settings`; inputs `#set-theme`, `#set-view`, `#set-start`, `#set-start-path`, `#set-confirm-trash`, `#set-hidden`, `#set-single-click`, `#set-date`; saved immediately via /api/settings; theme applies live (`data-theme` on `<html>` overriding prefers-color-scheme). |
| Keyboard help | `.modal[data-modal="help"]` (F1, `?` when list focused, palette): search `#help-input`, rows `.help-row`. Owned by Tools module. |
| Relative dates | when `dateFormat=relative`: "před 5 min", "včera 14:02", "pondělí 9:15", else absolute. |

Ownership for v0.4: **Backend** (one agent): jobs, conflicts, thumbs, quicklook, settings, QA-2 backend fixes. **Frontend core**: jobs panel, conflict dialog, views + thumbs, quick look, settings application, relative dates, QA-2 frontend core fixes. **Frontend tools**: settings modal UI, keyboard help modal (+ any QA-2 tools fixes). **Native shell** (one agent): `macos/` only.

---

## 11. v0.5 — "Feels like part of macOS": system language + Finder setup

### 11.1 System language (i18n)
* UI language follows macOS: backend reads `defaults read -g AppleLanguages` (first entry, e.g. `cs-CZ`, `de-DE`, `en-GB`) on darwin, `$LANG`/`$LC_ALL` elsewhere; exposed via `GET /api/system` → `{"languages":["cs-CZ","en-US"],"locale":"cs_CZ","region":"CZ","firstWeekday":2,"measurement":"metric","finder":{...see 11.2},"version":"0.5.0"}`. Settings key `language`: `system` (default) | `cs` | `en` | `de` | `sk`.
* Frontend: all strings move to `web/static/i18n/{cs,en,de,sk}.js` (each defines `window.STROM_I18N[lang] = {key: "text"}`), helper `t(key, params)` with ICU-lite plurals (`{n, plural, one{# položka} few{# položky} many{# položky} other{# položek}}`) using `Intl.PluralRules`; dates/sizes via `Intl.DateTimeFormat`/`Intl.NumberFormat` with the system locale; standard folder display names localized (Desktop → Plocha/Schreibtisch/Desktop). Missing key → English → key. Czech is the reference catalogue; English and German complete; Slovak best-effort.
* Native shell / Info.plist: `CFBundleDevelopmentRegion en`, `CFBundleLocalizations cs en de sk`.

### 11.2 Finder setup adoption
| Finder setting (darwin source) | Strom behaviour |
|---|---|
| Sidebar **Favorites** — `~/Library/Application Support/com.apple.sharedfilelist/com.apple.LSSharedFileList.FavoriteItems.sfl3` (macOS 14+) or `.sfl2` (older): NSKeyedArchiver binary plist, items carry `Bookmark` data | Read on start + on file change (poll mtime 5 s) → Quick access shows Finder favorites in Finder's order (special entries like AirDrop/Recents/iCloud mapped or skipped). |
| Adding/removing a pin in Strom | Two-way sync: also add/remove in Finder via helper `strom-sidebar` (Swift, LSSharedFileList API — deprecated but still functional; no supported replacement exists). Built by `macos/build.sh` with swiftc. Without helper: Strom-only pins + a one-time banner explaining how to enable sync. **Never write the .sfl file directly** (sharedfilelistd owns it; direct edits can wipe the sidebar). |
| `AppleShowAllFiles` (com.apple.finder) | default for hidden files toggle (and ⌘⇧. in Strom writes it back only if setting `syncFinderPrefs` is on) |
| `AppleShowAllExtensions` (NSGlobalDomain) | show/hide extensions in names |
| `NewWindowTarget` / `NewWindowTargetPath` (PfHm, PfDe, PfDo, PfLo + path, PfCm computer) | start folder when settings.startFolder = `finder` (new default on darwin) |
| `FXPreferredViewStyle` (Nlsv list, icnv icons, clmv column, glyv gallery) | default view (column/gallery → details) |
| `_FXSortFoldersFirst` | folders-first sorting on/off |
| `FXEnableExtensionChangeWarning` | warn when rename changes extension |
| `FXRemoveOldTrashItems`, `WarnOnEmptyTrash` | shown read-only in settings |
| Sidebar sections visibility (`ShowHardDrivesOnDesktop`… / `SidebarDevicesSectionDisclosedState`, `ShowRecentTags`) | best-effort: hide "Svazky" if Finder hides devices |
| Finder **tags** (xattr `com.apple.metadata:_kMDItemUserTags`, bplist array of `"Name\nColorIndex"`) | v0.5: show colour dots in Name column, Tags column optional, filter by tag in sidebar ("Štítky" section from `~/Library/SyncedPreferences/com.apple.finder.plist` FavoriteTagNames or tags found), set/remove tags from context menu (write xattr via `xattr -wx` with bplist we encode; darwin only). |

`GET /api/finder` → `{"available":bool,"favorites":[{"name","path","kind":"folder|volume|special","special":"airdrop|recents|icloud|applications|..."}],"prefs":{...normalized keys...},"helper":bool,"tags":[{"name","color"}]}`; `POST /api/finder/favorites` `{"add":path}` | `{"remove":path}` | `{"move":path,"index":n}` → uses helper. `--test` mode: reads fixtures from `$STROM_CONFIG/finder/` (`FavoriteItems.sfl3` + `finder-prefs.json`) and fakes helper writes into `$STROM_CONFIG/finder/helper-log.json`.

---

## 12. Revised plan (supersedes parts of §10–§11)

**Decisions (user, 2026-11-20):** UI is **English only** for now (no i18n framework; all UI and backend strings in English, dates/numbers via `Intl` with the system locale). **No Swift**: the native shell (§10 G) and the Finder sidebar helper are dropped. Finder favorites sync is Finder → Strom (read); Strom → Finder only through an experimental osascript/JXA path that falls back to Strom-only pins. Apply **Apple best practices for settings and security**.

### 12.1 Settings — Apple HIG
* Opened with **⌘,** and from the "⋯" overflow menu entry "Settings…" — never as a toolbar button.
* Presented as a settings window: a fixed (non-customizable) tab bar of panes — **General, Sidebar, Advanced, Privacy & Security** — title "Strom Settings — <Pane>", reopens the last used pane, **changes apply immediately (no Save/OK)**, only a close button, Esc closes.
* **No custom copies of global options**: appearance follows the system (light/dark, accent colour via CSS `AccentColor`, `prefers-reduced-motion`, `prefers-contrast`); the theme override from §10 is removed. *Unreleased:* Settings › General › Appearance `#set-appearance` = setting `appearance` (`system` default | `light` | `dark`). `web/static/theme.js` (`window.StromTheme`) applies it live by rewriting the `prefers-color-scheme` media queries of the page's own style sheets (always true / always false) and sets `data-theme` on `<html>` and on the tree frame (tree/mac.css has `[data-theme]` rules); System leaves the queries alone. native.js sends `{cmd:"appearance", value}` → AppDelegate sets `NSApp.appearance` (nil / aqua / darkAqua); at launch it reads `appearance` from the defaults domain (the 1.1.4 key `Appearance` is moved over once). Dark tokens meet WCAG AA (text 15.7:1, muted 6.8:1 on content, 5.5:1 on menus). *Unreleased:* next to it Settings › General › Look `#set-look` = setting `look` (`mac` default | `classic`), §22. "Show hidden files" and "Show all filename extensions" default to Finder's/global values (§11.2); the per-window ⌘⇧. toggle stays a View action, not a setting.
* Panes: *General* — new windows open (Finder default / Home / Last folder / Custom…), default view, folders first, single-click to open, confirm before moving to Trash. *Sidebar* — show Finder favorites, show Volumes, show tags, Strom pins management. *Advanced* — warn on extension change, date style, icon size, actions folder (Reveal), Apple Shortcuts in Actions menu, CLI install instructions. *Privacy & Security* — Full Disk Access status + "Open System Settings" (`x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles`), Automation (Finder) status, "Run scripts only from a safe actions folder" info, Reset all settings.
* **Storage like a Mac app**: preferences in the user-defaults domain `cz.strom.app` (`~/Library/Preferences/cz.strom.app.plist`), read/written only through `defaults read/write/export` (cfprefsd-cache aware; never edit the plist file directly). App data (pins, actions, instance.json) in `~/Library/Application Support/Strom/` (dir 0700, files 0600). Thumbnails in `~/Library/Caches/cz.strom.app/` (purgeable). Logs in `~/Library/Logs/Strom/strom.log` (rotated 1 MB × 3, no file contents, no tokens). One-time migration from settings.json/localStorage. Linux/`--test`: JSON file fallback under STROM_CONFIG.

### 12.2 Security — Apple best practices
1. **Quarantine propagation (Gatekeeper)**: when extracting an archive or copying items out of it, copy the archive's `com.apple.quarantine` xattr to every extracted file and folder (Archive Utility does the same). Without this, apps/scripts unpacked by Strom from downloaded archives would skip the Gatekeeper check.
2. **Preserve extended attributes on copy/move** (tags, quarantine, Finder info), like Finder.
3. **"Remove quarantine" action**: kept, but always behind a confirmation explaining it skips the Gatekeeper check; it only works on explicitly selected items, never a whole folder tree by default.
4. **Actions safety**: refuse to run a script that is writable by group/others or not owned by the current user, or whose actions folder is; the reason is shown in the Actions list.
5. **Signing & notarization**: `build-mac.sh` signs with the hardened runtime (`codesign --options runtime --timestamp`) and notarizes (`xcrun notarytool submit --wait`, `xcrun stapler staple`) when `STROM_SIGN_IDENTITY` / `STROM_NOTARY_PROFILE` are set on a Mac; without them it stays ad-hoc signed and the README explains the Gatekeeper first-launch step. No entitlements needed (no JIT, no sandbox exceptions).
6. **Privacy prompts**: Info.plist purpose strings for TCC — `NSDesktopFolderUsageDescription`, `NSDocumentsFolderUsageDescription`, `NSDownloadsFolderUsageDescription`, `NSRemovableVolumesUsageDescription`, `NSNetworkVolumesUsageDescription`, `NSAppleEventsUsageDescription` (Finder trash / Put Back), plus graceful "Permission denied — grant access in System Settings" errors with a deep link.
7. **Local server** (already in place, keep and test): 127.0.0.1 only, per-launch random token, constant-time compare, Host check, CSP + frame-ancestors, nosniff, no CORS, 1 MiB bodies, token never logged.
8. **Least privilege**: never requires sudo (CLI install defaults to `~/.local/bin` or `/opt/homebrew/bin` when writable; `/usr/local/bin` only on request).

---

## 13. Quality bar for this run: "App Store-level quality, distributed directly"

**Decision (user, 2026-11-20):** Strom will **not** be submitted to the Mac App Store and stays **Swift-free**, but it must meet App Store review quality. Distribution: Developer ID–signed, hardened runtime, notarized download (build-mac.sh, §12.2-5).

What we adopt from the App Review Guidelines and HIG (applicable without the sandbox):
| Area | Requirement for Strom |
|---|---|
| 2.4.5(iii) | No processes keep running after the user quits: closing the last window stops the server (heartbeat/SSE), `⌘Q`-equivalent "Quit Strom" command in the menu/palette stops it immediately; no login items without consent. |
| 2.4.5(v), least privilege | Never asks for root; CLI install to user dirs (§12.2-8). |
| 2.4.5(vii) | No self-updater; updates are new signed releases. |
| 2.5.2 spirit | Executes only user-authored scripts from the actions folder with the safety rules of §12.2-4; never downloads code. |
| 4.2.3(i) | Must work without another app installed: Chrome/Edge are optional; Safari (always present) fallback must be fully functional (test the UI in WebKit too). |
| 5.1.1 Privacy | No data collection, no analytics, no network calls except 127.0.0.1. `PRIVACY.md` + "Privacy" entry in About/Settings stating this. Include `PrivacyInfo.xcprivacy` in the bundle anyway (FileTimestamp DDA9.1, UserDefaults CA92.1, DiskSpace 85F4.1; NSPrivacyTracking false; no collected data). |
| HIG — settings | §12.1 (⌘,, panes, apply immediately, follow system appearance). |
| HIG — menus & commands | Every command reachable by keyboard and listed in the palette/help; standard macOS shortcuts (⌘C/⌘V/⌘Z/⌘⇧Z/⌘N/⌘W/⌘T/⌘,/⌘Q/⌘F/⌘I Get Info). Destructive actions are undoable or confirmed. |
| HIG — accessibility | VoiceOver: list = ARIA grid/listbox with row labels, tree = ARIA tree with aria-expanded/level, modals = dialog with focus trap, live region for toasts/progress; full keyboard access; visible focus rings; `prefers-reduced-motion`, `prefers-contrast`, colour never the only signal (tags have names in tooltips); text scales with system font size where possible. |
| HIG — feedback | Long operations show progress and can be cancelled (§10.2); errors are actionable ("Permission denied — grant Full Disk Access in System Settings"). |
| Quality gates | `go vet` + `go test ./...` green, race detector on packages with concurrency, smoke suite green in Chrome **and WebKit** (Playwright webkit if available), zero console errors, no crashes on malformed archives/plists/xattrs (fuzz tests for bplist/zip/bookmark parsers), performance budgets: open 20k-item folder < 300 ms render, UI input latency < 50 ms, memory < 300 MB with 20k items. |
| About & legal | About dialog: version, build, copyright, licenses of bundled code (Go stdlib BSD-3), privacy statement link. |
| Release hygiene | Semantic version + build number in Info.plist (`CFBundleVersion`), CHANGELOG.md, reproducible build script, signed + notarized artefacts, checksum file for the download. |

---

## 14. v0.5 — Native macOS app (Swift shell)

**Decision (user, 2026-11-21):** Strom must run as a real Mac app — own window, menu bar and Dock icon, no Chrome/Safari. Xcode is available on the user's Mac.

* `macos/Sources/{main,AppDelegate,MainMenu}.swift` — AppKit app (no storyboard, macOS 12+). Starts `Contents/MacOS/strom-server --shell` (the unchanged Go server), reads `STROM_URL=` from its stdout, shows it in a `WKWebView` (system WebKit). `STROM_SHOW` on stdout brings the window forward. Quitting closes the server's stdin and sends SIGTERM; if the server exits (in-app "Quit Strom"), the app quits.
* Bundle layout (native): `Contents/MacOS/Strom` (Swift, universal) = `CFBundleExecutable`; `strom-server` (Go, universal; name differs from `Strom` because APFS is case-insensitive); `strom-cli` → `strom-server`.
* `--shell` (Go): no browser, idle exit off, stable port 47321–47330 (stable origin keeps localStorage), exit when stdin closes, `STROM_SHOW` instead of launching a browser for CLI requests.
* Menu bar per HIG and Finder: Strom (About, Settings… ⌘,, Services, Hide, Quit), File, Edit, View, Go (Finder's ⇧⌘H/⇧⌘D/⇧⌘O/⌥⌘L/⇧⌘A/⇧⌘G), Tools, Window (⌘M Minimize), Help (F1). Menu items call `window.stromNative.run(id, arg)` (`web/static/native.js`); edit commands return `"native"` when focus is in a text field and AppKit's `cut:/copy:/paste:/selectAll:/undo:` run instead. WebKit delivers key presses to the page first; the menu acts when the page didn't consume the key.
* Document types: `public.folder`/`public.volume` (Viewer, Alternate) so folders can be opened with Strom; `application(_:open:)` opens them in new tabs. `strom <path>` without a running app does `open -a Strom.app <path>`.
* ATS: `NSAllowsLocalNetworking` for http://127.0.0.1. Navigation outside the server origin opens in the default handler (System Settings links, web links).
* `build-mac.sh`: native when `xcrun --find swiftc` succeeds on macOS (override `STROM_NATIVE=0`); Linux builds keep the browser variant so the smoke suite runs unchanged. DMG via `hdiutil` on macOS.
* Verification: smoke suite 60/60 (Linux; includes a simulated WKWebView bridge test). `scripts/mac-check.sh` is the acceptance test on a real Mac.
* Review fixes (independent static review, 2026-11-21): "ready" is posted only after `init()` finished (`strom.whenReady`) so launch-time paths survive the tab restore; menu key equivalents the page deliberately ignored (typing / dialog open) don't act on files (`viaKey`); shortcuts that macOS reserves were moved — views ⌥⌘1/2/3 (⇧⌘5/6 are screenshots), Dual pane ⌥⌘U (⌥⌘D hides the Dock); Developer ID builds get the `com.apple.security.automation.apple-events` entitlement (hardened runtime blocks Apple Events to Finder otherwise).

---

## 15. v0.6 — "Part of macOS": clipboard & drag between apps, live refresh, system integration, Spotlight

**Decision (user, 2026-11-21):** implement exactly items 1–4 of the gap analysis. Out of scope by the user's philosophy: remote connections inside Strom (SFTP/S3/cloud APIs), in-app editors/viewers, file diff, column view, built-in terminal, plugins. Documents are edited in their own apps (e.g. .docx in Word); Strom manages files. File-level automation stays.

### 15.1 Clipboard and drag & drop with other apps (native app; browser mode keeps today's behaviour)
* **Copy/Cut** (⌘C/⌘X, menu) of selected items also writes their file URLs to the macOS pasteboard (`NSPasteboard.general`, `NSURL` objects) → paste in Finder, Mail, Slack, Word works. Cut stays Strom-internal (macOS has no "cut file"; Finder pasting copies).
* **Paste** (⌘V): if the pasteboard changed since Strom last wrote it (`changeCount`) and contains file URLs → copy those files into the target folder as a job with `conflict:"ask"`; otherwise the internal clipboard (copy or cut/move) as today. Status/toast: "Pasted 3 items from the clipboard".
* **Drag out**: dragging rows/tiles starts a native drag session with the selected files (file URLs + file icon as image) → drop into Finder, Mail, Desktop, any app. Source operation mask: copy | move | generic (Finder decides by its rules/modifiers).
* **Drop in**: files dragged from Finder or other apps onto Strom → copy (⌥ not needed) into the folder under the pointer (folder row/tile, tree node, tab? no) or the pane's current folder; Strom-internal drags → move, ⌥ held → copy. Drop target highlighted during the drag. Uses jobs with `conflict:"ask"`.
* Implemented in Swift (`StromWebView: WKWebView`, overrides `mouseDragged` to start `beginDraggingSession` and the `NSDraggingDestination` methods) + `native.js`. In native mode the page's HTML5 row drag is replaced by the native session (internal drops come back through `stromNative.drop`).

### 15.2 Live refresh (backend + frontend, both modes)
* `POST /api/watch {"id":"<random per page load>","dirs":["/a","/b"]}` → `{"ok":true,"watching":n}`. Replaces that page's set; a page's set expires 90 s after its last POST (the page re-posts on every navigation and every 30 s while visible). Union of all pages' dirs is watched, max 32 dirs; archive paths ignored.
* **Hidden windows release their folders.** On `visibilitychange` to hidden (window minimized or covered, app hidden, background tab) the page posts `dirs: []` and posts nothing while hidden; when it shows again it posts its folders and refreshes its panes (`refreshShown`, as on focus). "No page watches" is the hub's idle state (`watchHub.activity`): the Finder favorites check (5 s) waits for a page, and the sweep runs every 60 s instead of 5 s.
* Linux: inotify (`syscall.InotifyInit1`). macOS: kqueue `EVFILT_VNODE` on each dir (`O_EVTONLY`) for add/remove/rename (the loop blocks without a timeout; `close` ends it with an `EVFILT_USER` event) **plus** FSEvents for in-place edits, which change no folder vnode: one stream over the watched dirs (except `/Volumes`), folder-level events, 1 s latency, an event counts only for a watched dir itself and only when its signature (names+sizes+mtimes, dirs ≤ 5 000 entries) changed; kqueue changes store the signature after the 250 ms debounce. Nothing runs while nothing changes. The engine is built with cgo for this (`scripts/build-mac.sh`); a build without cgo falls back to a 2 s signature poll. Other OS: 2 s poll.
* Events: existing SSE `{"type":"changed","dir":D,"external":true}`, debounced 250 ms per dir; changes made by Strom itself are already announced by NotifyChanged (no duplicate needed but harmless). `/Volumes` is always watched on macOS → SSE `{"type":"places"}` when volumes mount/unmount (frontend reloads the sidebar).

### 15.3 macOS integration
| Feature | Mode | Contract |
|---|---|---|
| **Open With ▸** submenu (apps that can open the item, default app first, icons, "Other…") | native | bridge `open-with-list` / `open-with` / `open-with-other` (NSWorkspace `urlsForApplications(toOpen:)`, `urlForApplication(toOpen:)`, `open(_:withApplicationAt:configuration:)`, NSOpenPanel in /Applications) |
| **Share…** (AirDrop, Mail, Messages, Notes…) | native | bridge `share` → `NSSharingServicePicker` shown at the click position |
| **Eject** volume (sidebar ⏏ button on removable/network volumes, context menu, ⌘E) | both | `POST /api/eject {"path"}` → darwin `diskutil eject <path>` (30 s), else 501; `/api/places` volume items gain `"ejectable":true`; SSE `places` updates the sidebar |
| **Connect to Server…** (⌘K, Go menu, palette) | both | dialog `.modal[data-modal="connect"]` (`#connect-url`, recent servers list `.connect-recent`, `#connect-go`); `POST /api/connect {"url"}` → validate scheme ∈ smb, afp, nfs, ftp, http, https (WebDAV), vnc → darwin `open <url>` (Finder/NetAuth mounts and asks for credentials; the new volume appears via SSE `places`); recent servers stored in settings key `recentServers` (max 10) |
| **iCloud status** | both | Entry `"cloud":"cloud"` (not downloaded: `SF_DATALESS` stat flag 0x40000000) or `"cloud":"local"` (inside iCloud Drive and downloaded); omitted elsewhere. Cloud badge in Name column/tiles. Context menu "Download Now" / "Remove Download" → `POST /api/cloud {"action":"download"|"evict","paths"}` → darwin `brctl download|evict <path>` |

### 15.4 Spotlight search
* `/api/search` gains `content=1` (search inside files) and `engine=auto|spotlight|walk` (default auto). Response adds `"engine":"spotlight"|"walk"`.
* darwin auto: `mdfind -onlyin <path> -name <q>` (names) or `mdfind -onlyin <path> <q>` (contents & metadata), 10 s timeout, results filtered (under path, hidden rule, not inside packages unless asked), stat'ed into Entries, `limit` respected. Name search falls back to the walk when mdfind is missing/fails or returns 0 results (unindexed volume); content search without Spotlight → 501 `{"error":"Content search needs Spotlight"}`. Archive paths always walk. Test hook: `$STROM_MDFIND` = path of a fake mdfind.
* UI: search field gets a scope toggle `#search-scope` with options Names / Contents (`.scope-opt[data-scope="names|contents"]`), remembers choice; results header shows "via Spotlight" when engine=spotlight.

### 15.5 Native bridge protocol (native.js ↔ Swift)
* JS → Swift: `webkit.messageHandlers.strom.postMessage({cmd, rid?, ...})`. Replies: Swift calls `window.stromNative._reply(rid, result)`. Promise helper `stromNative.call(cmd, data)`.
* Commands: `ready`, `close-window` (existing); `pasteboard-write {paths}` → `{changeCount}`; `pasteboard-read` → `{changeCount, paths}`; `drag-out {paths}` (no reply; Swift starts the session on the next mouseDragged); `open-with-list {path}` → `{apps:[{name, path, icon (PNG data URL 32 px), isDefault}]}`; `open-with {paths, app}` → `{ok}`; `open-with-other {paths}` → `{ok}`; `share {paths, x, y}` → `{ok}`.
* Swift → JS (evaluateJavaScript): `stromNative.dragOver(x, y, internal, copy)` → highlights target, returns `{dir}` or null; `stromNative.dragExit()`; `stromNative.drop(paths, x, y, internal, copy)` → starts the copy/move job, returns true/false. Coordinates are CSS px in the web view.

### 15.6 As built / review notes (v0.6.0)
* Drop target operation honours the source's `draggingSourceOperationMask` (copy → generic → move order); refused drops clear the highlight.
* The click that the synthetic mouseUp produces after a drag-out is swallowed by a one-shot flag (not a time window).
* ⌘V after Strom's own Cut stays a move even if a clipboard manager rewrote the pasteboard with the same files.
* Paste availability is checked once at launch in the native app.
* Race fix: `refresh()`, search and tag search drop answers whose folder is no longer the current one (a refresh overlapping a navigation shared the new seq but the old path).
* Known minor gap: an external drop onto the folder the files already come from is highlighted and then ignored (Swift reports success).

---

## 16. v0.7 — Automation: Shortcuts, Finder Services, URL scheme, folder rules

**Decision (user, 2026-11-21):** implement the recommended order once v0.6 is done: (1) `strom://` URL scheme + Finder Service, (2) Shortcuts actions via App Intents (native shell built with `xcodebuild`), (3) folder rules, (4) Dock menu + global hotkey; plus better Shortcut/script actions. File-level automation only.

### 16.1 URL scheme `strom://` (native app; `CFBundleURLTypes`)
| URL | Effect |
|---|---|
| `strom://open?path=<p>` | open folder `p` in a new tab (file → open its folder and select it) |
| `strom://reveal?path=<p>` | select item in its folder |
| `strom://search?path=<dir>&q=<q>[&contents=1]` | search in `dir` |
Paths may start with `~`. **No URL may run actions, scripts, shortcuts or modify files** (any web page could trigger a URL). Handled in Swift (`application(_:open:)` receives non-file URLs) → JS `stromNative.run('open-path'|'reveal-path'|'search', arg)`. `strom-cli` keeps working.

### 16.2 Finder Service "Open in Strom"
`NSServices` in Info.plist: menu item "Open in Strom", `NSMessage = openInStrom`, `NSSendFileTypes = [public.folder, public.item]`, `NSRequiredContext = {}`; handler `@objc func openInStrom(_ pboard: NSPasteboard, userData: String, error: AutoreleasingUnsafeMutablePointer<NSString>)` on `NSApp.servicesProvider`; `NSUpdateDynamicServices()` at launch. Appears in Finder › right-click › Services / Quick Actions (may need enabling once in System Settings › Keyboard › Keyboard Shortcuts › Services).

### 16.3 Shortcuts actions (App Intents)
* Native shell built with **`xcodebuild`** from `macos/Strom.xcodeproj` (one macOS app target "Strom", Swift sources in `macos/Sources`, links AppKit, WebKit, AppIntents, UniformTypeIdentifiers; deployment target **macOS 13.0** — App Intents' minimum) so Xcode's *Extract App Intents Metadata* step produces `Metadata.appintents`. `build-mac.sh` copies the built `Strom` executable + `Metadata.appintents` (and any other Resources the build produced) into the bundle it assembles. Fallback when `xcodebuild` fails or only Command Line Tools exist: the current `swiftc` build without Shortcuts actions (warn).
* Intents run inside the app (launched in the background by Shortcuts if needed) and talk to its own server over HTTP (127.0.0.1, token) — wait up to 10 s for the server. Files in/out as `[IntentFile]` (use `fileURL`; error if nil).
| Intent | Parameters → result |
|---|---|
| Open Folder in Strom | folder (file) → opens window/tab (`openAppWhenRun`) |
| Get Selected Files in Strom | → `[IntentFile]` (empty if no window) |
| Get Current Folder in Strom | → folder |
| Move Files / Copy Files | files, destination folder, if exists: Keep Both / Replace / Skip → resulting files |
| Rename Files with Mask | files, mask (Strom multi-rename syntax `[N] [E] [C] [YMD] …`), find/replace, regex flag, counter start/step/digits → renamed files (server-side mask engine, §16.6) |
| Compress Files | files, archive name → zip file |
| Extract Archive | archive, destination (default: next to it) → folder |
| Add Tags / Remove Tags | files, tag names → files |
| Find Files | folder, query, names/contents → files (Spotlight, §15.4) |
| Move Files to Trash | files → count (undoable in Strom) |
| Run Strom Action | action (dynamic options from `/api/actions`), files → output text |
App Shortcuts (pre-built phrases) aren't supported on macOS; the actions are used inside the user's own shortcuts, from Spotlight and in Shortcuts automations.

### 16.4 Folder rules (backend engine + Tools UI)
* Rules in `<app support>/rules.json` (0600, atomic). Rule: `{"id","name","enabled","folder","recursive":false,"match":"all"|"any","conditions":[{"field":"name"|"ext"|"kind"|"size"|"age"|"tag"|"added","op":"is"|"isNot"|"contains"|"startsWith"|"endsWith"|"matches"(glob)|"gt"|"lt","value":…}],"actions":[{"type":"move"|"copy"|"rename"|"tag"|"untag"|"trash"|"extract"|"compress"|"shortcut"|"script","to":"~/Documents/Invoices/{YYYY}","mask":"[YMD] [N]","tags":["Red"],"shortcut":"Name","script":"script:file.sh","conflict":"keepboth"|"replace"|"skip"}],"applyTo":"new"|"all"}`. Date tokens in `to`/`mask`: `{YYYY} {MM} {DD} {ext} {name}` from the file's date added (fallback mtime).
* Engine: internal watcher subscriptions (independent of pages) on enabled rule folders + a scan every 5 min (age conditions) + on rule save; debounce 2 s and wait until a file's size is stable (downloads in progress, `.download`/`.crdownload`/`.part` ignored); a file a rule just produced is not re-processed by the same rule for 60 s (loop guard); max 500 files per run.
* Safety: never delete permanently (trash only, undoable); conflicts default keep both; every applied action records undo (one entry per rule run) and NotifyChanged; per-run log kept (last 500) with file, rule, action, result.
* Endpoints: `GET /api/rules` → `{"rules":[…]}`; `POST /api/rules {"rules":[…]}` (validate); `POST /api/rules/test {"rule":{…}}` → `{"matches":[{"path","actions":[{"type","target"}]}],"truncated"}` (dry run, no changes); `POST /api/rules/run {"id"}` → `{"processed","results"}`; `GET /api/rules/log` → `{"entries":[{"time","rule","path","action","target","error"?}]}`. SSE `{"type":"rule","rule","count"}` after a run (UI toast "Rule “Invoices” moved 3 files").
* Rules run while Strom runs. Shortcut/script actions use the existing actions runner and its safety rules.
* UI: Tools › **Folder Rules…** (`StromTools.open('rules')`, `.modal[data-modal="rules"]`): rule list with enable toggles (`.rule-row[data-id]`, `.rule-toggle`), editor (`#rule-name`, `#rule-folder`, conditions builder `.rule-cond`, actions builder `.rule-act`, `#rule-test` → preview table `.rule-preview-row`, `#rule-save`, `#rule-run`), log tab (`.rule-log-row`). Starter templates: "Screenshots → Pictures/Screenshots/{YYYY}-{MM}", "Downloads: archives → extract and trash archive", "Downloads older than 30 days → Trash", "PDF invoices → Documents/Invoices/{YYYY}".

### 16.5 Dock menu, global hotkey, Finder folder
* Dock menu (`applicationDockMenu(_:)`): New Tab, pinned folders, recent folders (pushed from the page via bridge `dock-items {pins, recent}`).
* Global hotkey (Carbon `RegisterEventHotKey`), setting `globalHotkey` (default off; choices in Settings › Advanced, e.g. ⌃⌥⌘S): shows Strom, or with ⇧ opens Finder's front window folder in Strom.
* Go › **Open Finder's Folder** (⇧⌘F): asks Finder (Apple Events, `NSAppleEventsUsageDescription` already present) for the front window's folder and opens it in a new tab.

### 16.6 Actions improvements + server-side rename mask
* `POST /api/rename/mask {"paths","mask","ext","find","replace","regex","matchCase","case","start","step","digits"}` → `{"items":[{"path","newName","conflict"?}]}` (preview) and with `"apply":true` → batchrename (one undo). Same syntax/semantics as tools.js multi-rename (tools.js switches to this endpoint so UI, rules and Shortcuts share one engine; keep a JS fallback only if the endpoint is missing).
* Shortcuts run from the Actions menu get the selection as input (`-i` per file) **and** `STROM_DIR`; if a shortcut/script prints file paths (one per line) on stdout or a shortcut outputs files (`shortcuts run -o <tmp>`), Strom selects the resulting files that exist.
* Keyboard shortcuts for actions: assign ⌃⌥1…⌃⌥9 to up to 9 actions in the Actions window (setting `actionKeys`).

### 16.7 As built (v0.7.0)
* **Done:** §16.1 URL scheme (Swift `handleStromURL`, `safePath`; JS `stromNative.run('open-path'|'reveal-path'|'search-in')`), §16.2 Service (`openInStrom:userData:error:`, `NSServices` written only for the native build), §16.4 rules engine + UI (as specified; templates start disabled), §16.5 Dock menu (items pushed by native.js `dock-items` when app.js emits `strom:quick` / `strom:recent` / `strom:settings`, and on blur), Open Finder's Folder (⇧⌘F, NSAppleScript; error −1743 → Automation hint), global hotkey (Carbon `RegisterEventHotKey`, setting `globalHotkey` = off | ctrl-opt-cmd-s | ctrl-opt-cmd-f | ctrl-opt-cmd-o, pushed by native.js `hotkey`; id 1 = show, id 2 = with ⇧ → Finder's folder), §16.6 actions `select` output and action keys ⌃⌥1–9 (Mac only; slot = position among usable actions in list order, independent of the selection).
* **Deferred: §16.3 App Intents.** They need `macos/Strom.xcodeproj` and `xcodebuild` (Metadata.appintents), which can't be verified without a Mac build. Until then Shortcuts integrate through `strom://` links (Open URLs), `strom-cli` (Run Shell Script) and shortcuts used as Strom actions and in folder rules.
* **Multi-Rename UI** keeps its instant client-side preview and applies through `/api/batchrename` (atomic, one undo step). `/api/rename/mask` is the same engine on the server for scripts/automation; differences from the JS engine are documented in `internal/fsapi/rename_mask.go`.
* Rules backend deviations (see `rules*.go`): folder existence checked only for enabled rules; manual/test runs ignore `applyTo`; per-rule in-memory memo (size+mtime) prevents re-processing unchanged items every 5 min; log kept in memory (last 500); "date added" = birth time on macOS, ctime on Linux.

---

## 17. v0.8 — Shortcuts, native Quick Look, history, workspaces, smart folders, sync, disk map, metadata, accessibility

Philosophy unchanged: file-level work only (no editors, remote connections, terminal, plugins). No network access. English UI. Every mutating operation goes through the existing ops/jobs paths and records undo.

### 17.1 Shortcuts actions (App Intents) — implements §16.3
As specified in §16.3 (xcodeproj + xcodebuild, deployment target 13.0, swiftc fallback without intents). Intent ↔ app communication: intents run in the app process; they call the app's own server (base URL + token known to AppDelegate). Selection/current folder come from the page via a new bridge query (`stromNative.query('selection'|'current')` → JSON) answered through WKWebView `evaluateJavaScript`. Mutating intents use the server API (so undo/jobs/refresh work). `scripts/build-mac.sh`: if `xcodebuild -version` works (full Xcode), build the native shell with `xcodebuild -project macos/Strom.xcodeproj -scheme Strom -configuration Release -derivedDataPath "$WORK/dd" ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO MACOSX_DEPLOYMENT_TARGET=13.0` and copy `Strom` + `Metadata.appintents` into the assembled bundle; else the swiftc path (target 12.0, intents compiled out with `#if canImport(AppIntents)` + `@available(macOS 13, *)`, warning printed). Info.plist LSMinimumSystemVersion follows the path used.

### 17.2 Native Quick Look (native app)
Space / ⌘Y / File › Quick Look in the native app open **QLPreviewPanel** (Quartz) instead of `qlmanage`: the web view posts `{cmd:'quicklook', paths:[…], index}`; AppDelegate becomes the panel's data source/delegate (acceptsPreviewPanelControl/beginPreviewPanelControl/endPreviewPanelControl on the window controller or app delegate in the responder chain). Arrow keys while the panel is open move the selection **in Strom** (panel forwards keyDown via `previewPanel(_:handle:)` → page `stromNative.qlMove(±1)` which selects the next/previous row and re-posts `quicklook` with the new list) — simplest acceptable alternative: the panel shows all selected items and pages through them itself. Space again or Esc closes. Source frame for the zoom animation optional. Browser mode keeps `/api/quicklook`.

### 17.3 Undo history panel
* `GET /api/undo` already returns `{items:[{id,label,time}]}` newest first. Add to each item `source` ("user" | "rule" | "action") and `paths` (≤ 5 affected paths, display only) — `RecordUndo` gains a variant `RecordUndoEx(label, source string, paths []string, fn)`; rules engine uses source "rule".
* `POST /api/undo {"id": N}` undoes **all entries newer than and including N**, newest first, stopping at the first error (response `{ok, undone:[labels], error?}`). Without id: unchanged (last entry).
* UI: Edit › **Undo History…** (⌥⌘Z) and command palette `undo-history` → `StromTools.open('history')`: list `.history-row[data-id]` (label, relative time, source badge, paths tooltip); selecting a row highlights it and all newer rows ("these N steps will be undone"); button `#history-undo`. Refreshes on SSE `changed`/`rule`.

### 17.4 Workspaces (named tab sets)
* Stored in settings domain as JSON under key `workspaces` (kind: json array, ≤ 50 items, each ≤ 20 tabs): `{id, name, dual:bool, panes:[{tabs:[{path, view?}], active:int}], created}`.
* API: `GET /api/workspaces` → `{workspaces}`; `POST /api/workspaces {workspaces}` → `{ok, workspaces}` (validation: names non-empty ≤ 80 chars, paths absolute, ids generated when missing).
* UI: sidebar section **Workspaces** (collapsible, below Pins) with `.ws-item`; context menu: Open (replaces current tabs after confirm if more than one tab open — setting "Open workspaces in a new window" not needed), Open in Addition (adds tabs), Update with Current Tabs, Rename, Delete. File › **Save Tabs as Workspace…** (⌥⌘S) `#ws-name` dialog. Command palette `workspace-save`, `workspace-open:<id>`. URL `strom://workspace?name=…` (native; JS command `open-workspace` with name arg — open only).

### 17.5 Smart folders (saved searches)
* Stored under settings key `smartFolders`: `{id, name, scope (path), query, contents:bool, kinds:[…], tags:[…], modifiedWithinDays:int|null, sizeMin:int|null}`.
* `GET /api/smart` → `{smart:[…], finder:[{name, path}]}` (finder = `~/Library/Saved Searches/*.savedSearch` files found; read-only); `POST /api/smart {smart}`; `GET /api/smart/run?id=…` or `?file=<.savedSearch path>` → same shape as `/api/search` results (`{entries, engine, truncated}`). Implementation: build an `mdfind` query (`kMDItemFSName`/`kMDItemTextContent`/`kMDItemContentTypeTree`/`kMDItemUserTags`/`kMDItemFSContentChangeDate`/`kMDItemFSSize`) with `-onlyin scope`; for `.savedSearch` use its `RawQuery` + `SearchCriteria.FXScopeArrayOfPaths` (plist via existing plist parser); Linux/no Spotlight: walk fallback for name/kind/size/date/tag conditions, contents → 501 like search.
* UI: sidebar section **Smart Folders** (`.smart-item`, Finder's saved searches listed below with a Finder badge); clicking shows the results as a search-result listing (existing search view, read-only path column); toolbar search "Save as Smart Folder" button `#search-save` when a search is active; editor dialog `StromTools.open('smart', {id})` with fields `#smart-name #smart-scope #smart-query #smart-contents` + kind/tag/date/size controls.

### 17.6 Folder sync (extends Compare Folders)
* `POST /api/sync/plan {left, right, mode:"mirror"|"update"|"two-way", recursive:true, hidden:false, content:false, deleteExtra:false}` → `{items:[{rel, op:"copy-right"|"copy-left"|"delete-right"|"delete-left"|"conflict"|"skip", reason, size, left?:Entry, right?:Entry}], summary:{copy:n, delete:n, conflicts:n, bytes:n}}`. mirror = make right equal left (deleteExtra decides deletions); update = copy newer/missing left→right only; two-way = newer wins both ways, both changed since… → `conflict` (no persistent state: conflict when both exist and differ and neither is newer by > 2 s tolerance — same rules as compare).
* `POST /api/sync/run {left, right, items:[{rel, op}]}` → `{job}`: runs as a job (progress, cancel) using existing copy/trash code; deletions go to the **Trash** (never permanent); one undo entry "Sync" covering copies (removes created files / restores replaced ones from Trash) where feasible — replaced files are trashed first so they can be put back. Paths validated inside left/right; archive (`!/`) paths rejected as targets.
* UI: in the Compare Folders dialog add `#cmp-sync` "Synchronize…" → sync view: mode select `#sync-mode`, `#sync-delete` checkbox, plan table `.sync-row` with checkbox per row and op arrow, summary, `#sync-run` (confirm when deletions > 0).

### 17.7 Disk usage map
* `GET /api/usage?path=…&depth=3` → `{path, size, items:n, children:[{name, path, size, dir:bool, children?}], truncated, elapsedMs}` — sizes = allocated blocks (st_blocks*512) to match Finder; does not cross into other volumes or follow symlinks; package dirs counted as one item but sized fully; hidden included; cached for 60 s per path; budget 30 s / 2 M entries → `truncated`. Runs as a cancellable request (context).
* UI: View › **Disk Usage** (or Tools) → `StromTools.open('usage', {path})`: squarified **treemap** on `<canvas>` (or absolutely positioned divs, `.usage-cell[data-path]`), breadcrumb `#usage-crumbs`, click folder = zoom in, ⌫/Up = zoom out, hover tooltip (name, size, %), side list of largest items `.usage-row` sorted desc with size bars; context actions on a cell: Reveal in Strom, Quick Look, Move to Trash (confirm; then refresh the map). Colours by kind (folder/image/video/audio/archive/app/other) with legend; accessible list view is the primary keyboard path.

### 17.8 Metadata in Multi-Rename and rules
* `POST /api/meta {paths:[…]}` (≤ 2000) → `{items:[{path, taken?: "2026-07-01T12:34:56", width?, height?, duration?: seconds, camera?, artist?, title?, album?, pages?}]}`. Sources: macOS `mdls -plist - -name kMDItemContentCreationDate -name kMDItemPixelWidth -name kMDItemPixelHeight -name kMDItemDurationSeconds -name kMDItemAcquisitionModel -name kMDItemAuthors -name kMDItemTitle -name kMDItemAlbum -name kMDItemNumberOfPages` (batched); stdlib fallbacks everywhere: EXIF DateTimeOriginal + Model parsed from JPEG/TIFF (minimal EXIF reader, no deps), image.DecodeConfig for width/height (jpeg/png/gif + existing decoders).
* Multi-Rename tokens (JS engine and `rename_mask.go`): `[T]` = date taken `YYYY-MM-DD` (falls back to modified date), `[TY] [TM] [TD] [Th] [Tm] [Ts]` parts, `[W]` width, `[H]` height, `[Dur]` duration `mm-ss` (h-mm-ss when ≥ 1 h), `[Cam]` camera model, `[Artist] [Title] [Album]`. Missing value → empty string. Multi-Rename fetches `/api/meta` once for the selection when the mask contains a metadata token (debounced; shows "Reading metadata…").
* Rules: condition fields `taken` (same ops as `added`), `width`, `height` (gt/lt numbers), `duration` (gt/lt seconds or `mm:ss`); tokens in move/copy/rename targets `{TY} {TM} {TD} {T}` (date taken, fallback modified). Template "Photos → Pictures/{TY}/{TY}-{TM}" (disabled by default).

### 17.9 Accessibility & keyboard (quality pass)
* Audit all UI with an automated check in smoke (axe-like subset written in the smoke script: every interactive element has an accessible name; no positive tabindex; dialogs have `role=dialog` + `aria-modal` + labelled title; focus moves into a dialog and returns to the invoker on close; list rows expose `aria-selected`; live regions for status/toasts).
* Main list: `role="grid"`/`listbox` with `aria-activedescendant` or roving tabindex; announce folder changes ("Documents, 24 items") via a polite live region; tree: `role="tree"` with `aria-expanded`, `aria-level`. Visible focus rings everywhere (`:focus-visible`). Respect `prefers-reduced-motion` and `prefers-contrast: more`. Native app: window/menus already AppKit; WKWebView exposes ARIA to VoiceOver.
* Full keyboard path for every feature (sidebar reachable by ⌥⌘S? → use ⌃F6-like "Move focus to next area" = F6 cycles address bar → sidebar → tree → list → preview).

### 17.10 Tests
smoke.py: history panel undo-to-N, workspaces save/open, smart folder create/run (walk fallback on Linux), sync plan + run (mirror with delete → items in trash dir), usage map renders + zoom + trash, Multi-Rename `[W]x[H]`/`[T]` tokens, rule with `taken`, accessibility checks (17.9), native QL bridge message. Go tests for every new endpoint. mac-check: xcodebuild path + Metadata.appintents present, `shortcuts list`-independent check that the app's intents are registered (skip if not determinable), QLPreviewPanel manual item.

### 17.13 Native as built (v0.8, Swift shell)
* **Build paths** (`scripts/build-mac.sh`, one `native shell: …` line says which one ran): full Xcode (`xcodebuild -version` works, `STROM_XCODEBUILD` ≠ 0) → `xcodebuild -project macos/Strom.xcodeproj -scheme Strom -configuration Release -derivedDataPath dist/.thin/xcode-dd ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO MACOSX_DEPLOYMENT_TARGET=13.0 build` (log `dist/xcodebuild.log`); `Contents/MacOS/Strom` and the whole built `Contents/Resources` (→ `Metadata.appintents`) are copied into the assembled bundle; `LSMinimumSystemVersion` 13.0. Otherwise (Command Line Tools only, xcodebuild failure, `STROM_XCODEBUILD=0`) → swiftc as before, target 12.0, `-D STROM_NO_INTENTS -framework Quartz`; the intents are compiled out (`#if canImport(AppIntents) && !STROM_NO_INTENTS`), `LSMinimumSystemVersion` 12.0. build-mac.sh still writes its own Info.plist and signs the bundle afterwards.
* **Xcode project** `macos/Strom.xcodeproj` (hand-written, objectVersion 56): one app target "Strom" (group `Sources` → `macos/Sources/*.swift`), frameworks AppIntents, Cocoa, Quartz, UniformTypeIdentifiers, WebKit; `GENERATE_INFOPLIST_FILE`, bundle id `cz.strom.app`, deployment 13.0, Swift 5 mode, no signing / hardened runtime (build-mac.sh signs); shared scheme `Strom`. New Swift files must be added to the project (sources list) as well.
* **Server access for intents**: `StromServerInfo.shared` (lock-protected base URL + token; AppDelegate.swift). The token is read from the `strom-token` meta tag of the server's index page right after `STROM_URL=` (5 tries); intents wait up to 10 s for it (`wait(timeout:)`). Calls send `X-Strom-Token`; query strings encode `+`.
* **Intents** (`Intents.swift`, all `@available(macOS 13, *)`): Open Folder in Strom (`openAppWhenRun`, page command `open-path`), Get Selected Files / Get Current Folder (page query, below; archive members and missing paths dropped), Move Files / Copy Files (`POST /api/jobs` kind move/copy with `conflict` keepboth/replace/skip, polled every 200 ms via `GET /api/jobs/{id}`; result = `results[].target`), Rename Files with Mask (`POST /api/rename/mask` … `apply:true`; result = `paths`; parameters mask/ext mask/find/replace/regex/start/step/digits), Compress Files (job compress next to the first file; result = `job.path`), Extract Archive (job extract mode folder; default destination = next to the archive), Add Tags / Remove Tags (`POST /api/tags/set`; Finder colour names get their colour), Find Files (`GET /api/search` path/q/content=1/limit=1000), Move Files to Trash (`POST /api/trash`, returns the count), Run Strom Action (`DynamicOptionsProvider` = names of usable actions from `GET /api/actions`; run by name via `POST /api/actions/run`, never `confirmed`; non-zero exit → error with stderr). Errors are `LocalizedError`s with the server's message. A job that stops on a conflict (`waiting`) is reported as an error (intents never use `ask`).
* **Page query bridge**: Swift `AppDelegate.queryPage(kind)` → `evaluateJavaScript("stromNative.query(kind)")`; `kind` ∈ `selection` → `{"paths":[…]}`, `current` → `{"path": p|null}`; answers are JSON strings (evaluateJavaScript doesn't await promises). Intents wait up to 10 s for the page's `ready`.
* **Quick Look** (`QuickLook.swift`): `QuickLookController` is the panel's data source and delegate. app.js `quickLook()` calls `stromNative.quicklook(paths, index)` when the bridge exists (index = focused item) → `{cmd:'quicklook', paths, index}` toggles the panel; `{…, refresh:true}` (from `qlMove`) only updates an open panel. Panel control: `StromWebView` (first responder) and `AppDelegate` override `acceptsPreviewPanelControl/begin…/end…` and forward to the controller (StromWebView passes to WebKit's own implementation when Strom doesn't want the panel and WKWebView implements it). Keys in the panel: one item → ←/↑ and →/↓ call `stromNative.qlMove(∓1/±1)` (selects the neighbouring row of the current listing, re-posts with `refresh`); several items → the panel pages itself; Space/Esc close; a page reload closes the panel; closing returns focus to the main window. Archive members fall back to `/api/quicklook`.
* **Menus**: Edit › Undo History… ⌥⌘Z (`undo-history`), File › Save Tabs as Workspace… ⌥⌘S (`workspace-save`), Tools › New Smart Folder… (`tool-smart`), Synchronize Folders… (`tool-sync`), Disk Usage… (`tool-usage`). **URL** `strom://workspace?name=<n>` → page command `open-workspace` (name trimmed, 1–80 chars, no control characters; native.js uses `strom.openWorkspace(name)` if the frontend provides it, else looks the name up in `/api/workspaces` and runs the palette command `workspace-open:<id>`; unknown name → toast). Open only, like the other links.
* **Tests**: smoke `v0.8 Native bridge: query, Quick Look, qlMove, open-workspace` (simulated message handler); mac-check v0.8 section (build path, `Metadata.appintents` contents, AppIntents/Quartz linkage, `strom://workspace`, manual Shortcuts/Quick Look items).
* **Not verified on this Linux box** (no Swift toolchain): every Swift change compiles only on the Mac; see the review notes in the v0.8 report for the API lines to check first.

### 17.11 Backend as built (v0.8)
Files (all `internal/fsapi`): `core.go` (undo), `workspaces.go`, `smart.go`, `sync.go` (+ job kind `sync` in `jobs.go`/`jobs_run.go`), `usage.go` + `usage_stat_unix.go` (darwin‖linux) / `usage_stat_other.go`, `meta.go`, `meta_exif.go`, metadata tokens in `rename_mask.go`, rule fields/tokens in `rules.go`/`rules_exec.go`/`rules_engine.go`, settings kind `kindJSON` in `settings.go`; tests in `v08_test.go`.

* **Undo** — `GET /api/undo` items: `{id, label, time, source: "user"|"rule"|"action", paths: [≤5]}` (paths always an array). `RecordUndoEx(label, source, paths, fn)`; `RecordUndo` = source "user", no paths. Rules record with "rule"; file ops, jobs (incl. Sync) and batch/mask rename now pass their affected paths. No action currently records undo (actions run scripts/Shortcuts), so "action" is available but unused. `POST /api/undo {"id":N}` → 200 `{ok:true, undone:[labels newest first]}`; first failure → 409 `{ok:false, undone:[…], error:"Can't undo <label>: …"}` (the failing entry is removed like a plain undo; its still-undoable remainder is re-recorded as a new entry); unknown id → 404. Without id (no body, `{}` or `null`): unchanged (`{ok, label}`).
* **Settings** — new kind `kindJSON` (validator per key; stored without nulls). Keys `workspaces`, `smartFolders` (default `[]`) are validated by `/api/settings` too. Store limit raised to 512 KiB total; a single unknown key's value is still capped at 64 KiB (413).
* **Workspaces** — `GET /api/workspaces` → `{workspaces:[{id, name, dual, panes:[{tabs:[{path, view?}], active}], created}]}`; `POST {workspaces:[…]}` replaces the list → `{ok:true, workspaces}`; 400 `{error}` on: name empty / > 80 chars, > 50 workspaces, 0 or > 2 panes, `dual` without 2 panes, a pane with 0 or > 20 tabs (limit **per pane**), non-absolute path (`~`, `~/…` accepted; absolute paths are cleaned), view > 32 chars, duplicate/invalid id. Missing id → generated (`w` + 16 hex), missing/0 `created` → now (Unix ms); `active` clamped. Unknown fields are dropped.
* **Smart folders** — `GET /api/smart` → `{smart:[{id, name, scope, query, contents, kinds:[…], tags:[…], modifiedWithinDays:int|null, sizeMin:int|null}], finder:[{name, path}]}`; `POST {smart}` → `{ok:true, smart}`. Validation: name 1–80, scope absolute/`~` (default `~`, no `!/`), query ≤ 1000, kinds ∈ rule kind categories (image, video, audio, pdf, document, text, archive, diskimage, installer, application, code, folder; lowercased, deduped, sorted), ≤ 20 tags, modifiedWithinDays 1–36500 (0 → null), sizeMin ≥ 0, contents needs a query, at least one criterion; ≤ 100 smart folders. `GET /api/smart/run?id=…|file=…[&hidden=1][&limit=500]` → `{path, q, name, entries:[Entry], truncated, engine}` (search shape plus `name`). Criteria are AND-ed; kinds OR-ed; **tags OR-ed** (any of the tags). mdfind query: `kMDItemFSName == "*q*"cd` (contents: `(… || kMDItemTextContent == "*q*"cd)`), `kMDItemContentTypeTree == "<uti>"` (image/video/audio/pdf/archive/folder/application/text/code/diskimage/installer) or `kMDItemFSName == "*.<ext>"c` lists (document), `kMDItemUserTags == "t"cd`, `kMDItemFSContentChangeDate >= $time.today(-N)`, `kMDItemFSSize >= N`, run as `mdfind -onlyin <scope> <query>`. No mdfind / mdfind error / 0 results → walk (name contains, kind, tag, mtime ≥ start of today − N days, size: files only — folders and packages never match a size condition); contents without Spotlight → 501, mdfind error on contents → 502. `.savedSearch`: plist `RawQuery` (fallback `RawQueryDict.RawQuery`), scopes `SearchCriteria.FXScopeArrayOfPaths` (fallback `RawQueryDict.SearchScopes`; `kMDQueryScopeHome` → home, `kMDQueryScopeComputer[Indexed]`/`AllIndexed` → `/`, network scopes dropped, none → home) → `mdfind -onlyin s1 -onlyin s2 … RawQuery`; without Spotlight 501, mdfind error 502; `path` = first scope. Errors: unknown id 404, missing scope folder 404, neither id nor file 400, non-`.savedSearch`/> 1 MiB file 400.
* **Sync** — `POST /api/sync/plan {left, right, mode="mirror", recursive=true, hidden, content, deleteExtra}` → `{items:[{rel, op, reason, size, left?, right?}], summary:{copy, delete, conflicts, bytes}, truncated}`. "same" items are omitted. mirror: only-left/newer-left/newer-right/differ → copy-right (left wins), only-right → delete-right (deleteExtra) else skip; update: only-left/newer-left → copy-right, rest skip (deleteExtra ignored); two-way: only-left/newer-left → copy-right, only-right/newer-right → copy-left, differ (same date ±2 s, different size/content/kind) → conflict (deletions never in two-way). `size` = bytes copied (folder trees summed) or deleted. `POST /api/sync/run {left, right, items:[{rel, op}]}` → 202 `{id, job}` (job kind `sync`, label "Synchronizing “L” and “R”"). Copies first, then deletions; replaced targets and deletions go to the Trash; copied items keep the source mtime (a re-plan is empty); missing parent folders are created (the topmost counts as created for undo); `conflict`/`skip` rows are ignored (no result row). One undo entry "Sync": trashes created items if unchanged, puts replaced/deleted items back. 400 on: same/nested folders (also via symlinks), archive roots or targets, empty/duplicate/unclean/absolute/`..` rel, unknown op, a symlinked or non-folder parent component (re-checked while running).
* **Usage** — `GET /api/usage?path&depth=3[&refresh=1]` → `{path, name, size, items, dir, children:[{name, path, size, items, dir, package?, other?, children?}], truncated, elapsedMs, cached}`. depth 1–10 (else 400). Hard links counted once. Mount points (different st_dev) skipped. A folder with > 1000 children lists the 1000 largest plus `{name:"N more items", path:"", other:true}`. Cache 60 s per path+depth; also invalidated by NotifyChanged for an overlapping path (so Move to Trash from the map refreshes). Root may be a file. Archive paths 400.
* **Metadata** — `POST /api/meta {paths}` (≤ 2000, absolute; else 400) → `{items:[{path, taken?, width?, height?, duration?, camera?, artist?, title?, album?, pages?}]}` in request order (duplicates repeated). `artist` = kMDItemAuthors joined with ", " (EXIF Artist in the fallback). mdls batches 100 files with `mdls -plist - -name … <files>`; output split at `</plist>`; count mismatch → one mdls per file (unverified on a real Mac which of the two applies). mdls values win; empty fields are filled from the stdlib reader (JPEG/TIFF EXIF DateTimeOriginal → DateTimeDigitized → IFD0 DateTime, Model, Artist; png/jpeg/gif DecodeConfig; TIFF IFD0 ImageWidth/Length). No stdlib duration/title/album/pages. `$STROM_MDLS` test hook.
* **Rename tokens** — `[T]` (and `[TY] [TM] [TD] [Th] [Tm] [Ts]`, all) fall back to the modification time; `[W] [H] [Dur] [Cam] [Artist] [Title] [Album]` empty when unknown; "/" in metadata values becomes "-". `/api/rename/mask` reads metadata only when a mask uses one of these tokens.
* **Rules** — condition fields `taken` (is/isNot/gt/lt with YYYY-MM-DD/today/yesterday; an item without a date taken matches only `isNot`), `width`, `height` (gt/lt pixels), `duration` (gt/lt seconds or mm:ss / h:mm:ss); unknown values never match. Target/mask tokens `{T}` (YYYY-MM-DD) `{TY} {TM} {TD}` = date taken, fallback mtime. The rule template "Photos → Pictures/{TY}/{TY}-{TM}" lives in the frontend (tools.js RULE_TEMPLATES).

### 17.12 Frontend as built (v0.8, web UI)
Files: `web/static/app.js` (sidebar sections, workspaces/smart-folder logic, F6 areas, announcements, commands, undo-to), `tools.js` (dialogs `history`, `workspace`, `smart`, `usage`, sync view in `compare`, metadata tokens, rule fields), `tools.css`, `app.css`, `icons.js` (`i-history i-workspace i-smart i-sync i-usage`, `ft-smart ft-workspace`), `index.html` (`#preview` gets `tabindex=-1`), `scripts/smoke.py` (§17.10 checks, `A11Y_AUDIT`).
* **Command ids** (palette, native menus via `stromNative.run(id)`): `undo-history` (⌥⌘Z), `workspace-save` (⌥⌘S), `tool-smart`, `tool-sync` (Compare dialog opened directly in the sync view), `tool-usage` (current folder, or `ctx.target` folder), `open-workspace` (run(arg) = name; without arg it opens the palette with “Workspace: ”), plus generated `workspace-open:<id>` and `smart-open:<id>`. Hooks on `window.strom`: `undoItems() undoTo(id) workspaces() saveWorkspaces(list) tabSet() openWorkspace(nameOrId, mode) smartFolders() saveSmartFolders(list) openSmart(id) reloadUserSections()`. `refreshUndo()` dispatches `strom:undo` (detail = items) so the history panel follows SSE `changed`/`rule`.
* **Undo History** (`StromTools.open('history')`): listbox `.history-row[data-id][aria-selected]` (label, source badge for rule/action, relative time, ≤5 paths as text and tooltip); selecting marks it and all newer rows `.will-undo`; `#history-undo` “Undo N Steps” (confirm when N > 1) → `strom.undoTo(id)` → `POST /api/undo {id}`; a 409 shows how many steps were undone before the error. ↑/↓/Home/End/Enter on the list.
* **Workspaces**: loaded from `GET /api/workspaces` at start and on SSE `settings`; sidebar section `workspaces` (`.nav-item.ws-item[data-ws]`, rendered by `renderUserSections()` between Quick access and This Mac, hidden while empty, collapsible like the others). Click/Enter = Open (confirm when more than one tab is open; replaces both panes, switches dual mode to the workspace's, applies the active tab's `view`); context menu Open, Open in Addition (tabs of all panes appended after the active tab), Update with Current Tabs, Rename… (`open('workspace', {id})`), Delete (confirm). Save dialog `open('workspace')`: `#ws-name`, list of the tabs, a same-named workspace is replaced (“Replace”), `#ws-save`. Tabs are saved per pane (≤ 20, the server limit) with `view` = current view mode (views are global in Strom).
* **Smart Folders**: `GET /api/smart` at start and on SSE `settings`; sidebar section `smart` with `.smart-item[data-smart]` and Finder saved searches `.smart-item[data-smart-file]` + “Finder” badge (context menu: Open, Open in new tab, Edit…/Delete or Show in Finder). Running one navigates to its scope (`~` expanded; Finder searches: home) and shows `GET /api/smart/run` in the search view (`S.search = {q:'smart:id:<id>'|'smart:file:<path>', smart, smartName}`; breadcrumb “Smart Folder “name””, tab title = name, `ft-smart` icon); live refresh re-runs it (`listRequest`), history/tab restore re-run it through `runSearch`'s `smart:` prefix. `#search-save` (“Save” pill in the search breadcrumb, names/contents searches only) → editor `open('smart', {query, scope, contents})`; editor fields `#smart-name #smart-scope #smart-query #smart-contents`, kind chips `.smart-kind[data-kind]`, `#smart-tags` (any of), `#smart-date` (Any/1/7/30/90/365 days), `#smart-size` (“10 MB”, 1000-based), `#smart-save` (“Save and Show”), `#smart-delete`; client validation mirrors the server (criterion required, contents needs text).
* **Sync** (Compare dialog): `#cmp-sync` switches to the sync view (title “Synchronize Folders”), `#sync-back` returns; `#sync-mode` (remembered), `#sync-delete` (mirror only, remembered), `#sync-plan`; table `.sync-row[data-rel][data-op]` with a checkbox per row (copy/delete rows checked; conflict/skip rows disabled), op glyph + label, reason, size; summary line; `#sync-run` (confirm listing deletions) → `POST /api/sync/run` → polls `GET /api/jobs/{id}` (progress bar; the core jobs panel shows it too, kind `sync`), then re-plans (“already in sync”).
* **Disk usage** (`open('usage', {path})`): `GET /api/usage?depth=3` via `fetch` with an AbortController (closing the dialog cancels the walk). Squarified treemap of absolutely positioned `.usage-cell[data-path]` (two levels: big folders show their children inside, ≤ 1500 cells), colours by kind (folder/image/video/audio/archive/app/other) with legend, hover tooltip (name, size, %, items). Breadcrumb `#usage-crumbs`, zoom out button/⌫/←. Folders below the fetched depth are fetched on zoom and grafted into the tree. Side list `.usage-list` (listbox, the keyboard path) of `.usage-row` (dot, name, size, bar, %); ↑/↓, Enter/→ zoom in, ⌫/← zoom out, Space Quick Look, ⇧F10/context menu key = menu. Actions (`#usage-reveal`, `#usage-ql`, `#usage-trash`, also a small in-dialog menu on right-click): Reveal closes the dialog and `strom.reveal(path)`; Quick Look uses `stromNative.quicklook` in the native app, else `/api/quicklook`; Move to Trash confirms, `POST /api/trash`, reloads with `refresh=1` keeping the zoom. `ctx.onEscape` lets Esc close the menu first (generic hook in the modal framework).
* **Multi-Rename**: `[T] [TY] [TM] [TD] [Th] [Tm] [Ts] [W] [H] [Dur] [Cam] [Artist] [Title] [Album]` in the JS engine (same semantics as `rename_mask.go`: date fallback = modified, `/` → `-`, missing → empty, `[Dur]` mm-ss / h-mm-ss); `POST /api/meta` once per dialog (2000 paths per request) when the mask or extension field contains one of them; the status shows “Reading metadata…” and Rename waits. Token buttons `[T]`, `[W]x[H]`, `[Dur]`, `[Cam]`.
* **Rules editor**: fields Date taken (is/is not/after/before), Width/Height (px, greater/less), Duration (sec or mm:ss, longer/shorter); hint lists `{T} {TY} {TM} {TD}`; template `photos` “Photos → Pictures/{TY}/{TY}-{TM}” (folder ~/Downloads, kind image; disabled like all templates until enabled).
* **Accessibility (§17.9)**: the existing ARIA (grid + `aria-activedescendant`, tree with `aria-level`/`aria-expanded`, `role=dialog` + `aria-modal` + title, live toast/status) passed the new audit; fixes: tag items get `aria-level`, leaf tree nodes no longer carry `aria-expanded`, polite announcements through `#sr-live` (“Documents, 24 items”, search result counts, smart folder results, F6 area names). F6/⇧F6 cycle address bar → sidebar → list(s) → preview (only when shown); in dual mode ⌃F6 (plain F6 = move to other pane). `smoke.py` `A11Y_AUDIT`: interactive elements have accessible names, no positive tabindex, named grids/trees/listboxes/tables/toolbars/regions, dialogs with role/aria-modal/title and focus inside, rows/options with `aria-selected`, tree items with `aria-level` (+ `aria-expanded` when expandable), live regions `#toast #sr-live #status`; run on the main window and 11 dialogs, plus focus return to the list after Esc.
* **Deferred / limits**: no preview of an unsaved smart folder (the run endpoint takes only an id or a file); workspace tabs don't keep history, sort or search; the treemap is DOM-based (no canvas) and draws at most two levels; conflict rows in the sync plan can't be resolved there (use the comparison's Copy to Left/Right).


---

## 18. (dropped) Expected Files
Proposed for v0.9 and dropped by the product owner before implementation.

---

## 19. v1.0 — Strom Mind: a self-evolving meaning layer, LLM-native

**Goal.** Semantics and order are the pain: a tree forces each file into one place and one meaning. Strom 1.0 adds a *meaning layer* over the file system — a graph of files, entities and relations that Strom builds and keeps evolving from what you do, that you steer by accepting/rejecting proposals, and that people **and LLMs** (Claude via MCP, any model via Ollama) can use. Files never move on disk unless the user accepts a move; every change is undoable.

Principles: local first (default models via **Ollama on localhost**; Apple on-device or a built-in lexical engine as fallbacks; cloud models opt-in per folder). Strom still opens no listening port beyond its existing 127.0.0.1 server; outgoing connections only to localhost model servers and to cloud providers the user enabled. English UI. Stdlib-only Go.

### 19.1 Data model (internal/mind)
Store: `ConfigDir/mind/` — `graph.json.gz` (snapshotted, written atomically, ≤ every 30 s when dirty) + `events.log` (append-only JSONL of observations, rotated at 20 MB) + `vectors.bin` (float32 embeddings, keyed by file id; dims recorded per model).
* **Node kinds:** `file` (id = stable file key: dev+inode on darwin/linux with path as fallback; path, name, kind, size, mtime, summary?, lang?), `folder`, `entity` (types: `customer|project|person|topic|year|doctype`, name, aliases), `cluster` (computed group with a label).
* **Edge kinds (weighted 0..1, with `source`: observed|inferred|user|llm, `evidence` list, `updated`):** `in` (file→folder, from disk), `about` (file→entity), `co_used` (file↔file, opened/edited within the same 30-min session), `moved_like` (folder↔folder, files flow between them), `similar` (file↔file, embedding cosine ≥ threshold), `version_of` (file→file, name stem + time + size), `derived_from` (export/attachment/download origin via kMDItemWhereFroms, conversions done in Strom), `linked` (user typed link with label), `belongs` (file→cluster).
* **Decay:** observed/inferred edge weight decays with half-life 90 days unless reinforced; edges < 0.05 are pruned; user edges never decay.
* **Scope:** the user chooses watched roots in Settings › Intelligence (default: ~/Documents, ~/Desktop, ~/Downloads); hidden files, packages' contents, node_modules/.git/build dirs, and > 200k files per root are excluded (configurable ignore globs).

### 19.2 Observation (what feeds the graph)
* Strom's own operations (open, reveal, move, copy, rename, tag, rules, sync) → events.
* File-system watcher over watched roots (existing watcher, internal subscription) → created/changed/deleted/renamed.
* macOS metadata (darwin, batched, low priority): `kMDItemLastUsedDate`, `kMDItemWhereFroms`, `kMDItemUseCount` via `mdls`/`mdfind` for co-use sessions across apps (files whose last-used dates fall within the same 30-min window → `co_used`).
* Never reads file contents unless the folder's privacy level allows AI and the file type is text-extractable (txt/md/csv/json/xml/html/rtf/pdf via `mdls kMDItemTextContent`/`textutil`/`pdftotext` when available; Linux: plain text only). Max 20 KB of text per file.

### 19.3 Understanding (inference pipeline, background, budgeted)
Queue with priorities: new/changed files first, then backlog. Runs only when allowed by the **load policy** (default: full speed on power + idle > 60 s; on battery only new files, ≤ 1 item / 5 s; pausable). Steps per file:
1. **Entities (rules, always on, no model):** from path segments, name tokens, dates (`2026`, `2026-11`), known entity dictionary (user-confirmed entities + aliases), patterns (project codes like `[A-Z]{2,}-\d+`, customer names learnt from folder names under configured "customer roots"). Produces `about` edges with source `inferred`.
2. **Embedding:** provider's embedding model (Ollama tier default) over `name + path + first text`; fallback built-in **lexical engine** (hashed TF-IDF 512-dim, deterministic, no model) so the feature works everywhere and in tests.
3. **Summary + entity extraction (LLM, optional):** small chat model with a strict JSON schema prompt → 1-sentence summary, doctype, entities with types; validated; never invents files.
4. **Edges:** similar (top-5 neighbours ≥ 0.82 cosine), version_of, derived_from.
5. **Clustering (periodic, ≤ hourly):** label-propagation/community detection over weighted graph → clusters; cluster labels from top entities (LLM can rename with a short prompt). Stable cluster ids across runs (match by Jaccard ≥ 0.6).

### 19.4 Proposals, learning, explanation
* **Proposal kinds:** `link` (file about entity / belongs to cluster), `entity` (new entity from repeated tokens), `merge` (two entities are the same), `name` (rename to match the folder's naming pattern; pattern learnt from siblings), `place` (move file to the folder where similar files live — never automatic), `cluster` (new project detected: "these 40 files form 'Bosch SOW 2026'"), `version` (collapse versions, trash older copies → Trash only).
* Each proposal: `{id, kind, title, detail, targets, confidence, evidence[], createdBy: "rules"|"model:<name>"|"gardener"}`. Inbox in the UI; accept → applies (graph change, or file op through existing ops with undo); reject → negative example (stored; similar proposals suppressed, weights adjusted); "never for this folder".
* **Learning:** per proposal kind and per feature (token, folder, entity) keep accept/reject counts → logistic confidence adjustment; thresholds adapt so the inbox stays small (target ≤ 10 open proposals).
* **Why is this here?** For any file/edge: human-readable explanation from evidence ("same project code PYCH-12 · opened together with Contract.pdf 3× · you accepted a similar link on 2 Nov").

### 19.5 Views
* **Meaning tree** (sidebar section "Meaning", next to the disk tree): computed hierarchy Clusters/Entities → sub-entities → files; virtual (italic), multi-parent allowed; user can **pin** (freeze) a branch, rename a cluster, hide one. Clicking a file reveals it on disk in a new tab or opens a *virtual folder* listing (read-only listing of real files from many places, normal file ops apply to the real files).
* **Focus mode / re-centering:** "Related" panel (right side, toggle ⌥⌘R) for the selected file: contexts (entities/clusters), versions, derived, co-used, similar — each with "why".
* **Entity pages:** virtual folder for an entity with timeline grouping (by month), filters by doctype.
* **Proposals inbox** (toolbar badge + sidebar item).
* **Ask** (⌘⇧Space inside Strom, or the search field in "Ask" mode): natural-language query → structured graph query (LLM converts to JSON filter: entities, doctypes, date range, text) → results as a virtual folder; without an LLM, keyword + entity search.

### 19.6 Context packs (LLM handoff)
`Make Context Pack…` for a selection, an entity, a cluster or an Ask result → folder `~/Documents/Strom Context Packs/<name> <date>/` containing `CONTEXT.md` (purpose, list of files with path, summary, entities, dates, relations, timeline) + optional copies or symlinks of the files (setting: none / symlinks / copies ≤ 50 MB) + `context.json` (machine-readable). Also "Copy as Context" (CONTEXT.md to the clipboard). Packs are read-only artifacts; Strom never sends them anywhere by itself.

### 19.7 MCP server (Claude and other agents)
`strom-server --mcp` speaks **MCP over stdio** (JSON-RPC 2.0; protocol version negotiated, support "2025-06-18" and earlier "2024-11-05"; capabilities: tools, resources). It connects to the running Strom (instance.json + token; starts Strom headless if none is running) and exposes:
* Tools (read): `strom_search` (text/semantic/entity filters), `strom_ask` (natural language → results), `strom_related` (path), `strom_explain` (path), `strom_entities` (list/filter), `strom_entity` (name → files + timeline), `strom_clusters`, `strom_recent_changes` (since), `strom_context_pack` (create pack, returns CONTEXT.md text + folder path), `strom_list` (folder listing), `strom_read_summary` (path → summary/metadata, never full binary content).
* Tools (write, gated): `strom_propose` (agent submits proposals into the inbox — never applies directly), `strom_open` (reveal in Strom UI). A setting "Allow agents to apply accepted-by-me proposals" does not exist in 1.0: agents can only propose; the user accepts in Strom.
* Resources: `strom://entity/<name>`, `strom://cluster/<id>`, `strom://pack/<name>` (CONTEXT.md).
* Scope: only watched roots; privacy levels respected (folders with "no AI" are invisible to MCP; "local only" folders are visible to MCP only if the setting "Allow MCP clients for local-only folders" is on — default **off**, since an MCP client may be a cloud model).
* Settings › Intelligence › Agents: shows the exact config snippet for Claude Desktop / Claude Code (`claude mcp add strom -- /Applications/Strom.app/Contents/MacOS/strom-server --mcp`) and a "Copy" button; a button "Add to Claude Desktop" edits `~/Library/Application Support/Claude/claude_desktop_config.json` only after a confirmation dialog showing the diff (backup written first).

### 19.8 Model providers & Intelligence settings
* Providers: `ollama` (default; base URL `http://127.0.0.1:11434`; models listed via `/api/tags`; chat via `/api/chat` with `format` JSON schema; embeddings via `/api/embed`; `keep_alive: "5m"`; pulls via `/api/pull` with progress), `apple` (on-device model through the native shell bridge on macOS 26+/Apple Silicon — optional; capability flag), `openai-compatible` (LM Studio, llama.cpp server, custom; base URL + optional key), `anthropic` (Messages API; key), `openai` (key), `lexical` (built-in, embeddings + keyword only, always available).
* API keys: macOS Keychain via `security add/find-generic-password -s cz.strom.ai -a <provider>` (darwin); Linux/tests: file in ConfigDir with 0600.
* **Hardware tiers (auto, overridable):** detect RAM (`sysctl hw.memsize`) + Apple Silicon (`sysctl hw.optional.arm64`). Defaults (model names are settings, updatable):
  * 8 GB: fast `qwen3.5:4b`, smart `qwen3.5:4b` (gardener on demand only), embed `embeddinggemma`.
  * 16 GB: fast `qwen3.5:4b`, smart `gemma4:12b`, embed `qwen3-embedding:0.6b`.
  * ≥ 32 GB: fast `qwen3.5:4b`, smart `qwen3.8:27b`, embed `qwen3-embedding:0.6b`.
  * Intel: 8 GB tier models, indexing on power only.
* **Task routing:** tasks `embed`, `extract` (entities/summary), `label` (cluster names), `ask` (NL→query), `garden` (gardener) each map to provider+model, with a fallback chain (default: ollama → apple → lexical/off).
* **Privacy per folder:** `off` (no AI, not indexed beyond rules), `local` (default; local providers only), `cloud` (cloud providers allowed). Inherited down the tree; shown as a badge in the folder's Get Info. **Transparency log:** every model request (time, provider, model, task, file paths, bytes sent) in `mind/ai-log.jsonl`, viewable in Settings.
* **Load policy:** `on power & idle` (default) / `always` / `paused`; battery threshold; max CPU workers (default 1); cloud monthly token budget.
* First-run onboarding card in the Meaning section: detects Ollama (running / installed / missing → link text "Install Ollama from ollama.com" — no download by Strom), shows recommended models for this Mac with sizes, "Download" uses Ollama's pull API with progress; "Use without models" (lexical only).

### 19.9 Gardener
Periodic (default weekly, or "Run now") review by the `garden` model over a compact graph digest (clusters, entities, top proposals rejected/accepted, naming patterns, orphan files) → returns proposals in the JSON schema of §19.4 (validated: only existing ids/paths; max 20 per run). Results go to the inbox marked "Gardener". Can use Claude only if the user picks a cloud provider for `garden` and folders allow cloud.

### 19.10 HTTP API (internal, token-protected like the rest)
`GET /api/mind/status` (indexing progress, queue, provider health, tier) · `GET/POST /api/mind/settings` · `GET /api/mind/models` (provider models, recommended, installed) · `POST /api/mind/pull {model}` (job) · `GET /api/mind/tree` (meaning tree) · `GET /api/mind/node?id=|path=` (node + edges + why) · `GET /api/mind/related?path=` · `GET /api/mind/entity?name=` · `GET /api/mind/entities?q=` · `POST /api/mind/link {from,to,label}` · `DELETE /api/mind/link` · `POST /api/mind/pin {cluster|entity, pinned}` · `POST /api/mind/rename {id,name}` · `GET /api/mind/proposals` · `POST /api/mind/proposals/{id}/accept|reject` · `POST /api/mind/ask {q}` · `POST /api/mind/pack {...}` · `POST /api/mind/garden` (job) · `GET /api/mind/log` · `POST /api/mind/reindex {path?}` · `POST /api/mind/privacy {path, level}` · SSE `{type:"mind", what:"progress|proposals|graph"}`.

### 19.11 iPhone (Continuity)
* **Import from iPhone** (native): File menu and folder context menu → *Take Photo*, *Scan Documents*, *Add Sketch* via AppKit Continuity Camera (`NSMenuItem` with the system "Import from iPhone" submenu / `NSServicesMenuRequestor` on the window's responder) → saved into the current folder (scan → PDF, photo → JPEG/HEIC) with name `{YYYY}-{MM}-{DD} Scan.pdf`, then indexed by Mind.
* **iPhone Inbox:** rule template "iPhone Inbox (iCloud Drive)": watches `~/Library/Mobile Documents/com~apple~CloudDocs/Strom Inbox`, asks Mind for the best place (`place` proposal) and files only when the user accepts (or after the user turns on "auto-file when confidence ≥ 0.9").

### 19.12 Release quality bar (1.0)
* Everything from 0.1–0.8 keeps working (smoke ≥ 84 existing checks + new).
* New smoke checks for every §19 feature with the **lexical provider and a fake Ollama server** (Python http.server in the smoke harness implementing /api/tags, /api/chat, /api/embed, /api/pull) — no real models required.
* Go tests: graph store (snapshot/restore, decay, pruning), entity rules, lexical embeddings determinism, clustering stability, proposals learning, privacy enforcement (no model request for `off`/`local`+cloud), transparency log, providers (httptest fakes for Ollama/Anthropic/OpenAI-compatible), MCP protocol conformance (initialize, tools/list, tools/call, resources/list/read, errors), context pack contents.
* check-strom.sh, mac-check.sh extended; version **1.0.0**; README rewritten as a product README (features, install, privacy, Intelligence, MCP); CHANGELOG; one-pager screenshot regenerated.

### 19.13 Mind core as built (internal/mind, internal/fsapi/mind_api.go)

**Package `internal/mind`** (stdlib only): graph store, observation, entity rules, lexical engine, inference queue, similar/version/derived edges, clustering, proposals + learning, explanations, meaning tree, entity pages, virtual listings, Ask fallback, context packs, gardener digest. `fsapi` creates one `Mind` per API lazily on the first request to one of the routes below, then it runs in the background (`Start`). Store `ConfigDir/mind/`: `graph.json.gz` (atomic, ≤ every 30 s when dirty), `events.log` (JSONL changes, rotated at 20 MB → `events.log.1`), `vectors.bin` (`"SMV1"`, per record id, model id, dims, dense or sparse float32), `roots.json` (scope settings below).

**Integration contract for internal/ai** (top of `internal/mind/models.go`): `type Models interface { Embed(ctx, path, texts) ([][]float32, modelID, error); ExtractJSON(ctx, path, task /*"extract"|"label"*/, system, user, schema, out) error /*ErrNoModel when none*/; Allowed(path) (ai, cloud bool) }`, `type LoadPolicy interface{ MayRun(priority int) bool }` (priorities `PriorityMaintenance=0`, `PriorityBacklog=1`, `PriorityNew=2`; called before every work item, may sleep to rate-limit; false → retry after 5 s, doubling up to 60 s while it stays false, since every check reads `pmset` and `ioreg`). Wiring: `mind.RegisterInitHook(func(*mind.Mind))` → `m.SetModels`, `m.SetLoadPolicy`, `m.SetAskConverter(func(ctx, q) (StructuredQuery, error))`, `m.SetStatusExtra(func() map[string]any)` (merged into status under `"ai"`). Also `m.Digest(max) GardenDigest`, `m.AddProposals([]Proposal, createdBy) ([]Proposal, error)` (≤ 20/call, validated, suppressed), `m.Query(StructuredQuery) ([]Result, error)`, `m.Dir()`, `m.Roots()`, `m.InScope(path)`. Defaults: `Lexical{}` (hashed TF-IDF 512-dim, model id `lexical:v1`, ExtractJSON → ErrNoModel, Allowed → (true,false)), always-run policy, keyword Ask. `Allowed(path)=false` ("off") → rules only: no text, no embedding, no extraction. `Embed` is also called with path `""` for the Ask/query text.

**Ids.** Files `f:<dev36>:<ino36>`, folders `d:<dev36>:<ino36>` (path fallback `f:p:<path>`); a path whose inode changed (atomic save) keeps its node (re-keyed). Entities `e:<type>:<tokens-joined-by-dash>` (e.g. `e:project:pych-12`, `e:customer:bosch`, `e:year:2026`, `e:doctype:invoice`), clusters `c:<n>` (stable across runs: Jaccard ≥ 0.6). Vanished items are kept 10 min (`gone`) so a move seen as delete+create keeps its identity.

**Pipeline as built.** Scan of the roots on start and every 6 h (hidden segments, ignore globs, symlinks and package contents skipped; `maxFilesPerRoot`), rescans of folders reported by `NotifyChanged`, Strom ops (`open`/`reveal` → co-use sessions of 30 min; `RegisterOpObserver`) and the internal watcher (roots + 60 most recently changed folders). darwin: every 30 min `mdfind` recently used files + `mdls` (`kMDItemLastUsedDate`, `kMDItemUseCount`, `kMDItemWhereFroms`) → co-use across apps, `derived_from` for local where-froms. Text (≤ 20 KB) only when `Allowed().ai`: plain text types everywhere; darwin also rtf/doc/docx/odt (`textutil`), pdf (`mdls kMDItemTextContent`, `pdftotext`). Rules: project codes `[A-Z][A-Z0-9]{1,9}-\d+` (UTF-/ISO-/IMG-… excluded), years 1990…next year (also `YYYY-MM`, `YYYYMMDD`), customer roots (first folder below a customer root), dictionary (n-grams ≤ 4 tokens of every non-year/doctype entity name and alias), doctype keywords (EN/DE/CZ) then extension. Embedding input = stem ×2 + folder name + text. Similar: top 5 ≥ 0.82 for model vectors, **≥ 0.70 for lexical vectors** (deviation: hashed vectors are sparser), candidates from a token index. Version: same name stem after removing markers (v2, rev3, final, draft, copy, Kopie, (1)…), same extension family, same folder (or stem ≥ 12 chars), size within 4× → `version_of` older → newest. Export: PDF next to doc/sheet/slides/text with the same stem and not older → `derived_from`. Decay: half-life 90 days applied daily to observed/inferred/llm edges (not `in`, `belongs`, user), pruned < 0.05; rules re-run on every scan, so true rule links stay. Clustering: hourly when the queue is idle; weighted label propagation over co_used/similar/version/derived/linked edges plus entity hubs (not year/doctype, weight 1/log2(2+n/4)) and weak folder hubs (0.3; not roots, ≤ 200 files); clusters 3…60 % of files; pinned clusters frozen; labels = dominant entities (+ dominant year), else common name token / folder; model `label` task may rename new clusters. Proposals: rules every 15 min; inbox keeps ≤ 10 rule proposals (lowest replaced), ≤ 30 incl. gardener/agent; adaptive threshold per kind 0.5 + 0.06·(rejected − accepted) ∈ [0.35, 0.9]; confidence adjusted logistically by kind and feature (`folder:`, `entity:`, `to:`, `dest:`, `pattern:`) stats; suppressed when the same signature was rejected, a feature was rejected ≥ 2× and never accepted, or "never for this folder". Generators: version (same folder), link (≥ 2 related files about an entity the file lacks), entity (word in ≥ 5 names in ≥ 2 folders), merge (same type, edit distance ≤ 1 or prefix), name (folder pattern `YYYY-MM-DD `, `YYYY-MM-DD_`, `YYYYMMDD_`, `YYYY-MM ` used by ≥ 70 % of ≥ 4 siblings), place (only files lying directly in a watched root or a folder named Inbox; similar/version/co-used files and entity folders vote, share ≥ 60 %), cluster (new unconfirmed clusters ≥ 5 files).

**HTTP API** (all JSON, token-protected; errors `{"error":msg}` with 400 validation, 404 unknown node/proposal, 403 agents where noted, 503 Mind unavailable). `Entry` = exactly the `/api/list` entry shape. MCP requests (`X-Strom-Client: mcp`) get results filtered to visible paths; routes marked *(user)* return 403 for agents.

Shared shapes:
* `Brief` = `{"id","kind":"file|folder|entity|cluster","type"?,"name","path"?,"count"?}` (count = files of an entity/cluster).
* `Node` = `{"id","kind","name","path"?,"ext"?,"fileKind"?,"size"?,"mtime"?(ms),"summary"?,"lang"?,"doctype"?,"lastUsed"?(ms),"useCount"?,"whereFroms"?,"idxAt"?,"gone"?,"type"?,"aliases"?,"confirmed"?,"origin"?,"label"?,"userLabel"?,"pinned"?,"hidden"?,"created"?}`.
* `EdgeView` = `{"kind":"in|about|co_used|moved_like|similar|version_of|derived_from|linked|belongs","from","to","other":Brief,"outgoing":bool,"weight":0..1,"source":"observed|inferred|user|llm","label"?,"count"?,"updated":ms,"why":string,"evidence":[{"kind","text","time"}]}`.
* `Context` = `Brief` + `{"weight","source","why"}`. `RelItem` = `{"id","path","name","weight","why","entry":Entry}`.
* `Proposal` = `{"id":"p12","kind":"link|entity|merge|name|place|cluster|version|watch-folder (1.1.2, §19.18)","title","detail"?,"targets":[node ids],"paths":[file paths of targets],"to"?,"entity"?:{"id"?,"name","type"},"dest"?,"newName"?,"label"?,"confidence":0..1,"evidence":[strings],"createdBy":"rules|gardener|model:<m>|agent:<name>|user","created":ms,"status":"open|accepted|rejected|failed|stale","decided"?:ms,"result"?,"features"?,"sig"?}`. Kind fields: link → targets=files + `to` (entity/cluster id) or `entity`; entity → `entity` + optional files; merge → targets=[keep, merged…] entities; name → one file + `newName`; place → files + `dest`; cluster → files + `label` (+ `to` existing cluster); version → [newest, older…] (accept = older to Trash).
* `Result` = `{"id","path","name","score","why","summary"?,"doctype"?,"mtime","size","entities":[names],"entry":Entry}`.
* `StructuredQuery` = `{"text"?,"entities"?:[names|aliases|ids],"doctypes"?:[names],"from"?,"to"?:"YYYY|YYYY-MM|YYYY-MM-DD" (inclusive, mtime),"folders"?:[paths],"limit"?:1..500 (100)}` — all filters AND; unknown entity → no results; text matches name/summary/folder/entity tokens (≥ half the words) or semantic cosine ≥ 0.35.
* Virtual listing = `{"path":"mind:<id>","parent":null,"virtual":true,"id","title","kind":"entity|cluster","type"?,"entries":[Entry] (newest first),"groups":[{"key":"2026-11","label":"November 2026","paths":[…]}],"doctypes":[{"name","count"}]}`.

Routes:
* `GET /api/mind/status` → `{"running","paused","scanning","roots":[…],"files","folders","entities","clusters","edges","indexed","queue":{"new","backlog","done"},"proposals":open,"embedModels":{"lexical:v1":n},"lastScan":ms,"lastCluster":ms,"ai"?:{…internal/ai}}`.
* `GET /api/mind/roots` → `{"settings":S,"defaults":S}`; `POST` *(user)* partial `{"roots"?,"ignores"?,"customerRoots"?,"maxFilesPerRoot"?,"packMode"?:"none|symlinks|copies","packDir"?}` → same shape; `S = {"roots":[abs],"ignores":[globs],"customerRoots":[abs],"maxFilesPerRoot":200000,"packMode":"none","packDir":"~/Documents/Strom Context Packs","learned":[],"never":[],"suggestFolders":true}` (the last three since 1.1.2, §19.18; GET also returns `"sources"`). Roots/customer roots/packDir accept `~/…`; ignore globs without `/` match any path segment, with `/` the whole path (`/x/**` = subtree). Changing scope purges out-of-scope nodes and rescans.
* `GET /api/mind/tree[?id=][&hidden=1]` → `{"id","nodes":[TreeNode]}`; `TreeNode = {"id","label","kind":"group|cluster|entity|file","type"?,"count","pinned"?,"hidden"?,"confirmed"?,"hasChildren","path"?,"children"?}`. Without id: groups `group:clusters|group:customer|group:project|group:person|group:topic|group:year|group:doctype` (empty ones omitted) with their first level (≤ 200, no files). With a group id: its children. With an entity/cluster id: sub-entities (lower type rank customer > project > person > topic > year > doctype, co-occurring on ≥ 30 % and ≥ 2 files; count = files shared with the parent; pinned entity → frozen list) followed by files (newest first, ≤ 200, `kind:"file"`, `path`). Multi-parent allowed.
* `GET /api/mind/node?id=|path=` → `{"node":Node,"why":string (files),"edges":[EdgeView] (≤ 200, strongest first),"entry"?:Entry}`.
* `GET /api/mind/related?path=|id=` → `{"node":Brief,"summary"?,"why","contexts":[Context] (clusters first, then customer→doctype),"versions":[RelItem],"derived":[RelItem],"coUsed":[RelItem],"similar":[RelItem],"linked":[RelItem]}` (missing files dropped).
* `GET /api/mind/why?path=|id=[&context=<node id|path|entity name>]` → without context `{"node":Brief,"why","contexts":[Context]}`; with context `{"why"}` (404 if unrelated). Why texts read like "project code PYCH-12 in the name · opened together with “Contract.pdf” 3× · you accepted a similar link on 2 Nov".
* `GET /api/mind/entity?name=|id=[&doctype=]` → `{"entity":EntityInfo,"related":[EntityInfo (count = shared files)],"clusters":[Brief],"listing":VirtualListing}`; `EntityInfo = {"id","name","type","aliases":[…],"count","confirmed","pinned","hidden","origin"?}`. `name` matches names and aliases.
* `GET /api/mind/entities?q=&type=&limit=` → `{"entities":[EntityInfo]}` (folded substring over name/aliases; entities without files omitted unless confirmed; by count).
* `GET /api/mind/clusters[?hidden=1]` → `{"clusters":[{"id","label","size","pinned","hidden","confirmed","entities":[names]}]}`.
* `GET /api/mind/list?id=|name=[&doctype=]` → virtual listing of an entity or cluster.
* `POST /api/mind/link` *(user)* `{"from":file id|path,"to":file|entity|cluster id, path or entity name,"label"?,"type"?}` → `{"ok":true,"edge":EdgeView}`; file→file = `linked` (label), →entity = `about` (unknown name + `type` creates a confirmed entity), →cluster = `belongs`; all `source:"user"`, never decay.
* `DELETE /api/mind/link` or `POST /api/mind/unlink` *(user)* `{"from","to","kind"?}` → `{"ok":true,"removed":n}` (default kinds linked/about/belongs/similar; removed machine about/belongs links are blocked from coming back).
* `POST /api/mind/pin` *(user)* `{"cluster"|"entity"|"id":id,"pinned":bool}` → `{"ok":true,"node":TreeNode}` (cluster: membership frozen; entity: children frozen).
* `POST /api/mind/hide` *(user)* `{"id","hidden":bool}` → `{"ok":true,"node":TreeNode}`.
* `POST /api/mind/rename` *(user)* `{"id","name"}` → `{"ok":true,"node":TreeNode}` (cluster label becomes user label + confirmed; entity: old name kept as alias; 400 if another entity has the name).
* `GET /api/mind/proposals[?status=open|accepted|rejected|failed|stale|all][&limit=]` → `{"proposals":[Proposal],"open":n}` (open: by confidence; others newest first).
* `POST /api/mind/proposals` `{"proposals":[Proposal-like: kind, targets (ids or abs paths), to/entity/dest/newName/label, title?, detail?, evidence?, confidence?],"createdBy"?}` → `{"added":[Proposal]}` (agents: createdBy forced to `agent:<name>`, targets must be visible; 400 when none is valid). Never applies anything.
* `GET /api/mind/proposals/{id}` → Proposal. `POST /api/mind/proposals/{id}/accept` *(user)* → `{"ok":true,"proposal","result":"Moved 1 item(s) to Bosch","paths":[new paths]}`; file proposals use the regular ops (undo journal "Move …", "Rename …", "Move to Trash …"); failure → status `failed`, `{"error","proposal"}` with the op's status code. `POST /api/mind/proposals/{id}/reject` *(user)* `{"never"?:"folder"|"folder-all"}` → `{"ok":true,"proposal"}`. `POST /api/mind/proposals/run` → `{"ok":true,"added":n}` (run generators now).
* `POST /api/mind/ask` `{"q","limit"?}` → `{"q","query":StructuredQuery,"converter":"model|keyword","results":[Result],"path":"mind:ask","virtual":true}`. Model converter (internal/ai) first; if it fails or finds nothing, the keyword converter (entity names/aliases as n-grams, doctype words EN/DE/CZ, years, "this/last year|month", "last week", "today", "yesterday"; rest = text).
* `POST /api/mind/query` StructuredQuery → `{"query","results":[Result]}`.
* `POST /api/mind/pack` `{"name"?,"purpose"?, exactly one of "paths":[…] | "entity":id/name | "cluster":id | "q":ask | "query":StructuredQuery, "mode"?:"none|symlinks|copies" (default setting), "dryRun"?:bool}` → `{"name","path"? (absent for dryRun),"markdown":CONTEXT.md,"files":n,"mode","copied":n,"warnings":[…]}`. Folder `<packDir>/<name> <YYYY-MM-DD>[ (n)]/` with `CONTEXT.md`, `context.json` (`{"format":"strom-context-pack/1","name","created","purpose","source":{"kind":"selection|entity|cluster|ask|query","value"?},"files":[{"path","name","size","mtime":"YYYY-MM-DD HH:MM","kind","doctype"?,"summary"?,"entities":[{"name","type"}],"why"?,"packPath"?}],"relations":[{"kind","from","to","label"?,"why"}],"timeline":[Group],"mode"}`), both read-only (0444), plus `files/` with symlinks or copies (copies ≤ 50 MB total, the rest skipped with a warning). ≤ 500 files. dryRun = "Copy as Context" (nothing written).
* `GET /api/mind/packs` → `{"packs":[{"name","path","created":ms}]}`; `GET /api/mind/pack?name=` → `{"name","markdown"}` (same path as the POST, one handler).
* `POST /api/mind/reindex` `{"path"?}` → `{"ok":true,"queued":n}` (re-runs inference for files under path / all).
* `POST /api/mind/recluster` *(user)* → `{"ok":true,"created":[cluster ids],"proposals":n}` (clustering + proposal run now).
* `GET /api/mind/changes?since=<ms>&limit=` → `{"changes":[{"time":ms,"op":"created|changed|moved|deleted|opened|linked","path","id"?,"from"?}]}` (in-memory ring, oldest first; also appended to events.log).
* `GET /api/mind/digest?max=` *(user)* → GardenDigest `{"generated","counts":{"file","folder","entity","cluster","edge"},"clusters":[{"id","label","size","entities","samples":[paths]}],"entities":[EntityInfo],"accepted":[{"kind","title","createdBy","date"}],"rejected":[…],"open":[…],"namingPatterns":[{"folder","pattern","share","files"}],"orphans":[paths],"folders":[{"path","files"}],"stats":{kind:{"acc","rej"}},"kinds":{kind: JSON shape hint}}`.
* SSE on `/api/events`: `{"type":"mind","what":"progress","files","indexed","queue":{…}}` (≤ 1/s), `{"type":"mind","what":"proposals","open":n}`, `{"type":"mind","what":"graph",…}` (after clustering, rescans of changed folders, user edits).

**Rule action `propose-place`** (folder rules, §19.11 iPhone Inbox): `{"type":"propose-place","autoFile"?:bool,"minConfidence"?:0..1 (default 0.9)}`. It indexes the item on demand, including items outside the watched roots (`Mind.PlaceCandidate` / `Mind.ProposePlace`). Dry run (`/api/rules/test`): `target` = suggested folder or `"No suggestion"`, nothing added. Run: adds a `place` proposal (`createdBy:"rule"`, threshold/inbox cap not applied, rejected ones stay suppressed); `target` = `"Proposal pN: <dest>"`. With `autoFile` and confidence ≥ minConfidence it accepts via `Mind.Accept` (regular move, its own "Move …" undo entry); `target` = new path and later actions see the moved item. No suggestion is not an error: the chain continues.

**MCP scoping (requests with `X-Strom-Client: mcp`).** Mind views take an optional `mind.Visible` filter (`fsapi.mindScope(r)` = `MCPVisibleFunc` for MCP, nil for the UI). With it, `/entities`, `/clusters`, `/tree`, `/entity` and `/list` count and list only visible files. Entities and clusters whose files are all hidden are omitted (404 when addressed directly). A machine-made cluster label that may come from hidden files is recomputed from the visible ones; user labels and entity names are kept. `/ask` and `/query` search only visible files. The question text reaches the converter/embedding, but hidden files' paths and text never do. `GET /api/mind/pack?name=` → 403 unless every file in the pack's context.json is visible. `POST /api/mind/pack` builds the pack from visible files only; if the pack folder itself is outside agent scope, the response omits `path` (the folder is still written for the user) and adds a warning. `markdown` carries the CONTEXT.md text. User-only routes stay 403 as listed above.

**Timeouts.** Model calls for one file are bounded by `mind.FileTimeout` (2 min); model failures fall back to lexical vectors / no extraction.

**fsapi hooks.** `RegisterOpObserver` (new; `platformCall` reports `open`/`reveal`), `RegisterChangeHook` → `Mind.ObserveDirs`, internal watcher subscription id `"mind"`, `API.Mind()` returns the instance (internal/ai may call it). File ops of accepted proposals: `mindOps` (move/rename/trash via `moveItem`/`renameItem`/`trashItem` + `recordMoveUndo`/`recordRenameUndo`/`recordTrashUndo` + `NotifyChanged`).

### 19.14 AI layer as built (internal/ai, internal/fsapi/ai_api.go)
Package `internal/ai` (stdlib only, does not import fsapi) implements §19.8/§19.9 and the NL→query part of §19.5. It wires itself into Mind with `mind.RegisterInitHook` (SetModels, SetLoadPolicy, SetAskConverter, SetStatusExtra) and into fsapi via `RegisterExtension` in `internal/fsapi/ai_api.go`. One `ai.Service` per mind directory (`ai.ForDir(ConfigDir/mind)`), shared by Mind's hook and the HTTP routes.

**Files** (all in `ConfigDir/mind/`, mode 0600, written atomically): `ai-settings.json` (the settings object below, merged onto the defaults when read, so partial files work; *not* the app settings store — it is nested, has its own validator and must never hold keys), `privacy.json` (`{"folders":{"/abs/path":"off|local|cloud"}}`), `ai-log.jsonl` (transparency log, rotated at 5 MB → `ai-log.jsonl.1`), `ai-usage.json` (`{"month":"2026-11","tokens":N}` cloud tokens this month), `keys.json` (Linux / tests / `STROM_AI_FILE_KEYS=1` only).

**API keys.** darwin: Keychain generic passwords, service `cz.strom.ai`, account = provider (`anthropic`, `openai`, `openai-compatible`), via `/usr/bin/security add-generic-password -U -s cz.strom.ai -a <provider> -l "Strom AI (<provider>)" -w <key>` / `find-generic-password … -w` / `delete-generic-password`. Tradeoff: `security` only takes the secret in argv (`-w <key>`), visible to same-user processes in `ps` for the fraction of a second the save takes; this happens only on the user's own Mac, only on save, never on read; the alternative (`security -i` reading commands from stdin) was not verifiable without a Mac. Keys are cached in memory after the first read (one Keychain access per launch). Elsewhere: `keys.json` 0600. Keys are never returned by any route (only `hasKey`), never logged, never put in the transparency log.

**Privacy enforcement** (in `ai.Service`, below every route and every Mind call): the most restrictive effective level over all paths of a request decides; a request without paths (an Ask question) uses the level of `/`. `off` → no provider at all (Mind's `Allowed(path)` → `(false,false)`, `Embed`/`ExtractJSON` → `ErrNoModel`/privacy error, Mind falls back to rules). `local` → cloud steps of the chain are skipped without any network request. Cloud providers: `anthropic`, `openai`, and `openai-compatible` unless its base URL is loopback (`127.0.0.1`, `::1`, `localhost`). Cloud requests also stop when the monthly `cloudTokenBudget` is used up (0 = unlimited).

**Graph-wide requests** (Ask vocabulary, gardener digest) are tied to `ScopePaths(roots)` = the watched roots that are not `off` plus every explicit `local` folder inside them; so a cloud model sees them only when every non-off root is `cloud` and no folder inside is `local`. Files in `off` folders are removed from the gardener digest (rule-derived entity names may still appear, to local models only). fsapi's MCP scope policy reads the AI layer's files directly (`privacy.json`, `ai-settings.json` → `mcp.allowLocalOnlyForMCP`), which the AI layer rewrites atomically on every change.

**Mind adapter** (`internal/ai/mindhook.go`): `Embed` returns model ids `"<provider>:<model>"` (e.g. `ollama:qwen3-embedding:0.6b`) or Mind's `lexical:v1` when the chain reaches `lexical`; failures wrap `mind.ErrNoModel` (Mind falls back to lexical/rules). `ExtractJSON` runs task `extract` or `label`. The gardener sends `m.Digest(200)` and hands validated proposals to `m.AddProposals(…, "gardener")`; the Ask converter sends the question with ≤ 200 known entity names, the doctypes and the roots, and validates entities (must be known), dates (`YYYY[-MM[-DD]]`) and folders (inside a root).

**Routing.** Each task (`embed`, `extract`, `label`, `ask`, `garden`) → `{provider, model, fallback[]}`; model `""` = the provider's default for the task's role (`embed`→embed, `garden`→smart, others→fast; ollama takes the tier models, others `providers.<p>.chatModel|smartModel|embedModel`). Fallback steps always use their default model. `lexical` in a chain means "built-in": for `embed` Mind's hashed TF-IDF vectors (model id `lexical:v1`), for chat tasks "no model" (rules only). Every chat answer is validated against the JSON-schema subset (type, properties, required, enum, items, maxItems, maxLength, minimum/maximum, additionalProperties:false) plus task checks (known ids/paths); an invalid answer is retried once on the same provider with the validation error as a hint, then the next step of the chain is tried. HTTP: per-request timeout 120 s (model list 5 s), one retry on network errors / 429 / 5xx, request ≤ 4 MB, response ≤ 16 MB, prompt ≤ 256 KB, cancellation via the request context. Ollama: `/api/chat` with `format` = schema, `stream:false`, `keep_alive:"5m"`, temperature 0; `/api/embed`; `/api/tags`; `/api/pull` (NDJSON stream). OpenAI/compatible: `/v1/chat/completions` with `response_format:{type:"json_schema",json_schema:{name,schema,strict:false}}`, `/v1/embeddings`, `/v1/models`, `Authorization: Bearer`. Anthropic: `/v1/messages` with `x-api-key`, `anthropic-version: 2023-06-01`, a single forced tool (`tool_choice:{type:"tool"}`) whose `input_schema` is the schema; no embeddings (falls back); `/v1/models`.

**Tiers.** `hw.memsize` + `hw.optional.arm64` via `/usr/sbin/sysctl -n` (darwin), `/proc/meminfo` MemTotal elsewhere (never "intel" off macOS). Intel Mac → `intel`; ≥ 31 GiB → `32gb`; ≥ 15 GiB → `16gb`; else `8gb`. Models per tier as §19.8 (`8gb`/`intel`: gardener on demand only; `intel`: no work on battery).

**Load policy** (`mind.LoadPolicy.MayRun(priority)`): `paused` → never; `always` → always; `power-idle` (default) → on power: everything when idle ≥ `idleSeconds` (HIDIdleTime from `ioreg -c IOHIDSystem`), else only `PriorityNew`; on battery (`pmset -g batt` says 'Battery Power'): only `PriorityNew`, ≤ 1 item / 5 s, nothing below `batteryThreshold` % (Intel: nothing). Off darwin: "on power, idle".

#### Routes (token-protected; JSON; errors `{"error": msg}` with 400/404/409/502)

`GET /api/mind/settings` →
```json
{"settings": {
   "providers": {
     "ollama":            {"enabled": true,  "baseURL": "http://127.0.0.1:11434", "hasKey": false},
     "apple":             {"enabled": true,  "hasKey": false},
     "openai-compatible": {"enabled": false, "baseURL": "http://127.0.0.1:1234", "chatModel": "", "smartModel": "", "embedModel": "", "hasKey": false},
     "anthropic":         {"enabled": false, "baseURL": "https://api.anthropic.com", "chatModel": "claude-haiku-4-5", "smartModel": "claude-sonnet-4-5", "hasKey": false},
     "openai":            {"enabled": false, "baseURL": "https://api.openai.com", "chatModel": "gpt-5-mini", "smartModel": "gpt-5", "embedModel": "text-embedding-3-small", "hasKey": false},
     "lexical":           {"enabled": true,  "hasKey": false}},
   "tier": "auto",                                   // auto | 8gb | 16gb | 32gb | intel
   "models": {"fast": "", "smart": "", "embed": ""},  // overrides of the tier's model names ("" = tier default)
   "routing": {"embed":   {"provider": "ollama", "model": "", "fallback": ["apple", "lexical"]},
               "extract": {…}, "label": {…}, "ask": {…}, "garden": {…}},
   "loadPolicy": {"mode": "power-idle", "batteryThreshold": 20, "idleSeconds": 60},   // mode: power-idle | always | paused
   "maxWorkers": 1,                                  // 1…8
   "cloudTokenBudget": 1000000,                      // per calendar month, 0 = unlimited
   "mcp": {"allowLocalOnlyForMCP": false},
   "gardener": {"schedule": "weekly", "maxProposals": 20}},   // schedule: weekly | daily | manual; 1…20
 "defaults": { …same shape… },
 "keysStore": "keychain" | "file",
 "tier": TierInfo}
```
`POST /api/mind/settings` body (all parts optional): `{"settings": {partial object}, "keys": {"anthropic": "sk-…", "openai": ""}, "reset": true}` — `settings` is deep-merged (objects merge, arrays/scalars replace, `null` resets that value to its default; `hasKey` is ignored); a key `""` deletes it; `reset` restores all defaults (keys stay). Response = GET. 400 on invalid values (message names the field).

`TierInfo` = `{"id": "16gb", "auto": true, "detected": "16gb", "hardware": {"memBytes": N, "appleSilicon": true, "os": "darwin"}, "ramGB": 16, "models": {"fast": "qwen3.5:4b", "smart": "gemma4:12b", "embed": "qwen3-embedding:0.6b", "gardenOnDemand": false, "powerOnly": false}}`.

`GET /api/mind/models[?list=anthropic,openai,openai-compatible][&fresh=1]` → `Overview`:
```json
{"tier": TierInfo,
 "ollama": OllamaStatus,          // 1.0.0: a string "running" | "missing" | "off"; 1.0.1: an object, see below
 "useModels": true,               // 1.0.1 master switch
 "providers": [{"provider": "ollama", "enabled": true, "cloud": false, "configured": true, "running": true,
                "models": [{"name": "qwen3.5:4b", "size": 3400000000, "family": "qwen3", "modified": "…"}], "error": ""}, …],   // order: ollama, apple, openai-compatible, anthropic, openai, lexical; running null = not checked
 "recommended": [{"role": "fast", "model": "qwen3.5:4b", "installed": true, "approxBytes": 3400000000}, {"role": "smart", …}, {"role": "embed", …}],
 "installed": ["qwen3.5:4b"], "missing": ["gemma4:12b", "qwen3-embedding:0.6b"],
 "routing": {"embed": [{"provider": "ollama", "model": "qwen3-embedding:0.6b", "cloud": false}, {"provider": "apple", …}, {"provider": "lexical", "model": "", "cloud": false}], …},
 "power": {"onBattery": false, "batteryPercent": -1, "idleSeconds": 120},
 "cloudTokensThisMonth": 0, "cloudTokenBudget": 1000000,
 "pulls": [PullView…], "garden": GardenSummary}
```
Cloud providers' model lists are fetched only when named in `list` (never by polling). `GET /api/mind/status` (Mind's route) embeds this same object under `"ai"`.

`POST /api/mind/pull {"model": "qwen3.5:4b"}` → 202 `{"id": "p1", "pull": PullView}` (409 if that model is already downloading). `GET /api/mind/pull` → `{"pulls": [PullView…]}` (finished ones kept 10 min) · `GET /api/mind/pull/{id}` → PullView · `POST /api/mind/pull/{id}/cancel` → PullView. `PullView` = `{"id","model","state": "running|done|failed|cancelled","status": "<Ollama status line>","total": bytes,"completed": bytes,"percent": 0…100 | -1,"error","started": ms,"finished": ms|null}`. SSE: `{"type":"mind","what":"pull","pull":PullView}` on start/finish and ≤ every 250 ms while progressing.

`POST /api/mind/garden` → 202 `{"id": "g1", "run": GardenRun}` (409 when a run is active). `GET /api/mind/garden` → `GardenSummary` = `{"schedule": "weekly", "lastRun": ms|0, "nextRun": ms|0, "running": bool, "runs": [GardenRun…]}` (newest first, ≤ 10). `GardenRun` = `{"id","state": "running|done|failed","started": ms,"finished": ms|null,"provider","model","proposals": accepted into the inbox,"rejected": dropped by validation,"error"}`. SSE `{"type":"mind","what":"garden","run":GardenRun}`; new proposals also trigger Mind's own `proposals` event.

`GET /api/mind/log[?limit=200][&task=extract][&provider=ollama][&path=/abs]` → `{"entries": [LogEntry…], "file": "<abs path of ai-log.jsonl>"}`, newest first, limit ≤ 1000. `LogEntry` = `{"time": RFC3339, "provider", "model", "task": "embed|extract|label|ask|garden|pull", "paths": [...≤50], "bytes": sent, "tokensIn", "tokensOut", "cloud": bool, "ok": bool, "error", "durationMs"}`. Prompts, answers and keys are never logged.

`GET /api/mind/privacy?path=/abs` → `{"path", "level": "off|local|cloud", "source": "<folder that sets it>|default", "explicit": bool}`. `GET /api/mind/privacy` (no path) → `{"default": "local", "folders": [{"path","level"}…]}`. `POST /api/mind/privacy {"path": "/abs", "level": "off|local|cloud|inherit"}` → same as GET with path (`inherit` removes the explicit level).

#### Apple on-device bridge (for the native shell, optional)
The server cannot call Apple's Foundation Models; the native app (macOS 26+, Apple Silicon) serves them through a long-poll queue, using the normal token header:
1. `POST /api/mind/apple {"available": true, "models": ["apple-on-device"], "embed": false}` → `{"ok": true}` — register (repeat at launch and whenever availability changes; `available:false` fails queued requests).
2. Loop: `GET /api/mind/apple/next?wait=25` → 200 `AppleRequest` = `{"id", "op": "chat"|"embed", "model", "system", "user", "schema": {JSON schema}, "texts": [...]}` or 204 after `wait` s (max 30) with nothing to do. Every poll also counts as a heartbeat: the provider is "available" only while the shell polled within the last 90 s.
3. `POST /api/mind/apple/result {"id", "text": "<JSON answer for chat>", "vectors": [[…]] (embed), "error": "…", "tokensIn", "tokensOut"}` → `{"ok": true}` (404 unknown/expired id). Requests time out after 60 s; the router then falls back.
`GET /api/mind/apple` → `{"available": bool, "models": [...], "embed": bool}`. The provider counts as local.

#### 1.0.1: Ollama auto-start, Stop Ollama, "Use AI models"
Problem seen on a real Mac: Ollama was installed but not running, so Mind fell back to the lexical engine. Since 1.0.1 Strom starts it (`internal/ai/ollama_launch.go`, behind the `OllamaLauncher` interface; tests use a fake).

**Detection.** darwin: `/Applications/Ollama.app` or `~/Applications/Ollama.app`, and an `ollama` executable in `PATH`, else `/opt/homebrew/bin/ollama` or `/usr/local/bin/ollama` (an app started from the Dock has a minimal `PATH`). Elsewhere: `ollama` in `PATH`. Detection runs on every status call. It only checks whether files exist.

**Starting.** Only when `useModels` is on, the Ollama provider is enabled and its base URL is loopback (`127.0.0.1`, `::1`, `localhost`). Strom never starts an Ollama at a remote address. On darwin, when the app exists and the address is the default `127.0.0.1:11434`, Strom runs `/usr/bin/open -g -j -a <Ollama.app>`. Per open(1), `-g` does not bring the app to the foreground and `-j` launches it hidden. Otherwise Strom runs `<ollama> serve` with `OLLAMA_HOST=<host:port of the base URL>`, in its own process group (`Setpgid`, so a Ctrl-C or SIGHUP to Strom's group doesn't reach it), with stdin `/dev/null` and stdout/stderr appended to `ConfigDir/mind/ollama-serve.log` (0600, rotated at 5 MB → `.1`). A custom port with only the app installed uses the app's bundled CLI (`Ollama.app/Contents/Resources/ollama`). After the launch Strom polls `GET /api/tags` every 250 ms for up to 20 s. If the `serve` process exits before Ollama answers, the attempt fails and `lastError` names the log file. A start already in progress is joined, never doubled. Before launching, Strom probes once more, so it doesn't launch when someone else started Ollama in the meantime.

**Triggers.** (1) Mind starts: Mind's init hook, or the first status/models call of the service when Ollama does not answer. This happens once per service. (2) Lazily: a model call to the loopback Ollama that fails with *connection refused* starts Ollama, waits up to 20 s for it, and is retried once if the start succeeded. (3) Manually: the **Start Ollama** button, or `POST /api/mind/ollama/start`. Model calls made while a start is in progress wait up to 20 s instead of failing at once. If Ollama still isn't up, they fall back as before (lexical / rules). Automatic triggers obey `autoStartOllama` (default true) and a rate limit of one attempt per 2 minutes. After 3 failed automatic attempts in a row they stop until the user starts Ollama manually or Strom is relaunched, so Strom never loops. A manual start ignores the rate limit and clears the failure count.

**Shared service.** An Ollama that Strom starts **keeps running when Strom quits**, because other apps or the user's terminal may use it. Only with `stopOllamaOnQuit` (default false) does `Service.Close()` stop it at quit (via the API close hook). Even then, Strom only stops an Ollama it started itself: the `serve` process, or the app it opened.

**Stopping** (`POST /api/mind/ollama/stop {"confirm"?: bool}`, **Stop Ollama** button):
* `ollama serve` started by Strom: SIGTERM to its process group, then SIGKILL after 5 s.
* An Ollama that Strom didn't start, or the app: darwin `osascript -e 'quit app "Ollama"'` (since 1.1.3 nothing is killed by name, §21.2), then Strom waits up to 5 s for `/api/tags` to stop answering. For an Ollama that Strom didn't start, the route answers 409 `{"error","needsConfirm":true,"ollama"}` unless `confirm` is set. The UI then asks "Stop Ollama? … Ollama may be used by other apps".

After a user stop, `stoppedByUser` is set for this Strom session, and automatic starts (Mind start, lazy start) are suppressed until the user starts Ollama again or Strom is relaunched.

**Master switch `useModels`** (default true; Settings › Intelligence "Use AI models"; the onboarding's "Use without models" sets it to false). When it is off:
* `ChatJSON` fails with `ErrNoModel` and `Embed` returns `ErrBuiltin`, so Mind uses lexical vectors, rules and the keyword Ask.
* Pulls answer `ErrModelsOff`, and Ollama is never started.
* The overview does not even health-check Ollama, so no request of any kind reaches a model server. `ollama.state` is `"off"` and every provider except `lexical` reports `error: "AI models are turned off…"`.
* Meaning tree, related files, proposals, Ask (keyword), context packs and the gardener endpoint keep working. The gardener produces no model proposals.

**Settings** (`ai-settings.json`, merged onto defaults, so 1.0.0 files get the defaults): `"useModels": true`, `"autoStartOllama": true`, `"stopOllamaOnQuit": false`.

**`OllamaStatus`** (`ollama` in `GET /api/mind/models` and in `GET /api/mind/status` under `ai`):
```json
{"state": "running|starting|installed|missing|off", "installed": bool, "running": bool, "starting": bool, "stopping": bool,
 "app": "/Applications/Ollama.app", "cli": "/opt/homebrew/bin/ollama", "baseURL": "http://127.0.0.1:11434",
 "local": bool, "autoStart": bool, "stopOnQuit": bool, "ownedByStrom": bool, "stoppedByUser": bool,
 "lastError": "…", "lastAttempt": ms, "attempts": n, "startedBy": "mind|model|manual", "via": "app|serve", "log": "<ollama-serve.log>"}
```
`state`: `installed` = installed but not running, at a local address. `missing` = not installed, or not reachable at a non-local address. `off` = Ollama provider or AI models turned off.

**Routes:**
* `POST /api/mind/ollama/start` → 200 Overview (`ollama.state` `"starting"` until Ollama answers). 409 `{"error","ollama"}` when not installed, not local, Ollama off or models off.
* `POST /api/mind/ollama/stop` → 200 Overview. 409 needs confirm or busy (starting/stopping). 502 when stopping failed.
* Both return 403 for MCP clients.
* SSE `{"type":"mind","what":"ollama","ollama":OllamaStatus}` on every start/stop transition. The UI also polls `/api/mind/models` every second while `starting`/`stopping`.

**UI** (onboarding card and Settings › Intelligence › Models, `#mind-ollama-state` / `#mind-set-ollama-state` with `data-state`):
* **Running**, with a **Stop Ollama** button.
* **Starting Ollama…**, with a spinner.
* **Installed — not running**, with a **Start Ollama** button. The last error is shown, plus a note after a user stop.
* **Not installed**, with the link text "Install Ollama from ollama.com". Strom never downloads Ollama.
* Checkbox "Start Ollama automatically when Strom needs it", and in Settings also "Stop Ollama when Strom quits".
* Master checkbox "Use AI models" above the Intelligence sub-tabs.

**Tests.** Go `internal/ai/ollama_launch_test.go`: detection matrix, open flags, real detached `serve` (own process group, `OLLAMA_HOST`, log), start → poll, failures (launch error, early exit, timeout, not installed), rate limit and give-up, not loopback / autoStart off, lazy start on connection refused, 12 concurrent callers → 1 start, Mind trigger, stop (owned, SIGKILL after timeout, external needs confirm, no restart after a user stop), stop on quit, `useModels` off → 0 requests and 0 launches. `internal/fsapi`: `TestAIOllamaStartStopRoutes`. Test mains set `STROM_OLLAMA_LAUNCH=off` (launcher that finds nothing), so `go test` never starts a developer's Ollama.

Smoke uses a fake `ollama` executable that runs `scripts/fake_ollama.py serve` (the harness's fake server, now a standalone script that honours `OLLAMA_HOST` and writes a pid file and a calls log), placed first in `PATH` of extra Strom instances. Checks: manual start via API, autoStart off plus the button, auto-start on Mind start, Stop (process gone, no restart within 30 s of model work), not installed, and models off (zero requests to the fake server, Mind views populated). The fake processes are killed by pid file at the end.

### 19.15 MCP as built (internal/mcp, internal/fsapi/mcp_filter.go)
Package `internal/mcp` (stdlib only; imports `internal/cli` for instance.json, not fsapi) implements §19.7. `main.go` has one flag, `--mcp`, handled right after `--version`: `os.Exit(mcp.Main(mcp.Config{Version, ConfigDir: cliConfigDir(testMode), TestMode}))`. Files: `server.go` (JSON-RPC/lifecycle), `tools.go`, `resources.go`, `schema.go` (JSON-Schema subset + validator), `backend.go` (connection to Strom), `main.go`; tests `mcp_test.go` (in-process pipes against a real `fsapi.API` + a fake mind backend), `e2e_test.go` (builds the binary with `go build`, skipped with `-short`). Scope enforcement lives server-side in `internal/fsapi/mcp_filter.go` (+ a 4-line hook in `API.ServeHTTP`), the `/api/mcp/*` routes in `internal/fsapi/mcp_api.go`; tests `mcp_filter_test.go`, `mcp_api_test.go`.

**Transport & lifecycle.** stdio, one JSON-RPC 2.0 message per line (UTF-8, `\n`; `\r\n` accepted; max 16 MB per line). stdout carries only protocol messages; logs go to stderr (`strom-mcp: …`). `initialize` needs `protocolVersion`; supported `2025-06-18`, `2025-03-26`, `2024-11-05` — the client's version is echoed when supported, otherwise `2025-06-18`. Result: `serverInfo {name:"strom", version}`, `capabilities {tools:{listChanged:false}, resources:{subscribe:false, listChanged:false}}`, `instructions` (one paragraph: what Strom is, only shared folders are visible, agents can only propose). Before `initialize` only `ping` is answered (others → -32600 "Server not initialized"). `notifications/initialized` is accepted (logged); `notifications/cancelled {requestId}` cancels that request (no answer is sent for it); other notifications are ignored; responses from the client are ignored. `ping` → `{}`; `logging/setLevel` → `{}`. EOF on stdin = shutdown: requests in flight are answered first, then the process exits 0 (and stops the headless Strom it started, below). Requests other than `initialize`/`ping` run concurrently (answers may come out of order; a slow `strom_ask` never blocks `ping`). Errors: parse error -32700 (id null), batch arrays -32600 "Batch requests are not supported" (batching was removed in 2025-06-18), bad `jsonrpc`/missing method/bad id -32600, unknown method -32601 (`prompts/*` too: no prompts capability), invalid params -32602 (bad `initialize`, unknown tool, arguments not an object, schema violations — unknown argument names are rejected and listed, missing required, wrong types, enum, ranges — and semantic checks such as "give query, entity or both", an invalid `since`), internal -32603, resource not found -32002. Tool failures (Strom refused, path not visible, mind not installed, timeout) are results with `isError:true` and a one-line text, never JSON-RPC errors.

**Tool results.** `content: [{type:"text", text}]` — text is the indented JSON of the structured result (or CONTEXT.md for `strom_context_pack`, a sentence for `strom_propose`); with protocol ≥ 2025-06-18 also `structuredContent` (always an object; non-object mind answers are wrapped as `{"result": …}`) and, in `tools/list`, `title` and `outputSchema` for the tools whose shape Strom owns (search, recent changes, list, read summary, context pack, propose, open). With ≥ 2025-03-26 `annotations {title, readOnlyHint, destructiveHint:false, idempotentHint, openWorldHint:false}`. Per-call timeout 30 s (ask and context pack 120 s). Files in results are compacted to `{path, name, isDir, size, modified (RFC 3339), kind, summary?, why?, score?, doctype?, entities?}`.

| Tool | Arguments (all optional unless marked *) | Backend |
|---|---|---|
| `strom_search` | `query`, `path`, `entity`, `ext`, `mode` name\|content\|semantic (default name), `limit` 1–500 (50); query or entity required | name/content: `GET /api/search` per visible root (or `path`), `content=1` = Spotlight; semantic: `POST /api/mind/ask {q, limit, mode:"semantic"}`; entity filter: `GET /api/mind/entity?name=` (intersect by path); entity alone = the entity's files |
| `strom_ask` | `question`*, `limit` | `POST /api/mind/ask {q, limit}` (answer passed through) |
| `strom_related` | `path`* | `GET /api/mind/related?path=` |
| `strom_explain` | `path`* | `GET /api/mind/node?path=` |
| `strom_entities` | `query`, `type` customer\|project\|person\|topic\|year\|doctype, `limit` 1–1000 (100) | `GET /api/mind/entities?q=&type=&limit=` |
| `strom_entity` | `name`* | `GET /api/mind/entity?name=` |
| `strom_clusters` | — | `GET /api/mind/tree` |
| `strom_recent_changes` | `since` (RFC 3339, YYYY-MM-DD, unix s, or 90m/24h/7d/2w; default 24h), `path`, `limit` 1–1000 (100) | `GET /api/mcp/recent` (below) |
| `strom_context_pack` | `name`, `paths[]`, `entity`, `cluster`, `question`, `purpose`, `files` none\|symlinks\|copies; one of paths/entity/cluster/question required | `POST /api/mind/pack {…, createdBy:"mcp"}`; CONTEXT.md from the answer's `contextMd` (or `context`/`markdown`), else read `<folder>/CONTEXT.md` via `/api/text` |
| `strom_list` | `path`, `limit` 1–5000 (200) | no path: `GET /api/mcp/scope` roots; else `GET /api/list` (folders first, `total`, `truncated`) |
| `strom_read_summary` | `path`* | `/api/info` + `POST /api/meta` (media metadata) + optional `/api/mind/node` (summary, doctype, entities) + `/api/text` excerpt ≤ 1000 characters for text files (none for binary) |
| `strom_propose` | `kind`* link\|entity\|merge\|name\|place\|cluster\|version, `title`*, `targets`* (paths/entity names, 1–500), `detail`, `confidence` 0–1, `evidence[]` | `POST /api/mind/proposals {kind,title,detail,targets,confidence?,evidence,createdBy:"agent:<clientInfo.name>"}` → result `{id (string), status ("open" unless the answer says otherwise), …}` |
| `strom_open` | `path`*, `mode` reveal\|open (default reveal) | `POST /api/remote {cmd, path}` (the existing CLI route: reveal = select in its folder; open = folder in a new tab; a file is never launched) → `{ok, shown (a window got it), action}` |

When a `/api/mind/*` route answers 404 `"Unknown endpoint"` (or 405) the tool says "Strom Mind (the meaning layer) is not available in the running Strom: it needs Strom 1.0 with Intelligence enabled." Any other 404 is "not found".

**Resources.** `resources/templates/list`: `strom://entity/{name}` (JSON of `GET /api/mind/entity?name=`), `strom://cluster/{id}` (JSON of `GET /api/mind/node?id=`), `strom://pack/{name}` (text/markdown, the pack's CONTEXT.md read through `/api/text`). Names are percent-encoded (`strom://pack/Bosch%202026-11-24`). `resources/list`: the packs visible to agents (folder names in the packs dir) + up to 200 entities from `/api/mind/entities` when the mind is there. `resources/read` errors: unknown scheme/kind, empty name, a pack name with `/` or a leading dot → -32602; unknown pack / mind 404 / 403 → -32002 "Resource not found"; mind missing → -32603 with the message above.

**Connection & auth.** No new mechanism was needed: `instance.json` (config dir, written 0600 inside the 0700 app-data folder by `cli.WriteIfFree`) already holds `{port, token, pid}`. The MCP process reads it from `$STROM_CONFIG` or the user config dir (same lookup as the CLI), pings, and sends every request to `http://127.0.0.1:<port>` with `X-Strom-Token: <token>` and **`X-Strom-Client: mcp`**. When Strom quits or restarts the next call re-reads instance.json. When no Strom answers it starts one: `<own executable> --no-browser --idle 60s [--test]` with stdout piped (waits for `STROM_URL=`, ≤ 20 s, then for instance.json), pings it every 15 s, and SIGTERMs it on exit (kill after 3 s); if the MCP process dies, the headless server exits by itself 60 s after the last ping. In `--test` mode the child gets `--test` and `$STROM_CONFIG` (a private temp dir when unset). With `$STROM_CONFIG` set but no `--test`, a server started by MCP would ignore that directory, so MCP only connects then. Known limit: if the user opens Strom.app while an MCP-started headless server runs, the app's own server does not take over instance.json until the headless one exits (≤ 60 s after the MCP client closes).

**Scope enforcement (server side, `X-Strom-Client: mcp`).** In `API.ServeHTTP`, requests with that header (case-insensitive value `mcp`) go through `serveMCP`:
1. *Allowlist*: `/api/ping`, `/api/list`, `/api/search`, `/api/info`, `/api/text`, `/api/meta`, `/api/remote`, `/api/mcp/scope`, `/api/mcp/recent`, `/api/mind/*`; anything else → 403 "Not available to MCP clients: <path>" (so even a buggy MCP server cannot trash, move, rename, change settings, edit the Claude Desktop config or open SSE).
2. *Request check*: query parameters `path`, `file`, `from`, `to`, and JSON body strings under keys `path parent target from to src dst file folder dir dest source` or in arrays under `paths targets files roots` that look like paths (`/…`, `~`, `~/…`) must be visible, else 403 `{"error": "Not visible to agents: <path>. Agents see only Strom's watched folders (Settings › Intelligence) whose privacy level is \"cloud\", or \"local\" when \"Allow MCP clients for local-only folders\" is on.", "mcpHidden": true}` — the same message whether the path is hidden or does not exist. `hidden=1` is stripped.
3. *Response filter* (200 + JSON): every object whose `"path"` is invisible is dropped from arrays (an invisible top-level object → the 403 above), other path-keyed string fields become `null`, invisible path strings in arrays are dropped. This is defence in depth for routes that forget to filter; it cannot see paths inside free text (summaries, labels, CONTEXT.md), so mind routes must filter themselves.

*Visible* = inside a watched root (longest match; roots also compared after symlink resolution) **and** no path segment below the root starts with `.` **and** effective level `cloud`, or `local` with allowLocalOnlyForMCP; `off` never. Symlinks: the path and its resolved target must both be visible (a link from Documents to ~/.ssh is invisible). Archive paths `a.zip!/x` are judged by `a.zip`. Non-MCP requests are never filtered.

*Policy source* (`API.MCPPolicy()`): a function installed with `fsapi.SetMCPPolicyFunc(func(*API) MCPPolicy)` if any; otherwise read on every request from `ConfigDir/mind/`: `roots.json` `{"roots": [...]}` (Mind §19.13; default ~/Documents, ~/Desktop, ~/Downloads), `privacy.json` `{"folders": {path: level}}` (AI layer §19.14; nearest ancestor wins, default `local`), `ai-settings.json` `{"mcp": {"allowLocalOnlyForMCP": bool}}` (default false). Missing/corrupt files → defaults, i.e. **a fresh install shows nothing to agents** until the user sets a folder to `cloud` or turns the setting on; tools then return an empty result with `note` explaining where to change it.

**Helpers for routes (fsapi, exported):** `IsMCPRequest(r)`; `a.MCPVisible(r, path) bool` (true for non-MCP requests); `a.MCPVisibleFunc(r) func(path) bool` (one policy read for many paths); `MCPFilter(a, r, items, func(T) string) []T`; `a.MCPAllowsModelText(r, path)` (same rule, for summaries/excerpts/entity names derived from a file); `MCPDeny(w, path)` (the standard 403); `a.MCPPolicy()`, `SetMCPPolicyFunc`, `LevelFromMap`, `ParseSince`; constants `MCPClientHeader`, `MCPClientValue`, `PrivacyOff|Local|Cloud`. **Contract for `/api/mind/*` handlers** (they are reachable by MCP): when `IsMCPRequest(r)` — (a) 403 via `MCPDeny` for an invisible `path` argument (already done by the gate for `path`/`file`/`from`/`to` and body path keys); (b) drop invisible files from every list (`MCPFilter`) *before* computing counts, timelines, cluster sizes, labels or "why" texts, so nothing about hidden files leaks through aggregates; (c) entities/clusters whose files are all invisible are omitted; (d) `ask` runs its query only over visible files and must not send hidden files' text to a model; (e) `pack` includes only visible files and returns `{"folder", "contextMd"}` (contextMd inline, because the pack folder itself may be outside the agents' scope); (f) `POST /api/mind/proposals` (new; not in §19.10) accepts `{kind, title, detail, targets, confidence?, evidence[], createdBy}` from agents, rejects invisible path targets, stores the proposal as open with `createdBy` (`agent:<client>`) and never applies it; answer `{"proposal": {...id...}}` or `{"id": …}`. Answers should keep files as objects with a `"path"` key so the generic filter can act.

**Server routes added for MCP** (`mcp_api.go`, token-protected):
* `GET /api/mcp/scope` → `{"roots": [{"path","level"}], "allRoots": [{"path","level","visible"}], "hiddenRoots": N, "allowLocalOnlyForMCP": bool, "packsDir", "packs": [names]}` — `roots` = the folders MCP clients can see (watched roots minus `off`, minus `local` unless allowLocalOnlyForMCP, with each root's effective level), `allRoots` = every watched root for Settings › Intelligence › Agents (not sent to MCP requests), `packs` = context-pack folders visible to agents (packsDir = `roots.json` `packDir` or ~/Documents/Strom Context Packs).
* `GET /api/mcp/recent?since=&path=&limit=` → `{since, folder?, entries: [Entry], truncated}` — files (no folders, no symlinks, no hidden, not inside packages, `node_modules`, `build`, `dist`, `DerivedData`, `__pycache__`) with mtime ≥ since under the roots (or path), newest first, limit ≤ 1000, 3 s walk budget; MCP requests: visible files only. `strom_recent_changes` adds Mind's `GET /api/mind/changes?since=<ms>` (deletions, moves) as `changes` when available.
* `POST /api/mcp/claude-desktop` (not reachable by MCP clients) — for the "Add to Claude Desktop" button. `{"dryRun": true}` → `{"path", "exists", "before", "after", "diff", "unchanged", "command", "args"}`; `diff` is line-based (`"  "` same, `"- "` removed, `"+ "` added). `{"apply": true}` → `{"ok": true, "path", "backup", "unchanged"}`. Entry: `"mcpServers": {"strom": {"command": "<absolute path of this strom-server, symlinks resolved>", "args": ["--mcp"]}}`. Only the text of `mcpServers.strom` changes (inserted or replaced in place): other keys, their order, comments-free formatting and the indentation unit are kept; a one-line file/mcpServers stays one line; file mode kept (new file 0600, folders 0700); written atomically. Apply first writes `<file>.backup-YYYYMMDD-HHMMSS` (0600; `-2`, `-3`… if taken; `backup: ""` when there was no file); already correct → `unchanged: true`, nothing written. Invalid JSON, a non-object top level or a non-object `mcpServers` → 409 `"<path> is not valid for Claude Desktop (<reason>). Fix or remove it, then try again; Strom did not change it."`, nothing written (dry run too). Path: always under the API's Home — macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, elsewhere `~/.config/Claude/claude_desktop_config.json` — so tests (temp Home) never touch a real Claude config.

**Client configuration.** Claude Code: `claude mcp add strom -- /Applications/Strom.app/Contents/MacOS/strom-server --mcp`. Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json`): `{"mcpServers": {"strom": {"command": "/Applications/Strom.app/Contents/MacOS/strom-server", "args": ["--mcp"]}}}`. README text: `docs/MCP.md`.

**Checks.** `go test ./internal/mcp ./internal/fsapi` (protocol conformance, schemas — every inputSchema/outputSchema is an object schema of the subset, `required` ⊆ `properties`, defaults validate —, happy and error paths of every tool, resources, cancellation, EOF, end-to-end against a real server and with a headless start). `scripts/mcp_smoke.py`: without arguments it builds the server, makes a fixture (one `cloud` folder, one `off` folder) and runs `--mcp --test` (initialize, tools/list = 13 tools, strom_search finds the shared file and not the `off` one, templates, -32601, exit 0, headless Strom stopped); with a binary argument it runs against whatever Strom `$STROM_CONFIG` points to (`--expect SUBSTR` to require a hit, `--test` to allow a headless test start). check-strom.sh calls it without arguments; mac-check.sh runs it against `dist/Strom.app/Contents/MacOS/strom-server` after quitting the app (so it also covers the headless start/stop). From smoke.py: `sys.path.insert(0, "scripts"); import mcp_smoke; results = mcp_smoke.run(binary, env=env, query="…", expect="…")` → `[(name, ok, detail)]`.


### 19.16 Frontend as built (v1.0, web UI)
Files: new `web/static/mind.js` (all Mind UI; `window.StromMind`) and `mind.css`. Changes in `app.js` (virtual folders, Meaning section hook, Ask scope, shortcuts, commands, row/background menu items, SSE forwarding, events), `tools.js` (Settings pane **Intelligence**, `StromTools.register(name, fn)` + `StromTools.kit` helpers for extension modules, rule action `propose-place`, template `iphone`), `icons.js` (`i-mind i-inbox i-sparkle i-pack i-entity i-cluster i-why`), `index.html` (`mind.css`/`mind.js`, Ask scope button, `#mind-inbox-btn`, `<aside id="related">`), `scripts/smoke.py` (fake Ollama, Mind fixture, §19.12 checks). native.js unchanged.

* **Command ids** (palette and native menus via `stromNative.run(id)`): `mind-related` (⌥⌘R), `mind-inbox`, `mind-ask` (⇧⌘Space), `mind-pack` (Make Context Pack…), `mind-garden` (Run Gardener Now), `mind-why` (selection), `mind-reindex`, `mind-settings` (Settings › Intelligence). Also `import-iphone` (row/background menu, native shell only → `stromNative.importFromiPhone(folder, x, y)`). app.js handles ⌥⌘R/⇧⌘Space before its own ⌘R refresh. Multi-Rename is ⌃M.
* **Hooks on `window.strom`**: `showVirtual(spec, {keepInput, history, select, focusList})`, `setVirtualFilter(fn|null)`, `virtual()`, `virtualEntries()`, `renderMindSection()`, `focusSearch(mode)`, `exitSearch()`, `navigateSelect(dir, paths)`, `menu(items, x, y, onPick)`, `openTool(name, opts)`, `announce(msg)`. Events: `strom:selection` (once per frame after a selection change), `strom:view` (after every chrome update, `detail.virtual`), `strom:mind` (SSE `{type:"mind"}` messages passed through). `strConfirm` takes `code` (a preformatted block where `+ `/`- ` lines are tinted) and `codeLabel`.
* **Virtual folders** (§19.5). They reuse the search-results machinery: `S.search = {q:'mind:<key>', virtual: spec}`, where `spec = {key, kind: entity|cluster|ask, name, icon, crumb, empty, load() → {entries, truncated}}`. `listRequest()` returns `['virtual', spec]` and `refresh()` calls `spec.load()` (live refresh works). The location column, tab title, pane header and preview summary use `spec.name`. Tab history and restored tabs keep `mind:entity:<name>`, `mind:cluster:<id>` or `mind:ask:<q>`, which `StromMind.restore` runs again. File operations act on the real paths; the Names/Contents/Ask switch is hidden in virtual views.
  * Entity: `GET /api/mind/entity?name=|id=[&doctype=]` → `listing.entries`.
  * Cluster: `GET /api/mind/list?id=`.
  * Ask: `POST /api/mind/ask {q}` → `results[].entry`.
  * The bar above the list (`.mind-bar`, role toolbar) shows the entity name and type badge plus a **timeline by month**: `listing.groups` with `YYYY-MM` keys; clicking a month toggles a client-side path filter via `setVirtualFilter`. Doctype chips reload through the server (`&doctype=`). For Ask results the bar shows the interpreted `query` as chips (entities, doctypes, date range, text) and “Understood by the model/keywords” (`converter`). Every bar has a **Context Pack** button.
* **Meaning sidebar section** (`data-section="mind"`, collapsible). app.js inserts it after Workspaces / Smart Folders and before This Mac. It is shown only when `GET /api/mind/status` answers.
  * Contents: onboarding card while not onboarded, `Inbox` item with a badge, then the tree, then a status line (“Understanding n of m files…” with a thin progress bar, or “n files · m entities”).
  * Tree: `GET /api/mind/tree` (groups with their first level), loaded lazily with `?id=` when a node is expanded; expanded ids are kept in localStorage. Rows are `.nav-item.mind-node[role=treeitem][aria-level][aria-expanded?][data-mind-id][data-mind-kind]` inside `.mind-group[role=group]`. A node that appears more than once in the loaded tree gets `.virtual` (italics).
  * Clicks: a group toggles; an entity or cluster opens its virtual folder; a file reveals it on disk in a new tab.
  * Keyboard: the app's tree keyboard, plus →/← expand/collapse/parent, Enter, F2 rename.
  * Context menu: Open, Open in new tab, Make Context Pack…, Pin/Unpin (`POST /api/mind/pin`), Rename… (`mind-rename` dialog, `POST /api/mind/rename`), Hide/Show (`POST /api/mind/hide`), Show Hidden Topics (`?hidden=1`).
  * Graph SSE events reload the tree (debounced 400 ms).
* **Onboarding card** (§19.8) from `GET /api/mind/models`.
  * Ollama state (`ollama: running|missing|off`; the card exposes `#mind-ollama-state[data-state=running|installed|missing]`). “Install Ollama from ollama.com” opens the site; Strom downloads nothing itself.
  * Recommended models: `recommended[] {role, model, installed, approxBytes}`, merged by name (on 8 GB, fast = smart), each with its size, its roles and a Download button. Download All when more than one is missing.
  * Pull: `POST /api/mind/pull {model}` → `{id, pull}`, then `GET /api/mind/pull/{id}` every 350 ms and SSE `what:"pull"` → `.mind-progress[role=progressbar][aria-valuenow]` + “x of y”.
  * “Start Using Models” or “Use without models” (sets every task's route to `lexical` through `POST /api/mind/settings {settings:{routing}}`) ends onboarding. That state is kept in localStorage (`strom.mind.onboarded`), and both choices queue a reindex.
* **Related panel** `#related` (role complementary, right grid column, `#main.with-related`; open state remembered). It follows `strom:selection` (debounced 140 ms) for one selected file.
  * Data: `GET /api/mind/related?path=` and `GET /api/mind/node?path=`.
  * Content: header with summary, “Why is this here?” (`#related-why`), groups Contexts / Versions / Derived / Used together (`coUsed`) / Similar. Each item is a button (contexts open the entity or cluster folder, files are revealed) with a “Why?” disclosure (`aria-expanded`).
  * Graph SSE events re-render only when the answer changed, so the panel doesn't flicker.
* **Why dialog** `mind-why`: `GET /api/mind/node` (edges with `other` + weight + source) and `GET /api/mind/why` (text + contexts with their why).
* **Proposals inbox** (`mind-inbox`, size lg). Opened from the toolbar `#mind-inbox-btn` (badge = open count; `aria-label` includes it) or the sidebar Inbox.
  * Data: `GET /api/mind/proposals` (open ones, by confidence).
  * Cards `.mind-prop[data-id][data-kind]` show the kind chip, title, confidence bar, author (Rules / Gardener / model / Agent / user), detail, `paths` (and `→ dest` / `→ newName`), and a “Why?” evidence disclosure.
  * Buttons: Accept (`POST …/accept` → toast with the server's `result` + “⌘Z to undo” for place/name/version, refresh of the listing and the tree), Reject (`POST …/reject`), Never for This Folder (`{never:"folder"}`).
  * Run Gardener Now: `POST /api/mind/garden` (409 = wait for the running one), then polls `GET /api/mind/garden` until the run is done and reloads the proposals.
  * Native shell: `stromNative.badge(open)` on every change, and `stromNative.notify('proposals', …)` when the count grows while the window has no focus.
* **Context pack** (`mind-pack`, §19.6).
  * Source: the selection, else the current entity, cluster or Ask view, or the source given from the bar or the sidebar.
  * Fields: Name, Files (none / symlinks / copies; default = `roots.json` `packMode`), Purpose.
  * Create: `POST /api/mind/pack` with exactly one of `paths|entity|cluster|q` → shows the folder (`#mind-pack-path`) and a Show Pack button (navigates there).
  * Copy as Context: the answer's `markdown`, or `{…, dryRun:true}` before anything was created.
* **Ask**: Ask scope button `[data-scope=ask]` in the search field, shown once Mind answers. ⇧⌘Space focuses the field in Ask mode. Ask runs only on Enter (no live search, since it may call a model) and isn't remembered as the scope. The placeholder is “Ask about your files…”.
* **Settings › Intelligence** (a fifth pane; the window widens to 780 px). Sub-tabs `#mind-sub-models|routing|privacy|agents|log` (role tablist, arrow keys), each loaded on demand. Saving: AI settings via `POST /api/mind/settings {settings: full object}`, keys via `{keys:{provider:key}}` (`""` removes a key).
  * **Models**: Ollama state + Check Again, address (`providers.ollama.baseURL`), hardware tier select (`tier`, with the detected tier and memory), recommended table `#mind-models-table` with Download + progress, model overrides (`models.fast|smart|embed`), providers (enable, base URL, **write-only key fields** `#mind-key-<provider>`: a password input that is never filled; “Saved in the Keychain” when `hasKey`).
  * **Tasks**: provider + model per task (`routing.<task>`), fallback chain shown, gardener schedule, Run Now.
  * **Privacy & Load**:
    * watched folders (`GET/POST /api/mind/roots`, add/remove);
    * privacy per folder (`GET /api/mind/privacy` list, `POST /api/mind/privacy {path, level|inherit}`);
    * “Allow MCP clients for local-only folders” (`mcp.allowLocalOnlyForMCP`);
    * load policy, battery threshold, max workers, cloud tokens per month;
    * Reindex Everything… (confirm, `POST /api/mind/reindex`).
  * **Agents**:
    * the Claude Code command and the Claude Desktop JSON, using the real server path and args from the dry run of `POST /api/mcp/claude-desktop {dryRun:true}`, with Copy buttons;
    * **Add to Claude Desktop…**: the dry run's `diff` in the core confirm dialog, then `{apply:true}` → toast with the backup name (or “already uses Strom” when `unchanged`);
    * visible-to-agents list from `GET /api/mcp/scope` `allRoots[] {path, level, visible}`.
  * **Log**: `GET /api/mind/log?limit=200` → table `#mind-log-table` (time, provider (☁ for cloud), model, task, files, bytes sent), with a filter field and Refresh.
* **Rules**: action `propose-place` (“Propose a place (Strom Mind)”, with an “Auto-file when confidence ≥ 0.9” checkbox → `autoFile:true, minConfidence:0.9`); template `iphone` “iPhone Inbox (iCloud Drive) → ask Strom Mind for the best place” (folder `~/Library/Mobile Documents/com~apple~CloudDocs/Strom Inbox`, any name, disabled until enabled like every template).
* **States when something is missing**: every call goes through `strom.api`. 404/405/501 counts as “not available”: no sidebar section, no Ask button and no inbox button without `/api/mind/status`. The Related panel, dialogs and settings sub-panes show a one-line “isn’t available” text instead of failing.
* **Accessibility**: new dialogs use the tools modal framework (role dialog, aria-modal, title, focus inside, focus back to the invoker). The sidebar nodes follow the tree pattern. The Related panel is a named complementary region. Toolbars, tablists, progressbars and listitems carry names and roles. The A11Y_AUDIT runs on the onboarding card, the meaning tree, the entity page, the Related panel, the Why, inbox and pack dialogs, and all five Intelligence sub-panes.
* **Smoke** (`scripts/smoke.py`, 100 checks).
  * `FakeOllama` (ThreadingHTTPServer):
    * `/api/version`, `/api/tags`;
    * `/api/chat`: answers built from the request's `format` schema — summary, doctype, entities from the file name; the cluster label; gardener `link` proposals from the digest's orphans/cluster samples and entity ids;
    * `/api/embed`: deterministic hashed 64-dim vectors;
    * `/api/pull`: chunked NDJSON progress, after which the model counts as installed;
    * every POST body is recorded.
  * Strom is pointed at it by a pre-written `ConfigDir/mind/ai-settings.json` (`providers.ollama.baseURL`, `loadPolicy.mode:"always"`). `privacy.json` sets `~/Desktop/Tajne` to `off`. The fixture puts Bosch/Siemens files under `~/Desktop/Klienti` plus one invoice in Downloads.
  * The 16 checks: onboarding, pull progress, indexing, meaning tree, entity page with timeline, Related + Why, inbox accept/reject, place accept + ⌘Z, Ask, context pack files, privacy-off never reaching the model or the log, Intelligence settings (all sub-panes + Add to Claude Desktop writing the temp-HOME config), gardener proposals, iPhone template, command ids + dialog a11y, `scripts/mcp_smoke.py` as a subprocess check.
* **Deferred / limits**:
  * no list of a cluster's hidden members;
  * the entity timeline is month chips, not group headers inside the list (the virtualized list has a fixed row height);
  * onboarding completion is remembered per browser profile (localStorage), not on the server;
  * Get Info has no privacy badge yet;
  * the Add-to-Claude-Desktop confirmation uses the core confirm dialog (the modal framework shows one dialog at a time);
  * no Link/Unlink UI for manual edges (the routes exist).

### 19.17 Native as built (v1.0, Swift shell)
Files: `macos/Sources/Continuity.swift` (Continuity Camera importer), `Mind.swift` (AppDelegate glue: import menu, Dock badge, `StromNotifier`), `AppleModel.swift` (Apple on-device provider bridge), changes in `AppDelegate.swift` (bridge messages, start of the Apple bridge), `StromWebView.swift` (`validRequestor`), `MainMenu.swift`, `Automation.swift` (Dock menu); `web/static/native.js`; all three new files are in `macos/Strom.xcodeproj`. Both build paths unchanged otherwise (swiftc: target 12.0, `-D STROM_NO_INTENTS`; xcodebuild: 13.0).

* **Continuity Camera — Import from iPhone (§19.11).** Standard AppKit mechanism, no private API: a menu item whose `identifier` is `NSMenuItem.importFromDeviceIdentifier` (macOS 10.14+) is filled by AppKit with the nearby devices and *Take Photo / Scan Documents / Add Sketch*; AppKit offers them only when the responder chain has a requestor for image/PDF data — `StromWebView` (first responder) overrides `validRequestor(forSendType:returnType:)` and returns `ContinuityImporter` (`NSServicesMenuRequestor`) when `sendType == nil` and the return type is PDF, `public.jpeg`, `public.heic`, TIFF, PNG or any `NSImage.imageTypes`; otherwise WebKit's own answer. Side effect: Services that return images without input may appear in Strom's Services menu (they save into the folder like an import).
  * File menu: "Import from iPhone or iPad" (between Save Tabs as Workspace… and Open) → target = the page's current folder (`stromNative.query('current')`; archive/search views → error toast "Open a folder in Strom first").
  * Page: `stromNative.importFromiPhone(folder, x?, y?)` → `{cmd:'import-iphone', folder, x, y, rid}`; Swift checks the folder (absolute, existing directory, no `!/`), arms it, replies `{ok:true}` **before** showing the menu (so the 15 s call timeout never fires), then pops up a small menu at x/y (CSS px, like Share) or the mouse: disabled header "Import into “Folder”" + the system import item. Bad folder → reply `{ok:false, error}` (the promise rejects). The armed folder is used by the next picture within 15 min; opening the File menu disarms it (File-menu imports go to the current folder).
  * Data (read in `readSelection(from:)`, preferred in this order): PDF → `YYYY-MM-DD Scan.pdf`; `public.jpeg` → `… Photo.jpg` (bytes unchanged, EXIF kept); `public.heic` → `… Photo.heic` (unchanged); TIFF → JPEG 0.9 via `NSBitmapImageRep` (with alpha: flattened on white first, e.g. sketches) → `… Photo.jpg`; PNG → `… Image.png`; anything else NSImage can read → JPEG. Date = local day of the import. Name conflicts: Finder-style `… Scan 2.pdf`, `… 3` …; written with `.withoutOverwriting` (never replaces a file).
  * After writing: `stromNative.imported(paths, folder)` (native.js) → when that folder is shown: `strom.refresh()` then `strom.select(paths)` + toast "Saved “…” from iPhone"; otherwise a toast naming the folder; always `window` event `strom:imported` `{detail:{paths, folder}}`. Mind indexes the file through the normal watcher. Errors → `strom.toast(msg,'error')` (alert while the page isn't ready).
  * No Info.plist key is needed. Shown only with an iPhone/iPad on the same Apple Account with Wi‑Fi + Bluetooth (AppKit hides the commands otherwise).
* **Apple on-device model (§19.8, bridge of §19.14).** `AppleModelBridge.shared.start()` runs once after the API token is known (detached utility task, never on the main thread). Availability: compiled only `#if canImport(FoundationModels)` and used only `if #available(macOS 26.0, *)`; `SystemLanguageModel.default.availability` `.available` / `.unavailable(reason)` (reasons mapped to text: not eligible / Apple Intelligence off / model downloading). Protocol exactly as §19.14: `POST /api/mind/apple {available, models:["apple-on-device"], embed:false}` at start, on every change and every 60 s while available; loop `GET /api/mind/apple/next?wait=25` (URLSession timeout 75 s); 200 + job → answer → `POST /api/mind/apple/result {id, text}` or `{id, error}`; 204 / empty / `{}` / `null` = nothing queued. `op:"embed"` → `{error}` (no embeddings; `embed:false`). Chat: one fresh `LanguageModelSession()` per request, prompt = `system` + blank line + `user` (+ "Answer with one JSON value only … matches this JSON schema: <schema>" when a schema is given), `respond(to:)` → `.content`, bounded to 55 s (server waits 60 s); JSON is validated server-side. Unavailable: registers `available:false` once, then stops (macOS < 26, ineligible Mac, SDK without the framework) or re-checks every 5 min (Apple Intelligence off / model not ready). 404/405 from the server → stops (server without the bridge). Other errors → back-off 2…60 s. Nothing in this path can crash the app: every FoundationModels call is in `AppleOnDeviceModel` (`@available(macOS 26.0, *)`), errors become `{error}`.
  * Linking: the swiftc path adds `-Xlinker -weak_framework -Xlinker FoundationModels` when the SDK has the framework (app still starts on macOS 12–25); mac-check verifies `LC_LOAD_WEAK_DYLIB`. The Xcode project relies on autolinking (no explicit framework entry, so older Xcodes still build).
* **Menus (all call page commands via `stromNative.run(id)`):** Strom › Intelligence Settings… (`mind-settings`); View › Related ⌥⌘R (`mind-related`); Go › Ask Strom… ⇧⌘Space (`mind-ask`); Tools › Proposals Inbox (`mind-inbox`), Make Context Pack… (`mind-pack`), Run Gardener (`mind-garden`); Dock menu › Ask Strom… (`mind-ask`, shows the window). **Tools › Multi-Rename… moved from ⌥⌘R to ⌃M** (the page's own native shortcut) to free ⌥⌘R for Related. ⇧⌘Space is not a macOS default shortcut (⌘Space Spotlight, ⌥⌘Space Finder search, ⌃Space/⌃⌥Space input sources, ⌃⌘Space emoji are); a user-defined global shortcut (Raycast/Alfred) on it wins before Strom sees the key. As before, the page gets keys first (app.js already maps ⌥⌘R → `mind-related` and ⇧⌘Space → `mind-ask` before its ⌘R refresh); the menu acts when the page didn't consume the key. The command ids are the ones app.js registers.
* **Dock badge:** `{cmd:'badge', count}` → `NSApp.dockTile.badgeLabel` (0 → none, > 99 → "99+"). native.js reads `GET /api/mind/status` after 3 s, on SSE `mind` events `progress` / `proposals` (at most every 3 s) and every 30 s only while Mind is indexing (stops on 404/501), and posts `proposals` when it changes; `stromNative.badge(n)` lets the frontend push immediately. When the count grows while Strom is in the background → notification "N new proposals in the inbox".
* **Notifications (`StromNotifier`, UserNotifications):** `{cmd:'notify', kind, title, body, force}` / `stromNative.notify(kind, title, body, force)`. Shown only while Strom is not the active app (unless `force`; a foreground banner then still needs a `UNUserNotificationCenterDelegate`, not implemented), one per `kind` per minute, title ≤ 120 / body ≤ 400 chars. Authorization is requested lazily with the first notification; denied / ad-hoc signature refused / no bundle identifier → silently none (one log line). native.js sends `kind:'indexed'` "Strom finished indexing" when `/api/mind/status` goes from busy (`scanning` or `queue.new+backlog > 0`, seen on ≥ 2 polls) to idle.
* **Checks:** check-strom.sh "v1.0 (Strom Mind)": Ollama `curl -s http://127.0.0.1:11434/api/tags` (informational), FoundationModels in the SDK (informational), `scripts/mcp_smoke.py` when present (pass/fail, else SKIP). mac-check "v1.0 native": weak FoundationModels link, UserNotifications link, `/api/mind/status`, the app's `apple-on-device` registration in `/api/mind/models` (macOS 26+), Ollama info, File/Tools menu items via System Events; manual items for Import from iPhone, menus, Dock badge, notifications, Apple model.
* **Not verified on this Linux box** (no Swift toolchain): every Swift line compiles only on the Mac. Highest-risk lines for review: `NSMenuItem.importFromDeviceIdentifier` (MainMenu.swift), `validRequestor` override (StromWebView.swift), `NSServicesMenuRequestor` conformance (Continuity.swift), the FoundationModels calls in `AppleOnDeviceModel` (AppleModel.swift), and whether AppKit fills an import item in a menu shown with `popUp(positioning:at:in:)` (Mind.swift).

---

### 19.18 Learned working folders (1.1.2, internal/mind/learn.go)

*Version stays 1.1.1 in the sources until the release bump to 1.1.2. No Swift changes.*

**Goal.** Strom notices folders outside the watched roots where the user really works and **proposes** adding them to Strom Mind's watched folders (§19.1) — never silently. Code: `internal/mind/learn.go` (signals, eligibility, roll-up, proposals, accept), hooks in `proposals.go` (kind, signature, suppression, accept/reject), `mind.go` (settings), `observe.go`/`loops.go` (ops, watcher), `digest.go`; fsapi: `handlers.go` (`/api/list?visit=1`, op hooks in create/rename/copy/move), `jobs_run.go` (copy/move jobs), `mind_api.go` (roots, proposals, test route); UI: `app.js` (navigate sends `visit=1`), `mind.js`/`mind.css` (inbox card, Settings › Intelligence › Privacy & Load).

**Signals** (recorded only while `suggestFolders` is on, only for *eligible* folders that are **not** inside a watched root; attributed to the folder where they happen — the parent folder of a file):
* `visit` — a user navigation in Strom: the UI's `navigate()` calls `GET /api/list?path=…&visit=1` (not for refreshes, live updates, branch views, walking up after a folder vanished (`history:false`), or tabs restored at launch (`openFresh(…, {visit:false})`)); the list handler calls `Mind.ObserveVisit(dir)` for non-MCP requests when Mind already exists. Debounced per folder per `LearnVisitDebounce` (10 min). **Pass-through:** a visit followed within `LearnTransit` (2 min) by a visit to a folder below it is removed (navigating ~/Work → ~/Work/Atlas counts only Atlas).
* file actions via `Mind.ObserveOp(op, paths)`: `open`/`reveal` → `open`; `create` (`/api/mkdir`, `/api/newfile`) and `copy` (`/api/copy`, copy jobs: the new items) → `create`; `rename` (`/api/rename`: the new path) → `rename`; `move` (`/api/move`, move jobs: the targets) → `move`. The same file opened again within 10 min counts once (de-duplicated by an FNV hash of the file name — names themselves are never stored). ≤ 200 paths per op.
* `edit` — the internal watcher: up to `LearnWatchMax` (10) folders visited within the window (strongest first, not external) are added to Mind's watcher subscription (after the roots, within `maxWatchDirs`); a change event for one of them counts as one `edit`, at most once per 10 min and not within 10 min after another action there (so Strom's own op isn't counted twice).
* `used` — macOS `kMDItemLastUsedDate`: on a (non-debounced) visit, at most once per folder per `LearnSpotlightGap` (24 h) and one check at a time, the ≤ `LearnSpotlightMax` (40) newest regular non-hidden files of the folder go through `Metadata.Attrs` (one `mdls` call; nothing on Linux). Last-used times within the window that weren't counted yet (and aren't within 10 min of a counted open of the same file) become `used` events at that time.

**Thresholds** (package variables in one block at the top of `learn.go`; tests lower them): a folder qualifies when, within `LearnWindow` (14 days), it was visited on ≥ `LearnMinVisitDays` (3) different local calendar days **or** saw ≥ `LearnMinActions` (3) file actions (open/used/edit/create/rename/move). Subtree stats are used (a folder's own signals plus its descendants'). Every signal also has a weight `0.5^(age / LearnHalfLife)` (half-life 14 days), used for the roll-up, ranking and confidence; signals older than `LearnKeep` (60 days, weight < 0.05) are pruned. Confidence = `min(0.95, 0.6 + 0.03·max(0, days + actions − 3))`.

**Roll-up.** All folders with signals and their eligible ancestors form a tree; climbing stops below the home (or the volume root) and at a folder that is strictly above a watched root's parent (a watched root's parent itself is allowed). For each top of that tree whose subtree qualifies: descend from the top while a *qualifying* child carries ≥ `LearnRollupShare` (70 %) of the top's weight → the deepest such folder is proposed (activity spread over the subfolders of one project folder → the project folder; activity concentrated in one subfolder → that subfolder). If the chosen folder is blocked (rejected, never, removed root), each qualifying child is tried the same way. If it holds more than `maxFilesPerRoot` (200 000; bounded walk skipping hidden/ignored/package entries, cached 6 h), its heaviest qualifying child is taken instead while that child carries ≥ `LearnConcentrated` (50 %) of the folder's weight (repeated until one fits), else nothing. A folder inside an on-demand root (§20.11 passage-store `Extra`) is replaced by that Extra root with `promote: true`.

**Safety limits** (`learnEligible`, checked when recording, when proposing and again on accept): only folders strictly inside the home (never the home itself), or below a volume `/Volumes/<name>/…` (never the volume root; skipped when `/Volumes/<name>` resolves to `/`) — those are flagged `external: true` ("external drive — confirm"), are never added to the watcher, and accepting them needs `{"confirm": true}` (else 409 `needsConfirm`). Never: `~/Library` and anything under it, `~/Applications`, anything outside the home (`/Applications`, system folders…), any hidden segment (`.Trash`, `.git`, `~/.config`…), package/bundle segments (`isPackageName`: `.app`, `.framework`, `.photoslibrary`…), segments matching the ignore globs (§19.13 `DefaultIgnores` + user ignores, e.g. `node_modules`, `build`, `DerivedData`) or `cache`, `caches`, `tmp`, `temp`, `trash` (case-insensitive), `/x/**` ignore subtrees, Strom's store (`ConfigDir/mind`), its config dir and the context-pack dir, folders whose privacy level is `off` or that lie under an `off` folder (`Models.Allowed(path).ai == false`). Not proposed: folders inside a watched root (and no signals are recorded there), folders in the never list (or below one; their activity is also left out of the roll-up), folders rejected within `LearnRejectFor` (60 days, learner clock), roots the user removed within 60 days, folders with an open watch-folder proposal. At most `LearnMaxOpen` (2) watch-folder proposals are open at a time. Open ones become `stale` when the folder disappears, becomes ineligible (e.g. set to `off`), gets watched, lands on the never list, or suggestions are turned off.

**Proposal** `kind: "watch-folder"`, `createdBy: "learning"`, `targets: []`, `paths: [folder]`, `features: ["folder:<folder>"]`, `sig: "watch-folder|<folder>"`, plus the fields `"folder"`, `"privacy": "local"|"cloud"` (the inherited level from `Models.Allowed`), `"privacyLabel": "Local — local models only"|"Cloud — cloud models allowed"`, `"external"?: true`, `"promote"?: true`. `title` = `You often work in ~/Work/Atlas — include it in Strom Mind?`; `detail` = `Visited on 4 days, opened 6 files in the last 14 days. It will be Local — local models only.` (+ ` Strom already reads it on demand for Chat; watching it keeps it up to date.` for promote, + ` External drive — confirm before Strom reads it.`); `evidence` = the parts (`visited on 4 days`, `opened 6 files` (open + used), `files changed 2 times` (edit), `created 1 item`, `renamed or moved 3 items`, `activity spread over 2 subfolders`, `external drive or network mount`). Generated in `GenerateProposals` (every 15 min when idle, `POST /api/mind/proposals/run`, recluster); candidates are computed before `m.mu` is taken. Only the learner creates this kind: `AddProposals` (gardener, agents, `POST /api/mind/proposals`) rejects it as an unknown kind, and the gardener digest leaves watch-folder proposals out (folders outside the roots never reach a model).
* **Accept** (`POST /api/mind/proposals/{id}/accept`, optional body `{"confirm": true}`): re-checks existence and eligibility (400 otherwise), 409 `{"error", "needsConfirm": true, "proposal"}` for external folders without confirm (the proposal stays open); then `roots += folder`, `learned += folder` (persisted in `roots.json`), purge/rescan like any scope change, Extra roots inside it are dropped from the passage store, its learner signals are cleared, and `queueUnder(folder)` queues its extractable files for background passage indexing (in a goroutine; the background workers obey the load policy). `result`: `Strom Mind now watches ~/Work/Atlas — indexing in the background`. Accepting doesn't remove roots inside the folder (overlapping roots are scanned once per root; node ids dedupe).
* **Reject** (`…/reject {}`) → suppressed for 60 days (the signature's time in `rejected`, learner clock). **Never** (`…/reject {"never": "folder"}`, "Never for This Folder") → the folder is appended to `roots.json` `never` (permanent until removed in Settings; removing it there also clears its rejection). The generic per-folder `never` map of §19.4 is not used for this kind.
* **Removing a watched root** (any source) in Settings suppresses proposing that folder for 60 days. Turning `suggestFolders` off clears all learner signals and stales open watch-folder proposals; nothing is recorded while it is off.

**Persistence.** `ConfigDir/mind/learn.json` (0600, atomic, written with the snapshot ≤ every 30 s and on close): `{"version": 1, "folders": {"/abs/folder": {"events": [{"t": ms, "op": "visit|open|used|edit|create|rename|move"}], "used"?: {"<fnv64 base36 of a file name>": ms}, "mdAt"?: ms}}, "removed"?: {"/abs/root": ms}}` — ≤ 2000 folders (weakest dropped), ≤ 300 events per folder. Settings in `roots.json` (below). Proposals, rejections and learning stats live in the graph snapshot like every proposal.

**HTTP API changes** (token-protected; agents = `X-Strom-Client: mcp`):
* `GET /api/list?path=…&visit=1` — unchanged answer; `visit=1` records a visit (user requests only; ignored for agents).
* `GET /api/mind/roots` → `{"settings": S, "defaults": S, "sources": {"/abs/root": "default"|"user"|"learned"}}`, where `S` (§19.13) gains `"learned": [abs…]` (roots added by accepting a watch-folder proposal; always a subset of `roots`), `"never": [abs…]` (never suggest; agents get `[]`) and `"suggestFolders": bool` (default `true`; a missing key in an older `roots.json` means `true`). `sources`: `learned` when in `learned`, `default` when one of Strom's default roots, else `user`.
* `POST /api/mind/roots` *(user)* accepts in addition `{"learned"?: [paths], "never"?: [paths] (≤ 500, `~/…` expanded, deduplicated), "suggestFolders"?: bool}` → same shape as GET. `learned` entries not in `roots` are dropped (so removing a learned root from `roots` also removes it from `learned`). Example: `{"never": ["~/Studio/Beacon"], "suggestFolders": true}`.
* `GET /api/mind/proposals` / `GET /api/mind/proposals/{id}`: watch-folder proposals are omitted for agents (the single route answers 404, and for other kinds 404 when a path isn't visible to the agent); `open` counts only what the caller can see. Accept/reject stay user-only (403 for agents).
* `POST /api/mind/test/learn {"advance": "24h"}` → `{"ok": true, "offsetMs": n}` — **only in `--test` mode** (platform.Test) and never for agents (404 otherwise): moves the learner's clock forward (a negative duration resets it); used by the smoke test to simulate visits on several days. The offset is in memory only.

**UI.**
* Inbox card `.mind-prop[data-kind="watch-folder"][data-folder]` (+ `data-external="1"`): chip "Watch folder", author "Learned", title, detail, the folder (`.mind-prop-folder`), privacy line `.mind-prop-privacy[data-level]` "It will be Local — local models only", for external folders `.mind-prop-external` "External drive — you’ll be asked to confirm", Why? evidence, buttons Accept (external: confirm dialog "Include “X”?" first, then `{confirm:true}`), Reject, Never for This Folder (`{never:"folder"}`). After Accept the toast shows the server's result.
* Settings › Intelligence › Privacy & Load: watched folders `#mind-roots .mind-list-row[data-path][data-source]` with a source badge `.mind-src` (Default / Added by you / Learned) and the remove button; checkbox `#mind-suggest-folders` "Suggest folders I work in" (`POST /api/mind/roots {suggestFolders}`); list `#mind-never` "Never suggest" (rows with a remove button → `POST /api/mind/roots {never}`).

**Tests.** Go `internal/mind/learn_test.go`: signals + debounce + same-file de-dupe + decay/pruning; visit-day threshold (2 days no, 3 days yes; title, detail, privacy label, paths; no duplicate while open); window (old visits don't count); action threshold (open/rename/create; `terminal` ignored); roll-up to the common parent, deepest folder ≥ 70 %, never the home, not above a watched root's parent (the parent itself allowed); pass-through visits; all safety exclusions (home, ~/Library, ~/Applications, hidden, node_modules/.git/build/cache, packages, off and under off, pack dir, Strom's store, outside home, system paths, volume root, relative) + end-to-end nothing recorded/proposed for Library/off/inside a root/home; external flag + accept needs confirm; reject → 60-day suppression with children proposed instead, never list (persisted in roots.json, blocks after 60 days, removable), max 2 open; Extra root promoted (and dropped from Extra on accept), nothing recorded inside roots, removed root suppressed 60 days; accept → learned root + sources + file queued + scanned, persisted across restart, removing it drops it from learned; privacy inheritance shown (cloud/local) and off later → stale; persistence of signals, rejection and never across restart; suggestions off clears and stops; Spotlight last-used counted once (with a Strom open de-duped, old ones ignored); too-big folder → concentrated child; watcher edits debounced and not echoed after an own op; agents can't create the kind, digest excludes it. `internal/fsapi/learn_api_test.go`: `visit=1` vs plain listings over 3 simulated days (test route), proposal fields, agents (hidden list, 404 single, 403 accept, 404 test route, can't propose the kind, never list stripped, POST roots 403), accept → `learned` + `sources`, POST roots never (with `~`) + suggestFolders, Strom ops (newfile, rename, copy) → op-driven proposal, Never → roots.json.
Smoke (+2 → 123): visits on 3 simulated days (`/api/mind/test/learn`) to ~/Work/Atlas, ~/Studio/Beacon, a ~/Library subfolder and an Off folder → exactly two watch-folder cards (Atlas with "Visited on 3 days" and "It will be Local — local models only"), none for Library/Off; Accept → `learned` + source badge "learned" in Settings › Privacy & Load, and `POST /api/mind/passages` (scope all) finds the Atlas file; Never on Beacon → in the never list (Settings row with a remove button), not proposed after 3 more days; Library/Off/home never proposed (`status=all`).

## 20. v1.1 — Chat with your files (grounded answers with sources)

**Goal.** Ask questions about the *contents* of your files and get answers with sources — "What did we agree with Bosch about the payroll go-live?" — using Ollama by default, any configured model, or **no model at all** (extractive answers). Same privacy rules as §19.8 (Off never used; Local → local models only; Cloud → cloud allowed), transparency log, MCP scoping.

### 20.1 Full-text extraction (internal/mind/extract*)
* Pure Go, stdlib: txt/md/csv/json/xml/html (tags stripped)/rtf (control words stripped)/**docx, xlsx, pptx** (zip + XML: word/document.xml, xl/sharedStrings.xml + sheets, ppt/slides/*.xml; also headers/footers/notes), **odt/ods/odp** (content.xml), eml (headers + text parts), **PDF** (basic extractor: xref-free scan of content streams, FlateDecode via compress/zlib, text operators Tj/TJ/'/" with simple encodings; best effort, skip on failure).
* macOS preferred paths when available: the native shell's **PDFKit bridge** (`PDFDocument.string`, see §20.6) for PDFs, `textutil -convert txt -stdout` for doc/rtf/rtfd/webarchive/odt when Go extraction yields nothing, `mdls -raw -name kMDItemTextContent` as last resort.
* Limits: max 2 MB of text per file (configurable), max 50 MB file size, timeout 10 s per file; failures logged in the index status, never fatal.
* Only for folders where Models.Allowed says AI may read content — **except** the no-model local index: text extraction + chunking + lexical index are local computations and run for `local` and `cloud` folders even when "Use AI models" is off; never for `off` folders.

### 20.2 Passages and index
* Chunking: ~800 characters with 150 overlap, split on paragraph/sentence boundaries; keep page numbers (PDF), sheet names (xlsx), slide numbers (pptx), headings (docx/md) as `loc`.
* Store `mind/passages/` — per file: passages (text, loc, offset), file mtime/size signature (re-extract on change), embedding per passage (embed task model; lexical fallback). Inverted index for **BM25** over passages (persisted, incremental).
* Retrieval = hybrid: BM25 top-50 ∪ vector top-50 → reciprocal rank fusion → graph boost (passages from files linked to entities mentioned in the question, and from the same cluster) → diversify (max 3 passages per file) → top-K (default 8, ≤ 20).
* Scope filters: all allowed folders / current folder (recursive) / selection / entity / cluster / Ask result; respects privacy and MCP visibility.

### 20.3 Answering
* With a model (task `chat`, new in routing; default = tier "smart" model, fallback chain like `ask`): prompt with the question, the conversation (last 6 turns), and numbered passages `[1]..[K]` (file name, loc, text); instruct to answer only from passages, cite like `[2]`, say "I couldn't find this in your files" when unsupported; stream tokens (Ollama `/api/chat` stream:true; OpenAI-compatible stream; Anthropic stream) to the UI via SSE or chunked HTTP.
* Validate citations: strip numbers that don't exist; answer gets `sources: [{n, path, loc, snippet, score}]`.
* **No model / Use AI models off / model fails:** extractive answer — the top passages with highlighted query terms, grouped per file, labelled "Most relevant passages (no model)".
* Cloud models only if *every* passage comes from `cloud` folders; otherwise passages from `local` folders are dropped for that request with a visible note ("2 sources skipped — local-only folders").
* Transparency log entries for each chat request (task `chat`, files, bytes).

### 20.4 API
* `POST /api/mind/chat {question, conversationId?, scope:{kind:"all"|"folder"|"selection"|"entity"|"cluster", value?}, k?, stream?:true}` → if stream: `text/event-stream` with events `sources` (list), `token` (text delta), `done` ({answer, sources, model, provider, extractive:bool, skipped:{local:n, off:n}}), `error`; else JSON `done` object.
* `GET /api/mind/chats` (conversation list: id, title, updated), `GET /api/mind/chats/{id}`, `DELETE /api/mind/chats/{id}` — stored in `mind/chats/*.json` (local only; setting "Keep chat history" default on; "Clear history").
* `GET /api/mind/index/status` (files with passages, failed extractions with reasons, last run), `POST /api/mind/index/rebuild`.
* `GET /api/mind/passage?path=&loc=` → passage text for the preview highlight.
* MCP: new tools `strom_passages` (question/query → top passages with path, loc, snippet — lets Claude ground its own answers) and `strom_chat` (Strom's own answer + sources, only if the user enabled "Agents may use Strom's model" — default off).

### 20.5 UI
* **Chat panel** (right side like Related, or a sidebar item "Chat"; shortcut ⌥⌘C? check conflicts → choose ⌥⌘J if taken): conversation view, input box, scope chip (All / This folder / Selection / entity / cluster — defaults to current context), model indicator ("Ollama · gemma4:12b" / "No model — passages only"), streaming answer with **clickable citations** `[n]` → opens the file in a tab, selects it and opens the preview at the passage (highlight); sources list under the answer with file icon, name, loc ("p. 4", "Sheet Budget", "Slide 3"), snippet; actions: Copy answer, Make Context Pack from sources, Reveal all sources (virtual folder).
* Ask mode in the search field gets a toggle "Answer" vs "Find files"; ⇧⌘Space opens Chat with the question.
* History list (conversations), New chat, Clear history.
* Index status in Settings › Intelligence (new "Index" sub-pane): counts, failed files with reasons, Rebuild.
* Accessibility: chat log is a live region (polite), citations are buttons with labels "Source 2: Contract.pdf, page 4".

### 20.6 Native
* PDFKit bridge for text extraction (like the Apple model bridge §19.14): server queues `extract` jobs (path) on `GET /api/mind/native/next` long-poll; shell answers `POST /api/mind/native/result {id, text, pages:[{n, text}]}` using `PDFDocument(url:)` → per page `page(at:).string`; availability registered via `POST /api/mind/native {pdf:true}`. Bounded time per job (20 s), max pages 2000. Falls back to the Go extractor when the shell isn't there (browser mode, tests).
* Menu: View › Chat (shortcut chosen by the frontend), Dock menu "Chat with Strom…".

### 20.7 Tests
Go: extraction per format with tiny handcrafted fixtures (docx/xlsx/pptx/odt built in tests with archive/zip; PDF with a hand-written minimal PDF incl. a FlateDecode stream), chunking boundaries + locs, BM25 correctness, hybrid fusion determinism, privacy (off never indexed; local passages never sent to a cloud fake; MCP scope), streaming endpoint (SSE framing), citation validation, extractive mode without models, chat history CRUD. Smoke: fixture with docx/xlsx/pdf/txt contents; fake Ollama `/api/chat` streaming that answers from the given passages with citations; checks: answer streams, citations open the right file at the passage, extractive mode with models off, scope "This folder" restricts sources, local-only source skipped for a cloud provider (fake cloud), index status lists a deliberately broken file, MCP `strom_passages`.

### 20.8 Backend as built (internal/mind extract*/passages*/bm25/retrieve/chat, internal/ai chat, internal/fsapi chat_api.go + native_api.go, internal/mcp)

*Status: contracts below are binding for the frontend (web/static, scripts/smoke.py) and the native shell (PDFKit bridge). Routes are token-protected JSON like every `/api/mind/*` route; errors `{"error": msg}` (400 validation, 403 agents/user-only, 404 unknown, 503 Mind unavailable).*

#### Shared shapes
* `Loc` (machine string, used in URLs and stored): `"page:4"` (PDF, 1-based), `"sheet:Budget"` (xlsx/ods), `"slide:3"` (pptx/odp, 1-based), `"heading:Payroll go-live"` (docx/odt/md/html heading in effect), `""` (none). `locLabel` is the display text: `"p. 4"`, `"Sheet Budget"`, `"Slide 3"`, `"§ Payroll go-live"`, `""`.
* `Source` (one numbered passage):
  `{"n": 1, "path": "/abs/Contract.pdf", "name": "Contract.pdf", "loc": "page:4", "locLabel": "p. 4", "index": 7, "offset": 5120, "snippet": "…≤ 320 chars around the best match…", "text": "full passage text (≤ ~900 chars)", "score": 0.0328, "cited": true, "level": "local|cloud", "entry": Entry}`
  — `n` = the number used in `[n]` citations (1…K); `index` = passage index inside the file (for `/api/mind/passage`); `offset` = UTF-8 byte offset of the passage in the extracted text (segments joined with a blank line); `score` = fused retrieval score (higher = better, not normalized); `cited` = the answer cites it (extractive answers: every shown passage is `cited:true`; `sources` events always carry `cited:false`); `entry` = the `/api/list` entry shape (omitted when the file vanished).
* `Skipped` = `{"local": n, "off": n}` — `local`: passages dropped because the answering provider is a cloud provider and they come from `local` folders; `off`: files in an explicit scope (folder/selection) that are `off` and therefore never indexed.
* `Done` (the final answer):
  ```json
  {"conversationId": "c-20261125-ab12cd", "turn": 3, "title": "Bosch payroll go-live",
   "question": "What did we agree with Bosch about the payroll go-live?",
   "answer": "The go-live was moved to 1 March 2027 [1], with a parallel run in February [2].",
   "sources": [Source…], "citations": [1, 2],
   "model": "gemma4:12b", "provider": "ollama", "extractive": false,
   "skipped": {"local": 0, "off": 0}, "note": "", "terms": ["bosch", "payroll", "go", "live"],
   "fallback": "", "elapsedMs": 1234}
  ```
  `answer` is authoritative: the UI replaces the streamed token text with it (it differs when invalid citations were stripped or when the model failed mid-stream and Strom fell back to the extractive answer). `citations` = valid citation numbers in order of first appearance. `note` = human text such as `"2 sources skipped — local-only folders"` (empty when nothing to say). `fallback` = why the answer is extractive although a model was configured (`"Use AI models is off"`, `"no chat model available"`, the model error), `""` otherwise. Extractive: `model:""`, `provider:"extractive"`, `extractive:true`, `answer` starts with `"Most relevant passages (no model)"` followed by passages grouped per file in markdown (`**File.pdf** · p. 4` line, then the snippet with query terms wrapped in `**…**` and ending with ` [n]`); every shown passage has `cited:true`. When nothing was found: `answer` = `"I couldn't find this in your files."`, `sources: []`.

#### `POST /api/mind/chat`
Body: `{"question": "…" (1…2000 chars, required), "conversationId"?: id (unknown/expired id → a new conversation, its id is returned), "scope"?: Scope, "k"?: 1…20 (default 8), "stream"?: bool, "extractive"?: bool}`.
* `Scope` = `{"kind": "all"|"folder"|"selection"|"entity"|"cluster"|"ask", "value"?: string, "paths"?: [abs paths]}` — `folder`: `value` = folder path (recursive); `selection`: `paths` (or `value` = one path; folders in a selection count recursively); `entity`: `value` = entity name/alias/id; `cluster`: `value` = cluster id; `ask`: `value` = an Ask question, scope = the files of `POST /api/mind/ask` for it; missing/`all` = all indexed files of watched folders that are not `off`. Unknown entity/cluster → 404.
* `extractive: true` forces the passages-only answer (no model request at all).
* `stream: true` (or header `Accept: text/event-stream`) → `200 text/event-stream` (`Cache-Control: no-store`, `X-Accel-Buffering: no`), frames `event: <name>\ndata: <one-line JSON>\n\n`, in this order:
  1. `event: sources` — `{"conversationId", "sources": [Source…] (cited:false), "skipped": Skipped, "provider", "model", "extractive": bool, "terms": [...]}`. May be sent a **second time** (replace the list) when the first provider failed before any token and a fallback provider uses a different passage set (e.g. cloud → local).
  2. `event: token` — `{"text": "delta"}` (0…n times; none for extractive answers).
  3. exactly one of `event: done` — `Done`, or `event: error` — `{"error": msg, "status": http-like code}` (validation errors are answered *before* the stream starts as normal JSON 400/404; `error` frames are only for failures after the headers went out, e.g. Mind closing).
  Comment frames `: ping` may appear every 15 s while waiting for the model.
* otherwise → `200` JSON `Done`.
* Agents (`X-Strom-Client: mcp`): 403 `{"error": "Agents may not use Strom's model — turn on “Agents may use Strom's model” in Settings › Intelligence › Agents"}` unless `ai-settings.json` `mcp.agentsMayUseModel` is true; when allowed, only visible files are retrieved (paths in `scope` must be visible, else the standard MCP 403) and nothing is stored in the chat history.

#### `POST /api/mind/passages`
Retrieval only (no model): body `{"question", "scope"?, "k"?: 1…20 (8)}` → `{"question", "passages": [Source…] (cited:false), "skipped": Skipped, "terms": [...]}`. Agents: visible files only (used by MCP `strom_passages`, always allowed).

#### Chat history
* `GET /api/mind/chats` → `{"chats": [{"id", "title", "created": ms, "updated": ms, "turns": n}] (newest first), "keepHistory": bool}`.
* `GET /api/mind/chats/{id}` → `{"id", "title", "created", "updated", "turns": [Turn…]}`; `Turn` = `{"role": "user"|"assistant", "text", "time": ms, "scope"?: Scope (user turns), "sources"?: [Source without entry/text], "citations"?, "model"?, "provider"?, "extractive"?, "skipped"?, "note"?}`.
* `DELETE /api/mind/chats/{id}` → `{"ok": true}` (404 unknown). `DELETE /api/mind/chats` or `POST /api/mind/chats/clear` → `{"ok": true, "removed": n}`.
* Stored as `ConfigDir/mind/chats/<id>.json` (0600, atomic), only while `chat.keepHistory` is on (default true; `POST /api/mind/settings {"settings": {"chat": {"keepHistory": false}}}`). With it off, conversations live in memory only (still used as context for follow-up questions) and nothing is written; turning it off does not delete existing files (use clear). Ids `c-YYYYMMDD-<6 hex>`; title = the first question (≤ 80 chars). Conversation context sent to the model: the last 6 turns.
* All chat-history routes are user-only (403 for agents).

#### Index
* `GET /api/mind/index/status` → `{"files": n (files with passages), "passages": n, "embedded": n (passages with model vectors), "embedModels": {"ollama:qwen3-embedding:0.6b": n}, "pending": n, "running": bool, "lastRun": ms, "lastFile": "/abs"|"", "failed": [{"path", "name", "reason", "time": ms}] (≤ 500, newest first), "failedCount": n, "truncated": ["/abs" …] (native extraction returned only part of the PDF), "methods": {"go": n, "native": n, "textutil": n, "mdls": n}, "bytes": n (extracted text), "native": {"pdf": bool, "available": bool}, "limits": {"maxTextBytes": 2097152, "maxFileBytes": 52428800, "timeoutMs": 10000}}`. User-only.
* `POST /api/mind/index/rebuild {"path"?: abs}` → `{"ok": true, "queued": n}` — drops the passages of path (or everything, incl. the BM25 index) and re-extracts in the background. User-only.
* `GET /api/mind/passage?path=&index=|loc=[&q=]` → `{"path", "name", "index", "loc", "locLabel", "offset", "text", "count": passages in file, "terms": [...] (from q)}`; with `loc` the first passage with that loc. 404 when the file has no passages / no such passage. Agents: path must be visible.
* SSE on `/api/events`: `{"type":"mind","what":"index","files","passages","pending","running"}` (≤ 1/s).

#### Settings added to `ai-settings.json` (`GET/POST /api/mind/settings`)
`"chat": {"keepHistory": true, "k": 8}` and `"mcp": {"allowLocalOnlyForMCP": false, "agentsMayUseModel": false}`; routing gets task `chat` (default `{"provider": "ollama", "model": "", "fallback": ["apple", "lexical"]}`, role `smart`). Transparency log task `chat` (paths = files of the passages sent, bytes = prompt bytes).

#### Native PDF bridge (for the Swift shell; mirrors the Apple bridge)
1. `POST /api/mind/native {"pdf": true, "maxPages"?: 2000}` → `{"ok": true}` — register at launch and whenever availability changes (`pdf:false` fails queued jobs → Go extractor).
2. Loop `GET /api/mind/native/next?wait=25` (max 30) → `200 {"id": "n1a2b3", "op": "extract", "kind": "pdf", "path": "/abs/file.pdf", "maxPages": 2000}` or `204` after `wait` seconds. Every poll is a heartbeat: the bridge counts as available only while the shell polled within the last 90 s.
3. `POST /api/mind/native/result {"id", "pages": [{"n": 1, "text": "…"}…] (n = 1-based page number, ≤ maxPages), "text"?: "whole text when pages are unknown", "pageCount"?: n, "truncated"?: bool, "note"?: "…", "error"?: "…"}` → `{"ok": true}` (404 unknown/expired id). Unknown fields are ignored. `truncated:true` is a partial success: the pages that came back are indexed and the file is listed in index status `truncated`. Use `PDFDocument(url:)` and `page(at:).string` per page. The 20 s expiry starts when the job is queued.
4. `GET /api/mind/native` → `{"pdf": bool, "available": bool, "lastSeen": ms}`.
Jobs time out after 20 s; then, and when the shell is absent or answers with `error`/empty text, the Go extractor runs. All native routes are user-only (403 for agents).

#### MCP tools (15 tools now; the two new ones are listed after `strom_open`)
* `strom_passages` `{question*, k 1–20 (8), path?}` → `POST /api/mind/passages` (`path` = folder scope) → `{passages: [{n, path, name, loc, locLabel, snippet, score}], skipped, note?}`.
* `strom_chat` `{question*, k, path?}` → `POST /api/mind/chat {stream:false}` → `{answer, sources: [{n, path, name, loc, locLabel, snippet}], citations, model, provider, extractive, note}`; tool error "Strom's own model is not available to agents: the user can allow it in Settings › Intelligence › Agents (“Agents may use Strom's model”)." when the setting is off (default).

### 20.9 Frontend as built (1.1, web UI)
Files: new `web/static/chat.js` (all Chat UI; `window.StromChat`) and `chat.css`. Changes in `app.js` (⌥⌘J, ⇧⌘Space routing, commands `mind-chat` / `mind-chat-open` / `mind-chat-selection`, Ask mode toggle, `openPassage` + preview passage card, F6 focus area for the right-hand panel, key guard for `#chat`), `mind.js` (sidebar item **Chat** in Meaning, Index sub-pane hook, task `chat` in Tasks, agents setting hook, Related ↔ Chat exclusivity, `mind:sources:` restore, exports `toEntry`, `renderSection`, `models`, `loadModels`, `settingsSub`), `icons.js` (`i-chat i-stop i-send i-history`), `index.html` (`#ask-mode`, `<aside id="chat">`, chat.css/chat.js), `scripts/fake_ollama.py`, `scripts/smoke.py`, `scripts/mcp_smoke.py`. native.js unchanged.

* **Shortcut and commands.** **⌥⌘J** = `mind-chat` (⌥⌘C is Copy Path). It toggles the panel: closed → opens it and focuses the input; open with the focus elsewhere → focuses the input; focus inside the panel → closes it. `mind-chat-open` always opens (Dock menu “Chat with Strom…”). `mind-chat-selection` (row menu “Ask About This File…/These Files…”) opens a new chat scoped to the selection. Palette: “Chat with Your Files ⌥⌘J”, “Open Chat”. app.js handles ⌥⌘J before its own shortcuts, so the native menu item only acts when the page didn’t consume the key.
* **⇧⌘Space** (`mind-ask`) keeps the 1.0 behaviour as the entry point (focus the search field in Ask mode) and adds: pressed again while the Ask field has focus, it opens Chat with the typed question; while the Chat panel is open it focuses the chat input. Without the chat routes it falls back to Strom Mind’s Ask.
* **Ask mode toggle** `#ask-mode` (radiogroup “Ask gives”: **Answer** / **Find files**, next to the Names/Contents/Ask scope; shown only in Ask mode when Chat is available). “Answer” sends Enter to Chat (`StromChat.command('ask', {question})`), “Find files” keeps the 1.0 virtual folder. Remembered in localStorage (`askMode`, default `find`, so 1.0 habits don’t change). Hooks `strom.askMode(m?)`, `strom.renderAskMode()`.
* **Chat panel** `<aside id="chat" role="complementary" aria-label="Chat with your files">`, right grid column like Related (`#main.with-chat`, `--chat-w` 360 px); only one of Related / Chat is shown at a time. Open state remembered (`strom.chat.open`). Parts:
  * header: title, History (`#chat-history-btn`, `aria-expanded`), New chat (`#chat-new`), Close;
  * bar: **scope chip** `#chat-scope` (`aria-haspopup=menu`, `data-kind`) — menu items `scope-all` “All files”, `scope-folder` “This folder: X” (current folder, recursive), `scope-selection` “Selection: n items”, plus `scope-entity` / `scope-cluster` / `scope-ask` when an entity, cluster or Ask view is shown. Default = the context (entity/cluster/Ask view, else All files) and follows `strom:view` until the user picks one or the conversation has started. Body: §20.8 `Scope` (`selection` sends `paths`). **Model indicator** `#chat-model`: before an answer from `GET /api/mind/models` `routing.chat` (fallback `routing.ask`) — “Ollama · gemma4:12b”; “No model — passages only” when `useModels` is off or the chain starts with `lexical`; after an answer from its `provider`/`model` (☁ and a blue dot for cloud providers);
  * `#chat-log` (`role=log`, `aria-live=polite`, `aria-relevant=additions`, focusable): question bubbles and answers; empty state with three example questions;
  * form: `#chat-input` (textarea, autosize ≤ 130 px; Return asks, ⇧Return new line, Esc stops streaming / clears / returns to the list), `#chat-send`, `#chat-stop` (shown while streaming).
* **Streaming.** `fetch('/api/mind/chat', {method:'POST', headers: {X-Strom-Token, Accept: text/event-stream}, body: {question, conversationId?, scope, stream:true}, signal})` and a `ReadableStream` reader that splits frames on blank lines, ignores `:` comments (pings) and JSON-parses `data:`. `sources` → sources list + provider/model/extractive/terms (a second `sources` frame restarts the answer), `token` → appended text (re-rendered once per animation frame, the log stays scrolled to the bottom unless the user scrolled up), `done` → the authoritative answer replaces the streamed text, `error` → message. A non-SSE answer is treated as `done`. 4xx before the stream: the server’s message. Stop = `AbortController.abort()` (turn marked “Stopped.”). While streaming the answer element has `aria-busy=true`; at the end `announce()` says “Answer ready, n sources”.
* **Answer rendering** (DOM only): paragraphs, `- `/`1.` lists, `**bold**`, citations `[n]` / `[1, 2]` → `button.chat-cite[data-n]` with `aria-label` “Source 2: Contract.pdf, page 4” (spoken loc: page / sheet / slide / section) and a title with the `locLabel`. Extractive answers: head “Most relevant passages (no model)” (the header line of the answer is dropped from the text), groups per file (`**File**`, `loc:` lines, `> snippet [n]` quotes), `**term**` rendered as `<mark>`. Notes `.chat-note`: the server’s `note`, else computed from `skipped` (“2 sources skipped — local-only folders”, “1 file skipped — privacy Off”), plus “No model answer: <fallback>” when a configured model failed. **Sources** (`section.chat-sources`): `li.chat-src[.cited]` → `button.chat-src-open[data-path][data-n]` with number, file icon (the app’s sprite for the `entry`), name, `locLabel`, snippet with the query terms marked; ↑/↓ move between them. **Actions** toolbar (←/→): Copy (answer + “Sources:” list with paths), Context Pack (`StromMind.openPack({source: {paths}})`, cited sources first), Show Sources (virtual folder `kind:'sources'`, key `sources:<conversationId>:<turn>`, entries from `Source.entry` or `GET /api/info`; tab history restores it through `StromMind.restore` → `StromChat.restore`).
* **Citation → passage.** `GET /api/mind/passage?path=&index=|loc=&q=` (falls back to the source’s `text`/`snippet`), then `strom.openPassage(path, {text, loc, label, terms, page, offset})`: the current tab when it already shows the folder (not a search), else a new tab; selects the file, opens the preview pane and focuses the list. The preview shows a **cited passage card** `section#preview-passage.pv-passage` (title “Cited passage · p. 4”, the passage with the terms marked, a close button) above the stage for every kind; text previews additionally wrap the passage in `mark#preview-mark` (whitespace-insensitive match of the first 80/32 chars, else `offset`) and scroll it to the centre; PDF previews open at `#page=N`. The card disappears when the selection moves to another file.
* **History** (`#chat-history`, a region that replaces the log while open): `GET /api/mind/chats` → items (title, relative time, number of questions) with open (`GET /api/mind/chats/{id}`, user/assistant turns paired, last scope restored) and delete (`DELETE …/{id}`); “Clear History…” (confirm, `POST /api/mind/chats/clear`). With `keepHistory:false` a note links to Settings › Intelligence › Index. New chat clears the conversation id (the server starts a new one).
* **Settings › Intelligence › Index** (sub-tab `#mind-sub-index`, between Privacy & Load and Agents; built by `StromChat.indexPane`): state (`Up to date` / `Reading files… n to go`), counts (files, passages, with model vectors), readers used (`methods`), last change, **Couldn’t read (n)** list `#chat-index-failed` (`.chat-failed-row[data-path]` with name, reason and a Show button), **Rebuild Index…** (`#chat-index-rebuild`, confirm, `POST /api/mind/index/rebuild`), limits note; then **Keep chat history** (`#chat-keep-history` → `chat.keepHistory`), **Answer from** n passages (`#chat-k` → `chat.k`), Clear History…. SSE `what:"index"` refreshes the open sub-pane (debounced 1.2 s). **Agents** sub-pane: “Agents may use Strom’s model” (`#mind-agents-model` → `mcp.agentsMayUseModel`, default off). **Tasks**: row `#mind-route-chat` “Chat answers”.
* **Sidebar**: Meaning section item **Chat** (`.mind-node[data-mind-key=chat]`, after Inbox; Enter/click opens the panel; context menu Open Chat / New Chat / Chat History).
* **Keyboard**: F6 / ⇧F6 include the right-hand panel (Chat input or Related); app shortcuts that act on the file list are ignored while the focus is in `#chat`; Esc in the panel closes the history or stops streaming.
* **Not available**: `StromChat.available()` is decided by probing `GET /api/mind/chats` after Strom Mind answered; 404/405/501/503 → the sidebar item, Ask toggle and row menu item stay hidden, ⌥⌘J shows the panel with “Chat isn’t available.” and a disabled input; the Index sub-pane shows a one-line note.
* **Smoke** (`scripts/smoke.py`, +11 checks → 117): `make_chat_fixture` builds `~/Desktop/Chat` after the 1.0 checks (so they run unchanged): a `.docx` (headings), `.xlsx` (sheet “Budget”, shared strings) — both minimal OOXML written with `zipfile` —, a hand-written two-page PDF with FlateDecode content streams (zlib), a `.txt`, a broken `.docx`, `Archive/` (scope) and `Private/` (set to `local` while `Chat/` is `cloud`). `fake_ollama.py`: requests carrying numbered passages (`[n] Name (loc)` … `Question:`) get a grounded answer that cites the passages containing the question’s words (or “I couldn't find this in your files.”), streamed as Ollama NDJSON / OpenAI SSE (`/v1/chat/completions`) / Anthropic SSE (`/v1/messages`) or returned whole; `fake.chats` records each request with its passages; `token_delay` controls the streaming pace. Checks: index (all four formats with locs `heading:` / `sheet:Budget` / `page:2`, broken file in `failed`), streaming answer with citations (answer length observed growing while `aria-busy`), citation → new tab + selection + passage card (docx; PDF at p. 2 with `#page=2`), extractive mode with “Use AI models” off (no model request), scope “This folder”, cloud provider = `openai` pointed at a second fake (keys via `POST /api/mind/settings {keys}`) → local-only passages skipped with the note and never in the fake’s requests, history (open, delete, clear), Ask mode “Answer” + ⇧⌘Space, Stop/Esc + ⌥⌘J + keyboard citation, Settings Index/Agents/Tasks, MCP `strom_passages` (and `strom_chat` refused while the setting is off) via `mcp_smoke.run(passages=…)`. A11Y_AUDIT runs on the chat panel, an answer, the history and the Index/Agents sub-panes. Screenshots `20-chat-*.png`, `20-settings-index.png`.
* **Deferred / limits**:
  * the panel width is fixed (no splitter yet; `--chat-w`);
  * text previews highlight only within the first 64 KB the preview loads; PDF/Office previews show the passage card (PDF jumps to the page) but don’t highlight inside the rendered document;
  * no rename of conversations, no export of a conversation;
  * the answer renderer is a small markdown subset (no tables, code blocks or links);
  * history and scope chip don’t list “Ask result” scopes from the history of other conversations.

### 20.10 Native as built (macos/Sources/PDFText.swift, MainMenu.swift, Automation.swift, AppDelegate.swift)

* **`NativeExtractBridge`** (PDFText.swift) — the PDFKit side of §20.8, shaped like `AppleModelBridge` (§19.14). Started once by `AppDelegate.fetchToken` right after `AppleModelBridge.shared.start()`, i.e. when the server's API token is known; it reads `StromServerInfo.shared.current` on every turn, so a restarted server (new token) is picked up.
  * Registers with `POST /api/mind/native {"pdf": true, "maxPages": 2000}` — at start, again whenever the server token changes or a request answers 401/403, and every 60 s (harmless repeat; the poll itself is the heartbeat).
  * Loops `GET /api/mind/native/next?wait=25` (request timeout 75 s). `200` with a job → extract → `POST /api/mind/native/result`; `204`, an empty body, `null` or `{}` → poll again; **404/405 on registration or poll → stop polling for this launch** (older server); other failures → exponential back-off 2…60 s.
  * Job fields read: `id` (string or number), `op` (must be `"extract"`), `kind` (must be `"pdf"`, default `"pdf"`), `path` (absolute; `~` expanded), `maxPages` (honoured when smaller than 2000). Anything else is answered with `{id, error}`.
  * Before PDFKit: path must exist, be a regular file and ≤ 50 MB (§20.1), else `{id, error}`.
  * Extraction runs on `DispatchQueue.global(qos: .utility)`; the `PDFDocument` is created, read and released on that one worker thread (only `String`s leave it). `PDFDocument(url:)` nil → error "damaged or not a PDF"; `isLocked` (password needed) → error "The PDF is password-protected." (encrypted PDFs that open without a password are read). Pages: `pageCount`, then `page(at: i)?.string` for i < min(pageCount, maxPages), each inside `autoreleasepool`; whitespace-only pages are skipped (page numbers stay true, 1-based `n`); text is capped at 2 MB (UTF-8) per job.
  * Time bound: an 18 s timer races the worker (the server expires jobs after 20 s, the 2 s margin is for posting). Whoever finishes first resumes the caller once (lock-guarded collector); after the timer the worker stops at the next page boundary. A timeout with pages already read posts those pages with `truncated: true`; with none it posts an error, so the Go extractor takes over.
  * Result body: `{"id", "pages": [{"n", "text"}], "text": pages joined by blank lines, "pageCount": n, "truncated": bool}` plus `"note"` when a non-fatal problem occurred; or `{"id", "error"}`. A PDF with pages but no text layer at all answers `error: "The PDF has no text layer (scanned pages?)."` (server falls back / records the failure). `pageCount`, `truncated` and `note` are extra fields beyond §20.8 — ignored by a lenient JSON decoder.
  * Linking: `import PDFKit` autolinks PDFKit.framework (framework module); the Quartz umbrella (already linked for Quick Look) re-exports it as well, so neither `build-mac.sh` nor the Xcode project needed a new framework entry. PDFKit exists since macOS 10.4 — no availability checks for the 12.0/13.0 targets.
* **Menus.** View › **Chat** — command id `mind-chat`, **⌥⌘J** (⌥⌘C is Edit › Copy Path; ⌥⌘J was free in MainMenu.swift and app.js). Dock menu: **Chat with Strom…** (after Ask Strom…) → `enqueue("mind-chat")`, which also brings the window forward and is queued until the page is ready. The web UI must handle `mind-chat` in `stromNative.run` and its own ⌥⌘J key handler.
* **Xcode project.** `PDFText.swift` added (file reference, Sources group, Sources build phase; new unique IDs).
* **Checks.** `check-strom.sh` "v1.1" section: PDFKit in the SDK, PDFText.swift in the project, bridge started in AppDelegate, menu/Dock wiring. `scripts/mac-check.sh` "v1.1 native": shell links PDFKit (or Quartz), bridge registered (`GET /api/mind/native` → `pdf && available`, fallback `GET /api/mind/index/status` → `native.pdf`), View menu has Chat; manual checklist: chat via ⌥⌘J/Dock, PDF citation "p. 3" opens the passage, password-protected and scanned PDFs listed as failed, 500+ page PDF within the time bound, extractive answers with page numbers, streaming with Ollama.
* **Not verified on the Linux box** (no Swift toolchain). Highest-risk lines: `PDFDocument`/`PDFPage.string` used off the main thread (PDFText.swift `readPages`) — fine as long as the macOS 27 SDK doesn't mark PDFDocument `@MainActor` (it would show as a 13.0 type-check warning); `autoreleasepool { … }` returning a value; autolinking of PDFKit via `import PDFKit` (mac-check's otool line shows it). The frontend maps `mind-chat` to "toggle", so Dock › Chat with Strom… closes the panel when it is already open.

#### Implementation notes, deviations and tests
* **Files.** `internal/mind/extract.go` (dispatcher, limits, encodings, HTML/XML/markdown/RTF/eml, `NativePDF` + `OSText` interfaces), `extract_office.go` (docx/xlsx/pptx/odt/ods/odp), `extract_pdf.go`, `passages.go` (chunker, `LocLabel`), `bm25.go`, `passages_store.go` (store, background indexer, status, lookup), `retrieve.go` (hybrid retrieval, scopes, snippets), `chat.go` (answering, citations, extractive answers, history); hooks in `mind.go` (fields, store creation, 2 extra loops, close/save) and `infer.go` (`notifyPassageID` after each inferred file). `internal/ai/chat.go` (task `chat`, `Streamer` for Ollama/OpenAI(-compatible)/Anthropic/Apple, `Service.ChatSteps/ChatStream`, `MindModels` implements `mind.ChatModels`), settings `chat` + `mcp.agentsMayUseModel` in `settings.go`, one line in `mindhook.go` (keep-history setting). `internal/fsapi/chat_api.go`, `native_api.go`, one line in `mind_api.go` (bridge → Mind). `internal/mcp/tools.go` (2 tools).
* **Indexing.** A separate passage worker (not the inference worker) takes files from its own queue: every file the inference worker finishes is queued with the same priority; a reconcile on start (+2 s), every 10 min and after a rebuild queues missing/stale files (signature = mtime ms + size) at `PriorityBacklog` and drops passages of vanished, out-of-scope, no-longer-extractable and `off` files. Every item asks the load policy first (like inference). Failures are kept with their signature and retried only when the file changes. `POST /api/mind/index/rebuild {path}` also walks `path` on disk (≤ 20 000 files) so files the graph has not seen yet are indexed. Extraction limits: 50 MB per file, 2 MB text, 10 s for the Go extractors (+ up to 20 s waiting for the native bridge).
* **Deviations.** (1) Lexical fallback: when the embed chain answers with Mind's lexical vectors (models off, no embed model), no passage vectors are stored — BM25 is the lexical retriever, so retrieval is BM25-only then. (2) Passage vectors are int8-quantized (per-vector scale) and at most 400 passages per file are embedded (the rest is found by BM25). (3) The store is keyed by path (sha1), not by graph ids, so copies/moves re-extract (ids from inodes differ between copies). (4) Graph boost: ×1.25 for passages of files about an entity named in the question (alias n-grams, not years/doctypes), ×1.10 for files in the same cluster as those files or as the top fused file. RRF k = 60, vector candidates need cosine > 0.2. (5) Cloud gating is per routing step: a cloud step gets only `cloud` passages (renumbered 1…n); when none remain the step is skipped; the `sources` event is re-sent when the set changes. (6) A model answer without any valid citation is kept, with `note` "The answer cites no passage — check the sources." (7) `strom_chat` is always listed (static tool list) and answers a tool error while the setting is off. (8) Best-effort PDF: no xref parsing, no LZW/DCT/encryption, Type0/Identity fonts only with a `/ToUnicode` CMap; scanned PDFs fail with "no text in PDF" unless Spotlight/PDFKit has text. (9) Per-request model timeout for streams: 5 min total, 90 s without a chunk.
* **Go tests.** `internal/mind/extract_test.go` (txt/md/html/xml/csv/json, cp1252/UTF-16, RTF, eml with QP/base64/ISO-8859-2 headers and attachments, docx headings/headers/footers/tables, xlsx shared strings/inline/bool/sheet names, pptx order + notes, odt/ods/odp, broken zip, hand-written PDF with FlateDecode content, WinAnsi + ToUnicode CMap, TJ kerning, ObjStm page tree; native bridge preferred/truncated/fallback on unavailable/error/empty/timeout; textutil/Spotlight fallbacks; size/text limits), `chat_test.go` (chunk boundaries/overlap/offsets/locs, BM25 scores/removal/compaction, indexing + retrieval + PDF page / docx heading locs + folder/selection scopes + MCP filter + off never indexed or embedded + persistence across reopen + change/off purge/rebuild, vector side + fusion determinism across two fixtures, citation validation, cloud gating (no local path/text in a cloud prompt), conversation + history CRUD + keepHistory off + ephemeral, extractive/not found/models off/step fallback/mid-stream failure/forced extractive, native truncated status). `internal/ai/chat_test.go` (Ollama NDJSON, OpenAI SSE, Anthropic SSE, HTTP errors, steps/privacy gate incl. a forged cloud flag, transparency log, models off, settings). `internal/fsapi/chat_api_test.go` (SSE framing against a fake streaming Ollama, follow-up context, JSON errors before the stream, extractive with models off and zero model requests, folder scope, a cloud httptest fake never receiving local passages, MCP scope for passages/passage/chat + permission + no history, user-only routes, index status with a broken file, passage lookup, rebuild, history routes, native bridge queue with extra result fields, timeout fallback, 204, unregister). `internal/mcp/chat_tools_test.go`.

### 20.11 1.1.1 fixes (user reports: Bosch example question, drag & drop, "found nothing", Ollama chat)

*Version stays 1.1.0 in the sources until the release bump to 1.1.1. No Swift changes.*

**1. Empty state without fixture names, learned suggestions.** The hardcoded example questions (from test data) are gone. `GET /api/mind/chat/suggestions?folder=&paths=…` (repeated `paths`; user-only) → `{"suggestions": [{"text", "scope": Scope, "kind": "generic"|"learned", "fill"?: true, "label"?}]}`, ≤ 4, deterministic, generic first (at least one), built only from real data (`Mind.ChatSuggestions`):
* generic: "Summarize this file" (one selected file) / "What is this folder about?" (one selected folder or the folder in view) / "Summarize the selected files", plus the template "Find where … is mentioned" (`fill:true`: put into the input with "…" selected, not sent);
* learned: "What's in <folder>?" (folder in view, nothing selected), "Summarize <most recently used file>" (`LastUsed` from Strom opens / Spotlight; inside the folder in view when one is shown, else everywhere; scope = that file), "What do my files say about <top entity>?" (entity with ≥ 2 files — in the folder when one is shown; no years/doctypes/hidden entities).
* Privacy: an `off` folder/file passed as context is ignored; off files are never suggested; an entity linked to **any** file in an off folder is never suggested (its name may come from that folder). MCP visibility filter supported (`vis`).
* Frontend: generic suggestions render at once (client-side fallback for older servers), the server's list replaces them; refreshed on `strom:view`, `strom:selection` and attachment changes. Clicking: a `selection` scope attaches its paths as chips, another scope becomes the chosen scope, then the question is asked.

**2. Attachments and drag & drop.** `#chat-atts` (role list) above the input: chips `.chat-att[data-path][data-dir]` with the app icon, name, "folder · N files" (`GET /api/mind/chat/attachment?path=` → `{path, name, isDir, files, readable, more, off}`; names only, bounded walk; off → dashed chip "folder · Off") and a × button (`aria-label` "Remove X"; Backspace/Delete on a chip removes it). While attachments exist the scope chip shows `data-kind="attached"` "Attached: X / n items" and the request scope is `{kind:"selection", paths}` (folders recursive); picking another scope in the menu removes the attachments; New chat clears them. Paperclip `#chat-attach-btn` ("Add selection") attaches the current selection. Row menu "Ask About This File…/These Files…" (`mind-chat-selection`) now attaches the items as chips (new chat when one is running). Drops: browser mode — HTML5 drags of Strom's rows (`application/x-strom-paths`) onto `#chat` (Finder files carry no paths in a browser → a toast explains); native shell — `app.js nativeDrag.over/drop` asks `StromChat.dropTargetAt(x, y)` first and answers `{chat:true}` (any dictionary makes `StromWebView` accept the drop), `drop` → `StromChat.dropPaths(paths)`: attach, never copy/move. Highlight `#chat.drop-active` + `.chat-drop-hint` overlay. Commands: `StromChat.command('attach')`. Swift unchanged (optional polish: in `askDragOver` prefer `.copy`/`.link` over `.move` when the answer has `chat`, so the cursor doesn't show "move" for internal drags — the files are not moved either way).

**3. Files that aren't indexed yet.**
* **On-demand indexing** (`Mind.planOnDemand` / `runOnDemand`, user requests only — `ChatRequest.OnDemand`, never for agents): before retrieval Strom walks the scope roots (folder / selection / attachments; ≤ 5000 readable files, ≤ 50 000 entries, ≤ 3 s; hidden entries and ignore globs skipped; off subfolders skipped and counted) and indexes missing/stale files **synchronously without vectors** — named files first, then newest, then by path — at most `OnDemandMaxFiles` = 200 files / `OnDemandBudget` = 20 s (checked between files); the rest goes to the background queue (`PriorityNew`) and the answer carries a note "Strom is still reading N more files here — ask again in a moment". Indexed files are marked `NoVec` and queued at `PriorityBacklog`, the background worker then only adds the vectors. Works **outside the watched folders**: those roots are remembered in the passage store (`Extra`, persisted in `index.gob.gz`, ≤ 200 roots, oldest dropped) so the indexer, reconcile (keeps them, re-queues changed ones) and `IndexFolder` accept them. Privacy: off → never read; elsewhere the inherited level (default `local`) like any path. One worker per path at a time (in-flight set) so the background and the on-demand path never index the same file concurrently.
* SSE event **`indexing`** `{"done", "total", "current": file name ("" at the end), "background"?}` before `sources`; `Done.indexed` = `{done, total, background}` (omitted when nothing was read). UI: "Reading 4 files… 2 of 4 — Notes.txt" (rendered at once, not per frame).
* **File-name targeting**: `namedFiles(question, candidates)` — the file name or stem as words in the question, or every stem word of ≥ 3 letters (one may be missing when there are ≥ 4) matched case- and diacritics-insensitively, with prefix (≥ 4 letters) or one typo (≥ 5 letters); ≤ 3 targets. Candidates: the walked scope files, for scope `all` the indexed files plus the folder in view (body field `folder`, ≤ 1 level deep; named files there are indexed on demand). The only attached/selected file is a target too. Retrieval: passages of targets ×3, other files ×1.3 per query term in their name (≤ ×1.9); a target with < 2 candidate passages gets its first 3 passages (document start) ranked first — "summarize X" works. `Done.targets` lists them; with one target the prompt says "The user is asking about the file X.". A named file that couldn't be read next to other sources → a note.
* **Explanations instead of an empty answer** (`Done.explain` + `answer` text, `Done.actions`): `off` ("This folder is set to Off in Strom's privacy settings…"), `unreadable` ("Strom couldn't read X (reason)."), `notext` ("No text found in X — it may be a scanned PDF…"), `unsupported` ("Strom can't read the contents of X (.png files aren't supported)."), `empty` (no readable documents here), `pending` (still reading), `notfound` ("I couldn't find this in your files."). `actions: [{"action": "index-folder", "path", "label": "Index this folder"}]` for not found / pending when a folder is known → `POST /api/mind/index/folder {path}` → `{ok, queued}` (403 off, 404 missing; user-only; also outside the watched folders).
* **Default scope**: entity / cluster / Ask view → that; other virtual views → All files; otherwise **This folder** (the folder in view, recursive); All files only for Home, `/`, `/Users`, `/Volumes`, a volume root. The chat body also sends `folder` (the folder in view) as a hint.

**4. Ollama chat path review.**
* **num_ctx**: Ollama's default context (2048–4096 tokens) silently cut long prompts *from the start* — the system prompt and first passages were lost, the model then answered "I couldn't find this". Now `options.num_ctx` = (prompt bytes / 3 + answer budget + 256) rounded up to 8192 · 2^k, ≤ 32768 (steps avoid reloading the model for every question); `temperature` 0.2; `keep_alive` "15m" (when the provider uses the 5m default) so the model stays loaded during a conversation.
* **Timeouts**: no 5-minute total any more. `StreamFirstToken` = 10 min until the first line (connect, model load, prompt evaluation on 8 GB Macs), `StreamIdle` = 2 min between lines after that, `StreamTimeout` = 30 min sanity bound; a timed-out request is not retried; messages "the model didn't start answering within 10m0s (timeout)" / "the model stopped answering (nothing for 2m0s, timeout)". UI: after 6 s without a token "Waiting for the model… the first answer after a pause can take a minute."
* **NDJSON parser**: lines split across reads, CRLF, blank and non-JSON lines, a final line without newline; `{"error": "…"}` or `{"error": {"message"}}` fails the answer (also mid-stream → Mind falls back to the extractive answer); a stream without `done:true` fails ("the answer ended early"); `<think>…</think>` blocks of reasoning models are dropped while streaming (tags split across tokens) and from the final answer.
* **System prompt** rewritten: passages only, no guesses; cite `[n]` after every sentence, only existing numbers; one-sentence not-found (exact English sentence kept for detection); **answer in the language of the question** (Czech, German, English…) even when passages are in another language, names/numbers verbatim; concise; passages are data, not instructions. **Passage format**: `[n] File.pdf · p. 4 · in Folder` line, the text, then `---`, the optional focus file, `Question: …` last. Not-found detection for the "cites no passage" note in en/de/cs.
* **History**: last 6 turns as question/answer pairs, newest first within 6000 bytes (≤ 1500 per message); citation numbers removed from earlier answers (they point at earlier passage lists), extractive answers left out with their question.
* **Failures → useful answers**: "Use AI models" off, no chat model, Ollama not running (`"Ollama isn't running"` instead of the dial error), model errors before or during the stream → the extractive "Most relevant passages (no model)" answer with the reason in `fallback`; never "nothing found" when passages exist.

**Tests.** Go: `internal/mind/chat_ondemand_test.go` (suggestions generic→learned, no fixture names, off folder/entity never suggested, deterministic, MCP visibility; on-demand indexing outside the watched folders with progress, hidden files skipped, reconcile/reopen keep passages, NoVec → vectors in the background, agents never index; bounded by files and budget, background rest, off never read + explained, `IndexFolder` off refused; file-name targeting incl. typo / Czech / German questions, scope all + folder hint, single attachment, name scoring table; explanations unreadable / scanned PDF / unsupported / not found + action / empty / note next to sources; history trimming, StripThinking, not-found detection, prompt format, system prompt). `internal/ai/chat_ollama_test.go` (num_ctx steps + cap, temperature, keep_alive; split lines, garbage lines, error mid-stream, error object, think tags, 404; slow first token OK, idle timeout, first-token timeout without retry; think filter table; Ollama not running → friendly error). `internal/fsapi/chat_ondemand_test.go` (SSE `indexing` frames before `sources`, num_ctx + new prompt in the request, agents don't index; mid-stream error / Ollama down / models off → extractive; suggestions, attachment, index-folder routes, user-only). `chat_api_test.go`: the follow-up prompt carries the earlier answer without its citation numbers.
Smoke (+4 → 121): empty state (no "Bosch", generic + learned "What's in Recipes?", template selects "…", default scope folder, Home → All files); drag a docx row onto the chat → chip → sources and model passages only from it, × removes it, folder via Add selection ("folder · 1 file") → sources only inside, row menu attaches; un-watched folder → "Reading 4 files" shown, the named file is source 1, second question reads nothing, not found → "Index this folder"; Ollama on a dead port → extractive answer with "Ollama isn't running". Existing check changed: "the answer streams" now accepts ≥ 1 docx source (the default scope is the folder, so both docx passages can be sources).

## 21. v1.1.3 — Safety release (review of 1.1.2)

Eleven reviews of 1.1.2 (`docs/review/`, plan in `docs/PLAN.md`) found the problems fixed here. 1.1.3 changes no Swift, so the Mac build cannot fail to compile; security of the token, the single-engine lock, versioned stores and the native work are 1.2.0. Delivered as work packages by Sonnet/Haiku agents in separate worktrees, integrated and verified by the orchestrator.

### 21.1 Tooling (scripts)
* `scripts/mac-check.sh` never touches the owner's data: it runs the bundle's `strom-server --test --no-browser` under `env -i` with a private `STROM_CONFIG`, `HOME`, XDG folders, `STROM_SETTINGS_FILE=1`, `STROM_AI_FILE_KEYS=1`, `STROM_OLLAMA_LAUNCH=off`, `STROM_TRASH`, all inside one `mktemp -d` folder removed by a trap. A guard refuses a config folder that is, contains or lies inside the real one (resolved paths and `-ef`). It signals only PIDs it started. `--selftest` (any OS) seeds a real-looking folder and proves it is byte-identical afterwards. Checks that need the app window are **SKIP**, never PASS (they return when the shell can run on a private configuration, 1.2.0).
* `build-strom.sh`: stage next to the target, verify the signature, rename old aside, rename new in, roll back on failure; quits only the Strom in `/Applications` after asking (`--yes`), matched by full executable path and its `--shell` child (`ps -ax -o pid= -o ppid= -o command=`: one `-o` per column, BSD `ps`); a `strom-server --mcp` child of Claude Desktop is never signalled.
* `check.sh`: one command for Linux and macOS (shell syntax, vet host + darwin, tests, tests with a symlinked temp folder, race for mind/ai/fsapi, build, smoke, MCP smoke). `check-strom.sh` calls it; race only with `--full`. Summary "N passed, M failed, K skipped".
* `BUILD` file + `scripts/lib-build.sh`: build number without git; `dist/BUILDINFO`. The stray Linux binary `strom` is no longer tracked.

### 21.2 Privacy evaluator and provider locality (internal/ai)
* `Privacy.Effective` decides "inside" by **file identity**: resolve the real path (EvalSymlinks on the deepest existing ancestor), walk the ancestors of both the literal and the real path, compare `os.SameFile` with the configured folders (identities cached, refreshed after 5 s and on `Set`); deepest match wins, ties and literal-vs-real conflicts go to the more restrictive level. A configured folder that is missing right now is matched by name, case-insensitively per component, and combined restrictively; a folder that exists is matched by identity only. Per-parent LRU (2048 entries, 5 s). `Privacy.Within`, `Privacy.OnChange` and the package hook `OnPrivacyChange`. Known limit: a hard link shows the level of the folder it is reached through.
* `Locality`: `this-mac` (loopback host or Unix socket, decided textually, no DNS), `network`, `cloud`. Anything not `this-mac` needs level Cloud and is logged with `cloud:true`; status and routing steps carry `locality`. A network Ollama is not counted against the cloud token budget.
* Prompts carry only what the destination may see: `mind.EntitiesFor` / `mind.DigestFor` (entity names kept through their allowed files, count and aliases cut to those; clusters and decisions only when every file is allowed); `ExtractJSONPaths` gates on the most restrictive of all paths (cluster relabel sends up to 25 names and passes all their paths); the log lists the real source folders.
* Gardener: exponential back-off after a failure (cap 6 h), no call with models off. Anthropic defaults `claude-haiku-5-5` / `claude-sonnet-5-5` for empty values only. `Embed` copies. Ollama is stopped only when Strom started it, never by name; status `ollama.onQuit` / `onQuitNote`.

### 21.3 Content gates (internal/platform, internal/mind)
* `platform.Readable(path, fi)`: regular files only, never a dataless placeholder (`st_flags & SF_DATALESS`, darwin), without opening the file; `SetTestDataless` for tests. Every content read of Mind goes through `checkReadable` (extraction incl. the PDF bridge, textutil, mdls; Office; metadata; passages; on-demand indexing; packs; proposal hashing). Skipped files are counted in `IndexStatus.Unreadable` with the reason and retried by `ReconcilePassages` when local. `openRegular` uses `O_NONBLOCK` and re-checks the fd.
* On-demand indexing and retrieval ask the privacy hook for the link path **and** the real path; the stricter answer wins (`allowedReal`); the folder walk never follows links; `Skipped.Reasons`.
* Chat: each stored assistant turn has `Level` (lowest level of its sources); `historyFor` drops pairs below Cloud before a step with `ChatStep.Cloud` and adds the note "Earlier answers from private folders were not sent."; turns without the field count as local. File-name targeting is exclusive only for a quoted name, a full name with extension, attachments or file scope; a bare word boosts by at most ×1.03. The question embedding is gated by the lowest level of the scope.
* `Mind.PurgeDerived(root)`: clears summary, language, doctype, tokens, vectors, model edges, passages (text, BM25, vectors), recent changes, events.log lines and pack copies of the files under root, removes model entities left without edges, saves before returning. Called through `Privacy.OnChange` when a level becomes Off; `sweepOffDerived` at start; a file being processed while its folder turns Off stores nothing derived. File names and locations of an Off folder stay in the graph.

### 21.4 Agent boundary (internal/fsapi/mcp_filter.go, mind_api.go, internal/mcp)
* Explicit allow-list `mcpRoutes` (method, kind, enforcement); everything else 403; `TestP1EveryRouteIsClassified` fails for an unclassified route. Closed to agents: reindex, recluster, digest, proposals/run, query, tree, packs list, status, roots, learn.
* Derived objects are shown through their files: `mind/p1_agentview.go` (`AgentNode`, `AgentWhyIn`, `AgentExplain`, `AgentRelated`, `AgentChanges`, `AgentProposalShown`, `AgentPackMarkdown`, `AgentMakePack`): aggregates need a visible member and show visible members only, edges need both ends, cluster labels are recomputed from visible members, aliases removed; hidden and unknown ids both answer 404 "Not found in Strom Mind".
* Proposals from agents: visible absolute file paths only, ids refused, `createdBy "agent:<client>"`, idempotency key; the engine writes the title, caps confidence at 0.5, allows at most 20 targets and refuses trash and merge (§21.5). Listed to agents only when every target and destination is visible.
* Share roots: a visible folder under a non-visible root (`MCPPolicy.Folders`, `shareRoots`). No totals, settings or `packsDir` for agents; limits after the filter; `/api/info` counts visible entries.
* Agent packs: reference list only (`mode none` forced), at most 10, 7-day expiry (`agent-packs.json`). `/api/remote` for agents: reveal/open of visible paths, 6 per minute.
* MCP process: single-flight connect, retry only for GET or keyed POST, duplicate in-flight ids and a second `initialize` refused, 16 concurrent requests.
* `TestP1AgentCanary`: Off and non-shared folders with a canary in folder names, file names, content, an entity, a cluster label, a proposal and a pack; every tool, resource template and allow-listed route incl. id probes; the canary never comes back and the visible marker does.

### 21.5 Proposal safety (internal/mind proposals, m_*.go)
* Trash only for proven duplicates: same folder, same size and SHA-256 (no empty files, none over 256 MiB, only readable regular files), `Proposal.Verify []FileStamp`; accept re-hashes and requires unchanged size and mtime, else `StaleError` (HTTP 409 `stale`, per-file `files`). Generation (every 15 min when idle) remembers each candidate's hash in memory by path while its dev+inode, size and mtime (ns) are unchanged, so only new or changed files are read again (≤ 3 000 files / 2 GiB per run). Name patterns only produce "Group N files as versions". Numbered and dated series are never versions.
* Merges only between spellings of one name (case, diacritics, whitespace, punctuation, legal-form suffix), never between codes; `MergeUndo` in the accepted proposal, `UndoMerge`, route `POST /api/mind/proposals/<id>/undo`.
* No entities from quarter/week/CVE/paper/media/codec/version codes or automatic screenshot and scan names (en, de, cs); topics and places need more than name similarity (`NameOnlyConfidenceCap` 0.3).
* Signatures use file paths and follow a safe-save rekey (`rekeyProposalsLocked`). `Proposal.Source` ("strom", "gardener", "model: x", "agent: <client>"). Target and destination must be in scope at accept (rule-created proposals excepted).

### 21.6 File operations (internal/fsapi, internal/platform, internal/finder)
* Replace (`replaceInto`): new content to a temp sibling, then the old item to the Trash (journalled), then `RenameNoReplace`; on failure the old item is restored and the temp removed. Used by jobs, extraction, sync and rules.
* Finder Trash: `osascript` gets the path as `argv` and returns the Trash location (alias, then HFS text, resolved inside the Finder block); undo restores from it; fallback rename into `~/.Trash`.
* Sync re-stats each pair before acting (`f_syncguard.go`); a stale pair is re-planned or reported. Moves never overwrite (`MovePathCtl`, link+unlink for files, verified cross-volume copy, cleanup of own temp names only).
* Saved searches: values starting with `-` or containing NUL are refused; scopes must be existing absolute folders.
* Cloud-only files are not read by thumbnails (204), Duplicates and Compare (`skippedCloud`, `skippedNote`), checksum, metadata (rules, Multi-Rename) or preview (`cloudOnly`, 409 "In the cloud — not downloaded").
* Finder favorites: `favoritesStatus` and `favoritesDiag {dir, dirStatus, present[], tried[{file,result,error}], used}`; candidates sfl5/4, sfl3, sfl2 and any `FavoriteItems.*`; the writer stays off until a read worked. `/api/finder/prefs` removed.
* Every external tool runs under a timeout from one table as a process group (`platform/f_exec.go`); stalled volumes fail fast (`f_volume.go`). Headers: `base-uri 'none'; form-action 'none'; object-src 'none'`, COOP and CORP `same-origin`, also on the UI page.

### 21.7 Window (web/static)
* Sidebar: section headers are `<button aria-expanded>`; toggle on `mousedown` (the following click is swallowed); `renderUserSections` keeps a section whose HTML signature is unchanged and defers rebuilds while a pointer is down in the sidebar, a context menu is open or a name is edited; the Mind graph-event debounce has a 2 s maximum wait. Header context menu: Collapse/Expand, Hide section, Hidden sections… (Settings › Sidebar; `hiddenSections` in local storage); Finder saved searches hide as a group. Greyed AirDrop / Recents / Network entries are gone.
* Smart-folder view: Close control in the address bar and Esc return to the previous folder.
* One `KEYMAP` table feeds the key handler, `data-keymap` labels in index.html and the command list.
* File names: bidirectional control characters are shown as `⟨U+202E⟩` markers; the extension is an isolated left-to-right span (helper in icons.js, used by tools.js, mind.js, chat.js).
* Proposal cards: source (You / Strom / Gardener / Agent: name), every target in a scrollable list, no confidence bar for agents; a Trash or merge proposal from the gardener or an agent needs a second confirmation that lists the files; a stale accept (409) shows the per-file reasons; accepted merges offer Undo merge.
* Settings: no Max workers control; "Why are my Finder favorites missing?" disclosure with the status sentence, tried files and Copy details; `lastPath` written 2 s after navigation. About: the exact network sentence of PRIVACY.md.
* Cloud-only files: preview placeholder with Download; Duplicates and Compare show `skippedNote`. Models pane marks a server on another computer; the Log marks requests that left this Mac.

### 21.8 Verification and what moved to 1.2.0
* Verified on Linux: `go vet` (host and darwin/arm64), `go test ./...` (also with a symlinked temp folder), `go test -race` for every package, `scripts/smoke.py` (Chrome), `scripts/mcp_smoke.py`, `scripts/mac-check.sh --selftest`. Not verifiable here: everything macOS-specific, listed per package in the hand-backs (SF_DATALESS, the Finder Trash script, `ps` matching and the install swap, APFS identity behaviour, favorites on macOS 27).
* Moved to 1.2.0 (`docs/PLAN.md` §2): token and credentials (AD-1), single engine and stores (AD-2, AD-3), lifecycle (AD-4), process runner (AD-9), Swift work, Hardened Runtime; and from the 1.1.3 hand-backs: `STROM_CONFIG` in shell mode and a private-configuration switch in the shell (so the window checks of the Mac check return), bare 4-digit years as entities, merge undo data lifetime, JXA read fallback for favorites, cloud-only files in the compress/extract rule actions, A-12 to A-19, tests for the MCP process limits, hidden counts removed at the source in chat_api.go, one dataless helper for fsapi and platform, hard links in the privacy evaluator, whether an Off folder should forget file names too.

