package fsapi

import (
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

type searchResp struct {
	Path      string  `json:"path"`
	Q         string  `json:"q"`
	Entries   []Entry `json:"entries"`
	Truncated bool    `json:"truncated"`
	Engine    string  `json:"engine"`
	Error     string  `json:"error"`
}

// fakeMdfind writes a fake mdfind that records its arguments (one per line)
// and prints out (or runs extra shell code), and points $STROM_MDFIND at it.
func fakeMdfind(t *testing.T, out []string, extra string) (argsFile string) {
	t.Helper()
	dir := t.TempDir()
	argsFile = filepath.Join(dir, "args")
	outFile := filepath.Join(dir, "out")
	os.WriteFile(outFile, []byte(strings.Join(out, "\n")+"\n"), 0o644)
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > '" + argsFile + "'\n" +
		"cat '" + outFile + "'\n" + extra + "\n"
	bin := filepath.Join(dir, "mdfind")
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("STROM_MDFIND", bin)
	return argsFile
}

func readArgs(t *testing.T, p string) []string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("mdfind not run: %v", err)
	}
	return strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
}

func (f *fixture) search(q url.Values) (int, searchResp) {
	f.t.Helper()
	var r searchResp
	code := f.get("/api/search", q, &r)
	return code, r
}

func relNames(root string, es []Entry) string {
	var out []string
	for _, e := range es {
		out = append(out, strings.TrimPrefix(e.Path, root+"/"))
	}
	sort.Strings(out)
	return strings.Join(out, ",")
}

func TestSpotlightNames(t *testing.T) {
	f := newFixture(t)
	r := f.root
	f.write("a/match.txt", "x")
	f.write("a/.dotmatch", "x")
	f.write(".hidden/match2.txt", "x")
	f.write("x.app/Contents/match3.txt", "x")
	f.write("deep/er/match4.txt", "x")
	args := fakeMdfind(t, []string{
		r + "/a/match.txt",
		r + "/a/match.txt", // duplicate
		r + "/a/.dotmatch",
		r + "/.hidden/match2.txt",
		r + "/x.app",
		r + "/x.app/Contents/match3.txt",
		r + "/deep/er/match4.txt",
		r + "/a/vanished.txt", // stale index
		r,                     // the root itself
		r + "-sibling/match.txt",
		"/elsewhere/match.txt",
		"relative/match.txt",
	}, "")
	code, res := f.search(url.Values{"path": {r}, "q": {"match"}})
	if code != 200 || res.Engine != "spotlight" {
		t.Fatalf("%d %+v", code, res)
	}
	if got := relNames(r, res.Entries); got != "a/match.txt,deep/er/match4.txt,x.app" {
		t.Errorf("entries = %s", got)
	}
	if res.Entries[0].Name != "x.app" || !res.Entries[0].IsPackage {
		t.Errorf("not shallow-first / package entry wrong: %+v", res.Entries[0])
	}
	if a := readArgs(t, args); strings.Join(a, "|") != "-onlyin|"+r+"|-name|match" {
		t.Errorf("args = %q", a)
	}
	_, res = f.search(url.Values{"path": {r}, "q": {"match"}, "hidden": {"1"}})
	if got := relNames(r, res.Entries); got != ".hidden/match2.txt,a/.dotmatch,a/match.txt,deep/er/match4.txt,x.app" {
		t.Errorf("hidden=1 entries = %s", got)
	}
	// Searching inside a package lists its contents ("unless asked").
	code, res = f.search(url.Values{"path": {r + "/x.app"}, "q": {"match"}})
	if code != 200 || relNames(r, res.Entries) != "x.app/Contents/match3.txt" {
		t.Errorf("inside package: %d %s", code, relNames(r, res.Entries))
	}
	// limit
	_, res = f.search(url.Values{"path": {r}, "q": {"match"}, "limit": {"2"}})
	if len(res.Entries) != 2 || !res.Truncated || res.Engine != "spotlight" {
		t.Errorf("limit: %+v", res)
	}
}

func TestSpotlightResolvedRoot(t *testing.T) {
	f := newFixture(t)
	real := f.mkdir("real")
	f.write("real/sub/hit.txt", "x")
	link := filepath.Join(f.root, "link")
	os.Symlink(real, link)
	resolved, _ := filepath.EvalSymlinks(real) // macOS temp dirs: /var → /private/var; Spotlight reports resolved paths
	fakeMdfind(t, []string{resolved + "/sub/hit.txt"}, "")
	code, res := f.search(url.Values{"path": {link}, "q": {"hit"}})
	if code != 200 || res.Engine != "spotlight" || len(res.Entries) != 1 || res.Entries[0].Path != link+"/sub/hit.txt" {
		t.Errorf("%d %+v", code, res)
	}
}

func TestSpotlightContent(t *testing.T) {
	f := newFixture(t)
	f.write("doc.txt", "the quick fox")
	args := fakeMdfind(t, []string{f.root + "/doc.txt"}, "")
	code, res := f.search(url.Values{"path": {f.root}, "q": {"quick fox"}, "content": {"1"}})
	if code != 200 || res.Engine != "spotlight" || len(res.Entries) != 1 {
		t.Fatalf("%d %+v", code, res)
	}
	if a := readArgs(t, args); strings.Join(a, "|") != "-onlyin|"+f.root+"|quick fox" {
		t.Errorf("args = %q", a)
	}
	f.search(url.Values{"path": {f.root}, "q": {"-rf"}, "content": {"1"}})
	if a := readArgs(t, args); a[len(a)-1] != `"-rf"` {
		t.Errorf("dash query not quoted: %q", a)
	}
	// 0 content results stay Spotlight results (no walk for contents)
	fakeMdfind(t, nil, "")
	code, res = f.search(url.Values{"path": {f.root}, "q": {"doc"}, "content": {"1"}})
	if code != 200 || res.Engine != "spotlight" || len(res.Entries) != 0 {
		t.Errorf("empty content: %d %+v", code, res)
	}
}

func TestSpotlightFallbacks(t *testing.T) {
	f := newFixture(t)
	f.write("sub/walkme.txt", "x")
	q := func(extra ...string) url.Values {
		v := url.Values{"path": {f.root}, "q": {"walkme"}}
		for i := 0; i+1 < len(extra); i += 2 {
			v.Set(extra[i], extra[i+1])
		}
		return v
	}
	// No mdfind (test mode, $STROM_MDFIND unset): names walk, contents 501.
	t.Setenv("STROM_MDFIND", "")
	if code, res := f.search(q()); code != 200 || res.Engine != "walk" || len(res.Entries) != 1 {
		t.Errorf("no mdfind names: %d %+v", code, res)
	}
	if code, res := f.search(q("content", "1")); code != 501 || res.Error != "Content search needs Spotlight" {
		t.Errorf("no mdfind content: %d %+v", code, res)
	}
	if code, res := f.search(q("engine", "spotlight")); code != 501 {
		t.Errorf("forced spotlight without mdfind: %d %+v", code, res)
	}
	t.Setenv("STROM_MDFIND", filepath.Join(f.root, "does-not-exist"))
	if code, res := f.search(q()); code != 200 || res.Engine != "walk" {
		t.Errorf("missing fake: %d %+v", code, res)
	}

	// 0 results (unindexed volume): names walk.
	args := fakeMdfind(t, nil, "")
	if code, res := f.search(q()); code != 200 || res.Engine != "walk" || len(res.Entries) != 1 {
		t.Errorf("0 results: %d %+v", code, res)
	}
	readArgs(t, args) // mdfind was tried
	if code, res := f.search(q("engine", "spotlight")); code != 200 || res.Engine != "spotlight" || len(res.Entries) != 0 {
		t.Errorf("forced spotlight 0 results: %d %+v", code, res)
	}
	// engine=walk never runs mdfind; content with walk → 501.
	os.Remove(args)
	if code, res := f.search(q("engine", "walk")); code != 200 || res.Engine != "walk" {
		t.Errorf("walk: %d %+v", code, res)
	}
	if _, err := os.Stat(args); err == nil {
		t.Error("engine=walk ran mdfind")
	}
	if code, _ := f.search(q("engine", "walk", "content", "1")); code != 501 {
		t.Errorf("walk+content: %d", code)
	}
	if code, _ := f.search(q("engine", "bogus")); code != 400 {
		t.Errorf("bad engine: %d", code)
	}

	// mdfind fails: names walk, contents 502.
	fakeMdfind(t, nil, "echo 'index broken' >&2; exit 3")
	if code, res := f.search(q()); code != 200 || res.Engine != "walk" || len(res.Entries) != 1 {
		t.Errorf("failing mdfind names: %d %+v", code, res)
	}
	if code, res := f.search(q("content", "1")); code != 502 || !strings.Contains(res.Error, "index broken") {
		t.Errorf("failing mdfind content: %d %+v", code, res)
	}
}

func TestSpotlightTimeout(t *testing.T) {
	old := mdfindTimeout
	mdfindTimeout = 1500 * time.Millisecond // a shell start under -race can take 300 ms; the fake runs 5 s
	t.Cleanup(func() { mdfindTimeout = old })
	f := newFixture(t)
	f.write("early.txt", "x")
	f.write("other/slowmatch", "x")
	fakeMdfind(t, []string{f.root + "/early.txt"}, "sleep 5; echo "+f.root+"/late.txt")
	start := time.Now()
	code, res := f.search(url.Values{"path": {f.root}, "q": {"early"}})
	if el := time.Since(start); el > 3*time.Second {
		t.Errorf("timeout not enforced: %v", el)
	}
	if code != 200 || res.Engine != "spotlight" || !res.Truncated || len(res.Entries) != 1 {
		t.Errorf("partial results: %d %+v", code, res)
	}
	// timeout with nothing usable: names walk
	fakeMdfind(t, nil, "sleep 5")
	code, res = f.search(url.Values{"path": {f.root}, "q": {"slowmatch"}})
	if code != 200 || res.Engine != "walk" || len(res.Entries) != 1 {
		t.Errorf("timeout without results: %d %+v", code, res)
	}
}

func TestSpotlightArchiveAlwaysWalks(t *testing.T) {
	f := newFixture(t)
	zip := makeZip(t, filepath.Join(f.root, "a.zip"), []arcEnt{{name: "dir/needle.txt", body: "x"}})
	args := fakeMdfind(t, []string{"/nope"}, "")
	code, res := f.search(url.Values{"path": {zip + "!/"}, "q": {"needle"}, "engine": {"spotlight"}})
	if code != 200 || res.Engine != "walk" || len(res.Entries) != 1 {
		t.Errorf("archive: %d %+v", code, res)
	}
	if _, err := os.Stat(args); err == nil {
		t.Error("mdfind run for an archive path")
	}
	if code, res := f.search(url.Values{"path": {zip + "!/"}, "q": {"needle"}, "content": {"1"}}); code != 501 {
		t.Errorf("archive content: %d %+v", code, res)
	}
}

func TestSpotlightNotUsedInTestModeWithoutHook(t *testing.T) {
	f := newFixture(t)
	t.Setenv("STROM_MDFIND", "")
	old := sysGOOS
	sysGOOS = "darwin"
	t.Cleanup(func() { sysGOOS = old })
	if p := f.api.mdfindPath(); p != "" {
		t.Errorf("mdfind in --test mode: %q", p)
	}
}
