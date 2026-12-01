package mind

// Hybrid retrieval over passages (§20.2): BM25 top-50 ∪ vector top-50 →
// reciprocal rank fusion → graph boost (files about entities named in the
// question, and files in the same cluster) → at most 3 passages per file →
// top-K. Deterministic: every ranking breaks ties by path, then passage
// index.

import (
	"context"
	"math"
	"path/filepath"
	"sort"
	"strings"
)

// Retrieval parameters.
var (
	retrieveDepth = 50
	rrfK          = 60.0
	entityBoost   = 1.25
	clusterBoost  = 1.10
	targetBoost   = 3.0 // files the question names (1.1.1)
	docStartN     = 3   // first passages of a named file included when retrieval finds little in it
	maxPerFile    = 3
	DefaultChatK  = 8
	MaxChatK      = 20
	snippetLen    = 320
)

// ChatScope restricts retrieval (POST /api/mind/chat "scope").
type ChatScope struct {
	Kind  string   `json:"kind"` // all | folder | selection | entity | cluster | ask
	Value string   `json:"value,omitempty"`
	Paths []string `json:"paths,omitempty"`
}

// Source is one numbered passage of an answer.
type Source struct {
	N        int     `json:"n"`
	Path     string  `json:"path"`
	Name     string  `json:"name"`
	Loc      string  `json:"loc"`
	LocLabel string  `json:"locLabel"`
	Index    int     `json:"index"`
	Offset   int     `json:"offset"`
	Snippet  string  `json:"snippet"`
	Text     string  `json:"text,omitempty"`
	Score    float64 `json:"score"`
	Cited    bool    `json:"cited"`
	Level    string  `json:"level,omitempty"` // local | cloud
	Entry    any     `json:"entry,omitempty"`
}

// Skipped counts passages/files left out of an answer.
type Skipped struct {
	Local int `json:"local"`
	Off   int `json:"off"`
	// Reasons names files left out for a reason beyond their level, e.g.
	// "private folder" for a link into an Off folder (path -> reason).
	Reasons map[string]string `json:"reasons,omitempty"`
}

// RetrieveResult is the outcome of Retrieve.
type RetrieveResult struct {
	Sources []Source
	Terms   []string
	Skipped Skipped
	Targets []string // files the question names / is about (boosted)
}

type scoredPassage struct {
	file  string
	idx   int
	score float64
}

func sortScored(s []scoredPassage) {
	sort.Slice(s, func(i, j int) bool {
		if s[i].score != s[j].score {
			return s[i].score > s[j].score
		}
		if s[i].file != s[j].file {
			return s[i].file < s[j].file
		}
		return s[i].idx < s[j].idx
	})
}

// scopeFilter builds the file filter of a scope (nil error = ok). off
// counts files of an explicit scope that are "off".
func (m *Mind) scopeFilter(ctx context.Context, sc ChatScope, vis Visible) (func(string) bool, int, error) {
	models := m.getModels()
	base := func(p string) bool {
		if vis != nil && !vis(p) {
			return false
		}
		ai, _ := models.Allowed(p)
		return ai
	}
	off := 0
	switch sc.Kind {
	case "", "all":
		return base, 0, nil
	case "folder":
		dir := filepath.Clean(sc.Value)
		if sc.Value == "" || !filepath.IsAbs(dir) {
			return nil, 0, errBad("scope folder must be an absolute path")
		}
		if ai, _, _ := m.allowedReal(dir); !ai {
			off = m.countFilesUnder(dir)
		}
		return func(p string) bool { return within(p, dir) && base(p) }, off, nil
	case "selection":
		paths := append([]string(nil), sc.Paths...)
		if len(paths) == 0 && sc.Value != "" {
			paths = []string{sc.Value}
		}
		if len(paths) == 0 {
			return nil, 0, errBad("scope selection needs paths")
		}
		var clean []string
		for _, p := range paths {
			if !filepath.IsAbs(p) {
				return nil, 0, errBad("scope paths must be absolute")
			}
			p = filepath.Clean(p)
			if ai, _, _ := m.allowedReal(p); !ai {
				off++
				continue
			}
			clean = append(clean, p)
		}
		return func(p string) bool {
			for _, s := range clean {
				if within(p, s) {
					return base(p)
				}
			}
			return false
		}, off, nil
	case "entity", "cluster":
		m.mu.RLock()
		var n *Node
		if sc.Kind == "entity" {
			n = m.g.lookupEntity(sc.Value)
		} else if x := m.g.Nodes[sc.Value]; x != nil && x.Kind == KindCluster {
			n = x
		}
		if n == nil {
			m.mu.RUnlock()
			return nil, 0, ErrNotFound
		}
		set := map[string]bool{}
		for _, f := range m.g.filesOf(n.ID, 0) {
			if fn := m.g.Nodes[f]; fn != nil {
				set[fn.Path] = true
			}
		}
		m.mu.RUnlock()
		return func(p string) bool { return set[p] && base(p) }, 0, nil
	case "ask":
		if strings.TrimSpace(sc.Value) == "" {
			return nil, 0, errBad("scope ask needs a question in value")
		}
		res, err := m.Ask(ctx, sc.Value, 500, vis)
		if err != nil {
			return nil, 0, err
		}
		set := map[string]bool{}
		for _, r := range res.Results {
			set[r.Path] = true
		}
		return func(p string) bool { return set[p] && base(p) }, 0, nil
	}
	return nil, 0, errBad("scope kind must be all, folder, selection, entity, cluster or ask")
}

func (m *Mind) countFilesUnder(dir string) int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	n := 0
	for _, x := range m.g.Nodes {
		if x.Kind == KindFile && x.Gone == 0 && within(x.Path, dir) {
			n++
		}
	}
	return n
}

// Retrieve finds the best passages for question within scope. Files the
// question names (among the indexed files in scope) are boosted.
func (m *Mind) Retrieve(ctx context.Context, question string, sc ChatScope, k int, vis Visible) (RetrieveResult, error) {
	return m.retrieve(ctx, question, sc, k, vis, nil)
}

// retrieve is Retrieve with explicit target files (nil = find named files
// among the indexed ones). Passages of targets are boosted ×targetBoost; a
// target with fewer than 2 candidate passages gets its first passages
// (document start) so "summarize X" works.
func (m *Mind) retrieve(ctx context.Context, question string, sc ChatScope, k int, vis Visible, targets []string) (RetrieveResult, error) {
	question = strings.TrimSpace(question)
	if question == "" {
		return RetrieveResult{}, errBad("Question is empty")
	}
	if k <= 0 {
		k = DefaultChatK
	}
	if k > MaxChatK {
		k = MaxChatK
	}
	keep, off, err := m.scopeFilter(ctx, sc, vis)
	if err != nil {
		return RetrieveResult{}, err
	}
	res := RetrieveResult{Terms: QueryTerms(question), Skipped: Skipped{Off: off}}
	// privacy is decided on the real file (B2-03): a link into an Off folder
	// is skipped ("private folder") and a link carries its target's level
	keep0 := keep
	realMemo := map[string]bool{}
	// keep runs under the passage lock (BM25 below): the aliases take that
	// lock too, so they are read once here. A second read lock while a
	// writer waits would deadlock (sync.RWMutex).
	aliasList := m.pathAliases()
	aliases := func() [][2]string { return aliasList }
	keep = func(p string) bool {
		if !keep0(p) {
			return false
		}
		ok, seen := realMemo[p]
		if !seen {
			ai, _, linked := m.allowedRealWith(p, aliases)
			ok = ai
			if !ai && linked {
				res.Skipped.Off++
				if res.Skipped.Reasons == nil {
					res.Skipped.Reasons = map[string]string{}
				}
				res.Skipped.Reasons[p] = ReasonPrivateFolder
			}
			realMemo[p] = ok
		}
		return ok
	}
	ps := m.passages()
	// files the question names (1.1.1)
	if targets == nil {
		ps.mu.RLock()
		var indexed []string
		for f := range ps.files {
			indexed = append(indexed, f)
		}
		ps.mu.RUnlock()
		sort.Strings(indexed)
		var inScope []string
		for _, f := range indexed {
			if keep(f) {
				inScope = append(inScope, f)
			}
		}
		targets = namedFiles(question, inScope)
	} else {
		var tt []string
		for _, f := range targets {
			if keep(f) {
				tt = append(tt, f)
			}
		}
		targets = tt
	}
	res.Targets = targets
	isTarget := map[string]bool{}
	for _, f := range targets {
		isTarget[f] = true
	}

	// 1. BM25
	ps.mu.RLock()
	bmHits := ps.bm.Search(res.Terms, retrieveDepth, keep)
	ps.mu.RUnlock()

	// 2. vectors (only for passages embedded with the question's model)
	var vecHits []scoredPassage
	// the question's embedding is gated by the lowest level of the chat
	// scope (B2-19); a scope that is Off is not embedded at all
	embPath, embLevel := m.scopeLevelPath(sc)
	var qv [][]float32
	var model string
	qerr := ErrOff
	if embLevel != "off" {
		qv, model, qerr = m.getModels().Embed(ctx, embPath, []string{question})
	}
	if qerr == nil && len(qv) == 1 && !strings.HasPrefix(model, "lexical") {
		q := qv[0]
		var qn float64
		for _, x := range q {
			qn += float64(x) * float64(x)
		}
		if qn > 0 {
			qn = math.Sqrt(qn)
			ps.mu.RLock()
			allowed := map[string]bool{}
			for _, f := range sortedKeys(ps.vecs) {
				fv := ps.vecs[f]
				if fv.Model != model {
					continue
				}
				a, ok := allowed[f]
				if !ok {
					a = keep(f)
					allowed[f] = a
				}
				if !a {
					continue
				}
				for i, v := range fv.V {
					if c := cosineQ(q, qn, v); c > 0.2 {
						vecHits = append(vecHits, scoredPassage{f, i, c})
					}
				}
			}
			ps.mu.RUnlock()
			sortScored(vecHits)
			if len(vecHits) > retrieveDepth {
				vecHits = vecHits[:retrieveDepth]
			}
		}
	}

	// 3. reciprocal rank fusion
	type key struct {
		f string
		i int
	}
	fused := map[key]float64{}
	for r, h := range bmHits {
		fused[key{h.File, h.Idx}] += 1 / (rrfK + float64(r+1))
	}
	for r, h := range vecHits {
		fused[key{h.file, h.idx}] += 1 / (rrfK + float64(r+1))
	}
	if len(fused) == 0 && len(targets) == 0 {
		res.Sources = []Source{}
		return res, nil
	}
	cands := make([]scoredPassage, 0, len(fused))
	for kk, s := range fused {
		cands = append(cands, scoredPassage{kk.f, kk.i, s})
	}
	sortScored(cands)

	// 3b. file names (1.1.1): named files ×targetBoost, query terms in a file name ×1.3 each
	nameMul := map[string]float64{}
	for i := range cands {
		f := cands[i].file
		mul, ok := nameMul[f]
		if !ok {
			mul = fileNameBoost(filepath.Base(f), res.Terms)
			if isTarget[f] {
				mul = targetBoost
			}
			nameMul[f] = mul
		}
		cands[i].score *= mul
	}
	sortScored(cands)
	// document start of named files the search found (almost) nothing in
	if len(targets) > 0 {
		top := 1 / (rrfK + 1)
		if len(cands) > 0 && cands[0].score > top {
			top = cands[0].score
		}
		per := map[string]map[int]bool{}
		for _, c := range cands {
			if per[c.file] == nil {
				per[c.file] = map[int]bool{}
			}
			per[c.file][c.idx] = true
		}
		for ti, f := range targets {
			if len(per[f]) >= 2 {
				continue
			}
			n := 0
			ps.mu.RLock()
			if meta := ps.files[f]; meta != nil {
				n = meta.N
			}
			ps.mu.RUnlock()
			for i := 0; i < min(n, docStartN); i++ {
				if per[f][i] {
					continue
				}
				cands = append(cands, scoredPassage{f, i, top*1.05 - float64(ti)*1e-4 - float64(i)*1e-6}) // the named file is the subject: its start comes first
			}
		}
		sortScored(cands)
	}
	if len(cands) == 0 {
		res.Sources = []Source{}
		return res, nil
	}

	// 4. graph boost
	entFiles, clusterOf := m.graphBoostSets(question)
	topCluster := ""
	if len(cands) > 0 {
		topCluster = clusterOf[cands[0].file]
	}
	if len(entFiles) > 0 || topCluster != "" {
		for i := range cands {
			if entFiles[cands[i].file] {
				cands[i].score *= entityBoost
			}
			if c := clusterOf[cands[i].file]; c != "" && (c == topCluster || entFiles["c:"+c]) {
				cands[i].score *= clusterBoost
			}
		}
		sortScored(cands)
	}

	// 5. diversify + top-K
	per := map[string]int{}
	var picked []scoredPassage
	for _, c := range cands {
		if per[c.file] >= maxPerFile {
			continue
		}
		per[c.file]++
		picked = append(picked, c)
		if len(picked) >= k {
			break
		}
	}
	res.Sources = make([]Source, 0, len(picked))
	for _, c := range picked {
		all := ps.texts(c.file)
		if c.idx >= len(all) {
			continue
		}
		p := all[c.idx]
		_, cloud, _ := m.allowedReal(c.file)
		lvl := "local"
		if cloud {
			lvl = "cloud"
		}
		res.Sources = append(res.Sources, Source{N: len(res.Sources) + 1, Path: c.file, Name: filepath.Base(c.file), Loc: p.Loc,
			LocLabel: LocLabel(p.Loc), Index: c.idx, Offset: p.Offset, Snippet: Snippet(p.Text, res.Terms, snippetLen),
			Text: p.Text, Score: round4(c.score), Level: lvl})
	}
	return res, nil
}

// levelRank orders privacy levels: off < local < cloud.
func levelRank(l string) int {
	switch l {
	case "cloud":
		return 2
	case "local":
		return 1
	}
	return 0
}

// levelOf is the privacy level of path (link-aware): off, local or cloud.
func (m *Mind) levelOf(p string) string {
	ai, cloud, _ := m.allowedReal(p)
	switch {
	case !ai:
		return "off"
	case cloud:
		return "cloud"
	}
	return "local"
}

// scopeLevelPath returns the member of a chat scope with the lowest privacy
// level (ties: the first) and that level. "all" is judged by the watched
// folders and on-demand roots that are not Off; with none, path is "".
func (m *Mind) scopeLevelPath(sc ChatScope) (string, string) {
	var members []string
	switch sc.Kind {
	case "folder":
		members = []string{sc.Value}
	case "selection":
		members = append(members, sc.Paths...)
		if sc.Value != "" {
			members = append(members, sc.Value)
		}
	case "", "all":
		members = append(members, m.GetSettings().Roots...)
		m.ps.mu.RLock()
		extra := sortedKeys(m.ps.extra)
		m.ps.mu.RUnlock()
		members = append(members, extra...)
	default: // entity, cluster, ask: files anywhere; judged like "all"
		members = append(members, m.GetSettings().Roots...)
	}
	best, bl := "", ""
	for _, p := range members {
		if p == "" || !filepath.IsAbs(p) {
			continue
		}
		p = filepath.Clean(p)
		l := m.levelOf(p)
		if sc.Kind == "" || sc.Kind == "all" || sc.Kind == "entity" || sc.Kind == "cluster" || sc.Kind == "ask" {
			if l == "off" {
				continue // Off folders are never searched
			}
		}
		if bl == "" || levelRank(l) < levelRank(bl) {
			best, bl = p, l
		}
	}
	return best, bl
}

func round4(x float64) float64 { return float64(int64(x*1e6+0.5)) / 1e6 }

// graphBoostSets returns the paths of files about entities named in the
// question (plus "c:<cluster>" keys for those files' clusters) and each
// file's cluster.
func (m *Mind) graphBoostSets(question string) (map[string]bool, map[string]string) {
	toks := Tokens(question)
	ents := map[string]bool{}
	m.mu.RLock()
	defer m.mu.RUnlock()
	for i := 0; i < len(toks); i++ {
		for j := min(len(toks), i+4); j > i; j-- {
			phrase := strings.Join(toks[i:j], " ")
			if len(phrase) < 2 || stopWords[phrase] {
				continue
			}
			if id, ok := m.g.alias[phrase]; ok {
				if e := m.g.Nodes[id]; e != nil && e.Type != TypeDoctype && e.Type != TypeYear {
					ents[id] = true
					i = j - 1
					break
				}
			}
		}
	}
	files := map[string]bool{}
	clusterOf := map[string]string{}
	for _, e := range m.g.Edges {
		if e.Kind != EdgeBelongs {
			continue
		}
		if n := m.g.Nodes[e.From]; n != nil && n.Kind == KindFile {
			if cur, ok := clusterOf[n.Path]; !ok || e.To < cur {
				clusterOf[n.Path] = e.To
			}
		}
	}
	for _, id := range sortedKeys(ents) {
		for _, f := range m.g.filesOf(id, 0) {
			if n := m.g.Nodes[f]; n != nil {
				files[n.Path] = true
				if c := clusterOf[n.Path]; c != "" {
					files["c:"+c] = true
				}
			}
		}
	}
	return files, clusterOf
}

// Snippet returns ≤ max bytes of text around the first query term.
func Snippet(text string, terms []string, max int) string {
	if len(text) <= max {
		return text
	}
	folded := Fold(text)
	pos := -1
	if len(folded) == len(text) { // same byte offsets
		for _, t := range terms {
			if i := strings.Index(folded, t); i >= 0 && (pos < 0 || i < pos) {
				pos = i
			}
		}
	}
	start := 0
	if pos > max/3 {
		start = pos - max/3
		for start < len(text) && text[start] != ' ' && start < pos {
			start++
		}
	}
	end := start + max
	if end > len(text) {
		end = len(text)
		start = max0(end - max)
	}
	s := truncateUTF8(text[start:], end-start)
	for len(s) > 0 && !validStart(s) {
		s = s[1:]
	}
	s = strings.TrimSpace(s)
	if start > 0 {
		s = "…" + s
	}
	if end < len(text) {
		s += "…"
	}
	return s
}

func validStart(s string) bool { return s[0] < 0x80 || s[0] >= 0xC0 }

func max0(x int) int {
	if x < 0 {
		return 0
	}
	return x
}
