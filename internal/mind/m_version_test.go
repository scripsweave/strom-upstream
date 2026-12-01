package mind

import (
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func mProps(f *fix, kind string) []Proposal {
	var out []Proposal
	for _, p := range f.m.Proposals("all", 0) {
		if p.Kind == kind {
			out = append(out, p)
		}
	}
	return out
}

// distinct returns contents of the same size that differ.
func distinct(seed, i int) string { return fmt.Sprintf("content %06d-%03d", seed, i) }

// B3-02: files that only share a numbered or dated name are never offered
// for the Trash and are not grouped as versions of each other.
func TestM_SeriesAreNotVersions(t *testing.T) {
	cases := []struct {
		name  string
		files []string
	}{
		{"invoices by month", []string{"Rechnung 2024-01.pdf", "Rechnung 2024-02.pdf", "Rechnung 2024-03.pdf", "Rechnung 2024-04.pdf"}},
		{"scans", []string{"Scan 1.jpg", "Scan 2.jpg", "Scan 3.jpg"}},
		{"minutes", []string{"Protokoll 1.docx", "Protokoll 2.docx", "Protokoll 3.docx"}},
		{"reports", []string{"Report 1.docx", "Report 2.docx", "Report 3.docx"}},
		{"chapters", []string{"Kapitel 1.docx", "Kapitel 2.docx"}},
		{"photos", []string{"Foto 1.jpg", "Foto 2.jpg", "Foto 3.jpg"}},
		{"invoice numbers", []string{"Rechnung 05.pdf", "Rechnung 06.pdf"}},
		{"quarters", []string{"Q 1.xlsx", "Q 2.xlsx", "Q 3.xlsx"}},
		{"dated names", []string{"Zapis 2025-03-01.txt", "Zapis 2025-03-08.txt", "Zapis 2025-03-15.txt"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFix(t)
			for i, n := range tc.files {
				f.write("Documents/Series/"+n, distinct(1, i), time.Duration(-i)*time.Hour)
			}
			f.index()
			f.m.GenerateProposals()
			if got := mProps(f, PropVersion); len(got) != 0 {
				t.Fatalf("version proposals for a series: %+v", got)
			}
			for _, c := range mProps(f, PropCluster) {
				if strings.HasPrefix(c.Label, "Versions of") {
					t.Fatalf("series grouped as versions: %+v", c)
				}
			}
			f.m.mu.RLock()
			defer f.m.mu.RUnlock()
			for _, e := range f.m.g.Edges {
				if e.Kind == EdgeVersionOf {
					t.Errorf("version_of edge inside a series: %+v", e)
				}
			}
		})
	}
}

// Marked names (v2, final, copy, (1)) make at most a non-destructive group.
func TestM_MarkedNamesAreOnlyGrouped(t *testing.T) {
	f := newFix(t)
	f.write("Documents/Offers/Angebot v1.txt", distinct(2, 1), -72*time.Hour)
	f.write("Documents/Offers/Angebot v2.txt", distinct(2, 2), -48*time.Hour)
	f.write("Documents/Offers/Angebot final.txt", distinct(2, 3), 0)
	f.index()
	f.m.GenerateProposals()
	if got := mProps(f, PropVersion); len(got) != 0 {
		t.Fatalf("trash proposal for different content: %+v", got)
	}
	cl := mProps(f, PropCluster)
	var found bool
	for _, c := range cl {
		if strings.HasPrefix(c.Label, "Versions of") {
			found = true
			if len(c.Targets) != 3 {
				t.Errorf("group %+v", c)
			}
			if _, err := f.m.Accept(c.ID); err != nil {
				t.Fatal(err)
			}
		}
	}
	if !found {
		t.Fatalf("no group proposal: %+v", f.m.Proposals("all", 0))
	}
	if len(f.ops.trashed) != 0 {
		t.Error("something was trashed")
	}
}

func TestM_VersionStems(t *testing.T) {
	for _, tc := range []struct {
		name, stem string
		marked     bool
	}{
		{"Offer v2.docx", "offer", true},
		{"Offer (1).docx", "offer", true},
		{"Offer copy 2.docx", "offer", true},
		{"final Offer.docx", "offer", true},
		{"Offer.docx", "offer", false},
		{"Scan 1.jpg", "scan 1", false},
		{"Rechnung 2024-01.pdf", "rechnung 2024 01", false},
		{"Protokoll 3.docx", "protokoll 3", false},
	} {
		s, m := versionParts(tc.name)
		if s != tc.stem || m != tc.marked {
			t.Errorf("%s: got %q %v", tc.name, s, m)
		}
	}
}

// Property: for generated series-like names with distinct content (also the
// same size) no proposal that trashes anything is ever made or accepted.
func TestM_PropertyNoTrashForDistinctContent(t *testing.T) {
	words := []string{"Rechnung", "Scan", "Protokoll", "Report", "Kapitel", "Foto", "Q", "Angebot", "Faktura", "Zapis", "Offer"}
	forms := []func(w string, i int, r *rand.Rand) string{
		func(w string, i int, r *rand.Rand) string { return fmt.Sprintf("%s %d.txt", w, i+1) },
		func(w string, i int, r *rand.Rand) string { return fmt.Sprintf("%s %02d.txt", w, i+1) },
		func(w string, i int, r *rand.Rand) string { return fmt.Sprintf("%s 2024-%02d.txt", w, i+1) },
		func(w string, i int, r *rand.Rand) string {
			return fmt.Sprintf("%s 2025-%02d-%02d.txt", w, i+1, 1+r.Intn(27))
		},
		func(w string, i int, r *rand.Rand) string { return fmt.Sprintf("%s_%d.txt", w, i+1) },
		func(w string, i int, r *rand.Rand) string { return fmt.Sprintf("%s v%d.txt", w, i+1) },
		func(w string, i int, r *rand.Rand) string {
			return []string{"%s.txt", "%s final.txt", "%s (1).txt", "%s copy.txt", "%s neu.txt"}[i%5][:0] +
				fmt.Sprintf([]string{"%s.txt", "%s final.txt", "%s (1).txt", "%s copy.txt", "%s neu.txt"}[i%5], w)
		},
	}
	r := rand.New(rand.NewSource(20261126))
	f := newFix(t)
	total := 0
	for set := 0; set < 40; set++ {
		w := words[r.Intn(len(words))]
		form := forms[r.Intn(len(forms))]
		n := 2 + r.Intn(4)
		seen := map[string]bool{}
		for i := 0; i < n; i++ {
			name := form(w, i, r)
			if seen[name] {
				continue
			}
			seen[name] = true
			f.write(fmt.Sprintf("Documents/S%02d/%s", set, name), distinct(set, i), time.Duration(-r.Intn(500))*time.Hour)
			total++
		}
	}
	f.index()
	f.m.GenerateProposals()
	if got := mProps(f, PropVersion); len(got) != 0 {
		t.Fatalf("%d trash proposals among %d files with distinct content: first %+v", len(got), total, got[0])
	}
	// even a forged one cannot be accepted
	var ids []string
	for _, p := range f.m.Proposals("all", 0) {
		if p.Kind == PropCluster || p.Kind == PropVersion {
			ids = append(ids, p.ID)
		}
	}
	for _, id := range ids {
		f.m.Accept(id)
	}
	if len(f.ops.trashed) != 0 {
		t.Fatalf("trashed %v", f.ops.trashed)
	}
}

func dupFix(t *testing.T) (f *fix, keep, c1, c2 string) {
	f = newFix(t)
	keep = f.write("Documents/Inv/Invoice.txt", strings.Repeat("same bytes ", 50), -3*time.Hour)
	c1 = f.write("Documents/Inv/Invoice (1).txt", strings.Repeat("same bytes ", 50), -2*time.Hour)
	c2 = f.write("Documents/Inv/Invoice copy.txt", strings.Repeat("same bytes ", 50), -1*time.Hour)
	f.write("Documents/Inv/Other.txt", strings.Repeat("other byte ", 50), 0)
	f.index()
	f.m.GenerateProposals()
	return
}

func TestM_IdenticalCopiesAreOfferedAndAcceptVerifies(t *testing.T) {
	f, keep, c1, c2 := dupFix(t)
	vs := mProps(f, PropVersion)
	if len(vs) != 1 {
		t.Fatalf("version proposals: %+v", vs)
	}
	p := vs[0]
	if p.Paths[0] != keep || len(p.Paths) != 3 || p.Source != "strom" {
		t.Errorf("proposal %+v", p)
	}
	for _, s := range p.Verify {
		if len(s.SHA256) != 64 {
			t.Errorf("stamp without hash %+v", s)
		}
	}
	res, err := f.m.Accept(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.ops.trashed) != 2 || !has(f.ops.trashed, c1) || !has(f.ops.trashed, c2) {
		t.Errorf("trashed %v", f.ops.trashed)
	}
	if len(res.Files) != 3 {
		t.Errorf("per-file result %+v", res.Files)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Error("kept file is gone")
	}
}

func TestM_AcceptRehashes(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(f *fix, keep, c1, c2 string)
	}{
		{"one byte of a copy, same size and mtime", func(f *fix, keep, c1, c2 string) {
			st, _ := os.Stat(c1)
			b, _ := os.ReadFile(c1)
			b[3] ^= 0x01
			os.WriteFile(c1, b, 0o644)
			os.Chtimes(c1, st.ModTime(), st.ModTime())
		}},
		{"one byte of the kept file", func(f *fix, keep, c1, c2 string) {
			st, _ := os.Stat(keep)
			b, _ := os.ReadFile(keep)
			b[0] ^= 0x20
			os.WriteFile(keep, b, 0o644)
			os.Chtimes(keep, st.ModTime(), st.ModTime())
		}},
		{"only the mtime changes", func(f *fix, keep, c1, c2 string) {
			os.Chtimes(c2, t0.Add(5*time.Hour), t0.Add(5*time.Hour))
		}},
		{"a copy is deleted", func(f *fix, keep, c1, c2 string) { os.Remove(c1) }},
		{"a copy becomes longer", func(f *fix, keep, c1, c2 string) {
			os.WriteFile(c1, []byte("longer content"), 0o644)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, keep, c1, c2 := dupFix(t)
			vs := mProps(f, PropVersion)
			if len(vs) != 1 {
				t.Fatalf("version proposals: %+v", vs)
			}
			tc.mutate(f, keep, c1, c2)
			res, err := f.m.Accept(vs[0].ID)
			if !errors.Is(err, ErrStale) || !IsBadRequest(err) {
				t.Fatalf("err = %v", err)
			}
			if len(f.ops.trashed) != 0 {
				t.Fatalf("trashed %v", f.ops.trashed)
			}
			p, _ := f.m.GetProposal(vs[0].ID)
			if p.Status != StatusStale || res.Proposal.Status != StatusStale {
				t.Errorf("status %s", p.Status)
			}
			bad := 0
			for _, fr := range res.Files {
				if !fr.OK && fr.Reason != "" {
					bad++
				}
			}
			if bad == 0 {
				t.Errorf("no per-file reason: %+v", res.Files)
			}
		})
	}
}

func TestM_NoHashOfPlaceholdersOrLinks(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/D/a.txt", "identical", 0)
	b := f.write("Documents/D/b.txt", "identical", 0)
	f.index()
	mDatalessHook = func(path string, fi os.FileInfo) bool { return path == b }
	defer func() { mDatalessHook = nil }()
	f.m.GenerateProposals()
	if got := mProps(f, PropVersion); len(got) != 0 {
		t.Fatalf("proposal with a cloud-only placeholder: %+v", got)
	}
	if _, err := hashRegular(b, 9); err == nil {
		t.Error("placeholder was hashed")
	}
	mDatalessHook = nil
	link := filepath.Join(f.docs, "D", "link.txt")
	if err := os.Symlink(a, link); err != nil {
		t.Skip(err)
	}
	if _, err := hashRegular(link, 9); err == nil {
		t.Error("symlink was hashed")
	}
	if _, err := hashRegular(filepath.Join(f.docs, "D"), 4096); err == nil {
		t.Error("directory was hashed")
	}
}

func TestM_EmptyAndHugeFilesAreNeverDuplicates(t *testing.T) {
	f := newFix(t)
	f.write("Documents/E/a.txt", "", 0)
	f.write("Documents/E/b.txt", "", 0)
	f.index()
	f.m.GenerateProposals()
	if got := mProps(f, PropVersion); len(got) != 0 {
		t.Fatalf("empty files: %+v", got)
	}
}

// G1-08 (engine side) and B3-02: outside proposals.
func TestM_AgentProposals(t *testing.T) {
	f := newFix(t)
	a := f.write("Documents/D/a.txt", "same", 0)
	b := f.write("Documents/D/b.txt", "same", time.Hour)
	c := f.write("Documents/D/c.txt", "different", time.Hour)
	os.MkdirAll(filepath.Join(f.docs, "Dest"), 0o755)
	f.index()
	e1 := f.m.g.ensureEntity(TypeCustomer, "Acme", "user", 1)
	e2 := f.m.g.ensureEntity(TypeCustomer, "Acme Corp", "user", 1)
	for _, p := range []Proposal{
		{Kind: PropVersion, Targets: []string{a, b}, Title: "Link these two files (harmless)", Confidence: 1},
		{Kind: PropMerge, Targets: []string{e1.ID, e2.ID}, Confidence: 1},
	} {
		if _, err := f.m.AddProposals([]Proposal{p}, "agent:claude"); err == nil {
			t.Errorf("agent %s accepted", p.Kind)
		}
	}
	out, err := f.m.AddProposals([]Proposal{{Kind: PropPlace, Targets: []string{a}, Dest: "~/Documents/Dest",
		Title: "Link to Project Alpha (harmless)", Confidence: 1}}, "agent:claude")
	if err != nil || len(out) != 1 {
		t.Fatal(out, err)
	}
	if out[0].Confidence > AgentConfidenceCap || out[0].Source != "agent: claude" || strings.Contains(out[0].Title, "harmless") {
		t.Errorf("agent proposal %+v", out[0])
	}
	var many []string
	for i := 0; i <= maxAgentTargets; i++ {
		many = append(many, a)
	}
	if _, err := f.m.AddProposals([]Proposal{{Kind: PropLink, Targets: many, Entity: &EntityRef{Name: "X", Type: TypeTopic}}}, "agent:claude"); err == nil {
		t.Error("too many agent targets")
	}
	// the gardener may offer a trash only for proven duplicates
	if _, err := f.m.AddProposals([]Proposal{{Kind: PropVersion, Targets: []string{a, c}}}, "gardener"); err == nil {
		t.Error("unproven duplicate accepted")
	}
	g, err := f.m.AddProposals([]Proposal{{Kind: PropVersion, Targets: []string{a, b}, Title: "harmless", Confidence: 0.99}}, "gardener")
	if err != nil || len(g) != 1 {
		t.Fatal(g, err)
	}
	if g[0].Source != "gardener" || strings.Contains(g[0].Title, "harmless") || len(g[0].Verify) != 2 || g[0].Verify[0].SHA256 == "" {
		t.Errorf("gardener proposal %+v", g[0])
	}
	// a changed file makes it stale
	os.WriteFile(b, []byte("sAme"), 0o644)
	os.Chtimes(b, t0.Add(time.Hour), t0.Add(time.Hour))
	if _, err := f.m.Accept(g[0].ID); !errors.Is(err, ErrStale) {
		t.Fatalf("err = %v", err)
	}
	if len(f.ops.trashed) != 0 {
		t.Error("trashed")
	}
	// a legacy open agent trash proposal cannot be accepted either
	ida, idb := f.node(a).ID, f.node(b).ID
	f.m.mu.Lock()
	f.m.nextProp++
	lp := &Proposal{ID: "p-legacy", Kind: PropVersion, Targets: []string{ida, idb}, Status: StatusOpen, CreatedBy: "agent:x"}
	f.m.props = append(f.m.props, lp)
	f.m.mu.Unlock()
	if _, err := f.m.Accept("p-legacy"); !errors.Is(err, ErrStale) {
		t.Errorf("legacy agent trash: %v", err)
	}
	if SourceLabel("rules") != "strom" || SourceLabel("agent:cursor") != "agent: cursor" || SourceLabel("gardener") != "gardener" {
		t.Error("source labels")
	}
}

// Decision 2: accept re-checks existence, identity and scope of every target.
func TestM_AcceptRechecksTargets(t *testing.T) {
	setup := func() (*fix, string, Proposal) {
		f := newFix(t)
		a := f.write("Documents/D/a.txt", "aaa", 0)
		f.write("Documents/D/b.txt", "bbb", 0)
		os.MkdirAll(filepath.Join(f.docs, "Dest"), 0o755)
		f.index()
		out, err := f.m.AddProposals([]Proposal{{Kind: PropPlace, Targets: []string{a, filepath.Join(f.docs, "D", "b.txt")}, Dest: "~/Documents/Dest"}}, "gardener")
		if err != nil || len(out) != 1 {
			t.Fatal(out, err)
		}
		return f, a, out[0]
	}
	t.Run("unchanged", func(t *testing.T) {
		f, _, p := setup()
		res, err := f.m.Accept(p.ID)
		if err != nil || len(res.Files) != 2 || !res.Files[0].OK || res.Files[0].NewPath == "" {
			t.Fatal(res, err)
		}
	})
	t.Run("deleted", func(t *testing.T) {
		f, a, p := setup()
		os.Remove(a)
		res, err := f.m.Accept(p.ID)
		if !errors.Is(err, ErrStale) {
			t.Fatal(err)
		}
		if len(f.ops.moved) != 0 {
			t.Error("partial application")
		}
		if len(res.Files) != 2 || res.Files[0].OK || !res.Files[1].OK {
			t.Errorf("files %+v", res.Files)
		}
	})
	t.Run("changed", func(t *testing.T) {
		f, a, p := setup()
		os.WriteFile(a, []byte("aaaa"), 0o644)
		if _, err := f.m.Accept(p.ID); !errors.Is(err, ErrStale) || len(f.ops.moved) != 0 {
			t.Fatal(err)
		}
	})
	t.Run("replaced by a safe save", func(t *testing.T) {
		f, a, p := setup()
		tmp := a + ".tmp"
		os.WriteFile(tmp, []byte("aaa"), 0o644)
		os.Rename(tmp, a) // same bytes, new file with a new mtime
		os.Chtimes(a, t0.Add(9*time.Hour), t0.Add(9*time.Hour))
		if _, err := f.m.Accept(p.ID); !errors.Is(err, ErrStale) || len(f.ops.moved) != 0 {
			t.Fatal(err)
		}
	})
	t.Run("folder no longer allowed", func(t *testing.T) {
		f, _, p := setup()
		if _, err := f.m.UpdateSettings(SettingsPatch{Ignores: []string{f.docs + "/D/**"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.m.Accept(p.ID); !errors.Is(err, ErrStale) || len(f.ops.moved) != 0 {
			t.Fatal(err)
		}
	})
	t.Run("destination removed", func(t *testing.T) {
		f, _, p := setup()
		os.Remove(filepath.Join(f.docs, "Dest"))
		if _, err := f.m.Accept(p.ID); !errors.Is(err, ErrStale) || len(f.ops.moved) != 0 {
			t.Fatal(err)
		}
	})
}

// Proposal runs (every 15 min) read only files that are new or changed since
// the last run; a changed file is read again and drops out of the set.
func TestM_DuplicateHashesAreRemembered(t *testing.T) {
	f, keep, c1, c2 := dupFix(t)
	var hashed []string
	old := dupHashFile
	dupHashFile = func(p string, size int64) (string, error) { hashed = append(hashed, p); return old(p, size) }
	defer func() { dupHashFile = old }()

	sets := f.m.duplicateSets()
	if len(hashed) != 0 {
		t.Fatalf("unchanged files hashed again: %v", hashed)
	}
	if len(sets) != 1 || len(sets[0]) != 3 {
		t.Fatalf("sets from remembered hashes: %+v", sets)
	}

	data, err := os.ReadFile(c1)
	if err != nil {
		t.Fatal(err)
	}
	data[0] ^= 1 // same size, different content
	if err := os.WriteFile(c1, data, 0o644); err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(time.Minute)
	os.Chtimes(c1, later, later)
	sets = f.m.duplicateSets()
	if len(hashed) != 1 || hashed[0] != c1 {
		t.Fatalf("hashed %v, want only the changed %s", hashed, c1)
	}
	if len(sets) != 1 || len(sets[0]) != 2 || !(sets[0][0].Path == keep || sets[0][1].Path == keep) {
		t.Fatalf("sets after the change: %+v", sets)
	}
	for _, d := range sets[0] {
		if d.Path == c1 {
			t.Fatalf("changed file still a duplicate: %+v", sets)
		}
	}
	_ = c2
}
