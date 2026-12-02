// Package mind implements Strom Mind (DESIGN §19): a self-evolving meaning
// graph over the watched folders — observation, rule-based entities,
// embeddings, similarity/version/derived edges, clustering, proposals with
// learning, explanations, the meaning tree, virtual listings and context
// packs. Model access is abstracted by Models (see models.go); HTTP routes
// live in internal/fsapi/mind_api.go.
package mind

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// FileOps performs file operations for accepted proposals through Strom's
// regular operations (undo journal + change notifications). Implemented by
// fsapi.
type FileOps interface {
	// Move moves paths into destDir and returns the new paths.
	Move(paths []string, destDir string) ([]string, error)
	// Rename renames path to newName (same folder) and returns the new path.
	Rename(path, newName string) (string, error)
	// Trash moves paths to the Trash.
	Trash(paths []string) error
}

// Options configures a Mind.
type Options struct {
	// Dir is the store directory (ConfigDir/mind). Required.
	Dir string
	// Home is the user's home (default roots, "~" expansion).
	Home string
	// Metadata provides mdls/mdfind data and text extraction (default: OS).
	Metadata Metadata
	// Ops performs file ops for accepted proposals (nil → file proposals fail).
	Ops FileOps
	// Emit receives SSE events: what = "progress"|"proposals"|"graph".
	Emit func(what string, data map[string]any)
	// Watch subscribes to raw change callbacks for dirs (fsapi's internal
	// watcher subscription); called again with the new set when it changes,
	// and with nil on Close. Optional.
	Watch func(dirs []string, fn func(dir string))
	// Now overrides the clock (tests).
	Now func() time.Time
	// NoWatch disables the background loops started by Start (tests).
	NoWatch bool
	// PickedOnly: Strom Mind reads no folder until the owner has chosen the
	// folders himself (Settings.Chosen). There are no default folders, and
	// folders an earlier version watched by default are dropped (and what was
	// read from them forgotten) until he chooses. The app runs this way;
	// without it Documents, Desktop and Downloads are watched from the start
	// (tests and the test mode of the smoke scripts).
	PickedOnly bool
}

// Settings are the user's Mind scope settings (GET/POST /api/mind/roots).
type Settings struct {
	Roots           []string `json:"roots"`
	Ignores         []string `json:"ignores"`
	CustomerRoots   []string `json:"customerRoots"`
	MaxFilesPerRoot int      `json:"maxFilesPerRoot"`
	PackMode        string   `json:"packMode"` // none|symlinks|copies
	PackDir         string   `json:"packDir"`
	// Learned working folders (1.1.2, DESIGN §19.18): roots added by
	// accepting a watch-folder proposal (a subset of Roots), folders never to
	// suggest, and the "Suggest folders I work in" switch (default on).
	Learned        []string `json:"learned"`
	Never          []string `json:"never"`
	SuggestFolders bool     `json:"suggestFolders"`
	// Chosen: the owner has set the folders himself (the list may be empty:
	// "read nothing" is a choice too). False for settings written before the
	// owner had to choose; see Options.PickedOnly.
	Chosen bool `json:"chosen"`
}

// DefaultIgnores are the default ignore globs (matched against every path
// segment; patterns containing "/" against the whole path).
var DefaultIgnores = []string{"node_modules", ".git", "build", "dist", "target", ".build", "DerivedData",
	"__pycache__", ".venv", "venv", "Pods", ".Trash", "*.tmp", "*.part", "*.crdownload", "~$*", ".DS_Store",
	"Strom Context Packs"}

// Mind is the meaning-layer engine.
type Mind struct {
	opts Options
	dir  string
	// dupMu guards dupCache: duplicateSets' hashes by path, reused while a
	// file's identity, size and mtime are unchanged (m_verify.go).
	dupMu    sync.Mutex
	dupCache map[string]dupHash
	// legacyDropped: loadSettings dropped folders an earlier version watched by
	// default (Options.PickedOnly); Start forgets what was read from them.
	legacyDropped bool
	now           func() time.Time

	cfgMu       sync.RWMutex
	models      Models
	policy      LoadPolicy
	askConv     AskConverter
	statusExtra func() map[string]any
	settings    Settings
	nativePDF   NativePDF // §20.6 PDFKit bridge (nil = none)
	osText      OSText    // §20.1 macOS fallbacks
	osTextSet   bool
	chatHist    *chatStore
	keepHistory func() bool
	ps          *passageStore // §20.2 passages + BM25 (own lock)

	mu                                            sync.RWMutex
	g                                             *Graph
	vecs                                          map[string]Vec
	postings                                      map[string]map[string]struct{} // token → file ids
	stems                                         map[string]map[string]struct{} // version stem → file ids
	props                                         []*Proposal
	stats                                         map[string]*Stat
	rejected                                      map[string]int64 // proposal signature → time
	never                                         map[string]bool  // kind|folder (kind "*" = all)
	nextProp                                      int
	nextClus                                      int
	lastDecay, lastCluster, lastScan, lastPropose int64
	uses                                          []useEvent // recent opens (co-use sessions)
	changes                                       []Change   // recent changes ring
	dirty                                         bool
	vecDirty                                      bool
	pendingDirs                                   map[string]bool
	scanReq                                       bool
	wake                                          chan struct{}

	q       *workQueue
	evlog   *eventLog
	stop    chan struct{}
	wg      sync.WaitGroup
	started bool
	closed  bool

	emitMu   sync.Mutex
	lastEmit map[string]time.Time
	scanning sync.Mutex

	// learned working folders (learn.go, §19.18); learnMu is a leaf lock
	learnMu         sync.Mutex
	learn           *learnState
	learnDirty      bool
	learnOffset     time.Duration // --test clock offset
	learnPrev       learnPrev
	learnWatch      []string
	learnWatchDirty bool
	learnMdBusy     bool
	learnCount      map[string]learnCountEntry
}

// Vec is a stored embedding.
type Vec struct {
	Model string
	V     []float32
}

// Change is one observed change (GET /api/mind/changes).
type Change struct {
	Time int64  `json:"time"`
	Op   string `json:"op"`
	Path string `json:"path"`
	ID   string `json:"id,omitempty"`
	From string `json:"from,omitempty"`
}

// New creates a Mind and loads its store (a missing or corrupt store starts
// empty). Init hooks (internal/ai) run before New returns.
func New(opts Options) (*Mind, error) {
	if opts.Dir == "" {
		return nil, errors.New("mind: Dir is required")
	}
	// paths are compared by prefix: "a//b" or a trailing "/" (a $TMPDIR as
	// macOS sets it) would never match the cleaned paths they are compared to
	opts.Dir = filepath.Clean(opts.Dir)
	if opts.Home != "" {
		opts.Home = filepath.Clean(opts.Home)
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Metadata == nil {
		opts.Metadata = DefaultMetadata()
	}
	if err := os.MkdirAll(opts.Dir, 0o700); err != nil {
		return nil, err
	}
	m := &Mind{opts: opts, dir: opts.Dir, now: opts.Now, models: Lexical{}, policy: alwaysPolicy{},
		g: newGraph(), vecs: map[string]Vec{}, postings: map[string]map[string]struct{}{},
		stems: map[string]map[string]struct{}{}, stats: map[string]*Stat{}, rejected: map[string]int64{},
		never: map[string]bool{}, q: newWorkQueue(), wake: make(chan struct{}, 1), stop: make(chan struct{}), lastEmit: map[string]time.Time{}}
	m.settings = m.loadSettings()
	m.loadLearn()
	m.ps = newPassageStore(filepath.Join(opts.Dir, "passages"))
	m.chatHist = newChatStore(filepath.Join(opts.Dir, "chats"))
	m.evlog = &eventLog{path: filepath.Join(opts.Dir, "events.log"), max: eventLogMax}
	if err := m.load(); err != nil {
		logf("mind: load: %v (starting empty)", err)
	}
	m.opts.Metadata = gatedMeta{Metadata: m.opts.Metadata, m: m}
	runInitHooks(m)
	return m, nil
}

// Dir returns the store directory.
func (m *Mind) Dir() string { return m.dir }

func (m *Mind) nowMs() int64 { return m.now().UnixMilli() }

// Start launches the background loops (scan, watcher callbacks, inference
// worker, clustering, proposals, snapshots). Idempotent.
func (m *Mind) Start() {
	m.mu.Lock()
	if m.started || m.closed {
		m.mu.Unlock()
		return
	}
	m.started = true
	dropped := m.legacyDropped
	m.legacyDropped = false
	if dropped {
		m.purgeOutOfScopeLocked() // folders watched by default before the owner had to choose: forget what was read
	}
	m.mu.Unlock()
	m.sweepOffDerived()
	if m.opts.NoWatch {
		return
	}
	m.wg.Add(5)
	go m.passageLoop()
	go m.passageMaintLoop()
	go m.workerLoop()
	go m.maintenanceLoop()
	go m.saverLoop()
}

// Close stops the loops and writes a final snapshot.
func (m *Mind) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	m.mu.Unlock()
	close(m.stop)
	m.q.close()
	m.ps.q.close()
	m.wg.Wait()
	if err := m.ps.save(false); err != nil {
		logf("mind: passages: save: %v", err)
	}
	if m.opts.Watch != nil && !m.opts.NoWatch {
		m.opts.Watch(nil, nil)
	}
	err := m.Save()
	m.evlog.close()
	return err
}

func (m *Mind) stopped() bool {
	select {
	case <-m.stop:
		return true
	default:
		return false
	}
}

// ------------------------------------------------------------- settings

func (m *Mind) defaultSettings() Settings {
	home := m.opts.Home
	roots := []string{}
	if home != "" && !m.opts.PickedOnly {
		roots = []string{filepath.Join(home, "Documents"), filepath.Join(home, "Desktop"), filepath.Join(home, "Downloads")}
	}
	return Settings{Roots: roots, Ignores: append([]string(nil), DefaultIgnores...), CustomerRoots: []string{},
		MaxFilesPerRoot: 200000, PackMode: "none", PackDir: m.defaultPackDir(),
		Learned: []string{}, Never: []string{}, SuggestFolders: !m.opts.PickedOnly}
}

func (m *Mind) defaultPackDir() string {
	if m.opts.Home == "" {
		return filepath.Join(m.dir, "packs")
	}
	return filepath.Join(m.opts.Home, "Documents", "Strom Context Packs")
}

// DefaultSettings returns the defaults (for the settings UI "Reset").
func (m *Mind) DefaultSettings() Settings { return m.defaultSettings() }

func (m *Mind) loadSettings() Settings {
	s := m.defaultSettings()
	b, err := os.ReadFile(filepath.Join(m.dir, "roots.json"))
	if err != nil {
		return s
	}
	var f Settings
	if json.Unmarshal(b, &f) != nil {
		return s
	}
	if f.Roots != nil {
		s.Roots = f.Roots
	}
	if f.Ignores != nil {
		s.Ignores = f.Ignores
	}
	if f.CustomerRoots != nil {
		s.CustomerRoots = f.CustomerRoots
	}
	if f.MaxFilesPerRoot > 0 {
		s.MaxFilesPerRoot = f.MaxFilesPerRoot
	}
	if f.PackMode != "" {
		s.PackMode = f.PackMode
	}
	if f.PackDir != "" {
		s.PackDir = f.PackDir
	}
	if f.Learned != nil {
		s.Learned = f.Learned
	}
	if f.Never != nil {
		s.Never = f.Never
	}
	var sw struct {
		SuggestFolders *bool `json:"suggestFolders"`
	}
	if json.Unmarshal(b, &sw) == nil && sw.SuggestFolders != nil {
		s.SuggestFolders = *sw.SuggestFolders
	}
	s.Chosen = f.Chosen
	if m.opts.PickedOnly && !f.Chosen {
		// written before the owner had to choose: those folders were Strom's defaults (or grew from
		// them), not his choice. Nothing is read until he chooses; Start forgets what was read.
		m.legacyDropped = len(s.Roots) > 0
		s.Roots, s.CustomerRoots, s.Learned = []string{}, []string{}, []string{}
		s.SuggestFolders = false
	}
	s.Learned = keepIn(s.Learned, s.Roots)
	return s
}

// keepIn returns the entries of list that are also in set (order kept).
func keepIn(list, set []string) []string {
	out := []string{}
	for _, x := range list {
		for _, y := range set {
			if x == y {
				out = append(out, x)
				break
			}
		}
	}
	return out
}

// GetSettings returns the current scope settings.
func (m *Mind) GetSettings() Settings {
	m.cfgMu.RLock()
	defer m.cfgMu.RUnlock()
	s := m.settings
	s.Roots = append([]string{}, s.Roots...)
	s.Ignores = append([]string{}, s.Ignores...)
	s.CustomerRoots = append([]string{}, s.CustomerRoots...)
	s.Learned = append([]string{}, s.Learned...)
	s.Never = append([]string{}, s.Never...)
	return s
}

// Roots returns the watched roots.
func (m *Mind) Roots() []string { return m.GetSettings().Roots }

// SettingsPatch is a partial settings update (nil = unchanged).
type SettingsPatch struct {
	Roots           []string `json:"roots"`
	Ignores         []string `json:"ignores"`
	CustomerRoots   []string `json:"customerRoots"`
	MaxFilesPerRoot *int     `json:"maxFilesPerRoot"`
	PackMode        *string  `json:"packMode"`
	PackDir         *string  `json:"packDir"`
	// 1.1.2 (§19.18): learned roots (must also be in roots; others are
	// dropped), the never-suggest list and the suggestions switch.
	Learned        []string `json:"learned"`
	Never          []string `json:"never"`
	SuggestFolders *bool    `json:"suggestFolders"`
}

// UpdateSettings validates and applies p, persists it and rescans when the
// scope changed.
func (m *Mind) UpdateSettings(p SettingsPatch) (Settings, error) {
	cleanMax := func(list []string, label string, max int) ([]string, error) {
		out := []string{}
		seen := map[string]bool{}
		for _, r := range list {
			r = strings.TrimSpace(r)
			if r == "" {
				continue
			}
			x, err := m.expand(r)
			if err != nil {
				return nil, errBad("%s: %v", label, err)
			}
			if !seen[x] {
				seen[x] = true
				out = append(out, x)
			}
		}
		if len(out) > max {
			return nil, errBad("Too many %s (max. %d)", label, max)
		}
		return out, nil
	}
	clean := func(list []string, label string) ([]string, error) { return cleanMax(list, label, 64) }
	m.cfgMu.Lock()
	s := m.settings
	m.cfgMu.Unlock()
	scope := false
	var err error
	if p.Roots != nil {
		if s.Roots, err = clean(p.Roots, "roots"); err != nil {
			return s, err
		}
		s.Chosen = true // the owner set the folders himself (an empty list is a choice too)
		scope = true
	}
	if p.CustomerRoots != nil {
		if s.CustomerRoots, err = clean(p.CustomerRoots, "customer roots"); err != nil {
			return s, err
		}
		scope = true
	}
	if p.Ignores != nil {
		ig := []string{}
		for _, x := range p.Ignores {
			x = strings.TrimSpace(x)
			if x == "" {
				continue
			}
			if _, err := filepath.Match(x, "x"); err != nil {
				return s, errBad("Invalid ignore pattern: %s", x)
			}
			ig = append(ig, x)
		}
		s.Ignores = ig
		scope = true
	}
	if p.MaxFilesPerRoot != nil {
		if *p.MaxFilesPerRoot < 1 || *p.MaxFilesPerRoot > 2000000 {
			return s, errBad("maxFilesPerRoot must be between 1 and 2000000")
		}
		s.MaxFilesPerRoot = *p.MaxFilesPerRoot
	}
	if p.PackMode != nil {
		switch *p.PackMode {
		case "none", "symlinks", "copies":
			s.PackMode = *p.PackMode
		default:
			return s, errBad("packMode must be none, symlinks or copies")
		}
	}
	if p.PackDir != nil {
		if *p.PackDir == "" {
			s.PackDir = m.defaultPackDir()
		} else if s.PackDir, err = m.expand(*p.PackDir); err != nil {
			return s, errBad("packDir: %v", err)
		}
	}
	if p.Learned != nil {
		if s.Learned, err = clean(p.Learned, "learned folders"); err != nil {
			return s, err
		}
	}
	if p.Never != nil {
		if s.Never, err = cleanMax(p.Never, "never-suggest folders", maxNeverFolders); err != nil {
			return s, err
		}
	}
	if p.SuggestFolders != nil {
		s.SuggestFolders = *p.SuggestFolders
	}
	s.Learned = keepIn(s.Learned, s.Roots)
	m.cfgMu.Lock()
	old := m.settings
	m.settings = s
	m.cfgMu.Unlock()
	if err := writeFileAtomic(filepath.Join(m.dir, "roots.json"), mustJSON(s), 0o600); err != nil {
		return s, err
	}
	m.learnSettingsChanged(old, s)
	if scope {
		m.mu.Lock()
		m.purgeOutOfScopeLocked()
		m.mu.Unlock()
		m.requestScan()
	}
	return m.GetSettings(), nil
}

func (m *Mind) expand(p string) (string, error) {
	if p == "~" {
		p = m.opts.Home
	} else if strings.HasPrefix(p, "~/") {
		p = filepath.Join(m.opts.Home, p[2:])
	}
	if !filepath.IsAbs(p) {
		return "", errors.New("path must be absolute: " + p)
	}
	return filepath.Clean(p), nil
}

// InScope reports whether p is inside a watched root and not ignored.
func (m *Mind) InScope(p string) bool {
	s := m.GetSettings()
	return m.rootOf(s, p) != "" && !ignored(s, p)
}

func (m *Mind) rootOf(s Settings, p string) string {
	best := ""
	for _, r := range s.Roots {
		if within(p, r) && len(r) > len(best) {
			best = r
		}
	}
	return best
}

func within(p, dir string) bool {
	if p == dir {
		return true
	}
	if dir == "/" {
		return strings.HasPrefix(p, "/")
	}
	return strings.HasPrefix(p, dir+"/")
}

// ignored reports whether any segment of p (or p itself) matches an ignore
// glob, or a segment is hidden.
func ignored(s Settings, p string) bool {
	for _, pat := range s.Ignores {
		if strings.Contains(pat, "/") {
			if ok, _ := filepath.Match(pat, p); ok {
				return true
			}
			if strings.HasSuffix(pat, "/**") && within(p, strings.TrimSuffix(pat, "/**")) {
				return true
			}
		}
	}
	root := ""
	for _, r := range s.Roots {
		if within(p, r) && len(r) > len(root) {
			root = r
		}
	}
	rel := strings.TrimPrefix(strings.TrimPrefix(p, root), "/")
	if rel == "" {
		return false
	}
	for _, seg := range strings.Split(rel, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
		for _, pat := range s.Ignores {
			if strings.Contains(pat, "/") {
				continue
			}
			if ok, _ := filepath.Match(pat, seg); ok {
				return true
			}
		}
	}
	return false
}

func (m *Mind) purgeOutOfScopeLocked() {
	s := m.GetSettings()
	for id, n := range m.g.Nodes {
		if (n.Kind == KindFile || n.Kind == KindFolder) && (m.rootOf(s, n.Path) == "" || ignored(s, n.Path)) {
			m.dropFileLocked(id)
		}
	}
	m.dirty = true
}

// ------------------------------------------------------------- events

// emit sends an SSE event, throttled per kind (progress ≤ 1/s).
func (m *Mind) emit(what string, data map[string]any) {
	if m.opts.Emit == nil {
		return
	}
	if what == "progress" {
		m.emitMu.Lock()
		if t, ok := m.lastEmit[what]; ok && m.now().Sub(t) < time.Second {
			m.emitMu.Unlock()
			return
		}
		m.lastEmit[what] = m.now()
		m.emitMu.Unlock()
	}
	if data == nil {
		data = map[string]any{}
	}
	m.opts.Emit(what, data)
}

func (m *Mind) recordChangeLocked(c Change) {
	m.changes = append(m.changes, c)
	if len(m.changes) > 2000 {
		m.changes = append([]Change(nil), m.changes[len(m.changes)-1500:]...)
	}
	// nothing of a folder that is Off goes to the log (B3-09)
	if ai, _ := m.getModels().Allowed(c.Path); ai {
		m.evlog.append(c)
	}
}

// Changes returns observed changes since sinceMs (newest last, ≤ limit).
func (m *Mind) Changes(sinceMs int64, limit int) []Change {
	if limit <= 0 || limit > 1000 {
		limit = 200
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := []Change{}
	for _, c := range m.changes {
		if c.Time > sinceMs {
			out = append(out, c)
		}
	}
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}

// ------------------------------------------------------------- status

// Status is GET /api/mind/status.
type Status struct {
	Running     bool           `json:"running"`
	Paused      bool           `json:"paused"`
	Scanning    bool           `json:"scanning"`
	Roots       []string       `json:"roots"`
	Files       int            `json:"files"`
	Folders     int            `json:"folders"`
	Entities    int            `json:"entities"`
	Clusters    int            `json:"clusters"`
	Edges       int            `json:"edges"`
	Indexed     int            `json:"indexed"`
	Queue       QueueStatus    `json:"queue"`
	Proposals   int            `json:"proposals"`
	EmbedModels map[string]int `json:"embedModels"`
	LastScan    int64          `json:"lastScan"`
	LastCluster int64          `json:"lastCluster"`
	AI          map[string]any `json:"ai,omitempty"`
}

// QueueStatus describes the inference queue.
type QueueStatus struct {
	New     int `json:"new"`
	Backlog int `json:"backlog"`
	Done    int `json:"done"`
}

// Status returns indexing progress and graph counts.
func (m *Mind) Status() Status {
	st := Status{Roots: m.Roots(), EmbedModels: map[string]int{}}
	m.mu.RLock()
	st.Running = m.started && !m.closed && !m.opts.NoWatch
	for _, n := range m.g.Nodes {
		if n.Gone != 0 {
			continue
		}
		switch n.Kind {
		case KindFile:
			st.Files++
			if n.IdxAt != 0 {
				st.Indexed++
			}
		case KindFolder:
			st.Folders++
		case KindEntity:
			st.Entities++
		case KindCluster:
			st.Clusters++
		}
	}
	st.Edges = len(m.g.Edges)
	for _, v := range m.vecs {
		st.EmbedModels[v.Model]++
	}
	for _, p := range m.props {
		if p.Status == StatusOpen {
			st.Proposals++
		}
	}
	st.LastScan, st.LastCluster = m.lastScan, m.lastCluster
	m.mu.RUnlock()
	st.Queue = m.q.status()
	st.Paused = !m.getPolicy().MayRun(PriorityNew)
	if m.scanning.TryLock() {
		m.scanning.Unlock()
	} else {
		st.Scanning = true
	}
	m.cfgMu.RLock()
	f := m.statusExtra
	m.cfgMu.RUnlock()
	if f != nil {
		st.AI = f()
	}
	return st
}

// ------------------------------------------------------------- helpers

type badRequestError struct{ msg string }

func (e *badRequestError) Error() string { return e.msg }

// IsBadRequest reports whether err is a validation error (HTTP 400).
func IsBadRequest(err error) bool {
	var b *badRequestError
	return errors.As(err, &b)
}

func errBad(format string, args ...any) error {
	return &badRequestError{sprintf(format, args...)}
}

// ErrNotFound is returned for unknown nodes/proposals (HTTP 404).
var ErrNotFound = errors.New("not found")

func mustJSON(v any) []byte {
	b, _ := json.MarshalIndent(v, "", "  ")
	return b
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func bg() context.Context { return context.Background() }
