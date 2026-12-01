package fsapi

// Live refresh (DESIGN §15.2).
//
//   POST /api/watch {"id":"<random per page load>","dirs":["/a","/b"]}
//   → {"ok":true,"watching":n}
//
// The request replaces that page's set of folders; a page's set expires
// watchPageTTL (90 s) after its last POST (pages re-post on every navigation
// and every 30 s). The union of all pages' folders is watched, at most
// watchMaxDirs (32) — the most recently posted pages win. Archive paths,
// nonexistent paths and non-folders are ignored. n is the number of this
// page's folders that are being watched.
//
// Backends (build-tagged): Linux inotify; macOS kqueue EVFILT_VNODE on each
// folder (O_EVTONLY) + a 2 s signature poll for folders ≤ 5 000 entries;
// other OS a 2 s poll. Every change produces the existing SSE event
//   {"type":"changed","dir":D,"external":true}
// debounced watchDebounce (250 ms) per folder. When a watched folder is
// deleted or moved away, "changed" is sent for it and for its parent.
// On macOS /Volumes is always watched (while the watcher runs) and a change
// there sends {"type":"places"} (also debounced).
//
// The watcher starts with the first POST and is stopped by API.Close.
//
// Internal subscriptions (setInternal, used by folder rules §16.4) add
// folders independent of pages: they never expire, don't count towards
// watchMaxDirs (own cap watchMaxInternalDirs) and get a direct callback per
// raw change. Folders watched only internally produce no SSE "changed".

import (
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"sync"
	"time"
)

// Tunables (tests shorten them).
var (
	watchPageTTL       = 90 * time.Second
	watchDebounce      = 250 * time.Millisecond
	watchSweepInterval = 5 * time.Second
	watchPollInterval  = 2 * time.Second
	// watchVolumes enables the always-on volumesRoot watch (→ SSE places).
	watchVolumes = runtime.GOOS == "darwin"
	// watchBackendFactory creates the OS backend (tests may swap it).
	watchBackendFactory = newWatchBackend
)

// watchTunablesMu guards the tunables above: tests change them while
// watchers created by earlier tests may still be starting.
var watchTunablesMu sync.RWMutex

func watchTunables() (sweep, poll time.Duration, volumes bool) {
	watchTunablesMu.RLock()
	defer watchTunablesMu.RUnlock()
	return watchSweepInterval, watchPollInterval, watchVolumes
}

const (
	watchMaxDirs     = 32
	watchMaxPages    = 64
	watchMaxReqDirs  = 1000
	watchMaxIDLen    = 200
	watchPollEntries = 5000 // darwin: poll only folders up to this size
	watchPlacesKey   = "\x00places"
	// watchMaxInternalDirs caps the folders of all internal subscriptions.
	watchMaxInternalDirs = 128
	// watchIdleSweepFactor: while no page watches (hidden windows) the sweep
	// runs this many times less often (1 min); it then only retries
	// internal folders that were missing.
	watchIdleSweepFactor = 12
)

// watchBackend watches a set of folders and reports changed folders through
// the emit callback given to its constructor. Backends must never call emit
// while holding their own lock.
type watchBackend interface {
	// set replaces the watched set (folders not in dirs are released).
	set(dirs []string)
	// close releases every resource (fds, goroutines).
	close()
}

type watchPage struct {
	dirs []string
	last time.Time
}

// watchInternal is a non-page subscription (see setInternal).
type watchInternal struct {
	dirs []string
	fn   func(dir string)
}

type watchHub struct {
	a     *API
	setMu sync.Mutex // serialises recompute+backend.set

	mu       sync.Mutex
	pages    map[string]*watchPage
	union    map[string]bool
	internal map[string]*watchInternal
	intDirs  map[string]bool // folders watched for internal subscriptions
	timers   map[string]*time.Timer
	volumes  string // watched volumes root ("" = off)
	closed   bool
	// activeCh is closed when a page starts watching again (see activity).
	activeCh chan struct{}

	backend watchBackend
	stop    chan struct{}
	done    chan struct{}
}

func init() {
	RegisterExtension(func(a *API, get, post func(string, http.HandlerFunc)) {
		post("/api/watch", a.watchHandler)
	})
	RegisterCloseHook(func(a *API) {
		if v, ok := a.lookupState("watch"); ok {
			v.(*watchHub).close()
		}
	})
}

func (a *API) watchHub() *watchHub {
	return a.State("watch", func() any {
		h := &watchHub{a: a, pages: map[string]*watchPage{}, union: map[string]bool{},
			internal: map[string]*watchInternal{}, intDirs: map[string]bool{},
			timers: map[string]*time.Timer{}, stop: make(chan struct{}), done: make(chan struct{})}
		if _, _, vol := watchTunables(); vol {
			h.volumes = filepath.Clean(volumesRoot)
		}
		h.backend = watchBackendFactory(h.emit)
		go h.sweeper()
		return h
	}).(*watchHub)
}

func (a *API) watchHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ID   string   `json:"id"`
		Dirs []string `json:"dirs"`
	}
	if err := decode(w, r, &req); err != nil {
		fail(w, err)
		return
	}
	if req.ID == "" || len(req.ID) > watchMaxIDLen {
		fail(w, badRequest("Watch id is missing or too long"))
		return
	}
	if len(req.Dirs) > watchMaxReqDirs {
		fail(w, badRequest("Too many folders (max. %d)", watchMaxReqDirs))
		return
	}
	dirs := make([]string, 0, len(req.Dirs))
	seen := map[string]bool{}
	for _, raw := range req.Dirs {
		p, err := a.cleanPath(raw)
		if err != nil {
			fail(w, err)
			return
		}
		if seen[p] || isVirtualPath(p) {
			continue
		}
		seen[p] = true
		if fi, err := os.Stat(p); err != nil || !fi.IsDir() {
			continue
		}
		dirs = append(dirs, p)
	}
	n := a.watchHub().setPage(req.ID, dirs, time.Now())
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "watching": n})
}

// setPage replaces a page's folders and returns how many of them are
// watched.
func (h *watchHub) setPage(id string, dirs []string, now time.Time) int {
	h.setMu.Lock()
	defer h.setMu.Unlock()
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return 0
	}
	if len(dirs) == 0 {
		delete(h.pages, id)
	} else {
		h.pages[id] = &watchPage{dirs: dirs, last: now}
	}
	set := h.recomputeLocked(now)
	n := 0
	for _, d := range dirs {
		if h.union[d] {
			n++
		}
	}
	h.mu.Unlock()
	h.backend.set(set)
	return n
}

// recomputeLocked drops expired pages, rebuilds the union and returns the
// folders the backend must watch (the union plus the volumes root).
func (h *watchHub) recomputeLocked(now time.Time) []string {
	ids := make([]string, 0, len(h.pages))
	for id, p := range h.pages {
		if now.Sub(p.last) > watchPageTTL {
			delete(h.pages, id)
			continue
		}
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		a, b := h.pages[ids[i]], h.pages[ids[j]]
		if !a.last.Equal(b.last) {
			return a.last.After(b.last)
		}
		return ids[i] < ids[j]
	})
	for len(ids) > watchMaxPages {
		delete(h.pages, ids[len(ids)-1])
		ids = ids[:len(ids)-1]
	}
	union := map[string]bool{}
	var set []string
	for _, id := range ids {
		for _, d := range h.pages[id].dirs {
			if len(union) >= watchMaxDirs {
				break
			}
			if union[d] {
				continue
			}
			union[d] = true
			set = append(set, d) // backends skip (and retry) missing folders
		}
	}
	h.union = union
	if len(h.pages) > 0 && h.activeCh != nil {
		close(h.activeCh)
		h.activeCh = nil
	}
	if h.volumes != "" && !union[h.volumes] {
		set = append(set, h.volumes)
	}
	// internal subscriptions, in id order for determinism
	intDirs := map[string]bool{}
	sids := make([]string, 0, len(h.internal))
	for id := range h.internal {
		sids = append(sids, id)
	}
	sort.Strings(sids)
	for _, id := range sids {
		for _, d := range h.internal[id].dirs {
			if len(intDirs) >= watchMaxInternalDirs {
				break
			}
			if intDirs[d] {
				continue
			}
			intDirs[d] = true
			if !union[d] && d != h.volumes {
				set = append(set, d)
			}
		}
	}
	h.intDirs = intDirs
	return set
}

// setInternal registers (or with no dirs removes) the internal
// subscription id: fn is called (without hub locks held, from a backend
// goroutine — it must not block) for every raw change of one of dirs.
// Returns the number of dirs that are being watched (0 after Close).
func (h *watchHub) setInternal(id string, dirs []string, fn func(dir string)) int {
	h.setMu.Lock()
	defer h.setMu.Unlock()
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return 0
	}
	if len(dirs) == 0 || fn == nil {
		delete(h.internal, id)
	} else {
		h.internal[id] = &watchInternal{dirs: append([]string(nil), dirs...), fn: fn}
	}
	set := h.recomputeLocked(time.Now())
	n := 0
	for _, d := range dirs {
		if h.intDirs[d] {
			n++
		}
	}
	h.mu.Unlock()
	h.backend.set(set)
	return n
}

// activity reports whether a page watches folders. Pages release their
// folders while their window is hidden, so "no page" means nobody looks:
// pollers that only serve the window wait on the returned channel, which is
// closed once a page watches again (nil while active).
func (h *watchHub) activity() (bool, <-chan struct{}) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || len(h.pages) > 0 {
		return true, nil
	}
	if h.activeCh == nil {
		h.activeCh = make(chan struct{})
	}
	return false, h.activeCh
}

// sweeper expires pages and re-applies the set periodically (re-adds
// folders that were deleted and created again, drops vanished ones): every
// watchSweepInterval while a page watches, watchIdleSweepFactor times less
// often otherwise.
func (h *watchHub) sweeper() {
	defer close(h.done)
	sweep, _, _ := watchTunables()
	t := time.NewTimer(sweep)
	defer t.Stop()
	for {
		active, wake := h.activity()
		if active {
			wake = nil
		}
		select {
		case <-h.stop:
			return
		case <-t.C:
		case <-wake:
			// a page watches again: back to the short sweep
			if !t.Stop() {
				select {
				case <-t.C:
				default:
				}
			}
			t.Reset(sweep)
			continue
		}
		h.setMu.Lock()
		h.mu.Lock()
		if h.closed {
			h.mu.Unlock()
			h.setMu.Unlock()
			return
		}
		set := h.recomputeLocked(time.Now())
		idle := len(h.pages) == 0
		h.mu.Unlock()
		h.backend.set(set)
		h.setMu.Unlock()
		if idle {
			t.Reset(sweep * watchIdleSweepFactor)
		} else {
			t.Reset(sweep)
		}
	}
}

// emit is the backend callback: dir's listing changed.
func (h *watchHub) emit(dir string) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	var fns []func(string)
	if h.intDirs[dir] {
		for _, s := range h.internal {
			for _, d := range s.dirs {
				if d == dir {
					fns = append(fns, s.fn)
					break
				}
			}
		}
	}
	switch {
	case h.volumes != "" && dir == h.volumes:
		h.scheduleLocked(watchPlacesKey, map[string]any{"type": "places"})
		if h.union[dir] {
			h.scheduleLocked(dir, map[string]any{"type": "changed", "dir": dir, "external": true})
		}
	case h.intDirs[dir] && !h.union[dir]:
		// watched only for internal subscribers: no SSE
	default:
		h.scheduleLocked(dir, map[string]any{"type": "changed", "dir": dir, "external": true})
	}
	h.mu.Unlock()
	for _, fn := range fns {
		fn(dir)
	}
}

// scheduleLocked broadcasts ev watchDebounce after the first change of key;
// further changes inside that window are merged into it.
func (h *watchHub) scheduleLocked(key string, ev map[string]any) {
	if _, pending := h.timers[key]; pending {
		return
	}
	h.timers[key] = time.AfterFunc(watchDebounce, func() {
		h.mu.Lock()
		delete(h.timers, key)
		closed := h.closed
		h.mu.Unlock()
		if !closed {
			h.a.eventHub().Broadcast(ev)
		}
	})
}

func (h *watchHub) close() {
	h.setMu.Lock()
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		h.setMu.Unlock()
		return
	}
	h.closed = true
	if h.activeCh != nil {
		close(h.activeCh)
		h.activeCh = nil
	}
	for k, t := range h.timers {
		t.Stop()
		delete(h.timers, k)
	}
	h.pages = map[string]*watchPage{}
	h.union = map[string]bool{}
	h.internal = map[string]*watchInternal{}
	h.intDirs = map[string]bool{}
	close(h.stop)
	h.mu.Unlock()
	h.setMu.Unlock()
	<-h.done
	h.backend.close()
}

// watchedDirs returns the current union (tests).
func (h *watchHub) watchedDirs() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]string, 0, len(h.union))
	for d := range h.union {
		out = append(out, d)
	}
	sort.Strings(out)
	return out
}

// parentDir returns the folder containing dir ("" for "/").
func parentDir(dir string) string {
	if dir == "/" || dir == "" {
		return ""
	}
	return filepath.Dir(dir)
}
