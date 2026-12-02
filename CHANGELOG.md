# Changelog

Strom uses semantic versioning; the build number (`CFBundleVersion`) is the
commit count of the release. Details: [docs/DESIGN.md](docs/DESIGN.md).

## 1.2.0 (beta 1) — Date sorting, dark mode, native look, updates, quieter in the background

* **Sort by date, with folders mixed in.** The toolbar's Sort menu has
  **Keep Folders on Top** (on by default, as before; the same setting as
  Settings › General › Sorting). Switch it off and folders and files are
  ordered together, so Date modified shows the newest item first whether it
  is a folder or a file. Choosing Date modified starts with **Newest First**;
  the menu says Newest First / Oldest First instead of Ascending / Descending
  for dates. Items changed at the same moment are ordered by name.
* **Dark mode.** Settings › General › **Appearance**: System (follows the
  Mac, the default), Light or Dark. It applies at once to the whole window,
  its menus, Settings, the tools, Strom Mind, Chat, Tree and Net, and to the
  title bar and Quick Look. It replaces 1.1.4's hidden `defaults write …
  Appearance` key, whose value is taken over once.
* **A native Mac look.** Settings › General › **Look**: **Mac** (the default)
  looks like a Mac app of macOS 26, with a glass sidebar, the toolbar in the
  title bar and system symbols; **Classic** is Strom's window as before, with
  tabs on top and a labelled command bar. The switch applies live, and
  Appearance works in both looks.
* **Updates inside the app.** Strom from the GitHub releases can update
  itself: **Strom › Check for Updates…**, or once a day in the background if
  you allow it when Strom asks on its second start (nothing is checked before
  you answer). Updates must be signed with Strom's own key. Details: PRIVACY.md
  › Updates.
* **Strom does much less while you're not using it.**
  * Strom Mind's duplicate check (every 15 minutes) no longer reads up to
    3,000 files (2 GB) again each time: it remembers each file's checksum
    and reads only new or changed files.
  * While Mind waits for you to be idle or for power, it checks less and
    less often (up to once a minute) instead of every 5 seconds; each check
    started `pmset` and `ioreg`.
  * Folders are watched with FSEvents instead of being re-read every
    2 seconds to catch files that are edited in place.
  * A hidden, minimized or covered window stops watching its folders, and
    the Finder favorites check pauses; Strom refreshes what it shows when the
    window comes back.
  * The app no longer pings its server every 5 seconds or checks the Dock
    menu every 2 seconds and Mind every 30 seconds: they update when
    something changes. In a browser, three menu hooks no longer poll
    forever.
* **Fixed:** a search could hang the Mind's passage index (a second read
  lock while the indexer waited to write).

## 1.1.4 — Tree and Net in the white look, tests in the build

* **Tree and Net are the new ones (Strom Tree 2), in the same white macOS look
  as the rest of Strom.** The dark green tree and its design files are gone
  from the app and from the source. View › Tree (⌥⌘T) opens it over the
  window with its own toolbar; Folders in its view switch, ⌥⌘T, or Esc when
  nothing else is open goes back.
  * **A place is kept.** A branch keeps its side and lane and a file its spot
    (worked out from its path and date, kept in Strom's data folder), so
    files do not move when others come and go.
  * **Readable at every distance:** branch names with count and last change,
    then the three most used files of each branch, then rows. Front view
    (0 or Home), a Legend, "Changed since…", a time rail.
  * **Related** shows a file with the files opened in the same sitting;
    **Sessions** lists the last sittings. The card says why a file looks the
    way it does; a wrong link can be removed for good, one file's history
    forgotten.
  * Branches are **folders, tags and kinds**: what the disk has. Nothing is
    worked out from the files.
  * The tree shows up to 1,500 files (was 420) and does not change files:
    it opens them and shows them in Folders.
* **Strom reads no folder until you choose.** There are no default folders any
  more. On the first start Strom asks "Choose the folders Strom reads" and
  lists the folders of your home folder to tick; you can add any other
  folder. Strom Mind, Tree and Net work only inside what you ticked. Choose
  again at any time: Settings › Intelligence › Index › Choose…, or the button
  the tree shows while nothing is chosen. A folder you untick is no longer
  read and what was read from it is forgotten; "Read No Folders" is a choice
  too. After the update from an earlier version, the folders it read by
  default (Documents, Desktop, Downloads) are dropped and what was read from
  them is forgotten until you choose. "Suggest folders I work in" is off
  unless you switch it on.
* **White by default.** The window, its menus and the tree are white also
  when the Mac is in Dark mode. `defaults write cz.strom.app Appearance
  system` follows the Mac, `dark` is always dark.
* **Tests are part of the build.** `build-strom.sh` smoke-tests the new build
  before it installs anything (`scripts/smoke_build.py`): the engine on a
  private temporary home, then the window's page in the Mac's own web engine,
  where the app tests itself. The first build of a version also runs the
  engine's own tests. If anything fails, nothing is installed. Needs only
  Xcode's command-line tools, Go and python3; no Playwright.
* **Locked down a little more.**
  * A request that changes something and comes from a foreign web page is
    refused even with the right token (a second lock behind the token).
  * The window hands only web, mail and System Settings links to the Mac; no
    other kind of address leaves it.
  * The tree's test hooks exist only while the engine runs with `--test`;
    the app you use has none.
  * What the tree learns is checked before it is kept (no times in the
    future, bounded sizes) and stays readable only by you.

## 1.1.3 — Safety

A review of 1.1.2 (eleven reports in `docs/review/`, plan in `docs/PLAN.md`)
found problems that could lose data or expose files. This release fixes the
ones that need no change to the Mac app itself; the build cannot fail on
Swift because no Swift changed. Security of the access token and the
architecture work follow in 1.2.0.

* **The Mac check no longer touches your data.** `check-strom.sh --full` and
  `build-strom.sh --check` used to replace all folder rules with a test rule
  and then save an empty list. The check now runs on a private temporary
  configuration, refuses to start on the real one, and reports checks it
  cannot run as skipped. `build-strom.sh` asks before quitting a running
  Strom, quits only the copy in /Applications and swaps the app with a
  rename and rollback.
* **Strom Mind proposals cannot trash the wrong file.** "Older version"
  proposals offer the Trash only for byte-identical copies and check the
  files again when you accept; numbered and dated series (Invoice 2024-01 to
  04, Scan 1 to 3) are never versions of each other. No merges of different
  identifiers (PRJ-101 / PRJ-102). A proposal that no longer matches the
  files says so and changes nothing.
* **File operations.** Replace keeps the old file until the new one is
  complete. Undo works after moving to the Trash through Finder. Sync checks
  each pair again before it writes and never overwrites a newer file from an
  old plan. Moves never overwrite. External tools run with a time limit.
* **Privacy levels follow the real file.** Another spelling of a path (upper
  and lower case, accents) or a link in a shared folder no longer changes a
  folder's level. A model server on another computer counts as leaving the
  Mac: it gets only folders set to Cloud. Names from Off folders no longer
  reach any model prompt. Setting a folder to Off deletes at once what Strom
  Mind derived from it.
* **Cloud-only files stay in the cloud.** Indexing, thumbnails, Duplicates,
  Compare, checksums and preview no longer download iCloud or OneDrive
  placeholders. Preview offers Download instead.
* **Agents (MCP).** Every route an agent can call decides by the real file
  behind an id; no names, counts or evidence from folders the agent may not
  see; proposals only for visible files, never Trash or merge, with a title
  written by Strom and the agent's name on the card; context packs made by
  an agent are reference lists without copies. A new test drives every agent
  tool and route against an Off folder.
* **Window.** Sidebar section headers always respond (the Smart Folders
  header could lose the click while the list redrew), work from the
  keyboard, and sections can be hidden. A smart-folder view has Close.
  Removed controls that did nothing: Max workers, the greyed AirDrop /
  Recents / Network entries. "New windows open: Last folder" works. File
  names show hidden direction characters. Settings explains why Finder
  favorites are missing.
* **Texts.** PRIVACY.md, README and the MCP documentation now say what the
  app does, including the automatic indexing by Strom Mind and the known
  limitation of the access token until 1.2.0.

## 1.1.2 — Strom learns where you work

* **Learned working folders.** Strom Mind notices folders outside the
  watched folders where you really work — you open them in Strom on 3 or
  more days within two weeks, or open, create, rename or move 3 or more
  files there (macOS "last opened" dates of files there count too) — and
  **proposes** watching them in the inbox: "You often work in ~/Work/Atlas —
  include it in Strom Mind?", with the evidence ("visited on 4 days, opened
  6 files") and the privacy level the folder will have ("Local — local
  models only"). Activity spread over the subfolders of one project
  proposes the project folder. Nothing is added without you.
* **Accept** adds the folder (marked "learned") and indexes it in the
  background, so Chat can answer from it. **Reject** keeps it quiet for 60
  days; **Never for This Folder** for good. At most two such suggestions are
  open at a time.
* **Never suggested:** anything outside your home folder (external drives
  and network mounts only with an extra confirmation), ~/Library, apps and
  packages, hidden, node_modules/.git/build/cache folders, the Trash, Off
  folders, Strom's own folders, folders already watched; a folder with more
  than 200,000 files is replaced by its busiest subfolder.
* **Settings › Intelligence › Privacy & Load:** "Suggest folders I work in"
  (on by default; off forgets what Strom noticed), the watched folders with
  where each came from (Default / Added by you / Learned) and the "Never
  suggest" list, each with a remove button.
* Agents (MCP) never see these suggestions and can't accept them. What
  Strom notices stays on this Mac (`learn.json`: folder paths, times and
  kinds of activity — no file names or contents) and never reaches a model.

## 1.1.1 — Chat fixes

* **No more example questions from test data.** The empty chat suggests
  generic questions first ("What is this folder about?", "Find where … is
  mentioned") and then ones learned from your own files: the folder you
  are in, recently used files, the topics your files are about. Nothing
  from folders set to Off.
* **Drag & drop into Chat.** Drop files or folders (from Strom's list, or
  from Finder and other apps in the Strom app) onto the chat panel — they
  appear as chips above the input ("Quotes · folder · 12 files", × to
  remove) and answers come only from them. The paperclip attaches the
  selection; "Ask About This File…" attaches the file too.
* **Answers about files that weren't read yet.** Chat now reads the files
  of the current folder, the attachments and files you name on the spot —
  also outside the watched folders — and shows "Reading 3 files…". Large
  folders: the first 200 files right away, the rest in the background.
  Questions that name a file ("summarize the harbour notes") find it even
  with a typo. Off folders are still never read.
* **Clear explanations instead of empty answers:** "This folder is set to
  Off", "Strom couldn't read X (reason)", "No text found (scanned PDF?)",
  "unsupported file type", with an **Index this folder** button.
* **Chat starts in This folder** when a folder is shown (All files only on
  Home and similar places).
* **Ollama answers fixed:** long prompts were silently cut by Ollama's
  small default context, so the model often said it found nothing — the
  context is now sized to the prompt; slow Macs no longer time out while
  the model loads (waits up to 10 min for the first word, 2 min between
  words); answers come in the language of your question (Czech, German,
  English…); thinking blocks of reasoning models are hidden; earlier
  answers in the conversation no longer confuse the source numbers.
* When Ollama isn't running, the model fails mid-answer or "Use AI models"
  is off, Chat shows the most relevant passages and says why.

## 1.1.0 — Chat with your files

Ask questions about the *contents* of your files and get answers with
sources — with Ollama (default), any configured model, or no model at all.

* **Reads whole documents:** PDF (PDFKit in the app, a built-in extractor
  otherwise), Word, Excel, PowerPoint, OpenDocument, RTF, HTML, e-mail,
  text — split into passages with page/sheet/slide/heading locations.
* **Hybrid search** (BM25 keyword index + vectors + the Strom Mind graph),
  max 3 passages per file, scope: all / this folder / selection / entity /
  cluster / Ask result.
* **Answers stream** with numbered citations that open the file at the
  passage; unsupported questions get "I couldn't find this in your files".
  **Without a model** (or with Use AI models off) you get the most relevant
  passages instead.
* **Privacy:** Off folders are never read; a cloud model never gets passages
  from Local folders (shown as "N sources skipped"); every request in the
  transparency log; chat history only on your Mac (can be turned off/cleared).
* **MCP:** `strom_passages` (Claude grounds its own answers in your files)
  and `strom_chat` (off unless you allow agents to use Strom's model).
* Fixed: tests no longer leave Strom Mind running in the background.

UI (web, DESIGN §20.9):

* **Chat panel** (View › Chat, **⌥⌘J**, sidebar Meaning › Chat, row menu
  "Ask About This File…"): ask about the contents of your files and get a
  streamed answer with numbered citations. Click a citation or a source to
  open the file in a tab, selected, with the preview showing the cited
  passage highlighted (PDFs open at the cited page).
* Sources list under every answer (file, page / sheet / slide / section,
  snippet with your words marked); Copy answer, Make Context Pack from the
  sources, Show Sources as a virtual folder; Stop button (Esc) while it
  writes.
* **Scope chip**: All files, This folder, Selection, or the entity, cluster
  or Ask result you are looking at (defaults to the current context).
* **Model indicator** ("Ollama · gemma4:12b", ☁ for cloud) and
  **"No model — passages only"**: without a model (or with "Use AI models"
  off) Chat shows the most relevant passages instead of an answer. A note
  says when passages from local-only folders were skipped for a cloud model.
* **History**: earlier conversations (open, delete, Clear History); New chat.
* Ask mode in the search field gets **Answer / Find files**; ⇧⌘Space in the
  Ask field sends the question to Chat.
* Settings › Intelligence › **Index**: what was read, files that couldn't be
  read and why, Rebuild Index; Keep chat history, passages per answer.
  Agents: **"Agents may use Strom's model"** (off by default). Tasks: "Chat
  answers" route.
* Accessibility: the conversation is a polite live region; citations are
  buttons named like "Source 2: Contract.pdf, page 4"; everything works from
  the keyboard (F6 reaches the panel, arrows move between sources).
* Smoke tests: 117 checks (real docx/xlsx/PDF/txt fixtures and a broken
  docx, streaming fake Ollama/OpenAI/Anthropic answers, citations, extractive
  mode, folder scope, cloud skip, history, index status, MCP
  `strom_passages`).

## 1.0.1 — Ollama starts by itself, works fully without models

* **Ollama auto-start:** when Ollama is installed but not running, Strom
  starts it in the background (the Ollama app hidden, or `ollama serve`)
  when Mind needs it; at most one attempt every 2 minutes, gives up after 3
  failures. Status in Settings › Intelligence and the onboarding card:
  Running / Starting… / Installed — not running (Start Ollama) / Not
  installed. Setting "Start Ollama automatically when Strom needs it".
* **Stop Ollama** button (asks first if Strom didn't start it — other apps
  may use it); a manual stop is respected until you start Ollama again or
  relaunch Strom. Optional "Stop Ollama when Strom quits" (only an Ollama
  Strom started).
* **Use AI models** master switch: off → no model requests at all and no
  Ollama starts; Strom Mind keeps working on its built-in engine and rules.
* MCP: folders behind a symlink (macOS `/var` → `/private/var`) now get
  their privacy level correctly — fixes the agent-visibility tests on macOS.
* Strom Mind: cluster numbering and proposal order no longer depend on the
  disk layout (deterministic across runs).
* `check-strom.sh` tells "Ollama installed but not running" apart from
  "not installed"; Go tests never start your real Ollama.
* Smoke tests: 106 checks (start, auto-start, stop, not installed, no-model
  mode).

## 1.0.0 — Strom Mind

The first full release: everything from 0.1–0.8 plus **Strom Mind**, a
self-evolving meaning layer over your files that people and LLMs can use.

Strom Mind (engine):

* A local **graph** of files, entities (customers, projects, people, topics,
  years, document types) and relations (used together, versions, derived
  from, similar, moved alike, your own links). It learns from Strom's
  operations, the file watcher and macOS's "last used"/"where from" data;
  unused relations fade (90-day half-life); your links never do.
* **Proposals** (links, new entities and projects, better names and places,
  version clean-ups) that adapt to what you accept or reject; **Why is this
  here?** explanations; computed **meaning tree**; **context packs**;
  **gardener** reviews.
* **Models:** Ollama by default (models chosen by the Mac's memory), Apple's
  on-device model, LM Studio/OpenAI-compatible local servers, and opt-in
  Claude (Anthropic) or OpenAI; a built-in lexical engine when no model is
  available. Task routing with fallbacks, per-folder privacy (Off / Local /
  Cloud), transparency log, Keychain for API keys, load policy (on power and
  idle by default).
* **MCP server** (`strom-server --mcp`) for Claude Desktop, Claude Code and
  other agents: search, ask, related, explain, entities, clusters, recent
  changes, context packs, list, summaries — read-only plus proposals that
  you accept in Strom. Folders agents may see are enforced on the server.

Window (web UI):

* **Meaning** section in the sidebar: Inbox (open proposals), then Clusters,
  Customers, Projects, People, Topics, Years and Document types, loaded as
  you expand them. Topics that appear in more than one place are shown in
  italics. Right-click to pin, rename, hide or show hidden topics, or to make
  a context pack. Clicking an entity or cluster opens it as a **virtual
  folder**: the real files from all folders, listed like any search result
  (copy, rename, Quick Look and Trash act on the real files), with a
  month-by-month timeline and document-type filters.
* **Related** panel (⌥⌘R) for the selected file: contexts, versions, derived
  files, files used together and similar files, each with a “Why?”, plus
  “Why is this here?”. The row context menu gets Show Related, Why Is This
  Here? and Make Context Pack….
* **Proposals inbox** (toolbar button with a badge, or the sidebar Inbox):
  accept or reject; “Never for This Folder”. Accepting a move or rename uses
  the normal file operations, so ⌘Z undoes it. Run Gardener Now is also
  here.
* **Ask** (⇧⌘Space, or Ask in the search field): ask a question in plain
  language. The answers open as a virtual folder that also shows how Strom
  understood the question.
* **Make Context Pack…** writes `CONTEXT.md` + `context.json` (optionally
  with links to or copies of the files) to ~/Documents/Strom Context Packs.
  **Copy as Context** puts the CONTEXT.md text on the clipboard without
  writing anything.
* **Settings › Intelligence**, in five sections:
  * Models: Ollama status and address, hardware tier, recommended models with
    their sizes and Download buttons, model overrides, providers, and API key
    fields (write-only).
  * Tasks: provider and model per task, plus gardener schedule and Run Now.
  * Privacy & Load: watched folders, privacy per folder, MCP access to
    local-only folders, and load policy.
  * Agents: the MCP snippets for Claude Code and Claude Desktop with Copy
    buttons, and an **Add to Claude Desktop…** button that shows the
    config diff first and writes a backup.
  * Log: the transparency log of every model request.
* First-run **onboarding card** in the Meaning section. It finds Ollama and
  shows the models recommended for this Mac with download progress, or
  offers **Use without models**.
* Rules: new action “Propose a place (Strom Mind)” and the template
  **iPhone Inbox (iCloud Drive)**.
* Smoke tests: a fake Ollama server (tags, chat, embed, pull) and 16 new
  checks; 100 checks in total.

Native app:

* **Import from iPhone or iPad** (Continuity Camera): File › Import from
  iPhone or iPad, or right-click a folder › Import from iPhone… — Take
  Photo, Scan Documents or Add Sketch on the phone; the picture is saved in
  the folder as “2026-11-24 Scan.pdf” / “… Photo.jpg” (never overwriting:
  “… 2”, “… 3”) and selected.
* **Apple on-device model** (macOS 26+, Apple Intelligence on): Strom can use
  Apple's built-in model as a local provider. Without it — older macOS,
  Intel, Apple Intelligence off — Strom simply reports it as unavailable.
* New menu items: View › Related (⌥⌘R), Go › Ask Strom… (⇧⌘Space), Tools ›
  Proposals Inbox, Make Context Pack…, Run Gardener, Strom › Intelligence
  Settings…; Dock menu › Ask Strom…. Tools › Multi-Rename… is now ⌃M (⌥⌘R
  belongs to Related).
* The Dock icon shows the number of open proposals; notifications when
  indexing finishes or new proposals arrive while Strom is in the background
  (allowed in System Settings › Notifications; builds without a Developer ID
  may get none).
* `check-strom.sh` / `mac-check.sh`: v1.0 section (Ollama detection, MCP
  smoke test, Apple model registration, weak linking of FoundationModels,
  manual Import-from-iPhone checklist).

## 0.8.2 — Tests no longer touch your real settings

* Go tests on macOS used the real defaults domain `cz.strom.app` (and could
  reach Finder's preferences): they now always use temporary files.
* Finder favorites: a newer favorites file format (`.sfl4`+) is picked up
  when `.sfl3` is missing.

## 0.8.1 — Fixes from the first Mac build

* Native app: fixed the Swift compile error (`pendingPaths`) left over from
  0.7 — opening Strom with a folder makes it the start folder again.
* Tests that failed only on macOS: temp folders under `/var` → `/private/var`,
  the real Finder "new window" preference leaking into a test, the
  quarantine/FinderInfo test values macOS rejects, and a Quick Look test that
  didn't wait for macOS's first-run check of a new executable.
* `check-strom.sh` shows why each failing Go test failed.

## 0.8.0 — Shortcuts, Quick Look, history, workspaces, smart folders, sync, disk map

* **Undo History** (Edit › Undo History…, ⌥⌘Z): every undoable step with
  time, source (folder rule) and affected files; pick a step to undo it
  together with everything after it.
* **Workspaces**: File › Save Tabs as Workspace… (⌥⌘S) keeps the open tabs
  (both panes in dual mode) under a name; the new Workspaces section in the
  sidebar opens them again (replacing the tabs, or “Open in Addition”),
  updates, renames and deletes them.
* **Smart Folders**: saved searches in the sidebar (name/text, kinds, tags,
  modified within, minimum size, in a folder). “Save” next to search results
  keeps the search; Finder’s own saved searches are listed too (read-only).
* **Synchronize Folders** (Compare Folders › Synchronize…): mirror, update or
  two-way; a plan shows every copy and deletion with the reason, you pick the
  rows, and it runs as a background job. Deleted and replaced items go to the
  Trash; ⌘Z undoes the whole synchronization.
* **Disk Usage** (Tools): a treemap of a folder with the largest items in a
  list; click a folder to zoom in, ⌫ to zoom out; Reveal, Quick Look and Move
  to Trash from the map.
* **Metadata in Multi-Rename**: `[T]` date taken (`[TY] [TM] [TD] [Th] [Tm]
  [Ts]`), `[W]` `[H]` pixel size, `[Dur]` duration, `[Cam]` camera, `[Artist]
  [Title] [Album]`. **Folder rules** gain the conditions Date taken, Width,
  Height and Duration, the target tokens `{T} {TY} {TM} {TD}` and a “Photos →
  Pictures/{TY}/{TY}-{TM}” template.
* **Accessibility**: F6 / ⇧F6 move between address bar, sidebar, file list(s)
  and preview (⌃F6 in dual-pane mode, where F6 moves files); VoiceOver hears
  the folder name and item count after navigating and the number of search
  results; all dialogs are checked automatically for names, titles and focus.
* `check-strom.sh`: one command on the Mac that runs the Go tests, type-checks
  the Swift sources, builds the Xcode project and (with `--full`) builds,
  launches and checks the app; the report is copied to the clipboard.

Native app:

* **Shortcuts actions** (built with full Xcode): Open Folder in Strom, Get
  Selected Files in Strom, Get Current Folder in Strom, Move Files, Copy Files
  (Keep Both / Replace / Skip), Rename Files with Mask, Compress Files,
  Extract Archive, Add Tags, Remove Tags, Find Files, Move Files to Trash and
  Run Strom Action (choose any of Strom's actions). Changes go through Strom,
  so they can be undone there. Builds made with only the Command Line Tools
  keep working without these actions (the build says which kind it made).
* **Native Quick Look**: ⌘Y / File › Quick Look opens the macOS Quick Look
  panel; ↑/↓ move through the folder, Space or Esc closes it.
* Menu items for Undo History… (⌥⌘Z), Save Tabs as Workspace… (⌥⌘S), New
  Smart Folder…, Synchronize Folders… and Disk Usage…;
  `strom://workspace?name=…` opens a saved workspace.
* The native app needs macOS 13 when built with Xcode (macOS 12 with the
  Command Line Tools build).

## 0.7.0 — Automation

* **Folder rules** (Tools › Folder Rules…): when files appear in a folder,
  Strom can move, copy, rename, tag, extract, compress, run a shortcut or
  script, or move them to the Trash. Conditions on name, extension, kind,
  size, age, date added and tags; Test shows what would happen without
  changing anything; Run Now; a log; ⌘Z undoes a rule run. Starter templates
  for screenshots, downloaded archives, old downloads and PDF invoices.
  Rules run while Strom is running.
* **strom:// links** (native app): `strom://open?path=…`,
  `strom://reveal?path=…`, `strom://search?path=…&q=…[&contents=1]` — for
  Shortcuts ("Open URLs"), Raycast/Alfred, notes and scripts. Links can only
  open, reveal or search; they never run actions or change files.
* **Finder Service "Open in Strom"** (right-click › Services / Quick Actions).
* **Dock menu**: New Tab, Open Finder's Folder, pinned and recent folders.
* **Go › Open Finder's Folder** (⇧⌘F) opens the front Finder window's folder.
* **Global shortcut** (Settings › Advanced, off by default): ⌃⌥⌘S, ⌃⌥⌘F or
  ⌃⌥⌘O brings Strom forward from any app; with ⇧ it opens Finder's folder.
* **Actions**: ⌃⌥1…⌃⌥9 run the first nine actions; files a script or
  shortcut produces (or prints as paths) are selected afterwards; shortcuts
  get their output collected (`shortcuts run -o`).
* `POST /api/rename/mask`: the Multi-Rename mask engine on the server (preview
  and atomic apply with one undo step) for scripts and automation.

## 0.6.0 — macOS integration

* **Clipboard with other apps**: ⌘C/⌘X in Strom put real files on the system
  pasteboard (paste them in Finder, Mail, Word…); ⌘V in Strom pastes files
  copied in Finder or any other app.
* **Drag & drop with other apps**: drag files out of Strom into Finder, Mail
  or any app; drop files from other apps onto a folder, a row or the sidebar
  (copy; inside Strom move, ⌥ copies).
* **Live refresh**: folders shown in any pane or the tree update by
  themselves when files change outside Strom (FSEvents-style watching via
  kqueue with a polling fallback; inotify on Linux).
* **macOS integration**: Open With (app list with icons and "Other…"),
  Share (AirDrop, Mail, Messages…), Eject (⌘E) for removable and network
  volumes, Connect to Server… (⌘K, hands smb/afp/nfs/ftp URLs to macOS),
  iCloud Drive status (cloud-only / downloading) in the list.
* **Spotlight search**: name search in the current folder uses Spotlight
  (falls back to a folder walk); new Contents scope searches inside files.
* Fixed: a live refresh that overlapped a navigation could briefly show the
  previous folder's files.

## 0.5.0 — Native app

* **Native macOS app**: own window, menu bar (Strom, File, Edit, View, Go,
  Tools, Window, Help) and Dock icon. A small Swift/AppKit shell shows the UI
  in the system WebKit; no browser is opened. Built automatically by
  `build-mac.sh` on a Mac with Xcode or the Command Line Tools.
* Folders dropped on the Dock icon, "Open With › Strom" and `strom <path>`
  open in a new tab; ⌘W on the last tab closes the window; quitting stops the
  server (no leftover processes).
* Standard macOS shortcuts in the menus (⌘M minimizes; Multi-Rename moved to
  ⌥⌘R in the native app, Ctrl+M still works); text editing in fields uses the
  native Cut/Copy/Paste/Undo.
* `Strom.dmg` (drag to Applications) on macOS builds, signed and notarized
  when a Developer ID is configured.
* `scripts/mac-check.sh`: one-command acceptance check on a Mac (window, menu
  bar, lifecycle, quarantine, tags, Finder favorites, user defaults,
  thumbnails, Trash, signing) with a report in `dist/mac-check.txt`.
* The Chrome/Safari window remains as a fallback (`STROM_NATIVE=0`).

## 0.4.0 — Polish & robustness

* Long copy, move, Trash, extract and compress operations run as jobs with
  progress, pause and cancel; a conflict dialog offers replace / skip /
  keep both, "apply to all".
* Icon view with thumbnails (`/api/thumb`: Quick Look on macOS, built-in
  PNG/JPEG/GIF decoding elsewhere and inside archives; 200 MB cache) and
  Quick Look (⌘Y).
* Settings window (⌘,) with General, Sidebar, Advanced and Privacy & Security
  panes; changes apply immediately; stored in the user defaults domain
  `cz.strom.app`. Appearance follows the system.
* Keyboard help (F1), relative dates, English user interface.
* Security: quarantine is propagated to files extracted from downloaded
  archives; extended attributes are kept on copy/move; "Remove quarantine"
  needs confirmation and acts only on selected items; actions refuse scripts
  writable by others or not owned by you.
* Mac app hygiene: data in Application Support (0700), caches in
  `~/Library/Caches`, rotating log in `~/Library/Logs` (no tokens or file
  contents), privacy purpose strings and `PrivacyInfo.xcprivacy`, Developer
  ID signing with the hardened runtime and notarization in `build-mac.sh`,
  `SHA256SUMS`, build number, About information with licenses
  (`/api/system`), **Quit Strom** stops the app immediately (`/api/quit`).
* The CLI installs into `~/.local/bin` or `/opt/homebrew/bin` without sudo.

## 0.3.0 — "Commander"

* Archives as folders (zip/tar/tgz/tbz2 built in; 7z/rar/xz/iso via
  `bsdtar`), compress and extract.
* Undo for rename, move, copy, new folder/file, Trash; dual-pane mode with
  F5/F6/F7/F8; multi-rename tool; compare & synchronize folders; find
  duplicates; checksums; quick filter; branch view; folder sizes; copy-path
  variants; duplicate; new file from template.
* Actions (user scripts, built-in actions, Apple Shortcuts), command palette,
  `strom` command-line tool and live refresh via server-sent events.

## 0.2.0

* Preview pane (images, PDF, audio/video, text, folder info), tabs, pinned
  Quick access folders, virtual scrolling for large folders (20 000 items).
* Security headers, `/api/raw` with range support.

## 0.1.0

* First release: folder tree, breadcrumb address bar with sibling menus,
  details view with sorting, Windows-style selection and shortcuts, command
  bar and context menus, search, drag and drop, light/dark mode.
