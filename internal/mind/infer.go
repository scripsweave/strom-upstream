package mind

// Inference pipeline (§19.3): priority queue, background worker gated by
// the LoadPolicy, per-file steps (rules → text → embedding → optional LLM
// extraction → similar/version/derived edges).

import (
	"context"
	"net/url"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Similarity thresholds: model embeddings use the spec's 0.82; hashed
// lexical vectors are sparser and use a lower cut-off.
var (
	SimThresholdModel   = 0.82
	SimThresholdLexical = 0.70
	simTopK             = 5
	maxPosting          = 5000
	maxCandidates       = 3000
)

func simThreshold(model string) float64 {
	if strings.HasPrefix(model, "lexical") {
		return SimThresholdLexical
	}
	return SimThresholdModel
}

// ------------------------------------------------------------- queue

type workQueue struct {
	mu     sync.Mutex
	cond   *sync.Cond
	hi, lo []string
	in     map[string]int
	closed bool
	done   int
}

func newWorkQueue() *workQueue {
	q := &workQueue{in: map[string]int{}}
	q.cond = sync.NewCond(&q.mu)
	return q
}

func (q *workQueue) push(id string, prio int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	if p, ok := q.in[id]; ok && p >= prio {
		return
	}
	q.in[id] = prio
	if prio >= PriorityNew {
		q.hi = append(q.hi, id)
	} else {
		q.lo = append(q.lo, id)
	}
	q.cond.Signal()
}

// next pops the next item; block waits for one (until close).
func (q *workQueue) next(block bool) (string, int, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for {
		for len(q.hi) > 0 {
			id := q.hi[0]
			q.hi = q.hi[1:]
			if p, ok := q.in[id]; ok && p >= PriorityNew {
				delete(q.in, id)
				return id, p, true
			}
		}
		for len(q.lo) > 0 {
			id := q.lo[0]
			q.lo = q.lo[1:]
			if p, ok := q.in[id]; ok && p < PriorityNew {
				delete(q.in, id)
				return id, p, true
			}
		}
		if !block || q.closed {
			return "", 0, false
		}
		q.cond.Wait()
	}
}

func (q *workQueue) requeue(id string, prio int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if _, ok := q.in[id]; ok || q.closed {
		return
	}
	q.in[id] = prio
	if prio >= PriorityNew {
		q.hi = append([]string{id}, q.hi...)
	} else {
		q.lo = append([]string{id}, q.lo...)
	}
}

func (q *workQueue) markDone() {
	q.mu.Lock()
	q.done++
	q.mu.Unlock()
}

func (q *workQueue) close() {
	q.mu.Lock()
	q.closed = true
	q.cond.Broadcast()
	q.mu.Unlock()
}

func (q *workQueue) status() QueueStatus {
	q.mu.Lock()
	defer q.mu.Unlock()
	var st QueueStatus
	for _, p := range q.in {
		if p >= PriorityNew {
			st.New++
		} else {
			st.Backlog++
		}
	}
	st.Done = q.done
	return st
}

func (q *workQueue) len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.in)
}

// ------------------------------------------------------------- worker

// sleep waits d or until Close; returns true when stopped.
func (m *Mind) sleep(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-m.stop:
		return true
	case <-t.C:
		return false
	}
}

var policyRetry = 5 * time.Second

// policyRetryMax caps the wait between checks while the load policy holds
// work back (the user is busy, on battery): each check reads the power
// state (pmset, ioreg), so a long wait backs off to one check a minute.
const policyRetryMax = 12

// waitPolicy waits until the load policy lets prio run: after policyRetry,
// then twice as long each time, up to policyRetryMax × policyRetry.
// Returns true when stopped.
func (m *Mind) waitPolicy(prio int) bool {
	wait := policyRetry
	for !m.getPolicy().MayRun(prio) {
		if m.sleep(wait) {
			return true
		}
		wait = min(wait*2, policyRetry*policyRetryMax)
	}
	return false
}

func (m *Mind) workerLoop() {
	defer m.wg.Done()
	for {
		id, prio, ok := m.q.next(true)
		if !ok {
			return
		}
		if m.waitPolicy(prio) || m.stopped() {
			return
		}
		m.processFile(bg(), id)
		m.notifyPassageID(id, prio)
		m.q.markDone()
		m.emit("progress", m.progressData())
		if m.q.len() == 0 {
			m.poke()
		}
	}
}

// ProcessAll drains the queue synchronously (tests, CLI); ignores the policy.
func (m *Mind) ProcessAll() int {
	n := 0
	for {
		id, prio, ok := m.q.next(false)
		if !ok {
			return n
		}
		m.processFile(bg(), id)
		m.notifyPassageID(id, prio)
		m.q.markDone()
		n++
	}
}

func (m *Mind) progressData() map[string]any {
	st := m.q.status()
	m.mu.RLock()
	files, indexed := 0, 0
	for _, n := range m.g.Nodes {
		if n.Kind == KindFile && n.Gone == 0 {
			files++
			if n.IdxAt != 0 {
				indexed++
			}
		}
	}
	m.mu.RUnlock()
	return map[string]any{"files": files, "indexed": indexed, "queue": st}
}

// Reindex queues every file under path (all files when path is "").
func (m *Mind) Reindex(path string) int {
	m.mu.Lock()
	var ids []string
	for _, n := range m.g.Nodes {
		if n.Kind == KindFile && n.Gone == 0 && (path == "" || within(n.Path, path)) {
			n.IdxAt = 0
			ids = append(ids, n.ID)
		}
	}
	m.mu.Unlock()
	sort.Strings(ids)
	for _, id := range ids {
		m.q.push(id, PriorityNew)
	}
	if len(ids) == 0 {
		m.requestScan()
	}
	return len(ids)
}

// ------------------------------------------------------------- per file

// extraction is the LLM's JSON answer for task "extract".
type extraction struct {
	Summary  string `json:"summary"`
	Doctype  string `json:"doctype"`
	Lang     string `json:"lang"`
	Entities []struct {
		Name string `json:"name"`
		Type string `json:"type"`
	} `json:"entities"`
}

// ExtractSchema is the JSON schema of task "extract".
var ExtractSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"summary": map[string]any{"type": "string", "description": "one sentence"},
		"doctype": map[string]any{"type": "string"},
		"lang":    map[string]any{"type": "string", "description": "ISO 639-1"},
		"entities": map[string]any{"type": "array", "maxItems": 10, "items": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"name": map[string]any{"type": "string"},
				"type": map[string]any{"type": "string", "enum": []string{TypeCustomer, TypeProject, TypePerson, TypeTopic}},
			},
			"required": []string{"name", "type"},
		}},
	},
	"required": []string{"summary", "doctype", "entities"},
}

const extractSystem = "You label files for a personal file manager. Answer only with JSON matching the schema: " +
	"a one-sentence summary of the file, its document type (e.g. Invoice, Contract, Offer, Report, Notes), its language, " +
	"and up to 10 entities (customers, projects, people, topics) that the file is clearly about. Never invent file names."

func extractUser(name, path, text string) string {
	return "File name: " + name + "\nFolder: " + filepath.Dir(path) + "\nContent (truncated):\n" + text
}

func embedInput(name, folder, text string) string {
	stem := strings.TrimSuffix(name, filepath.Ext(name))
	if len(text) > 4000 {
		text = text[:4000]
	}
	return stem + " " + stem + " " + folder + " " + text
}

// FileTimeout bounds the model calls for one file.
var FileTimeout = 2 * time.Minute

func (m *Mind) processFile(ctx context.Context, id string) {
	ctx, cancel := context.WithTimeout(ctx, FileTimeout)
	defer cancel()
	m.mu.RLock()
	n := m.g.Nodes[id]
	if n == nil || n.Gone != 0 || n.Kind != KindFile {
		m.mu.RUnlock()
		return
	}
	path, name, ext, size, mtime := n.Path, n.Name, n.Ext, n.Size, n.Mtime
	m.mu.RUnlock()
	folder := filepath.Base(filepath.Dir(path))

	models := m.getModels()
	ai, _ := models.Allowed(path)
	var text string
	if ai && size > 0 && Extractable(ext, richText) {
		text, _ = m.opts.Metadata.Text(ctx, path, MaxText)
	}
	var vec *Vec
	if ai {
		input := embedInput(name, folder, text)
		vs, model, err := models.Embed(ctx, path, []string{input})
		if err != nil || len(vs) != 1 || len(vs[0]) == 0 {
			vs, model, _ = Lexical{}.Embed(ctx, path, []string{input})
		}
		vec = &Vec{Model: model, V: vs[0]}
	}
	var ex extraction
	llm := ""
	if ai && text != "" {
		if err := models.ExtractJSON(ctx, path, "extract", extractSystem, extractUser(name, path, text), ExtractSchema, &ex); err == nil {
			llm = "model"
		}
	}
	// The folder may have been set to Off while the models worked: then
	// nothing derived from the content is stored (B3-09).
	if ai {
		if still, _ := models.Allowed(path); !still {
			text, vec, llm = "", nil, ""
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	n = m.g.Nodes[id]
	if n == nil || n.Path != path || n.Gone != 0 {
		return
	}
	now := m.nowMs()
	m.unindexTokensLocked(id)
	n.Toks = candidateTokens(name, folder, text)
	m.indexTokensLocked(n)
	if vec != nil {
		m.vecs[id] = *vec
		m.vecDirty = true
	} else if _, ok := m.vecs[id]; ok {
		delete(m.vecs, id)
		m.vecDirty = true
	}
	if llm != "" {
		m.applyExtractionLocked(n, ex, now)
	}
	m.applyRulesLocked(n, m.GetSettings())
	m.similarLocked(n)
	m.versionsLocked(n)
	m.deriveFromWhereLocked(n)
	n.IdxAt, n.IdxMtime, n.IdxSize = now, mtime, size
	m.dirty = true
}

func (m *Mind) applyExtractionLocked(n *Node, ex extraction, now int64) {
	if s := strings.TrimSpace(ex.Summary); s != "" {
		if len(s) > 300 {
			s = s[:300]
		}
		n.Summary = s
	}
	if d := strings.TrimSpace(ex.Doctype); d != "" && len(d) <= 40 {
		n.Doctype = d
		if e := m.g.ensureEntity(TypeDoctype, d, "llm", now); e != nil {
			m.g.setEdge(EdgeAbout, n.ID, e.ID, 0.7, SrcLLM, now, Evidence{Kind: EvLLM, Text: "document type " + d + " (model)", Time: now})
		}
	}
	if l := strings.TrimSpace(ex.Lang); l != "" && len(l) <= 8 {
		n.Lang = l
	}
	cnt := 0
	for _, x := range ex.Entities {
		name := strings.TrimSpace(x.Name)
		if name == "" || len(name) > 80 || !validEntityType(x.Type) || x.Type == TypeYear || x.Type == TypeDoctype || cnt >= 10 {
			continue
		}
		e := m.g.ensureEntity(x.Type, name, "llm", now)
		if e == nil || m.never["block|"+n.ID+"|"+e.ID] {
			continue
		}
		cnt++
		m.g.setEdge(EdgeAbout, n.ID, e.ID, 0.7, SrcLLM, now, Evidence{Kind: EvLLM, Text: "“" + e.Name + "” mentioned in the content (model)", Time: now})
	}
}

// ------------------------------------------------------------- tokens

func candidateTokens(name, folder, text string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(t string) {
		if !seen[t] && len(out) < 32 {
			seen[t] = true
			out = append(out, t)
		}
	}
	stem := strings.TrimSuffix(name, filepath.Ext(name))
	for _, t := range ContentTokens(stem) {
		add(t)
	}
	for _, t := range ContentTokens(folder) {
		add(t)
	}
	if text != "" {
		tf := map[string]int{}
		for _, t := range ContentTokens(text) {
			if len(t) >= 4 && !isDigits(t) {
				tf[t]++
			}
		}
		keys := make([]string, 0, len(tf))
		for k := range tf {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			if tf[keys[i]] != tf[keys[j]] {
				return tf[keys[i]] > tf[keys[j]]
			}
			return keys[i] < keys[j]
		})
		for i := 0; i < len(keys) && i < 16; i++ {
			add(keys[i])
		}
	}
	return out
}

func isDigits(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}

func (m *Mind) indexTokensLocked(n *Node) {
	for _, t := range n.Toks {
		p := m.postings[t]
		if p == nil {
			p = map[string]struct{}{}
			m.postings[t] = p
		}
		p[n.ID] = struct{}{}
	}
	if n.Kind == KindFile {
		if st := versionStem(n.Name); st != "" {
			p := m.stems[st]
			if p == nil {
				p = map[string]struct{}{}
				m.stems[st] = p
			}
			p[n.ID] = struct{}{}
		}
	}
}

func (m *Mind) unindexTokensLocked(id string) {
	n := m.g.Nodes[id]
	if n == nil {
		return
	}
	for _, t := range n.Toks {
		if p := m.postings[t]; p != nil {
			delete(p, id)
			if len(p) == 0 {
				delete(m.postings, t)
			}
		}
	}
	if st := versionStem(n.Name); st != "" {
		if p := m.stems[st]; p != nil {
			delete(p, id)
			if len(p) == 0 {
				delete(m.stems, st)
			}
		}
	}
}

// ------------------------------------------------------------- similar

func (m *Mind) similarLocked(n *Node) {
	for _, e := range m.g.edgesOf(n.ID, EdgeSimilar) {
		if e.Source != SrcUser {
			m.g.removeEdgeKey(edgeKey(e.Kind, e.From, e.To))
		}
	}
	v, ok := m.vecs[n.ID]
	if !ok {
		return
	}
	cand := map[string]int{}
	for _, t := range n.Toks {
		p := m.postings[t]
		if len(p) > maxPosting {
			continue
		}
		for id := range p {
			if id != n.ID {
				cand[id]++
			}
		}
	}
	ids := make([]string, 0, len(cand))
	for id := range cand {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		if cand[ids[i]] != cand[ids[j]] {
			return cand[ids[i]] > cand[ids[j]]
		}
		return ids[i] < ids[j]
	})
	if len(ids) > maxCandidates {
		ids = ids[:maxCandidates]
	}
	type sc struct {
		id string
		s  float64
	}
	var top []sc
	th := simThreshold(v.Model)
	for _, id := range ids {
		o, ok := m.vecs[id]
		if !ok || o.Model != v.Model {
			continue
		}
		if on := m.g.Nodes[id]; on == nil || on.Gone != 0 {
			continue
		}
		if s := Cosine(v.V, o.V); s >= th {
			top = append(top, sc{id, s})
		}
	}
	sort.Slice(top, func(i, j int) bool {
		if top[i].s != top[j].s {
			return top[i].s > top[j].s
		}
		return top[i].id < top[j].id
	})
	if len(top) > simTopK {
		top = top[:simTopK]
	}
	now := m.nowMs()
	for _, t := range top {
		m.g.setEdge(EdgeSimilar, n.ID, t.id, t.s, SrcInferred, now,
			Evidence{Kind: "similar", Text: sprintf("similar name and content (%d %%)", int(t.s*100+0.5)), Time: now})
	}
}

// ------------------------------------------------------------- versions

// versionTokRe: explicit version markers. A bare number is never one: files
// of a numbered or dated series (Scan 1, Scan 2; Invoice 2024-01, 2024-02)
// are not versions of each other.
var versionTokRe = regexp.MustCompile(`^(v\d+|ver\d*|version|rev\d*|r\d+|final|finale|draft|entwurf|copy|kopie|kopia|kopi|old|alt|new|neu)$`)

var copyTokRe = regexp.MustCompile(`^(copy|kopie|kopia|kopi)$`)

// browserCopyRe: "Report (1)" – the copy marker of downloads.
var browserCopyRe = regexp.MustCompile(`\s*\(\d{1,2}\)\s*$`)

// versionParts returns the name without version markers ("" when nothing
// meaningful is left) and whether the name carried a marker.
func versionParts(name string) (stem string, marked bool) {
	st := strings.TrimSuffix(name, filepath.Ext(name))
	if loc := browserCopyRe.FindStringIndex(st); loc != nil && loc[0] > 0 {
		st, marked = st[:loc[0]], true
	}
	toks := Tokens(st)
	for len(toks) > 1 {
		last := toks[len(toks)-1]
		switch {
		case versionTokRe.MatchString(last):
			toks, marked = toks[:len(toks)-1], true
		case isDigits(last) && len(last) <= 2 && len(toks) >= 3 && copyTokRe.MatchString(toks[len(toks)-2]):
			toks, marked = toks[:len(toks)-1], true // "copy 2"
		default:
			goto lead
		}
	}
lead:
	// also "v2 Offer" / "final Offer"
	for len(toks) > 1 && versionTokRe.MatchString(toks[0]) {
		toks, marked = toks[1:], true
	}
	s := strings.Join(toks, " ")
	if len(s) < 3 {
		return "", marked
	}
	return s, marked
}

// versionStem returns the name without version markers ("" when nothing
// meaningful is left).
func versionStem(name string) string {
	s, _ := versionParts(name)
	return s
}

func extFamily(ext string) string {
	switch ext {
	case "doc", "docx", "pages", "odt", "rtf":
		return "doc"
	case "xls", "xlsx", "numbers", "ods":
		return "sheet"
	case "ppt", "pptx", "key", "odp":
		return "slides"
	case "jpg", "jpeg":
		return "jpg"
	case "md", "markdown", "txt":
		return "text"
	}
	return ext
}

func sizeClose(a, b int64) bool {
	if a < 64<<10 && b < 64<<10 {
		return true
	}
	if a == 0 || b == 0 {
		return false
	}
	r := float64(a) / float64(b)
	return r >= 0.25 && r <= 4
}

func (m *Mind) parentOf(id string) string {
	for _, e := range m.g.edgesOf(id, EdgeIn) {
		if e.From == id {
			return e.To
		}
	}
	return ""
}

// versionGroupLocked returns the live files that are versions of n (incl. n),
// oldest first.
func (m *Mind) versionGroupLocked(n *Node) []*Node {
	st := versionStem(n.Name)
	if st == "" {
		return nil
	}
	fam := extFamily(n.Ext)
	parent := m.parentOf(n.ID)
	var group []*Node
	for id := range m.stems[st] {
		o := m.g.Nodes[id]
		if o == nil || o.Gone != 0 || extFamily(o.Ext) != fam {
			continue
		}
		if id != n.ID {
			if m.parentOf(id) != parent && len(st) < 12 {
				continue
			}
			if !sizeClose(o.Size, n.Size) {
				continue
			}
		}
		group = append(group, o)
	}
	// at most one file is the unmarked original: several files with the same
	// plain name (other folders) are not versions of each other
	unmarked := 0
	for _, o := range group {
		if _, mk := versionParts(o.Name); !mk {
			unmarked++
		}
	}
	if unmarked > 1 {
		kept := group[:0]
		for _, o := range group {
			if _, mk := versionParts(o.Name); mk {
				kept = append(kept, o)
			}
		}
		group = kept
	}
	inGroup := false
	for _, o := range group {
		if o.ID == n.ID {
			inGroup = true
		}
	}
	if len(group) < 2 || !inGroup {
		return nil
	}
	sort.Slice(group, func(i, j int) bool {
		if group[i].Mtime != group[j].Mtime {
			return group[i].Mtime < group[j].Mtime
		}
		return group[i].ID < group[j].ID
	})
	return group
}

// versionsLocked links older versions → newest version.
func (m *Mind) versionsLocked(n *Node) {
	group := m.versionGroupLocked(n)
	members := map[string]bool{}
	for _, g := range group {
		members[g.ID] = true
	}
	for _, e := range m.g.edgesOf(n.ID, EdgeVersionOf) {
		if e.Source != SrcUser && (!members[e.From] || !members[e.To]) {
			m.g.removeEdgeKey(edgeKey(e.Kind, e.From, e.To))
		}
	}
	if len(group) < 2 {
		m.exportLocked(n)
		return
	}
	newest := group[len(group)-1]
	now := m.nowMs()
	for _, g := range group {
		for _, e := range m.g.edgesOf(g.ID, EdgeVersionOf) {
			if e.Source != SrcUser && e.To != newest.ID && members[e.To] && members[e.From] {
				m.g.removeEdgeKey(edgeKey(e.Kind, e.From, e.To))
			}
		}
	}
	for _, g := range group[:len(group)-1] {
		m.g.setEdge(EdgeVersionOf, g.ID, newest.ID, 0.9, SrcInferred, now,
			Evidence{Kind: "version", Text: sprintf("same name “%s”, older copy of “%s”", versionStem(g.Name), newest.Name), Time: now})
	}
	m.exportLocked(n)
}

// exportLocked: a PDF next to a document with the same stem that is not
// older than it was most likely exported from it.
func (m *Mind) exportLocked(n *Node) {
	st := versionStem(n.Name)
	if st == "" {
		return
	}
	parent := m.parentOf(n.ID)
	now := m.nowMs()
	for id := range m.stems[st] {
		o := m.g.Nodes[id]
		if o == nil || o.ID == n.ID || o.Gone != 0 || m.parentOf(id) != parent {
			continue
		}
		pdf, src := n, o
		if n.Ext != "pdf" {
			pdf, src = o, n
		}
		if pdf.Ext != "pdf" || src.Ext == "pdf" {
			continue
		}
		if f := extFamily(src.Ext); f != "doc" && f != "sheet" && f != "slides" && f != "text" {
			continue
		}
		if pdf.Mtime+60_000 < src.Mtime {
			continue
		}
		m.g.setEdge(EdgeDerived, pdf.ID, src.ID, 0.8, SrcInferred, now,
			Evidence{Kind: "export", Text: "PDF exported from “" + src.Name + "” (same name, saved later)", Time: now})
	}
}

// deriveFromWhereLocked links downloads/attachments to their origin.
func (m *Mind) deriveFromWhereLocked(n *Node) {
	now := m.nowMs()
	for _, wf := range n.WhereFroms {
		p := wf
		if strings.HasPrefix(p, "file://") {
			if u, err := url.Parse(p); err == nil {
				p = u.Path
			}
		}
		if strings.HasPrefix(p, "/") {
			if o := m.g.byPathNode(filepath.Clean(p)); o != nil && o.ID != n.ID {
				m.g.setEdge(EdgeDerived, n.ID, o.ID, 0.9, SrcObserved, now, Evidence{Kind: "where", Text: "saved from “" + o.Name + "”", Time: now})
			}
		}
	}
}

// originHost returns the host a file was downloaded from ("" if unknown).
func originHost(n *Node) string {
	for _, wf := range n.WhereFroms {
		if u, err := url.Parse(wf); err == nil && u.Host != "" && (u.Scheme == "http" || u.Scheme == "https") {
			return u.Host
		}
		if strings.HasPrefix(wf, "message:") || strings.Contains(wf, "@") && !strings.HasPrefix(wf, "/") {
			return "Mail"
		}
	}
	return ""
}
