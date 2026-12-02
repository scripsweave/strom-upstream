package mind

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"strom/internal/platform"
)

const (
	inCloud    = "in the cloud - not downloaded"
	notRegular = "not a regular file"
)

// countOS is an OSText that counts how often a tool would have been asked
// to read a file (textutil and Spotlight open it, and download it).
type countOS struct{ calls int }

func (c *countOS) Textutil(context.Context, string) (string, error) {
	c.calls++
	return "text from textutil", nil
}
func (c *countOS) Spotlight(context.Context, string) (string, error) {
	c.calls++
	return "text from spotlight", nil
}

func isUnreadable(err error, reason string) bool {
	var u *UnreadableError
	return errors.As(err, &u) && u.Reason == reason && errors.Is(err, ErrUnreadable)
}

// every direct read site refuses a cloud-only file before it opens it or
// asks a tool to open it
func TestReadGateEverySiteDataless(t *testing.T) {
	dir := filepath.Clean(t.TempDir()) // compared with filepath.Dir below
	txt := filepath.Join(dir, "a.txt")
	docx := filepath.Join(dir, "b.docx")
	pdf := filepath.Join(dir, "c.pdf")
	rtf := filepath.Join(dir, "d.rtf")
	legacy := filepath.Join(dir, "e.doc")
	eml := filepath.Join(dir, "f.eml")
	os.WriteFile(txt, []byte("plain words here"), 0o644)
	docxFixture(t, docx)
	pdfFixture(t, pdf)
	os.WriteFile(rtf, []byte(`{\rtf1 hello}`), 0o644)
	os.WriteFile(legacy, []byte{0xD0, 0xCF, 0x11, 0xE0}, 0o644)
	os.WriteFile(eml, []byte("Subject: x\r\n\r\nbody"), 0o644)
	all := []string{txt, docx, pdf, rtf, legacy, eml}
	// sanity: readable before the placeholder is simulated
	if _, err := extractWith(context.Background(), txt, nil, nil); err != nil {
		t.Fatal(err)
	}
	defer platform.SetTestDataless(func(p string) bool { return filepath.Dir(p) == dir })()

	nat := &fakeNative{avail: true, segs: []Segment{{Loc: "page:1", Text: "native"}}}
	cos := &countOS{}
	for _, p := range all {
		// extract.go: extractWith with the native PDF bridge and the textutil / mdls paths
		if _, err := extractWith(context.Background(), p, nat, cos); !isUnreadable(err, inCloud) {
			t.Errorf("extractWith(%s) = %v", filepath.Base(p), err)
		}
	}
	if nat.calls != 0 || cos.calls != 0 {
		t.Errorf("a tool was asked to read a cloud-only file: native %d, textutil/mdls %d", nat.calls, cos.calls)
	}
	// extract.go readLimited, extract_office.go
	if _, err := readLimited(txt, 100); !isUnreadable(err, inCloud) {
		t.Errorf("readLimited: %v", err)
	}
	if _, err := extractOffice(context.Background(), docx, "docx"); !isUnreadable(err, inCloud) {
		t.Errorf("extractOffice: %v", err)
	}
	if _, err := extractKind(context.Background(), pdf, "pdf"); !isUnreadable(err, inCloud) {
		t.Errorf("extractKind pdf: %v", err)
	}
	// metadata.go: readPlain, plainMeta, mdlsMeta (textutil / mdls / pdftotext)
	if _, err := readPlain(txt, 100); !isUnreadable(err, inCloud) {
		t.Errorf("readPlain: %v", err)
	}
	if _, err := (plainMeta{}).Text(context.Background(), txt, 100); !isUnreadable(err, inCloud) {
		t.Errorf("plainMeta.Text: %v", err)
	}
	var ran [][]string
	md := mdlsMeta{run: func(_ context.Context, name string, args ...string) ([]byte, error) {
		ran = append(ran, append([]string{name}, args...))
		return []byte("x"), nil
	}}
	for _, p := range []string{txt, docx, pdf, rtf} {
		if _, err := md.Text(context.Background(), p, 100); !isUnreadable(err, inCloud) {
			t.Errorf("mdlsMeta.Text(%s) = %v", filepath.Base(p), err)
		}
	}
	if len(ran) != 0 {
		t.Errorf("an external tool ran for a cloud-only file: %v", ran)
	}
	// pack.go: copy
	if err := copyFile(txt, filepath.Join(t.TempDir(), "copy.txt")); !isUnreadable(err, inCloud) {
		t.Errorf("copyFile: %v", err)
	}
	// the same files are read again once they are local
	platform.SetTestDataless(nil)
	if _, err := extractWith(context.Background(), txt, nil, nil); err != nil {
		t.Errorf("after download: %v", err)
	}
	if s, err := (plainMeta{}).Text(context.Background(), txt, 100); err != nil || s == "" {
		t.Errorf("plainMeta after download: %q %v", s, err)
	}
}

// a FIFO named like a text file: every read site returns at once, no
// goroutine is left blocked in open(2)
func TestReadGateFIFO(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "x.txt")
	if err := syscall.Mkfifo(p, 0o600); err != nil {
		t.Skip(err)
	}
	before := runtime.NumGoroutine()
	check := func(what string, err error) {
		t.Helper()
		if !isUnreadable(err, notRegular) {
			t.Errorf("%s = %v", what, err)
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, err := extractWith(context.Background(), p, &fakeNative{}, &countOS{})
		check("extractWith", err)
		_, err = readLimited(p, 10)
		check("readLimited", err)
		_, err = readPlain(p, 10)
		check("readPlain", err)
		_, err = (plainMeta{}).Text(context.Background(), p, 10)
		check("plainMeta.Text", err)
		_, err = extractOffice(context.Background(), p, "docx")
		check("extractOffice", err)
		check("copyFile", copyFile(p, filepath.Join(t.TempDir(), "c")))
		// a file swapped for a FIFO after the check cannot block the open either
		_, err = openRegular(p)
		check("openRegular", err)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a read site blocked on a FIFO")
	}
	for i := 0; i < 10000 && runtime.NumGoroutine() > before; i++ {
		runtime.Gosched()
	}
	if n := runtime.NumGoroutine(); n > before {
		t.Errorf("goroutines: %d before, %d after", before, n)
	}
}

// background indexing: skipped, counted by reason in the index status, not
// marked as indexed, picked up by the normal rescan once the file is local
func TestReadGateIndexStatusAndRescan(t *testing.T) {
	f := newFix(t)
	f.m.Close()
	tm := &testModels{}
	ff := chatFixAt(t, f, tm)
	m := ff.m
	cloudP := ff.write("Documents/Cloudy/offer.txt", "Zeppelin hangar rental agreement for the harbour.", 0)
	fifo := filepath.Join(ff.docs, "Cloudy", "pipe.txt")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skip(err)
	}
	hook := platform.SetTestDataless(func(p string) bool { return p == cloudP })
	defer hook()
	ff.meta.mu.Lock()
	ff.meta.texts = 0
	ff.meta.mu.Unlock()
	m.Scan()
	m.ProcessAll()
	m.IndexPassagesNow(context.Background())
	ff.meta.mu.Lock()
	texts := ff.meta.texts
	ff.meta.mu.Unlock()
	st := m.IndexStatus()
	if st.Unreadable[inCloud] != 1 || st.Unreadable[notRegular] != 1 {
		t.Fatalf("status unreadable = %v", st.Unreadable)
	}
	if st.FailedCount != 1 { // only broken.docx: skipped files are not failures
		t.Errorf("failed = %d %+v", st.FailedCount, st.Failed)
	}
	if _, err := m.PassageAt(cloudP, 0, "", ""); err == nil {
		t.Error("cloud-only file was indexed")
	}
	_ = texts // the per-file analysis asked Metadata.Text only through the gate:
	if n := ff.node(cloudP); len(n.Toks) == 0 {
		t.Error("name tokens missing")
	} else {
		for _, tk := range n.Toks {
			if tk == "zeppelin" || tk == "hangar" {
				t.Errorf("content token %q from a cloud-only file", tk)
			}
		}
	}
	// downloaded: the normal rescan picks it up
	platform.SetTestDataless(nil)
	m.ReconcilePassages() // also re-queues the per-file analysis
	m.ProcessAll()
	m.IndexPassagesNow(context.Background())
	st = m.IndexStatus()
	if st.Unreadable[inCloud] != 0 || st.Unreadable[notRegular] != 1 {
		t.Errorf("status after download = %v", st.Unreadable)
	}
	if _, err := m.PassageAt(cloudP, 0, "", ""); err != nil {
		t.Errorf("not indexed after download: %v", err)
	}
	found := false
	for _, tk := range ff.node(cloudP).Toks {
		if tk == "zeppelin" || tk == "hangar" {
			found = true
		}
	}
	if !found {
		t.Errorf("content tokens missing after download: %v", ff.node(cloudP).Toks)
	}
}

// on-demand chat indexing and packs never read a cloud-only file
func TestReadGateOnDemandAndPack(t *testing.T) {
	f := newFix(t)
	f.m.Close()
	tm := &testModels{}
	ff := chatFixAt(t, f, tm)
	m := ff.m
	out := filepath.Join(ff.home, "Outside")
	os.MkdirAll(out, 0o755)
	p := filepath.Join(out, "lease.txt")
	os.WriteFile(p, []byte("Lease for the zeppelin hangar."), 0o644)
	defer platform.SetTestDataless(func(x string) bool { return x == p })()
	nat := &fakeNative{avail: true}
	m.SetNativePDF(nat)
	cos := &countOS{}
	m.SetOSText(cos)
	d, err := m.Chat(context.Background(), ChatRequest{Question: "zeppelin hangar", Scope: ChatScope{Kind: "selection", Paths: []string{p}}, OnDemand: true, Extractive: true}, ChatEvents{})
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Sources) != 0 {
		t.Errorf("sources from a cloud-only file: %+v", d.Sources)
	}
	if st := m.IndexStatus(); st.Unreadable[inCloud] != 1 {
		t.Errorf("status = %v", st.Unreadable)
	}
	if nat.calls != 0 || cos.calls != 0 {
		t.Errorf("tools asked: %d %d", nat.calls, cos.calls)
	}
	// pack copies
	docs := ff.write("Documents/Pack/local.txt", "local file", 0)
	cl := ff.write("Documents/Pack/cloud.txt", "cloud file", 0)
	ff.index()
	platform.SetTestDataless(func(x string) bool { return x == p || x == cl })
	res, err := m.MakePack(PackRequest{Paths: []string{docs, cl}, Mode: "copies", Name: "T"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Copied != 1 || len(res.Warnings) != 1 || !strings.Contains(res.Warnings[0], inCloud) {
		t.Errorf("pack: copied=%d warnings=%v", res.Copied, res.Warnings)
	}
	if _, err := os.Stat(filepath.Join(res.Path, "files", "cloud.txt")); err == nil {
		t.Error("cloud-only file copied into the pack")
	}
}
