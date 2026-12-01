package mind

// Passage store and background indexer (§20.2). Store ConfigDir/mind/passages/:
//   index.gob.gz      — per-file signatures, failures, the BM25 index and the
//                       passage vectors (int8-quantized); written atomically
//                       ≤ every 30 s when dirty and on Close
//   files/<key>.gob.gz — passages of one file (text, loc, offset); key =
//                       first 24 hex chars of sha1(path)
// Extraction + chunking + BM25 are local computations: they run for every
// file whose privacy level is not "off" (Models.Allowed(path).ai), also
// when "Use AI models" is off. Embeddings use the embed task's model
// (Models.Embed); when it answers with lexical vectors no passage vectors
// are stored (BM25 is the lexical retriever).

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"encoding/gob"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"strom/internal/platform"
	"sync"
	"time"
)

const passageStoreVersion = 1

// Passage indexing limits.
var (
	maxEmbedPassages = 400 // per file; the rest is found by BM25 only
	embedBatch       = 16
	passageSaveEvery = 30 * time.Second
	passageReconcile = 10 * time.Minute
	maxFailedList    = 500
)

// PassageFileMeta describes one indexed file.
type PassageFileMeta struct {
	Path      string
	Key       string
	Mtime     int64 // ms
	Size      int64
	N         int
	Bytes     int
	Method    string
	At        int64
	Truncated bool
	NoVec     bool // indexed on demand without vectors; the background worker adds them (1.1.1)
}

// PassageFail is a failed extraction (retried when the file changes).
type PassageFail struct {
	Path   string
	Reason string
	Time   int64
	Mtime  int64
	Size   int64
}

// FileVecs are the quantized passage vectors of one file.
type FileVecs struct {
	Model string
	Scale []float32
	V     [][]int8
}

type passageIndexDisk struct {
	Version int
	Files   map[string]*PassageFileMeta
	Failed  map[string]*PassageFail
	BM      *BM25
	Vecs    map[string]*FileVecs
	LastRun int64
	Extra   map[string]int64 // on-demand roots outside the watched folders → added (ms) (1.1.1)
}

type passageDoc struct {
	Path     string
	Passages []Passage
}

type passageStore struct {
	dir string

	mu       sync.RWMutex
	loaded   bool
	files    map[string]*PassageFileMeta
	failed   map[string]*PassageFail
	bm       *BM25
	vecs     map[string]*FileVecs
	lastRun  int64
	lastFile string
	running  bool
	dirty    bool
	lastSave time.Time

	cacheMu sync.Mutex
	cache   map[string][]Passage
	order   []string

	q     *workQueue
	force map[string]bool // paths to re-extract even when unchanged
	wake  chan struct{}

	extra map[string]int64 // on-demand roots outside the watched folders (ps.mu)

	unread map[string]string // path -> reason the content was not read (cloud-only, not a regular file); memory only, rescanned (ps.mu)

	flightMu sync.Mutex
	inflight map[string]chan struct{} // paths being indexed right now (one worker per path)
}

func newPassageStore(dir string) *passageStore {
	return &passageStore{dir: dir, q: newWorkQueue(), cache: map[string][]Passage{}, force: map[string]bool{},
		wake: make(chan struct{}, 1), extra: map[string]int64{}, unread: map[string]string{}, inflight: map[string]chan struct{}{}}
}

func passageKey(path string) string {
	h := sha1.Sum([]byte(path))
	return hex.EncodeToString(h[:])[:24]
}

func (ps *passageStore) indexPath() string { return filepath.Join(ps.dir, "index.gob.gz") }
func (ps *passageStore) docPath(key string) string {
	return filepath.Join(ps.dir, "files", key+".gob.gz")
}

// ensureLocked loads the index on first use (ps.mu held for writing).
func (ps *passageStore) ensureLocked() {
	if ps.loaded {
		return
	}
	ps.loaded = true
	ps.files, ps.failed, ps.vecs, ps.bm = map[string]*PassageFileMeta{}, map[string]*PassageFail{}, map[string]*FileVecs{}, NewBM25()
	ps.extra = map[string]int64{}
	var d passageIndexDisk
	err := readGobGz(ps.indexPath(), &d)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return
	case err != nil: // unreadable: keep what is there before a rescan writes over it
		c, _ := keepCopy(ps.indexPath(), fmt.Sprintf("unreadable-%d", time.Now().Unix()))
		logf("mind: passages: %v (copy kept at %s; scanning again)", err, c)
		return
	case d.Version > passageStoreVersion: // written by a newer Strom
		c, _ := keepCopy(ps.indexPath(), fmt.Sprintf("v%d", d.Version))
		logf("mind: passages: index format %d is newer than this Strom (copy kept at %s; scanning again)", d.Version, c)
		return
	case d.Version < passageStoreVersion:
		from := d.Version
		c, cerr := keepCopy(ps.indexPath(), fmt.Sprintf("v%d", from))
		if cerr != nil {
			logf("mind: passages: cannot keep a copy of the index (%v); it is left as it is and not used", cerr)
			ps.loaded = false
			return
		}
		if merr := migratePassageIndex(&d); merr != nil {
			logf("mind: passages: %v (copy kept at %s; scanning again)", merr, c)
			return
		}
		copyPending(ps.indexPath(), c)
		ps.dirty = true
		logf("mind: passages: index converted from format %d to %d (copy at %s until the new one is proven)", from, passageStoreVersion, c)
	}
	if d.Files != nil {
		ps.files = d.Files
	}
	if d.Failed != nil {
		ps.failed = d.Failed
	}
	if d.Vecs != nil {
		ps.vecs = d.Vecs
	}
	for k, v := range d.Extra {
		if filepath.IsAbs(k) {
			ps.extra[filepath.Clean(k)] = v
		}
	}
	if d.BM != nil && d.BM.Post != nil && d.BM.ByFile != nil {
		ps.bm = d.BM
	}
	ps.lastRun = d.LastRun
	// consistency: BM25 must know exactly the stored files
	if len(ps.bm.ByFile) != len(ps.files) {
		ps.rebuildBM25Locked()
	}
}

func (ps *passageStore) rebuildBM25Locked() {
	ps.bm = NewBM25()
	for _, p := range sortedKeys(ps.files) {
		meta := ps.files[p]
		var doc passageDoc
		if err := readGobGz(ps.docPath(meta.Key), &doc); err != nil {
			delete(ps.files, p)
			delete(ps.vecs, p)
			continue
		}
		ps.bm.Add(p, passageTexts(doc.Passages))
	}
	ps.dirty = true
}

func passageTexts(ps []Passage) []string {
	out := make([]string, len(ps))
	for i, p := range ps {
		out[i] = p.Text
	}
	return out
}

func (ps *passageStore) save(force bool) error {
	ps.mu.Lock()
	if !ps.loaded || (!ps.dirty && !force) {
		ps.mu.Unlock()
		return nil
	}
	d := passageIndexDisk{Version: passageStoreVersion, Files: ps.files, Failed: ps.failed, BM: ps.bm, Vecs: ps.vecs, LastRun: ps.lastRun, Extra: ps.extra}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	err := gob.NewEncoder(zw).Encode(&d)
	zw.Close()
	if err == nil {
		ps.dirty = false
		ps.lastSave = time.Now()
	}
	ps.mu.Unlock()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(ps.dir, 0o700); err != nil {
		return err
	}
	if err := writeFileAtomic(ps.indexPath(), buf.Bytes(), 0o600); err != nil {
		return err
	}
	dropCopyIf(ps.indexPath(), func() bool {
		var back passageIndexDisk
		return readGobGz(ps.indexPath(), &back) == nil && back.Version == passageStoreVersion && len(back.Files) == len(d.Files)
	})
	return nil
}

func readGobGz(path string, v any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer zr.Close()
	return gob.NewDecoder(zr).Decode(v)
}

func writeGobGz(path string, v any) error {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if err := gob.NewEncoder(zw).Encode(v); err != nil {
		return err
	}
	if err := zw.Close(); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return writeFileAtomic(path, buf.Bytes(), 0o600)
}

// dropLocked removes a file's passages (ps.mu held).
func (ps *passageStore) dropLocked(path string) {
	if meta, ok := ps.files[path]; ok {
		os.Remove(ps.docPath(meta.Key))
		delete(ps.files, path)
		ps.dirty = true
	}
	if _, ok := ps.vecs[path]; ok {
		delete(ps.vecs, path)
		ps.dirty = true
	}
	if _, ok := ps.bm.ByFile[path]; ok {
		ps.bm.Remove(path)
		ps.dirty = true
	}
	ps.uncache(path)
}

func (ps *passageStore) uncache(path string) {
	ps.cacheMu.Lock()
	delete(ps.cache, path)
	ps.cacheMu.Unlock()
}

// texts returns a file's passages (LRU cache of 64 files).
func (ps *passageStore) texts(path string) []Passage {
	ps.cacheMu.Lock()
	if p, ok := ps.cache[path]; ok {
		ps.cacheMu.Unlock()
		return p
	}
	ps.cacheMu.Unlock()
	ps.mu.RLock()
	meta := ps.files[path]
	ps.mu.RUnlock()
	if meta == nil {
		return nil
	}
	var doc passageDoc
	if readGobGz(ps.docPath(meta.Key), &doc) != nil || doc.Path != path {
		return nil
	}
	ps.cacheMu.Lock()
	defer ps.cacheMu.Unlock()
	if _, ok := ps.cache[path]; !ok {
		ps.order = append(ps.order, path)
		if len(ps.order) > 64 {
			delete(ps.cache, ps.order[0])
			ps.order = ps.order[1:]
		}
	}
	ps.cache[path] = doc.Passages
	return doc.Passages
}

// ------------------------------------------------------------- quantization

func quantize(v []float32) (float32, []int8) {
	var mx float64
	for _, x := range v {
		mx = math.Max(mx, math.Abs(float64(x)))
	}
	q := make([]int8, len(v))
	if mx == 0 {
		return 0, q
	}
	s := mx / 127
	for i, x := range v {
		q[i] = int8(math.Round(float64(x) / s))
	}
	return float32(s), q
}

// cosineQ is the cosine of a float query (unit length not required) and a
// quantized vector.
func cosineQ(q []float32, qn float64, v []int8) float64 {
	if len(q) != len(v) || qn == 0 {
		return 0
	}
	var dot, vn float64
	for i, x := range v {
		f := float64(x)
		dot += float64(q[i]) * f
		vn += f * f
	}
	if vn == 0 {
		return 0
	}
	return dot / (qn * math.Sqrt(vn))
}

// ------------------------------------------------------------- indexer

// passagesReady loads the store (first use) and returns it.
func (m *Mind) passages() *passageStore {
	m.ps.mu.Lock()
	m.ps.ensureLocked()
	m.ps.mu.Unlock()
	return m.ps
}

// notifyPassage queues path for (re-)extraction (hook from processFile).
func (m *Mind) notifyPassage(path string, prio int) {
	m.ps.q.push(path, prio)
}

type passageCandidate struct {
	path        string
	mtime, size int64
	ext         string
}

// ReconcilePassages queues files whose passages are missing or stale and
// drops passages of files that vanished, left the scope or became "off".
// It returns the number of queued files.
func (m *Mind) ReconcilePassages() int {
	m.retryUnreadable()
	ps := m.passages()
	_, ost := m.getExtractors()
	m.mu.RLock()
	var cands []passageCandidate
	live := map[string]bool{}
	for _, n := range m.g.Nodes {
		if n.Kind != KindFile || n.Gone != 0 {
			continue
		}
		live[n.Path] = true
		if PassageExtractable(n.Ext, ost != nil) {
			cands = append(cands, passageCandidate{n.Path, n.Mtime, n.Size, n.Ext})
		}
	}
	m.mu.RUnlock()
	sort.Slice(cands, func(i, j int) bool { return cands[i].path < cands[j].path })
	models := m.getModels()
	allowed := map[string]bool{}
	for _, c := range cands {
		ai, _ := models.Allowed(c.path)
		allowed[c.path] = ai && m.InScope(c.path)
	}
	ps.mu.Lock()
	var stale []string
	for p := range ps.files {
		if !live[p] {
			if _, err := os.Stat(p); err != nil || !m.inIndexScopeLocked(p) {
				stale = append(stale, p)
				continue
			}
		}
		if a, ok := allowed[p]; ok && !a {
			stale = append(stale, p)
		} else if !ok && live[p] {
			stale = append(stale, p) // no longer extractable / in scope
		} else if !ok {
			if ai, _ := models.Allowed(p); !ai {
				stale = append(stale, p)
			}
		}
	}
	sort.Strings(stale)
	for _, p := range stale {
		ps.dropLocked(p)
	}
	for p := range ps.failed {
		if live[p] && allowed[p] {
			continue
		}
		if !live[p] && ps.isExtraLocked(p) { // on-demand file outside the watched folders: keep while it exists and isn't off
			if _, err := os.Stat(p); err == nil {
				if ai, _ := models.Allowed(p); ai {
					continue
				}
			}
		}
		delete(ps.failed, p)
		ps.dirty = true
	}
	// on-demand files outside the watched folders that changed on disk
	var changedExtra []string
	for p, meta := range ps.files {
		if live[p] || !ps.isExtraLocked(p) {
			continue
		}
		if fi, err := os.Stat(p); err == nil && (fi.ModTime().UnixMilli() != meta.Mtime || fi.Size() != meta.Size || meta.NoVec) {
			changedExtra = append(changedExtra, p)
		}
	}
	sort.Strings(changedExtra)
	var queue []string
	for _, c := range cands {
		if !allowed[c.path] {
			continue
		}
		if meta := ps.files[c.path]; meta != nil && meta.Mtime == c.mtime && meta.Size == c.size && !ps.force[c.path] {
			continue
		}
		if f := ps.failed[c.path]; f != nil && f.Mtime == c.mtime && f.Size == c.size && !ps.force[c.path] {
			continue
		}
		queue = append(queue, c.path)
	}
	for _, c := range cands { // files indexed on demand without vectors
		if meta := ps.files[c.path]; allowed[c.path] && meta != nil && meta.NoVec && meta.Mtime == c.mtime && meta.Size == c.size {
			queue = append(queue, c.path)
		}
	}
	queue = append(queue, changedExtra...)
	ps.mu.Unlock()
	for _, p := range queue {
		ps.q.push(p, PriorityBacklog)
	}
	return len(queue)
}

// RebuildPassages drops the passages under path ("" = all, including the
// BM25 index) and queues re-extraction.
func (m *Mind) RebuildPassages(path string) int {
	ps := m.passages()
	ps.mu.Lock()
	if path == "" {
		for _, p := range sortedKeys(ps.files) {
			os.Remove(ps.docPath(ps.files[p].Key))
		}
		ps.files, ps.failed, ps.vecs, ps.bm = map[string]*PassageFileMeta{}, map[string]*PassageFail{}, map[string]*FileVecs{}, NewBM25()
		ps.cacheMu.Lock()
		ps.cache, ps.order = map[string][]Passage{}, nil
		ps.cacheMu.Unlock()
		ps.dirty = true
	} else {
		for _, p := range sortedKeys(ps.files) {
			if within(p, path) {
				ps.dropLocked(p)
			}
		}
		for p := range ps.failed {
			if within(p, path) {
				delete(ps.failed, p)
				ps.dirty = true
			}
		}
	}
	ps.mu.Unlock()
	ps.save(false)
	n := m.ReconcilePassages()
	if path != "" {
		// files the graph doesn't know yet (just created): walk the disk
		n += m.queueUnder(path)
	}
	select {
	case ps.wake <- struct{}{}:
	default:
	}
	return n
}

// IndexPassagesNow reconciles and drains the passage queue synchronously
// (tests, CLI); ignores the load policy. Returns the files processed.
func (m *Mind) IndexPassagesNow(ctx context.Context) int {
	m.ReconcilePassages()
	n := 0
	for {
		p, _, ok := m.ps.q.next(false)
		if !ok {
			break
		}
		m.indexPassageFile(ctx, p)
		n++
	}
	m.ps.save(false)
	return n
}

// passageLoop is the background indexer.
func (m *Mind) passageLoop() {
	defer m.wg.Done()
	for {
		p, prio, ok := m.ps.q.next(true)
		if !ok {
			return
		}
		if m.waitPolicy(prio) || m.stopped() {
			return
		}
		m.indexPassageFile(bg(), p)
		m.emitIndex()
		if time.Since(m.ps.lastSaveTime()) > passageSaveEvery {
			m.ps.save(false)
		}
	}
}

func (ps *passageStore) lastSaveTime() time.Time {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	return ps.lastSave
}

// passageMaintLoop reconciles on start and every 10 minutes, and saves.
func (m *Mind) passageMaintLoop() {
	defer m.wg.Done()
	if m.sleep(2 * time.Second) {
		return
	}
	for {
		m.ReconcilePassages()
		m.emitIndex()
		t := time.NewTimer(passageReconcile)
		select {
		case <-m.stop:
			t.Stop()
			return
		case <-m.ps.wake:
			t.Stop()
		case <-t.C:
		}
		m.ps.save(false)
	}
}

func (m *Mind) emitIndex() {
	if m.opts.Emit == nil {
		return
	}
	m.emitMu.Lock()
	if t, ok := m.lastEmit["index"]; ok && time.Since(t) < time.Second && m.ps.q.len() > 0 {
		m.emitMu.Unlock()
		return // ≤ 1/s while busy; the last one (queue empty) always goes out
	}
	m.lastEmit["index"] = time.Now()
	m.emitMu.Unlock()
	st := m.IndexStatus()
	m.emit("index", map[string]any{"files": st.Files, "passages": st.Passages, "pending": st.Pending, "running": st.Running})
}

// indexPassageFile extracts, chunks, indexes and embeds one file.
func (m *Mind) indexPassageFile(ctx context.Context, path string) {
	m.indexPassageFileOpt(ctx, path, true)
}

// indexPassageFileOpt is indexPassageFile; embed=false skips the passage
// vectors (on-demand indexing while the user waits: the file is marked
// NoVec and the background worker embeds it later).
func (m *Mind) indexPassageFileOpt(ctx context.Context, path string, embed bool) {
	ps := m.ps
	if !ps.acquire(ctx, path) {
		return
	}
	defer ps.release(path)
	ps.mu.Lock()
	ps.ensureLocked()
	force := ps.force[path]
	delete(ps.force, path)
	ps.mu.Unlock()
	fi, err := os.Stat(path)
	ai, _, linked := m.allowedReal(path)
	if err != nil || fi.IsDir() || !ai || !m.inIndexScope(path) {
		ps.mu.Lock()
		ps.dropLocked(path)
		delete(ps.unread, path)
		if err == nil && !ai && linked {
			ps.unread[path] = ReasonPrivateFolder // a link into an Off folder
		}
		if _, ok := ps.failed[path]; ok {
			delete(ps.failed, path)
			ps.dirty = true
		}
		ps.mu.Unlock()
		return
	}
	if ok, reason := platform.Readable(path, fi); !ok {
		// cloud-only or not a regular file: never read, never downloaded;
		// counted in the status and retried by the normal rescan
		ps.mu.Lock()
		ps.dropLocked(path)
		delete(ps.failed, path)
		ps.unread[path] = reason
		ps.dirty = true
		ps.mu.Unlock()
		return
	}
	mtime, size := fi.ModTime().UnixMilli(), fi.Size()
	ps.mu.Lock()
	delete(ps.unread, path)
	if meta := ps.files[path]; meta != nil && meta.Mtime == mtime && meta.Size == size && !force {
		noVec := meta.NoVec
		ps.mu.Unlock()
		if noVec && embed {
			m.addPassageVectors(ctx, path, mtime, size)
		}
		return
	}
	ps.running, ps.lastFile = true, path
	ps.mu.Unlock()
	defer func() {
		ps.mu.Lock()
		ps.running = false
		ps.lastRun = m.nowMs()
		ps.mu.Unlock()
	}()

	x, err := m.ExtractFile(ctx, path)
	if errors.Is(err, ErrNotSupported) {
		ps.mu.Lock()
		ps.dropLocked(path)
		ps.mu.Unlock()
		return
	}
	if reason, ok := unreadableReason(err); ok {
		ps.mu.Lock()
		ps.dropLocked(path)
		ps.unread[path] = reason
		ps.mu.Unlock()
		return
	}
	if err != nil {
		ps.mu.Lock()
		ps.dropLocked(path)
		ps.failed[path] = &PassageFail{Path: path, Reason: err.Error(), Time: m.nowMs(), Mtime: mtime, Size: size}
		ps.trimFailedLocked()
		ps.dirty = true
		ps.mu.Unlock()
		return
	}
	passes := ChunkSegments(x.Segments)
	key := passageKey(path)
	if err := writeGobGz(ps.docPath(key), passageDoc{Path: path, Passages: passes}); err != nil {
		ps.mu.Lock()
		ps.failed[path] = &PassageFail{Path: path, Reason: "can't store passages: " + err.Error(), Time: m.nowMs(), Mtime: mtime, Size: size}
		ps.dirty = true
		ps.mu.Unlock()
		return
	}
	ps.uncache(path)
	var vecs *FileVecs
	if embed {
		vecs = m.embedPassages(ctx, path, passes)
	}
	ps.mu.Lock()
	ps.bm.Add(path, passageTexts(passes))
	ps.files[path] = &PassageFileMeta{Path: path, Key: key, Mtime: mtime, Size: size, N: len(passes), Bytes: x.Len(),
		Method: x.Method, At: m.nowMs(), Truncated: x.Truncated, NoVec: !embed && len(passes) > 0}
	if vecs != nil {
		ps.vecs[path] = vecs
	} else {
		delete(ps.vecs, path)
	}
	delete(ps.failed, path)
	ps.dirty = true
	ps.mu.Unlock()
}

func (ps *passageStore) trimFailedLocked() {
	if len(ps.failed) <= maxFailedList*2 {
		return
	}
	all := make([]*PassageFail, 0, len(ps.failed))
	for _, f := range ps.failed {
		all = append(all, f)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Time > all[j].Time })
	for _, f := range all[maxFailedList*2:] {
		delete(ps.failed, f.Path)
	}
}

// embedPassages computes model vectors (nil when the embed chain only
// gives lexical vectors or fails).
func (m *Mind) embedPassages(ctx context.Context, path string, passes []Passage) *FileVecs {
	if len(passes) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, FileTimeout)
	defer cancel()
	models := m.getModels()
	n := min(len(passes), maxEmbedPassages)
	out := &FileVecs{}
	for i := 0; i < n; i += embedBatch {
		batch := passageTexts(passes[i:min(n, i+embedBatch)])
		vs, model, err := models.Embed(ctx, path, batch)
		if err != nil || len(vs) != len(batch) || strings.HasPrefix(model, "lexical") {
			return nil
		}
		if out.Model == "" {
			out.Model = model
		} else if out.Model != model {
			return nil // the chain switched models mid-file
		}
		for _, v := range vs {
			s, q := quantize(v)
			out.Scale = append(out.Scale, s)
			out.V = append(out.V, q)
		}
	}
	return out
}

// ------------------------------------------------------------- status / lookup

// IndexFailure is one failed extraction in the status.
type IndexFailure struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	Reason string `json:"reason"`
	Time   int64  `json:"time"`
}

// IndexStatus is GET /api/mind/index/status (without the native field,
// which fsapi adds).
type IndexStatus struct {
	Files       int            `json:"files"`
	Passages    int            `json:"passages"`
	Embedded    int            `json:"embedded"`
	EmbedModels map[string]int `json:"embedModels"`
	Pending     int            `json:"pending"`
	Running     bool           `json:"running"`
	LastRun     int64          `json:"lastRun"`
	LastFile    string         `json:"lastFile"`
	// Unreadable counts files whose content was not read, by reason
	// ("in the cloud - not downloaded", "not a regular file").
	Unreadable  map[string]int `json:"unreadable"`
	Failed      []IndexFailure `json:"failed"`
	FailedCount int            `json:"failedCount"`
	Truncated   []string       `json:"truncated"`
	Methods     map[string]int `json:"methods"`
	Bytes       int64          `json:"bytes"`
	Limits      map[string]int `json:"limits"`
}

// IndexStatus reports the passage index.
func (m *Mind) IndexStatus() IndexStatus {
	ps := m.passages()
	st := IndexStatus{EmbedModels: map[string]int{}, Methods: map[string]int{"go": 0, "native": 0, "textutil": 0, "mdls": 0},
		Failed: []IndexFailure{}, Truncated: []string{}, Unreadable: map[string]int{},
		Limits: map[string]int{"maxTextBytes": MaxExtractText, "maxFileBytes": MaxExtractFile, "timeoutMs": int(ExtractTimeout / time.Millisecond)}}
	ps.mu.RLock()
	st.Files = len(ps.files)
	for _, p := range sortedKeys(ps.files) {
		f := ps.files[p]
		st.Passages += f.N
		st.Bytes += int64(f.Bytes)
		st.Methods[f.Method]++
		if f.Truncated {
			st.Truncated = append(st.Truncated, p)
		}
	}
	for _, v := range ps.vecs {
		st.Embedded += len(v.V)
		st.EmbedModels[v.Model] += len(v.V)
	}
	for _, f := range ps.failed {
		st.Failed = append(st.Failed, IndexFailure{Path: f.Path, Name: filepath.Base(f.Path), Reason: f.Reason, Time: f.Time})
	}
	for _, r := range ps.unread {
		st.Unreadable[r]++
	}
	st.FailedCount = len(ps.failed)
	st.Running, st.LastRun, st.LastFile = ps.running, ps.lastRun, ps.lastFile
	ps.mu.RUnlock()
	sort.Slice(st.Failed, func(i, j int) bool {
		if st.Failed[i].Time != st.Failed[j].Time {
			return st.Failed[i].Time > st.Failed[j].Time
		}
		return st.Failed[i].Path < st.Failed[j].Path
	})
	if len(st.Failed) > maxFailedList {
		st.Failed = st.Failed[:maxFailedList]
	}
	st.Pending = ps.q.len()
	return st
}

// PassageView is GET /api/mind/passage.
type PassageView struct {
	Path     string   `json:"path"`
	Name     string   `json:"name"`
	Index    int      `json:"index"`
	Loc      string   `json:"loc"`
	LocLabel string   `json:"locLabel"`
	Offset   int      `json:"offset"`
	Text     string   `json:"text"`
	Count    int      `json:"count"`
	Terms    []string `json:"terms"`
}

// PassageAt returns passage index of path (index < 0: the first with loc).
func (m *Mind) PassageAt(path string, index int, loc, q string) (PassageView, error) {
	ps := m.passages()
	all := ps.texts(path)
	if len(all) == 0 {
		return PassageView{}, ErrNotFound
	}
	if index < 0 {
		index = -1
		for i, p := range all {
			if p.Loc == loc {
				index = i
				break
			}
		}
		if index < 0 {
			return PassageView{}, ErrNotFound
		}
	}
	if index >= len(all) {
		return PassageView{}, ErrNotFound
	}
	p := all[index]
	terms := QueryTerms(q)
	return PassageView{Path: path, Name: filepath.Base(path), Index: index, Loc: p.Loc, LocLabel: LocLabel(p.Loc),
		Offset: p.Offset, Text: p.Text, Count: len(all), Terms: terms}, nil
}

// QueryTerms are the folded content tokens of a question (deduplicated).
func QueryTerms(q string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, t := range bm25Tokens(q) {
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

// notifyPassageID queues a just-inferred file for passage indexing with
// the same priority (hook from the inference worker).
func (m *Mind) notifyPassageID(id string, prio int) {
	m.mu.RLock()
	n := m.g.Nodes[id]
	path, ext := "", ""
	if n != nil && n.Kind == KindFile && n.Gone == 0 {
		path, ext = n.Path, n.Ext
	}
	m.mu.RUnlock()
	if path == "" {
		return
	}
	_, ost := m.getExtractors()
	if PassageExtractable(ext, ost != nil) {
		m.notifyPassage(path, prio)
	}
}

// maxRebuildWalk bounds the files queued by one path rebuild walk.
var maxRebuildWalk = 20000

// queueUnder queues extractable, allowed, in-scope files under dir that
// are not queued or indexed yet (the graph may not have seen them).
func (m *Mind) queueUnder(dir string) int {
	_, ost := m.getExtractors()
	models := m.getModels()
	var paths []string
	filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p != dir && strings.HasPrefix(d.Name(), ".") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if p != dir && !m.inIndexScope(p) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || !PassageExtractable(extOf(p), ost != nil) || !m.inIndexScope(p) {
			return nil
		}
		if ai, _ := models.Allowed(p); !ai {
			return nil
		}
		paths = append(paths, p)
		if len(paths) >= maxRebuildWalk {
			return filepath.SkipAll
		}
		return nil
	})
	ps := m.ps
	n := 0
	for _, p := range paths {
		ps.mu.RLock()
		_, done := ps.files[p]
		ps.mu.RUnlock()
		if !done && !ps.q.has(p) {
			ps.q.push(p, PriorityNew)
			n++
		}
	}
	m.ObserveDirs([]string{dir})
	return n
}

func (q *workQueue) has(id string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	_, ok := q.in[id]
	return ok
}
