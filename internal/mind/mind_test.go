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
	"testing"
	"time"
)

// ---------------------------------------------------------------- fixture

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

type fakeMeta struct {
	mu     sync.Mutex
	attrs  map[string]FileMeta
	recent []string
	texts  int
}

func (f *fakeMeta) Attrs(_ context.Context, paths []string) map[string]FileMeta {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]FileMeta{}
	for _, p := range paths {
		if a, ok := f.attrs[p]; ok {
			out[p] = a
		}
	}
	return out
}

func (f *fakeMeta) RecentlyUsed(context.Context, []string, time.Time) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.recent...)
}

func (f *fakeMeta) Text(ctx context.Context, path string, max int) (string, error) {
	f.mu.Lock()
	f.texts++
	f.mu.Unlock()
	return plainMeta{}.Text(ctx, path, max)
}

type fakeOps struct {
	mu      sync.Mutex
	moved   []string
	renamed []string
	trashed []string
	trash   string
}

func (o *fakeOps) Move(paths []string, dest string) ([]string, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	var out []string
	for _, p := range paths {
		t := filepath.Join(dest, filepath.Base(p))
		if err := os.Rename(p, t); err != nil {
			return out, err
		}
		o.moved = append(o.moved, p)
		out = append(out, t)
	}
	return out, nil
}

func (o *fakeOps) Rename(p, name string) (string, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	t := filepath.Join(filepath.Dir(p), name)
	if err := os.Rename(p, t); err != nil {
		return "", err
	}
	o.renamed = append(o.renamed, t)
	return t, nil
}

func (o *fakeOps) Trash(paths []string) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, p := range paths {
		if err := os.Rename(p, filepath.Join(o.trash, filepath.Base(p))); err != nil {
			return err
		}
		o.trashed = append(o.trashed, p)
	}
	return nil
}

type fix struct {
	t     *testing.T
	home  string
	docs  string
	dl    string
	dir   string
	clock *clock
	meta  *fakeMeta
	ops   *fakeOps
	m     *Mind
	evMu  sync.Mutex
	evs   []string
}

var t0 = time.Date(2026, 11, 20, 10, 0, 0, 0, time.Local)

func newFix(t *testing.T) *fix {
	t.Helper()
	home := filepath.Clean(t.TempDir()) // Mind cleans it; $TMPDIR may hold "//"
	f := &fix{t: t, home: home, docs: filepath.Join(home, "Documents"), dl: filepath.Join(home, "Downloads"),
		dir: filepath.Join(t.TempDir(), "mind"), clock: &clock{t: t0}, meta: &fakeMeta{attrs: map[string]FileMeta{}},
		ops: &fakeOps{trash: t.TempDir()}}
	os.MkdirAll(f.docs, 0o755)
	os.MkdirAll(f.dl, 0o755)
	f.open()
	return f
}

func (f *fix) open() {
	f.t.Helper()
	m, err := New(Options{Dir: f.dir, Home: f.home, Metadata: f.meta, Ops: f.ops, Now: f.clock.now, NoWatch: true,
		Emit: func(what string, data map[string]any) {
			f.evMu.Lock()
			f.evs = append(f.evs, what)
			f.evMu.Unlock()
		}})
	if err != nil {
		f.t.Fatal(err)
	}
	f.m = m
	f.t.Cleanup(func() { m.Close() })
}

func (f *fix) reopen() {
	f.t.Helper()
	if err := f.m.Close(); err != nil {
		f.t.Fatal(err)
	}
	f.open()
}

// write creates home/rel with content and mtime t0+age.
func (f *fix) write(rel, content string, age time.Duration) string {
	f.t.Helper()
	p := filepath.Join(f.home, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		f.t.Fatal(err)
	}
	mt := t0.Add(age)
	os.Chtimes(p, mt, mt)
	return p
}

func (f *fix) index() {
	f.t.Helper()
	f.m.Scan()
	f.m.ProcessAll()
}

// known reports whether Strom Mind has a node for p at all.
func (f *fix) known(p string) bool {
	f.m.mu.RLock()
	defer f.m.mu.RUnlock()
	return f.m.g.byPathNode(p) != nil
}

func (f *fix) node(p string) *Node {
	f.t.Helper()
	f.m.mu.RLock()
	defer f.m.mu.RUnlock()
	n := f.m.g.byPathNode(p)
	if n == nil {
		f.t.Fatalf("no node for %s", p)
	}
	c := *n
	return &c
}

func (f *fix) aboutNames(p string) []string {
	f.t.Helper()
	n := f.node(p)
	f.m.mu.RLock()
	defer f.m.mu.RUnlock()
	var out []string
	for _, e := range f.m.g.edgesOf(n.ID, EdgeAbout) {
		if e.From == n.ID {
			en := f.m.g.Nodes[e.To]
			out = append(out, en.Type+":"+en.Name)
		}
	}
	sort.Strings(out)
	return out
}

func (f *fix) edge(kind, a, b string) *Edge {
	f.t.Helper()
	f.m.mu.RLock()
	defer f.m.mu.RUnlock()
	na, nb := f.m.g.byPathNode(a), f.m.g.byPathNode(b)
	if na == nil || nb == nil {
		return nil
	}
	if e := f.m.g.edge(kind, na.ID, nb.ID); e != nil {
		c := *e
		return &c
	}
	return nil
}

func has(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- lexical

func TestLexicalDeterministic(t *testing.T) {
	a := LexicalVector("Bosch SOW 2026 Payroll migration")
	b := LexicalVector("Bosch SOW 2026 Payroll migration")
	if len(a) != LexicalDims {
		t.Fatalf("dims %d", len(a))
	}
	for i := range a {
		if a[i] != b[i] {
			t.Fatal("not deterministic")
		}
	}
	var norm float64
	for _, x := range a {
		norm += float64(x * x)
	}
	if norm < 0.999 || norm > 1.001 {
		t.Errorf("norm %v", norm)
	}
	if s := Cosine(a, LexicalVector("bosch sow 2026 payroll MIGRATION")); s < 0.999 {
		t.Errorf("case-insensitive cosine %v", s)
	}
	if s := Cosine(a, LexicalVector("Holiday photos Croatia beach")); s > 0.2 {
		t.Errorf("unrelated cosine %v", s)
	}
	if z := LexicalVector("the and of"); Cosine(z, z) != 0 {
		t.Error("stop words only should give a zero vector")
	}
	// diacritics fold: NFC and NFD
	if s := Cosine(LexicalVector("Smlouva Čížek"), LexicalVector("smlouva c\u030ci\u0301z\u030cek")); s < 0.999 {
		t.Errorf("fold cosine %v", s)
	}
	vs, id, err := Lexical{}.Embed(context.Background(), "", []string{"x y", "abc"})
	if err != nil || id != LexicalModelID || len(vs) != 2 {
		t.Fatal(vs, id, err)
	}
	if err := (Lexical{}).ExtractJSON(context.Background(), "", "extract", "", "", nil, nil); !errors.Is(err, ErrNoModel) {
		t.Error(err)
	}
}

func TestTokens(t *testing.T) {
	got := Tokens("invoiceDraft_PYCH-12 (v2) Müller")
	want := []string{"invoice", "draft", "pych", "12", "v2", "muller"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("got %v", got)
	}
	if versionStem("Offer v2.docx") != "offer" || versionStem("Offer (1).docx") != "offer" || versionStem("final Offer.docx") != "offer" {
		t.Error(versionStem("Offer v2.docx"), versionStem("Offer (1).docx"))
	}
	if versionStem("v2.txt") != "" {
		t.Error("too short stem")
	}
}

// ---------------------------------------------------------------- rules

func TestEntityRules(t *testing.T) {
	f := newFix(t)
	cust := filepath.Join(f.docs, "Customers")
	if _, err := f.m.UpdateSettings(SettingsPatch{CustomerRoots: []string{"~/Documents/Customers"}}); err != nil {
		t.Fatal(err)
	}
	a := f.write("Documents/Customers/Bosch/PYCH-12/2026-03 Kickoff minutes.md", "notes", 0)
	b := f.write("Documents/Projects/UTF-8 notes 1987.txt", "x", 0)
	c := f.write("Documents/Invoices/20251102_Rechnung.pdf", "x", 0)
	f.index()
	got := f.aboutNames(a)
	for _, w := range []string{"customer:Bosch", "project:PYCH-12", "year:2026", "doctype:Minutes"} {
		if !has(got, w) {
			t.Errorf("%s: missing %s in %v", a, w, got)
		}
	}
	if got := f.aboutNames(b); len(got) != 0 {
		t.Errorf("UTF-8 and 1987 must not be entities: %v", got)
	}
	got = f.aboutNames(c)
	if !has(got, "year:2025") || !has(got, "doctype:Invoice") {
		t.Errorf("YYYYMMDD / Rechnung: %v", got)
	}
	if f.node(c).Doctype != "Invoice" {
		t.Error("doctype on node", f.node(c).Doctype)
	}
	// the customer folder itself carries the entity, its root does not
	if got := f.aboutNames(filepath.Join(cust, "Bosch")); !has(got, "customer:Bosch") {
		t.Errorf("folder: %v", got)
	}
	// dictionary: a confirmed entity is found in other names
	if _, err := f.m.Link(b, "Payroll Migration", "", TypeTopic); err != nil {
		t.Fatal(err)
	}
	d := f.write("Documents/Other/payroll-migration plan.txt", "x", 0)
	f.index()
	if got := f.aboutNames(d); !has(got, "topic:Payroll Migration") {
		t.Errorf("dictionary: %v", got)
	}
	// moving out of the customer root drops the rule link
	moved := filepath.Join(f.docs, "Kickoff.md")
	os.Rename(a, moved)
	f.index()
	if got := f.aboutNames(moved); has(got, "customer:Bosch") {
		t.Errorf("stale customer link after move: %v", got)
	}
	if id1, id2 := f.node(moved).ID, ""; id1 == id2 {
		t.Error("id")
	}
}

func TestScopeIgnores(t *testing.T) {
	f := newFix(t)
	f.write("Documents/a.txt", "a", 0)
	f.write("Documents/.secret/b.txt", "b", 0)
	f.write("Documents/proj/node_modules/x.js", "x", 0)
	f.write("Documents/x.tmp", "x", 0)
	f.write("Documents/App.app/Contents/Info.plist", "x", 0)
	f.write("Other/outside.txt", "x", 0)
	f.index()
	st := f.m.Status()
	f.m.mu.RLock()
	var names []string
	for _, n := range f.m.g.Nodes {
		if n.Kind == KindFile {
			names = append(names, n.Name)
		}
	}
	f.m.mu.RUnlock()
	sort.Strings(names)
	if strings.Join(names, ",") != "App.app,a.txt" || st.Files != 2 {
		t.Errorf("files %v (status %d)", names, st.Files)
	}
	if _, err := f.m.UpdateSettings(SettingsPatch{Ignores: []string{"["}}); err == nil || !IsBadRequest(err) {
		t.Error("bad glob accepted", err)
	}
	if _, err := f.m.UpdateSettings(SettingsPatch{Roots: []string{"relative"}}); err == nil {
		t.Error("relative root accepted")
	}
	// narrowing the roots purges
	if _, err := f.m.UpdateSettings(SettingsPatch{Roots: []string{f.dl}}); err != nil {
		t.Fatal(err)
	}
	if st := f.m.Status(); st.Files != 0 {
		t.Errorf("after purge %d files", st.Files)
	}
	// persisted
	f.reopen()
	if r := f.m.Roots(); len(r) != 1 || r[0] != f.dl {
		t.Errorf("roots %v", r)
	}
}

// ---------------------------------------------------------------- identity

func TestRenameAndReplaceKeepIdentity(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/A/report.txt", "hello report", 0)
	f.write("Documents/B/keep.txt", "x", 0)
	f.index()
	id := f.node(a).ID
	if _, err := f.m.Link(a, "Acme", "", TypeCustomer); err != nil {
		t.Fatal(err)
	}
	// move to another folder
	b := filepath.Join(f.docs, "B", "report.txt")
	os.Rename(a, b)
	f.m.ObserveDirs([]string{filepath.Dir(a), filepath.Dir(b)})
	n := f.node(b)
	if n.ID != id || n.Gone != 0 {
		t.Fatalf("id changed %s → %s (gone %d)", id, n.ID, n.Gone)
	}
	if !has(f.aboutNames(b), "customer:Acme") {
		t.Error("user link lost on move")
	}
	if e := f.edge(EdgeMovedLike, filepath.Join(f.docs, "A"), filepath.Join(f.docs, "B")); e == nil || e.Count != 1 {
		t.Errorf("moved_like %+v", e)
	}
	// atomic save: new inode at the same path
	tmp := filepath.Join(f.docs, "B", ".tmp-save")
	os.WriteFile(tmp, []byte("hello report v2"), 0o644)
	os.Rename(tmp, b)
	f.m.ObserveDirs([]string{filepath.Dir(b)})
	n2 := f.node(b)
	if n2.ID == id {
		t.Skip("file system reused the inode")
	}
	if !has(f.aboutNames(b), "customer:Acme") {
		t.Error("user link lost on atomic replace")
	}
	f.m.mu.RLock()
	_, oldThere := f.m.g.Nodes[id]
	f.m.mu.RUnlock()
	if oldThere {
		t.Error("old id still present")
	}
	// delete → gone, purged after TTL
	os.Remove(b)
	f.m.ObserveDirs([]string{filepath.Dir(b)})
	if f.node(b).Gone == 0 {
		t.Error("not marked gone")
	}
	f.clock.add(goneTTL + time.Second)
	f.m.mu.Lock()
	f.m.purgeGoneLocked()
	f.m.mu.Unlock()
	f.m.mu.RLock()
	gone := f.m.g.byPathNode(b) == nil
	f.m.mu.RUnlock()
	if !gone {
		t.Error("not purged")
	}
	cs := f.m.Changes(0, 0)
	ops := map[string]bool{}
	for _, c := range cs {
		ops[c.Op] = true
	}
	for _, o := range []string{"created", "moved", "deleted", "linked"} {
		if !ops[o] {
			t.Errorf("change %s missing (%v)", o, ops)
		}
	}
}

// ---------------------------------------------------------------- persistence

func TestSnapshotRestore(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/Bosch/PYCH-12 Offer v1.txt", "offer for bosch payroll", -48*time.Hour)
	b := f.write("Documents/Bosch/PYCH-12 Offer v2.txt", "offer for bosch payroll updated", 0)
	f.index()
	if _, err := f.m.Link(a, b, "see also", ""); err != nil {
		t.Fatal(err)
	}
	f.m.GenerateProposals()
	st1 := f.m.Status()
	props1 := f.m.Proposals("all", 0)
	f.m.mu.RLock()
	vec1 := f.m.vecs[f.m.g.byPath[a]]
	f.m.mu.RUnlock()
	f.reopen()
	st2 := f.m.Status()
	if st1.Files != st2.Files || st1.Entities != st2.Entities || st1.Edges != st2.Edges || st2.Files == 0 {
		t.Errorf("status before %+v after %+v", st1, st2)
	}
	if e := f.edge(EdgeLinked, a, b); e == nil || e.Label != "see also" || e.Source != SrcUser {
		t.Errorf("linked edge %+v", e)
	}
	if len(f.m.Proposals("all", 0)) != len(props1) {
		t.Error("proposals not restored")
	}
	f.m.mu.RLock()
	vec2 := f.m.vecs[f.m.g.byPath[a]]
	n := f.m.g.byPathNode(a)
	f.m.mu.RUnlock()
	if vec1.Model != vec2.Model || len(vec2.V) != LexicalDims || Cosine(vec1.V, vec2.V) < 0.9999 {
		t.Errorf("vector not restored: %s %d", vec2.Model, len(vec2.V))
	}
	if n.IdxAt == 0 {
		t.Error("index state lost")
	}
	// token index rebuilt: similarity still works after restore
	c := f.write("Documents/Bosch/PYCH-12 Offer v3.txt", "offer for bosch payroll again", time.Hour)
	f.index()
	if e := f.edge(EdgeVersionOf, a, c); e == nil {
		t.Error("version index not rebuilt after restore")
	}
	// corrupt snapshot → starts empty, no error
	f.m.Close()
	os.WriteFile(filepath.Join(f.dir, "graph.json.gz"), []byte("garbage"), 0o600)
	f.open()
	if f.m.Status().Files != 0 {
		t.Error("corrupt snapshot should start empty")
	}
}

func TestVectorsFileFormat(t *testing.T) {
	dir := t.TempDir()
	in := map[string]Vec{
		"f:1:2": {Model: LexicalModelID, V: LexicalVector("hello world")},
		"f:1:3": {Model: "ollama:emb", V: []float32{0.1, -0.2, 0.3, 0.4}},
	}
	p := filepath.Join(dir, "vectors.bin")
	if err := writeVectors(p, in); err != nil {
		t.Fatal(err)
	}
	out, err := readVectors(p)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range in {
		o := out[k]
		if o.Model != v.Model || len(o.V) != len(v.V) {
			t.Fatalf("%s: %+v", k, o)
		}
		for i := range v.V {
			if o.V[i] != v.V[i] {
				t.Fatalf("%s[%d]", k, i)
			}
		}
	}
	os.WriteFile(p, []byte("SMV1\x05\x00\x00\x00"), 0o600)
	if _, err := readVectors(p); err == nil {
		t.Error("truncated file accepted")
	}
}

func TestEventLogRotation(t *testing.T) {
	dir := t.TempDir()
	l := &eventLog{path: filepath.Join(dir, "events.log"), max: 200}
	for i := 0; i < 20; i++ {
		l.append(Change{Time: int64(i), Op: "created", Path: "/x/y"})
	}
	l.close()
	fi, err := os.Stat(l.path)
	if err != nil || fi.Size() > 200 {
		t.Errorf("log size %v %v", fi, err)
	}
	if _, err := os.Stat(l.path + ".1"); err != nil {
		t.Error("not rotated")
	}
	b, _ := os.ReadFile(l.path)
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		var c Change
		if json.Unmarshal([]byte(line), &c) != nil {
			t.Errorf("bad JSONL line %q", line)
		}
	}
}

// ---------------------------------------------------------------- decay

func TestDecayAndPrune(t *testing.T) {
	g := newGraph()
	for _, id := range []string{"a", "b", "c", "d"} {
		g.put(&Node{ID: id, Kind: KindFile})
	}
	now := t0
	ms := now.UnixMilli()
	g.setEdge(EdgeCoUsed, "a", "b", 1, SrcObserved, ms)
	g.setEdge(EdgeLinked, "a", "c", 1, SrcUser, ms)
	g.setEdge(EdgeSimilar, "a", "d", 0.09, SrcInferred, ms)
	g.setEdge(EdgeIn, "b", "c", 1, SrcObserved, ms)
	later := now.Add(90 * 24 * time.Hour)
	pruned := g.decay(later, HalfLife, now)
	if pruned != 1 || g.edge(EdgeSimilar, "a", "d") != nil {
		t.Errorf("pruned %d", pruned)
	}
	if e := g.edge(EdgeCoUsed, "b", "a"); e == nil || e.Weight < 0.49 || e.Weight > 0.51 {
		t.Errorf("half-life: %+v", e)
	}
	if e := g.edge(EdgeLinked, "a", "c"); e.Weight != 1 {
		t.Error("user edge decayed")
	}
	if e := g.edge(EdgeIn, "b", "c"); e.Weight != 1 {
		t.Error("in edge decayed")
	}
	// reinforcement: an update after the last run only decays from then on
	g.setEdge(EdgeCoUsed, "a", "b", 1, SrcObserved, later.UnixMilli())
	g.decay(later.Add(time.Hour), HalfLife, later)
	if e := g.edge(EdgeCoUsed, "a", "b"); e.Weight < 0.99 {
		t.Errorf("reinforced edge %v", e.Weight)
	}
	// decayed until pruned
	g.decay(later.Add(400*24*time.Hour), HalfLife, later.Add(time.Hour))
	if g.edge(EdgeCoUsed, "a", "b") != nil {
		t.Error("not pruned")
	}
	// user edges are never downgraded by machine sources
	g.setEdge(EdgeLinked, "a", "c", 0.2, SrcInferred, ms)
	if e := g.edge(EdgeLinked, "a", "c"); e.Source != SrcUser || e.Weight != 1 {
		t.Errorf("user edge overwritten %+v", e)
	}
}

// ---------------------------------------------------------------- edges

func TestSimilarVersionsDerived(t *testing.T) {
	f := newFix(t)
	v1 := f.write("Documents/Offers/Offer Bosch v1.docx", strings.Repeat("a", 2000), -72*time.Hour)
	v2 := f.write("Documents/Offers/Offer Bosch v2.docx", strings.Repeat("a", 2100), -24*time.Hour)
	fin := f.write("Documents/Offers/Offer Bosch final.docx", strings.Repeat("a", 2200), 0)
	pdf := f.write("Documents/Offers/Offer Bosch final.pdf", "pdf", time.Hour)
	other := f.write("Documents/Offers/Holiday photos.txt", "beach", 0)
	n1 := f.write("Documents/Notes/payroll migration notes.txt", "payroll migration steps for the customer cutover weekend data load", 0)
	n2 := f.write("Documents/Notes/payroll migration checklist.txt", "payroll migration steps for the customer cutover weekend data checks", 0)
	f.index()
	for _, v := range []string{v1, v2} {
		if e := f.edge(EdgeVersionOf, v, fin); e == nil || e.Source != SrcInferred {
			t.Errorf("%s version_of final missing", filepath.Base(v))
		}
	}
	if e := f.edge(EdgeVersionOf, v1, v2); e != nil {
		t.Error("versions should point to the newest")
	}
	if e := f.edge(EdgeDerived, pdf, fin); e == nil {
		t.Error("pdf export derived_from missing")
	}
	if e := f.edge(EdgeSimilar, v1, other); e != nil {
		t.Error("unrelated files similar")
	}
	if e := f.edge(EdgeSimilar, n1, n2); e == nil || e.Weight < SimThresholdLexical {
		t.Errorf("similar notes: %+v", e)
	}
	rel, err := f.m.RelatedTo(v1)
	if err != nil {
		t.Fatal(err)
	}
	if len(rel.Versions) != 2 {
		t.Errorf("related versions %+v", rel.Versions)
	}
	// where-froms: local origin → derived_from
	att := f.write("Downloads/attachment.txt", "x", 0)
	f.meta.attrs[att] = FileMeta{WhereFroms: []string{"file://" + n1, "https://mail.example.com/x"}, LastUsed: t0}
	f.meta.recent = []string{att}
	f.index()
	f.m.syncMetadata(t0.Add(-time.Hour))
	if e := f.edge(EdgeDerived, att, n1); e == nil {
		t.Error("where-from derived_from missing")
	}
	if originHost(f.node(att)) != "mail.example.com" {
		t.Error("origin host")
	}
}

func TestCoUse(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/a/Contract.pdf", "x", 0)
	b := f.write("Documents/b/Budget.xlsx", "x", 0)
	c := f.write("Documents/c/Other.txt", "x", 0)
	f.index()
	f.m.ObserveOp("open", []string{a})
	f.clock.add(10 * time.Minute)
	f.m.ObserveOp("open", []string{b})
	f.clock.add(2 * time.Hour)
	f.m.ObserveOp("open", []string{c})
	if e := f.edge(EdgeCoUsed, a, b); e == nil || e.Count != 1 {
		t.Fatalf("co_used a-b %+v", e)
	}
	if e := f.edge(EdgeCoUsed, b, c); e != nil {
		t.Error("outside the 30-minute window")
	}
	// a second session reinforces
	f.m.ObserveOp("open", []string{a})
	f.clock.add(time.Minute)
	f.m.ObserveOp("open", []string{b})
	e := f.edge(EdgeCoUsed, a, b)
	if e.Count != 2 || e.Weight <= 0.35 {
		t.Errorf("reinforced %+v", e)
	}
	if n := f.node(a); n.UseCount != 2 || n.LastUsed == 0 {
		t.Errorf("use count %+v", n)
	}
	// Spotlight-based sessions across apps
	d := f.write("Documents/d/Slides.key", "x", 0)
	g := f.write("Documents/d/Speech.txt", "x", 0)
	f.index()
	f.meta.attrs[d] = FileMeta{LastUsed: t0.Add(5 * time.Minute), UseCount: 4}
	f.meta.attrs[g] = FileMeta{LastUsed: t0.Add(15 * time.Minute)}
	f.meta.recent = []string{d, g}
	f.m.syncMetadata(t0.Add(-time.Hour))
	if e := f.edge(EdgeCoUsed, d, g); e == nil {
		t.Error("spotlight co-use missing")
	}
	if f.node(d).UseCount != 4 {
		t.Error("use count from spotlight")
	}
}

// ---------------------------------------------------------------- clustering

func makeProjects(f *fix) (bosch, siemens []string) {
	for i, n := range []string{"Kickoff", "Budget", "Plan", "Minutes", "Scope"} {
		bosch = append(bosch, f.write("Documents/Work/PYCH-12 "+n+".txt", "bosch payroll "+n, time.Duration(-i)*time.Hour))
		siemens = append(siemens, f.write("Documents/Other/SIE-7 "+n+".txt", "siemens time "+n, time.Duration(-i)*time.Hour))
	}
	// spread over folders so folder hubs don't do all the work
	bosch = append(bosch, f.write("Downloads/PYCH-12 Contract.pdf", "x", 0))
	siemens = append(siemens, f.write("Desktop/SIE-7 Contract.pdf", "x", 0))
	return
}

func clusterOf(f *fix, p string) string {
	n := f.node(p)
	f.m.mu.RLock()
	defer f.m.mu.RUnlock()
	for _, e := range f.m.g.edgesOf(n.ID, EdgeBelongs) {
		return e.To
	}
	return ""
}

func TestClusteringStable(t *testing.T) {
	f := newFix(t)
	bosch, siemens := makeProjects(f)
	f.index()
	created := f.m.Recluster()
	if len(created) < 2 {
		t.Fatalf("created %v", created)
	}
	cb, cs := clusterOf(f, bosch[0]), clusterOf(f, siemens[0])
	if cb == "" || cs == "" || cb == cs {
		t.Fatalf("clusters %q %q", cb, cs)
	}
	for _, p := range bosch[:5] {
		if clusterOf(f, p) != cb {
			t.Errorf("%s not in bosch cluster", filepath.Base(p))
		}
	}
	lb := f.node(filepath.Join(f.docs, "Work")).ID
	_ = lb
	f.m.mu.RLock()
	label := f.m.g.Nodes[cb].Label
	f.m.mu.RUnlock()
	if !strings.Contains(label, "PYCH-12") {
		t.Errorf("label %q", label)
	}
	// rerun: same ids, nothing new
	if again := f.m.Recluster(); len(again) != 0 {
		t.Errorf("new clusters on rerun: %v", again)
	}
	if clusterOf(f, bosch[0]) != cb || clusterOf(f, siemens[0]) != cs {
		t.Error("ids changed on rerun")
	}
	// a new member keeps the id (Jaccard ≥ 0.6)
	nb := f.write("Documents/Work/PYCH-12 Risks.txt", "bosch risks", 0)
	f.index()
	f.m.Recluster()
	if clusterOf(f, nb) != cb || clusterOf(f, bosch[0]) != cb {
		t.Error("id not stable after adding a member")
	}
	// rename + pin survive reclustering
	if _, err := f.m.Rename(cb, "Bosch Payroll"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.SetPinned(cb, true); err != nil {
		t.Fatal(err)
	}
	os.Remove(bosch[1])
	f.index()
	f.m.Recluster()
	f.m.mu.RLock()
	c := f.m.g.Nodes[cb]
	f.m.mu.RUnlock()
	if c == nil || c.Label != "Bosch Payroll" || !c.Pinned {
		t.Fatalf("pinned cluster %+v", c)
	}
	// determinism across instances: same input → same communities
	f2 := newFix(t)
	makeProjects(f2)
	f2.index()
	f2.m.Recluster()
	f3 := newFix(t)
	makeProjects(f3)
	f3.index()
	f3.m.Recluster()
	if a, b := f2.m.Clusters(false), f3.m.Clusters(false); len(a) != len(b) || a[0].Label != b[0].Label || a[0].Size != b[0].Size {
		t.Errorf("non-deterministic clustering %+v vs %+v", a, b)
	}
}

// ---------------------------------------------------------------- proposals

func TestProposalsVersionAcceptAndLearning(t *testing.T) {
	f := newFix(t)
	v1 := f.write("Documents/Offers/Offer v1.txt", "offer", -48*time.Hour)
	v2 := f.write("Documents/Offers/Offer v2.txt", "offer", 0)
	f.index()
	f.m.GenerateProposals()
	var vp *Proposal
	for _, p := range f.m.Proposals("open", 0) {
		if p.Kind == PropVersion {
			c := p
			vp = &c
		}
	}
	if vp == nil {
		t.Fatalf("no version proposal: %+v", f.m.Proposals("all", 0))
	}
	if vp.Paths[0] != v2 || vp.Paths[1] != v1 || vp.CreatedBy != "rules" || len(vp.Evidence) == 0 || vp.Title == "" {
		t.Errorf("proposal %+v", vp)
	}
	res, err := f.m.Accept(vp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.ops.trashed) != 1 || f.ops.trashed[0] != v1 || res.Proposal.Status != StatusAccepted {
		t.Errorf("trashed %v %+v", f.ops.trashed, res)
	}
	if _, err := f.m.Accept(vp.ID); err == nil || !IsBadRequest(err) {
		t.Error("double accept")
	}
	if s := f.m.stats[PropVersion]; s == nil || s.Acc != 1 {
		t.Errorf("stats %+v", s)
	}
	if _, err := f.m.Accept("p999"); !errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
}

func TestProposalsRejectSuppressAndNever(t *testing.T) {
	f := newFix(t)
	for i, d := range []string{"A", "B", "C"} {
		f.write("Documents/"+d+"/Report v1.txt", "r", time.Duration(-i-10)*time.Hour)
		f.write("Documents/"+d+"/Report v2.txt", "r", time.Duration(-i)*time.Hour)
	}
	f.index()
	f.m.GenerateProposals()
	open := f.m.Proposals("open", 0)
	var vs []Proposal
	for _, p := range open {
		if p.Kind == PropVersion {
			vs = append(vs, p)
		}
	}
	if len(vs) != 3 {
		t.Fatalf("version proposals %d", len(vs))
	}
	c0 := vs[1].Confidence
	if _, err := f.m.Reject(vs[0].ID, RejectOptions{}); err != nil {
		t.Fatal(err)
	}
	// regenerating does not bring the rejected one back
	f.m.GenerateProposals()
	for _, p := range f.m.Proposals("open", 0) {
		if p.Sig == vs[0].Sig {
			t.Error("rejected proposal re-proposed")
		}
	}
	// learning: confidence of this kind drops for new candidates
	f.m.mu.Lock()
	adj := f.m.adjustLocked(PropVersion, nil, 0.6)
	th := f.m.thresholdLocked(PropVersion)
	f.m.mu.Unlock()
	if adj >= 0.6 || th <= 0.5 {
		t.Errorf("adjusted %v threshold %v (open conf was %v)", adj, th, c0)
	}
	// never for this folder
	if _, err := f.m.Reject(vs[1].ID, RejectOptions{Never: "folder"}); err != nil {
		t.Fatal(err)
	}
	folder := filepath.Dir(vs[1].Paths[0])
	if !f.m.never[PropVersion+"|"+folder] {
		t.Error("never not stored")
	}
	f.write(strings.TrimPrefix(folder, f.home+"/")+"/Report v3.txt", "r", time.Hour)
	f.index()
	f.m.GenerateProposals()
	for _, p := range f.m.Proposals("open", 0) {
		if p.Kind == PropVersion && filepath.Dir(p.Paths[0]) == folder {
			t.Error("proposal in a never folder")
		}
	}
	if _, err := f.m.Reject(vs[1].ID, RejectOptions{}); err == nil {
		t.Error("double reject")
	}
	// persisted decisions
	f.reopen()
	if _, ok := f.m.rejected[vs[0].Sig]; !ok || !f.m.never[PropVersion+"|"+folder] {
		t.Error("decisions not persisted")
	}
}

func TestProposalsPlaceNameLinkEntityCluster(t *testing.T) {
	f := newFix(t)
	bosch, _ := makeProjects(f)
	// naming pattern: 4 of 5 siblings start with a date
	for i, n := range []string{"Alpha", "Beta", "Gamma", "Delta"} {
		f.write("Documents/Journal/2026-0"+string(rune('1'+i))+"-01 "+n+".txt", "j", 0)
	}
	odd := f.write("Documents/Journal/Epsilon.txt", "j", -24*time.Hour)
	// a repeated word across folders → entity
	for i := 0; i < 6; i++ {
		f.write("Documents/X"+string(rune('a'+i%2))+"/Zephyr item "+string(rune('a'+i))+".txt", "z", 0)
	}
	f.index()
	// the word is also backed by something other than the names: the files share an entity
	for i := 0; i < 6; i++ {
		f.m.Link(filepath.Join(f.home, "Documents/X"+string(rune('a'+i%2))+"/Zephyr item "+string(rune('a'+i))+".txt"), "Initiative Alpha", "", TypeProject)
	}
	f.m.Recluster()
	f.m.GenerateProposals()
	kinds := map[string]Proposal{}
	for _, p := range f.m.Proposals("all", 0) {
		if p.Kind == PropEntity && p.Entity.Name != "Zephyr" {
			continue
		}
		// two place proposals are valid here (each contract belongs with its
		// project); this test follows the Bosch one
		if p.Kind == PropPlace && (len(p.Paths) == 0 || p.Paths[0] != bosch[5]) {
			continue
		}
		if _, ok := kinds[p.Kind]; !ok || p.Status == StatusOpen {
			kinds[p.Kind] = p
		}
	}
	// place: the Downloads contract belongs to Documents/Work
	pl, ok := kinds[PropPlace]
	if !ok {
		t.Fatalf("no place proposal; got %v", keysOf(kinds))
	}
	if pl.Dest != filepath.Join(f.docs, "Work") || pl.Paths[0] != bosch[5] {
		t.Errorf("place %+v", pl)
	}
	nm, ok := kinds[PropName]
	if !ok || nm.Paths[0] != odd || nm.NewName != "2026-11-19 Epsilon.txt" {
		t.Errorf("name %+v", nm)
	}
	en, ok := kinds[PropEntity]
	if !ok || en.Entity == nil || en.Entity.Name != "Zephyr" || en.Entity.Type != TypeTopic {
		t.Errorf("entity %+v", en)
	}
	if _, ok := kinds[PropCluster]; !ok {
		t.Error("no cluster proposal")
	}
	if len(f.m.Proposals("open", 0)) > InboxTarget {
		t.Errorf("inbox too big: %d", len(f.m.Proposals("open", 0)))
	}
	// accept place → moved through FileOps, graph follows
	if pl.Status == StatusOpen {
		res, err := f.m.Accept(pl.ID)
		if err != nil {
			t.Fatal(err)
		}
		np := filepath.Join(f.docs, "Work", "PYCH-12 Contract.pdf")
		if len(res.Paths) != 1 || res.Paths[0] != np {
			t.Errorf("paths %v", res.Paths)
		}
		if f.node(np).Gone != 0 {
			t.Error("graph did not follow the move")
		}
	}
	// accept entity → confirmed topic linked to the files
	if en.Status == StatusOpen {
		if _, err := f.m.Accept(en.ID); err != nil {
			t.Fatal(err)
		}
		e := f.m.Entities("zephyr", TypeTopic, 0)
		if len(e) != 1 || !e[0].Confirmed || e[0].Count != 6 {
			t.Errorf("entity after accept %+v", e)
		}
	}
	// accept name → renamed
	if nm.Status == StatusOpen {
		if _, err := f.m.Accept(nm.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(f.docs, "Journal", "2026-11-19 Epsilon.txt")); err != nil {
			t.Error("not renamed")
		}
	}
}

func keysOf(m map[string]Proposal) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func TestLinkProposalAndMerge(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/n/budget planning q3 forecast.txt", "budget planning forecast numbers for the quarter review", 0)
	b := f.write("Documents/m/budget planning q3 forecast v2.txt", "budget planning forecast numbers for the quarter review", time.Hour)
	c := f.write("Documents/o/budget planning q3 forecast copy.txt", "budget planning forecast numbers for the quarter review", 2*time.Hour)
	f.index()
	f.m.Link(b, "Acme Corp", "", TypeCustomer)
	f.m.Link(c, "Acme Corp", "", TypeCustomer)
	f.m.GenerateProposals()
	var lp *Proposal
	for _, p := range f.m.Proposals("open", 0) {
		if p.Kind == PropLink {
			x := p
			lp = &x
		}
	}
	if lp == nil || lp.Paths[0] != a {
		t.Fatalf("link proposal %+v (all %+v)", lp, f.m.Proposals("all", 0))
	}
	if _, err := f.m.Accept(lp.ID); err != nil {
		t.Fatal(err)
	}
	if !has(f.aboutNames(a), "customer:Acme Corp") {
		t.Error("link not applied")
	}
	// why mentions the acceptance
	ex, _ := f.m.Explain(a)
	if !strings.Contains(ex.Why, "you accepted a suggestion on 20 Nov") {
		t.Errorf("why %q", ex.Why)
	}
	// merge: the same name with and without a legal-form suffix
	f.m.Link(a, "Acme", "", TypeCustomer)
	f.m.GenerateProposals()
	var mp *Proposal
	for _, p := range f.m.Proposals("open", 0) {
		if p.Kind == PropMerge {
			x := p
			mp = &x
		}
	}
	if mp == nil {
		t.Fatal("no merge proposal")
	}
	if _, err := f.m.Accept(mp.ID); err != nil {
		t.Fatal(err)
	}
	es := f.m.Entities("acme", TypeCustomer, 0)
	if len(es) != 1 || es[0].Name != "Acme Corp" || !has(es[0].Aliases, "Acme") {
		t.Errorf("after merge %+v", es)
	}
	if e := f.m.Entities("acme", "", 0); len(e) != 1 {
		t.Error("alias search")
	}
}

func TestAddProposalsValidation(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/a.txt", "a", 0)
	os.MkdirAll(filepath.Join(f.docs, "Dest"), 0o755)
	f.index()
	ps := []Proposal{
		{Kind: "bogus", Targets: []string{a}},
		{Kind: PropPlace, Targets: []string{a}, Dest: "/etc"},
		{Kind: PropPlace, Targets: []string{"/nope.txt"}, Dest: filepath.Join(f.docs, "Dest")},
		{Kind: PropName, Targets: []string{a}, NewName: "x/y"},
		{Kind: PropPlace, Targets: []string{a}, Dest: "~/Documents/Dest", Evidence: []string{"model says so"}},
		{Kind: PropLink, Targets: []string{a}, Entity: &EntityRef{Name: "Gamma", Type: TypeProject}},
	}
	out, err := f.m.AddProposals(ps, "gardener")
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 || out[0].CreatedBy != "gardener" || out[0].Dest != filepath.Join(f.docs, "Dest") || out[0].Title == "" {
		t.Fatalf("added %+v", out)
	}
	// duplicates are not added twice
	again, _ := f.m.AddProposals(ps[4:5], "gardener")
	if len(again) != 0 {
		t.Error("duplicate added")
	}
	if _, err := f.m.AddProposals(ps[:2], "x"); err == nil || !IsBadRequest(err) {
		t.Error("all-invalid batch should fail")
	}
	// cap per call
	many := make([]Proposal, 30)
	for i := range many {
		many[i] = Proposal{Kind: PropEntity, Entity: &EntityRef{Name: "Topic" + string(rune('A'+i)), Type: TypeTopic}}
	}
	got, _ := f.m.AddProposals(many, "agent:claude")
	if len(got) != MaxAddPerCall {
		t.Errorf("cap: %d", len(got))
	}
	// agent link proposal accepted by the user
	if _, err := f.m.Accept(out[1].ID); err != nil {
		t.Fatal(err)
	}
	if !has(f.aboutNames(a), "project:Gamma") {
		t.Error("agent link not applied")
	}
}

// ---------------------------------------------------------------- why

func TestWhyTexts(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/PYCH-12/PYCH-12 Contract.pdf", "x", 0)
	b := f.write("Documents/PYCH-12/PYCH-12 Budget.xlsx", "x", 0)
	c := f.write("Documents/PYCH-12/PYCH-12 Notes.txt", "x", 0)
	f.index()
	for i := 0; i < 3; i++ {
		f.m.ObserveOp("open", []string{a})
		f.clock.add(time.Minute)
		f.m.ObserveOp("open", []string{b})
		f.clock.add(time.Hour)
	}
	f.m.Recluster()
	ex, err := f.m.Explain(b)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"project code PYCH-12 in the name", "opened together with “PYCH-12 Contract.pdf” 3×"} {
		if !strings.Contains(ex.Why, want) {
			t.Errorf("why %q lacks %q", ex.Why, want)
		}
	}
	if len(ex.Contexts) == 0 {
		t.Fatal("no contexts")
	}
	w, err := f.m.WhyIn(c, "PYCH-12")
	if err != nil || !strings.Contains(w, "project code PYCH-12") {
		t.Errorf("WhyIn %q %v", w, err)
	}
	if _, err := f.m.WhyIn(c, filepath.Join(f.docs, "nope")); !errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	nv, err := f.m.NodeInfo(b)
	if err != nil || len(nv.Edges) == 0 {
		t.Fatal(err)
	}
	for _, e := range nv.Edges {
		if e.Why == "" {
			t.Errorf("edge %s without why", e.Kind)
		}
	}
	// cluster membership reason
	for _, cx := range ex.Contexts {
		if cx.Kind == KindCluster && !strings.Contains(cx.Why, "member of") {
			t.Errorf("cluster why %q", cx.Why)
		}
	}
}

// ---------------------------------------------------------------- views

func TestTreeEntityPageAndEdits(t *testing.T) {
	f := newFix(t)
	if _, err := f.m.UpdateSettings(SettingsPatch{CustomerRoots: []string{f.docs + "/Customers"}}); err != nil {
		t.Fatal(err)
	}
	f.write("Documents/Customers/Bosch/PYCH-12/2026 Offer.txt", "o", -40*24*time.Hour)
	f.write("Documents/Customers/Bosch/PYCH-12/2026 Invoice 1.txt", "i", 0)
	f.write("Documents/Customers/Bosch/PYCH-13/2025 Contract.txt", "c", -400*24*time.Hour)
	f.write("Documents/Customers/Bosch/PYCH-13/2025 Notes.txt", "n", -400*24*time.Hour)
	f.index()
	f.m.Recluster()
	top, err := f.m.Tree("", false)
	if err != nil {
		t.Fatal(err)
	}
	groups := map[string]TreeNode{}
	for _, g := range top {
		groups[g.ID] = g
	}
	cg, ok := groups["group:customer"]
	if !ok || len(cg.Children) != 1 || cg.Children[0].Label != "Bosch" || cg.Children[0].Count != 4 {
		t.Fatalf("customers %+v", cg)
	}
	if yg := groups["group:year"]; len(yg.Children) != 2 || yg.Children[0].Label != "2026" {
		t.Errorf("years %+v", yg.Children)
	}
	kids, err := f.m.Tree(cg.Children[0].ID, false)
	if err != nil {
		t.Fatal(err)
	}
	var sub, files []string
	for _, k := range kids {
		if k.Kind == KindFile {
			files = append(files, k.Label)
		} else {
			sub = append(sub, k.Label)
		}
	}
	if !has(sub, "PYCH-12") || !has(sub, "PYCH-13") || len(files) != 4 || files[0] != "2026 Invoice 1.txt" {
		t.Errorf("children sub=%v files=%v", sub, files)
	}
	if _, err := f.m.Tree("e:nope", false); !errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	pg, err := f.m.Entity("bosch", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(pg.List.Groups) != 3 || pg.List.Groups[0].Key != "2026-11" || len(pg.List.Paths) != 4 {
		t.Errorf("timeline %+v", pg.List.Groups)
	}
	if pg2, _ := f.m.Entity("Bosch", "Invoice"); len(pg2.List.Paths) != 1 {
		t.Errorf("doctype filter %+v", pg2.List.Paths)
	}
	// pin freezes children, hide removes from the tree, rename keeps alias
	if _, err := f.m.SetPinned(cg.Children[0].ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.Rename("PYCH-13", "Payroll 13"); err != nil {
		t.Fatal(err)
	}
	if e := f.m.Entities("pych-13", "", 0); len(e) != 1 || e[0].Name != "Payroll 13" {
		t.Errorf("rename alias %+v", e)
	}
	if _, err := f.m.Rename("PYCH-12", "Payroll 13"); err == nil {
		t.Error("duplicate entity name accepted")
	}
	if _, err := f.m.SetHidden("e:year:2025", true); err != nil {
		t.Fatal(err)
	}
	top, _ = f.m.Tree("", false)
	for _, g := range top {
		if g.ID == "group:year" && len(g.Children) != 1 {
			t.Errorf("hidden year still listed %+v", g.Children)
		}
	}
	top, _ = f.m.Tree("", true)
	for _, g := range top {
		if g.ID == "group:year" && len(g.Children) != 2 {
			t.Error("hidden=1 should list it")
		}
	}
	// unlink blocks the rule link from coming back
	p := filepath.Join(f.docs, "Customers/Bosch/PYCH-12/2026 Offer.txt")
	if n, err := f.m.Unlink(p, "e:year:2026", ""); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	f.m.Reindex("")
	f.index()
	if has(f.aboutNames(p), "year:2026") {
		t.Error("unlinked rule edge came back")
	}
	if _, err := f.m.Link(p, "e:nope", "", ""); err == nil {
		t.Error("link to unknown")
	}
}

func TestQueryAndAsk(t *testing.T) {
	f := newFix(t)
	if _, err := f.m.UpdateSettings(SettingsPatch{CustomerRoots: []string{f.docs + "/Customers"}}); err != nil {
		t.Fatal(err)
	}
	inv := f.write("Documents/Customers/Bosch/2026-03 Invoice 17.txt", "invoice for payroll work", -200*24*time.Hour)
	f.write("Documents/Customers/Bosch/2025 Invoice 3.txt", "invoice", -400*24*time.Hour)
	f.write("Documents/Customers/Siemens/2026 Invoice 9.txt", "invoice", 0)
	notes := f.write("Documents/Notes/cutover weekend checklist.txt", "payroll cutover weekend", 0)
	f.index()
	rs, err := f.m.Query(StructuredQuery{Entities: []string{"Bosch"}, Doctypes: []string{"Invoice"}, From: "2026", To: "2026"})
	if err != nil {
		t.Fatal(err)
	}
	if len(rs) != 1 || rs[0].Path != inv || !has(rs[0].Entities, "Bosch") {
		t.Fatalf("query %+v", rs)
	}
	if rs, _ := f.m.Query(StructuredQuery{Entities: []string{"Nobody"}}); len(rs) != 0 {
		t.Error("unknown entity should match nothing")
	}
	if _, err := f.m.Query(StructuredQuery{From: "nov"}); err == nil {
		t.Error("bad date accepted")
	}
	if rs, _ := f.m.Query(StructuredQuery{Text: "cutover checklist"}); len(rs) == 0 || rs[0].Path != notes {
		t.Errorf("text query %+v", rs)
	}
	if rs, _ := f.m.Query(StructuredQuery{Folders: []string{"~/Documents/Notes"}}); len(rs) != 1 {
		t.Errorf("folder filter %+v", rs)
	}
	ar, err := f.m.Ask(context.Background(), "Bosch invoices 2026", 0)
	if err != nil {
		t.Fatal(err)
	}
	if ar.Converter != "keyword" || len(ar.Results) != 1 || ar.Results[0].Path != inv {
		t.Errorf("ask %+v", ar)
	}
	if len(ar.Query.Entities) != 1 || ar.Query.Doctypes[0] != "Invoice" || ar.Query.From != "2026" {
		t.Errorf("keyword query %+v", ar.Query)
	}
	// model converter wins when it finds something; falls back otherwise
	f.m.SetAskConverter(func(ctx context.Context, q string) (StructuredQuery, error) {
		return StructuredQuery{Text: "cutover"}, nil
	})
	ar, _ = f.m.Ask(context.Background(), "the weekend thing", 0)
	if ar.Converter != "model" || ar.Results[0].Path != notes {
		t.Errorf("model ask %+v", ar)
	}
	f.m.SetAskConverter(func(ctx context.Context, q string) (StructuredQuery, error) {
		return StructuredQuery{}, errors.New("down")
	})
	ar, _ = f.m.Ask(context.Background(), "Siemens", 0)
	if ar.Converter != "keyword" || len(ar.Results) != 1 {
		t.Errorf("fallback %+v", ar)
	}
	if _, err := f.m.Ask(context.Background(), "  ", 0); err == nil {
		t.Error("empty question")
	}
	kq := f.m.KeywordQuery("show me contracts from last year")
	if kq.From != "2025" || kq.To != "2025" || kq.Doctypes[0] != "Contract" {
		t.Errorf("relative date %+v", kq)
	}
}

// ---------------------------------------------------------------- packs

func TestContextPacks(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/P/PYCH-12 Offer v1.txt", "offer one", -30*24*time.Hour)
	b := f.write("Documents/P/PYCH-12 Offer v2.txt", "offer two", 0)
	big := f.write("Documents/P/PYCH-12 Data.csv", strings.Repeat("x", 3000), 0)
	f.index()
	old := PackCopyLimit
	PackCopyLimit = 2500
	defer func() { PackCopyLimit = old }()

	// dry run: nothing written
	res, err := f.m.MakePack(PackRequest{Entity: "PYCH-12", DryRun: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.Path != "" || res.Files != 3 || !strings.Contains(res.Markdown, "# Context: PYCH-12") {
		t.Fatalf("dry run %+v", res)
	}
	if _, err := os.Stat(f.m.GetSettings().PackDir); err == nil {
		t.Error("dry run created the pack folder")
	}
	// none
	res, err = f.m.MakePack(PackRequest{Entity: "PYCH-12", Purpose: "Prepare the steering call"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(res.Path, filepath.Join(f.docs, "Strom Context Packs", "PYCH-12 2026-11-20")) {
		t.Errorf("path %s", res.Path)
	}
	md, _ := os.ReadFile(filepath.Join(res.Path, "CONTEXT.md"))
	for _, want := range []string{"## Purpose", "Prepare the steering call", "### 1. PYCH-12", "- Path: `" + b + "`",
		"Entities: PYCH-12 (project)", "## Relations", "is an older version of", "## Timeline", "November 2026", "October 2026"} {
		if !strings.Contains(string(md), want) {
			t.Errorf("CONTEXT.md lacks %q:\n%s", want, md)
		}
	}
	var pj PackJSON
	jb, _ := os.ReadFile(filepath.Join(res.Path, "context.json"))
	if err := json.Unmarshal(jb, &pj); err != nil {
		t.Fatal(err)
	}
	if pj.Format != "strom-context-pack/1" || len(pj.Files) != 3 || pj.Source["kind"] != "entity" || len(pj.Relations) == 0 || len(pj.Timeline) != 2 {
		t.Errorf("context.json %+v", pj)
	}
	if fi, _ := os.Stat(filepath.Join(res.Path, "CONTEXT.md")); fi.Mode().Perm()&0o222 != 0 {
		t.Error("CONTEXT.md should be read-only")
	}
	if _, err := os.Stat(filepath.Join(res.Path, "files")); err == nil {
		t.Error("mode none created files/")
	}
	// same name again → numbered folder
	res2, err := f.m.MakePack(PackRequest{Entity: "PYCH-12"})
	if err != nil || !strings.HasSuffix(res2.Path, "(2)") {
		t.Errorf("second pack %s %v", res2.Path, err)
	}
	// symlinks
	res, err = f.m.MakePack(PackRequest{Paths: []string{a, b}, Mode: "symlinks", Name: "Sel/ection:"})
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(res.Path) != "Sel ection 2026-11-20" {
		t.Errorf("sanitized name %s", res.Path)
	}
	if tgt, err := os.Readlink(filepath.Join(res.Path, "files", filepath.Base(a))); err != nil || tgt != a {
		t.Errorf("symlink %s %v", tgt, err)
	}
	// copies with the size limit
	res, err = f.m.MakePack(PackRequest{Paths: []string{a, big}, Mode: "copies"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Copied != 1 || len(res.Warnings) != 1 || !strings.Contains(res.Warnings[0], "50 MB") {
		t.Errorf("copies %+v", res)
	}
	if b, _ := os.ReadFile(filepath.Join(res.Path, "files", filepath.Base(a))); string(b) != "offer one" {
		t.Error("copy content")
	}
	// errors
	if _, err := f.m.MakePack(PackRequest{}); !IsBadRequest(err) {
		t.Error("no source")
	}
	if _, err := f.m.MakePack(PackRequest{Paths: []string{a}, Entity: "x"}); !IsBadRequest(err) {
		t.Error("two sources")
	}
	if _, err := f.m.MakePack(PackRequest{Paths: []string{a}, Mode: "zip"}); !IsBadRequest(err) {
		t.Error("bad mode")
	}
	// listing + resource
	packs := f.m.Packs()
	if len(packs) != 4 {
		t.Errorf("packs %+v", packs)
	}
	if md, err := f.m.PackMarkdown(packs[0].Name); err != nil || !strings.HasPrefix(md, "# Context:") {
		t.Error(err)
	}
	if _, err := f.m.PackMarkdown("../x"); !errors.Is(err, ErrNotFound) {
		t.Error("traversal")
	}
	// ask-based pack
	if res, err := f.m.MakePack(PackRequest{Q: "PYCH-12 offer", DryRun: true}); err != nil || res.Files == 0 {
		t.Errorf("ask pack %+v %v", res, err)
	}
}

// ---------------------------------------------------------------- models / privacy

type fakeModels struct {
	mu      sync.Mutex
	ai      bool
	embeds  int
	extract int
}

func (x *fakeModels) Embed(_ context.Context, path string, texts []string) ([][]float32, string, error) {
	x.mu.Lock()
	x.embeds++
	x.mu.Unlock()
	out := make([][]float32, len(texts))
	for i, t := range texts {
		v := LexicalVector(t)
		out[i] = v[:64] // a different "model" with other dims
	}
	return out, "fake:emb", nil
}

func (x *fakeModels) ExtractJSON(_ context.Context, path, task, sys, user string, schema map[string]any, out any) error {
	x.mu.Lock()
	x.extract++
	x.mu.Unlock()
	switch task {
	case "extract":
		return json.Unmarshal([]byte(`{"summary":"Offer to Contoso for the payroll project.","doctype":"Offer","lang":"en",
			"entities":[{"name":"Contoso","type":"customer"},{"name":"Bad","type":"year"},{"name":"","type":"topic"}]}`), out)
	case "label":
		return json.Unmarshal([]byte(`{"label":"Contoso Payroll"}`), out)
	}
	return ErrNoModel
}

func (x *fakeModels) Allowed(string) (bool, bool) { return x.ai, false }

func TestModelsExtractionAndPrivacy(t *testing.T) {
	f := newFix(t)
	fm := &fakeModels{ai: true}
	f.m.SetModels(fm)
	a := f.write("Documents/x/offer.txt", "We offer Contoso payroll services", 0)
	img := f.write("Documents/x/photo.jpg", "binary", 0)
	f.index()
	n := f.node(a)
	if n.Summary != "Offer to Contoso for the payroll project." || n.Doctype != "Offer" || n.Lang != "en" {
		t.Errorf("extraction %+v", n)
	}
	got := f.aboutNames(a)
	if !has(got, "customer:Contoso") || has(got, "year:Bad") {
		t.Errorf("entities %v", got)
	}
	f.m.mu.RLock()
	v := f.m.vecs[n.ID]
	_, imgVec := f.m.vecs[f.m.g.byPath[img]]
	f.m.mu.RUnlock()
	if v.Model != "fake:emb" || len(v.V) != 64 || !imgVec {
		t.Errorf("vector %s %d img %v", v.Model, len(v.V), imgVec)
	}
	if fm.extract != 1 {
		t.Errorf("extract calls %d (only files with text)", fm.extract)
	}
	// privacy off: no text, no embedding, no extraction — rules still work
	off := &fakeModels{ai: false}
	f.m.SetModels(off)
	f.meta.texts = 0
	b := f.write("Documents/x/PYCH-9 secret.txt", "secret", 0)
	f.index()
	if off.embeds != 0 || off.extract != 0 || f.meta.texts != 0 {
		t.Errorf("privacy off leaked: embeds %d extract %d texts %d", off.embeds, off.extract, f.meta.texts)
	}
	if f.known(b) || len(f.m.Entities("pych-9", "", 0)) != 0 {
		t.Error("off: the file or a name from it is known to Strom Mind")
	}
	// model errors fall back to lexical vectors
	f.m.SetModels(errModels{})
	c := f.write("Documents/x/fallback.txt", "x", 0)
	f.index()
	f.m.mu.RLock()
	cv := f.m.vecs[f.m.g.byPath[c]]
	f.m.mu.RUnlock()
	if cv.Model != LexicalModelID {
		t.Errorf("fallback model %q", cv.Model)
	}
	f.m.SetModels(nil)
	if _, ok := f.m.getModels().(Lexical); !ok {
		t.Error("nil → Lexical")
	}
	// cluster label from the model
	f.m.SetModels(fm)
	for _, nm := range []string{"a", "b", "c"} {
		f.write("Documents/Contoso/"+nm+".txt", "contoso "+nm, 0)
	}
	f.index()
	f.m.Recluster()
	found := false
	for _, c := range f.m.Clusters(false) {
		if c.Label == "Contoso Payroll" {
			found = true
		}
	}
	if !found {
		t.Errorf("model label not used: %+v", f.m.Clusters(false))
	}
}

type errModels struct{}

func (errModels) Embed(context.Context, string, []string) ([][]float32, string, error) {
	return nil, "", errors.New("ollama down")
}
func (errModels) ExtractJSON(context.Context, string, string, string, string, map[string]any, any) error {
	return ErrNoModel
}
func (errModels) Allowed(string) (bool, bool) { return true, false }

// ---------------------------------------------------------------- background

func TestWorkerObeysLoadPolicy(t *testing.T) {
	home := filepath.Clean(t.TempDir()) // Mind cleans it; $TMPDIR may hold "//"
	docs := filepath.Join(home, "Documents")
	os.MkdirAll(docs, 0o755)
	os.WriteFile(filepath.Join(docs, "a.txt"), []byte("a"), 0o644)
	oldRetry, oldTick := policyRetry, maintenanceTick
	policyRetry, maintenanceTick = 10*time.Millisecond, 20*time.Millisecond
	defer func() { policyRetry, maintenanceTick = oldRetry, oldTick }()
	var mu sync.Mutex
	allow := false
	var watched []string
	m, err := New(Options{Dir: filepath.Join(t.TempDir(), "mind"), Home: home, Metadata: &fakeMeta{},
		Watch: func(dirs []string, fn func(string)) { mu.Lock(); watched = dirs; mu.Unlock() }})
	if err != nil {
		t.Fatal(err)
	}
	m.SetLoadPolicy(LoadPolicyFunc(func(p int) bool {
		mu.Lock()
		defer mu.Unlock()
		return allow || p == PriorityMaintenance
	}))
	m.Start()
	defer m.Close()
	deadline := time.Now().Add(3 * time.Second)
	for m.Status().Files == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	if st := m.Status(); st.Files != 1 || st.Indexed != 0 || !st.Paused {
		t.Fatalf("while blocked: %+v", st)
	}
	mu.Lock()
	allow = true
	w := append([]string(nil), watched...)
	mu.Unlock()
	if !has(w, docs) {
		t.Errorf("watch set %v", w)
	}
	for m.Status().Indexed == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if st := m.Status(); st.Indexed != 1 || !st.Running {
		t.Errorf("after allow: %+v", st)
	}
	// watcher-style notification while running → rescanned by the loop
	os.WriteFile(filepath.Join(docs, "b.txt"), []byte("b"), 0o644)
	m.ObserveDirs([]string{docs})
	for m.Status().Files < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if m.Status().Files != 2 {
		t.Error("ObserveDirs not processed by the loop")
	}
}

// ---------------------------------------------------------------- metadata

func TestParseMdls(t *testing.T) {
	out := `kMDItemLastUsedDate = 2026-11-02 09:15:00 +0000
kMDItemUseCount     = 7
kMDItemWhereFroms   = (
    "https://example.com/report.pdf",
    "https://example.com/"
)
kMDItemLastUsedDate = (null)
kMDItemUseCount     = (null)
kMDItemWhereFroms   = (null)
`
	ms := parseMdls(out)
	if len(ms) != 2 {
		t.Fatalf("%d blocks", len(ms))
	}
	if ms[0].UseCount != 7 || ms[0].LastUsed.Day() != 2 || len(ms[0].WhereFroms) != 2 || ms[0].WhereFroms[0] != "https://example.com/report.pdf" {
		t.Errorf("block 0 %+v", ms[0])
	}
	if !ms[1].LastUsed.IsZero() || ms[1].UseCount != 0 {
		t.Errorf("block 1 %+v", ms[1])
	}
	var calls [][]string
	md := mdlsMeta{run: func(_ context.Context, name string, args ...string) ([]byte, error) {
		calls = append(calls, append([]string{name}, args...))
		if name == "mdls" && len(args) > 0 && args[0] == "-raw" {
			return []byte("PDF text content here"), nil
		}
		if name == "mdfind" {
			return []byte("/a/x.pdf\nnot-abs\n/a/y.txt\n"), nil
		}
		return []byte(out), nil
	}}
	attrs := md.Attrs(context.Background(), []string{"/a/x.pdf", "/a/y.txt"})
	if attrs["/a/x.pdf"].UseCount != 7 || len(attrs) != 2 {
		t.Errorf("attrs %+v", attrs)
	}
	if r := md.RecentlyUsed(context.Background(), []string{"/a"}, time.Now().Add(-time.Hour)); len(r) != 2 {
		t.Errorf("recent %v", r)
	}
	td := t.TempDir() // the read gate stats the file: it has to exist
	os.WriteFile(filepath.Join(td, "x.pdf"), []byte("%PDF"), 0o644)
	os.WriteFile(filepath.Join(td, "x.docx"), []byte("PK"), 0o644)
	if s, _ := md.Text(context.Background(), filepath.Join(td, "x.pdf"), 100); s != "PDF text content here" {
		t.Errorf("pdf text %q", s)
	}
	if s, _ := md.Text(context.Background(), filepath.Join(td, "x.docx"), 100); !strings.HasPrefix(s, "kMDItemLastUsedDate = 2026-11-02") {
		t.Errorf("textutil %q", s)
	}
}

func TestReadPlainText(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "a.html")
	os.WriteFile(p, []byte("<html><script>x()</script><b>Hello</b>   world</html>"), 0o644)
	if s, _ := readPlain(p, 100); s != "Hello world" {
		t.Errorf("html %q", s)
	}
	bin := filepath.Join(dir, "b.txt")
	os.WriteFile(bin, []byte("ab\x00cd"), 0o644)
	if s, _ := readPlain(bin, 100); s != "" {
		t.Error("binary returned text")
	}
	long := filepath.Join(dir, "c.txt")
	os.WriteFile(long, []byte(strings.Repeat("č", 30000)), 0o644)
	s, _ := readPlain(long, MaxText)
	if len(s) > MaxText || !strings.HasPrefix(s, "č") {
		t.Errorf("limit %d", len(s))
	}
	if s, _ := (plainMeta{}).Text(context.Background(), filepath.Join(dir, "x.pdf"), 10); s != "" {
		t.Error("pdf on linux")
	}
}

// ---------------------------------------------------------------- digest

func TestDigest(t *testing.T) {
	f := newFix(t)
	makeProjects(f)
	f.write("Documents/loose.txt", "x", 0)
	f.index()
	f.m.Recluster()
	f.m.GenerateProposals()
	d := f.m.Digest(10)
	if d.Counts[KindFile] != 13 || len(d.Clusters) == 0 || len(d.Clusters[0].Samples) == 0 || len(d.Entities) == 0 {
		t.Errorf("digest %+v", d)
	}
	if !has(d.Orphans, filepath.Join(f.docs, "loose.txt")) {
		t.Errorf("orphans %v", d.Orphans)
	}
	if len(d.Kinds) != 7 || len(d.Open) == 0 {
		t.Errorf("kinds/open %d %d", len(d.Kinds), len(d.Open))
	}
	b, err := json.Marshal(d)
	if err != nil || len(b) > 64<<10 {
		t.Errorf("digest size %d %v", len(b), err)
	}
}

func TestInitHook(t *testing.T) {
	called := 0
	RegisterInitHook(func(m *Mind) {
		called++
		m.SetStatusExtra(func() map[string]any { return map[string]any{"tier": "16 GB"} })
	})
	defer func() {
		initHooksMu.Lock()
		initHooks = initHooks[:len(initHooks)-1]
		initHooksMu.Unlock()
	}()
	m, err := New(Options{Dir: filepath.Join(t.TempDir(), "mind"), NoWatch: true, Metadata: &fakeMeta{}})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if called != 1 || m.Status().AI["tier"] != "16 GB" {
		t.Errorf("hook %d %+v", called, m.Status().AI)
	}
}
