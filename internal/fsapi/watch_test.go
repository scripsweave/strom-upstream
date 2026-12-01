package fsapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// watchTest shortens the watcher tunables, creates a fixture and subscribes
// to its SSE hub.
type watchTest struct {
	*fixture
	ch chan []byte
}

func newWatchTest(t *testing.T) *watchTest {
	t.Helper()
	oldTTL, oldSweep, oldPoll, oldVol, oldFactory, oldRoot :=
		watchPageTTL, watchSweepInterval, watchPollInterval, watchVolumes, watchBackendFactory, volumesRoot
	watchTunablesMu.Lock()
	watchSweepInterval = 50 * time.Millisecond
	watchPollInterval = 100 * time.Millisecond
	watchVolumes = false
	watchTunablesMu.Unlock()
	t.Cleanup(func() {
		watchTunablesMu.Lock()
		watchPageTTL, watchSweepInterval, watchPollInterval, watchVolumes, watchBackendFactory, volumesRoot =
			oldTTL, oldSweep, oldPoll, oldVol, oldFactory, oldRoot
		watchTunablesMu.Unlock()
	})
	f := newFixture(t)
	hub := f.api.eventHub()
	ch := hub.subscribe()
	t.Cleanup(func() {
		f.api.Close()
		hub.unsubscribe(ch)
	})
	return &watchTest{f, ch}
}

func (w *watchTest) watch(id string, dirs ...string) (int, map[string]any) {
	w.t.Helper()
	var out map[string]any
	code := w.post("/api/watch", map[string]any{"id": id, "dirs": dirs}, &out)
	return code, out
}

func (w *watchTest) mustWatch(id string, want int, dirs ...string) {
	w.t.Helper()
	code, out := w.watch(id, dirs...)
	if code != 200 || out["ok"] != true || out["watching"] != float64(want) {
		w.t.Fatalf("watch %v: %d %v (want watching %d)", dirs, code, out, want)
	}
}

// collect returns the events received during d.
func (w *watchTest) collect(d time.Duration) []map[string]any {
	var out []map[string]any
	deadline := time.After(d)
	for {
		select {
		case data := <-w.ch:
			var ev map[string]any
			json.Unmarshal(data, &ev)
			out = append(out, ev)
		case <-deadline:
			return out
		}
	}
}

func changedFor(evs []map[string]any, dir string) int {
	n := 0
	for _, ev := range evs {
		if ev["type"] == "changed" && ev["dir"] == dir {
			if ev["external"] != true {
				continue
			}
			n++
		}
	}
	return n
}

func countType(evs []map[string]any, typ string) int {
	n := 0
	for _, ev := range evs {
		if ev["type"] == typ {
			n++
		}
	}
	return n
}

// expectOne waits for the debounced event of dir and checks there is
// exactly one.
func (w *watchTest) expectOne(what, dir string) {
	w.t.Helper()
	evs := w.collect(900 * time.Millisecond)
	if n := changedFor(evs, dir); n != 1 {
		w.t.Errorf("%s: %d changed events for %s, want 1 (events %v)", what, n, dir, evs)
	}
}

func (w *watchTest) expectNone(what, dir string) {
	w.t.Helper()
	evs := w.collect(700 * time.Millisecond)
	if n := changedFor(evs, dir); n != 0 {
		w.t.Errorf("%s: %d changed events for %s, want 0 (events %v)", what, n, dir, evs)
	}
}

func TestWatchExternalChanges(t *testing.T) {
	w := newWatchTest(t)
	dir := w.mkdir("watched")
	w.write("watched/existing.txt", "hello")
	w.mustWatch("page1", 1, dir)
	w.expectNone("idle", dir)

	os.WriteFile(filepath.Join(dir, "new.txt"), []byte("x"), 0o644)
	w.expectOne("create", dir)

	os.Rename(filepath.Join(dir, "new.txt"), filepath.Join(dir, "renamed.txt"))
	w.expectOne("rename", dir)

	f, err := os.OpenFile(filepath.Join(dir, "existing.txt"), os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteAt([]byte("HELLO"), 0) // in place, same size
	f.Close()
	w.expectOne("in-place write", dir)

	os.Remove(filepath.Join(dir, "renamed.txt"))
	w.expectOne("delete", dir)

	// A burst of changes is one debounced event.
	for i := 0; i < 20; i++ {
		os.WriteFile(filepath.Join(dir, fmt.Sprintf("burst%d", i)), []byte("x"), 0o644)
	}
	w.expectOne("burst", dir)

	// Changes outside the watched folder are not reported.
	other := w.mkdir("other")
	w.collect(400 * time.Millisecond)
	os.WriteFile(filepath.Join(other, "x"), []byte("x"), 0o644)
	w.expectNone("unwatched", other)
}

func TestWatchDebounceIs250ms(t *testing.T) {
	if watchDebounce != 250*time.Millisecond {
		t.Fatalf("debounce = %v", watchDebounce)
	}
	w := newWatchTest(t)
	dir := w.mkdir("d")
	w.mustWatch("p", 1, dir)
	start := time.Now()
	os.WriteFile(filepath.Join(dir, "a"), nil, 0o644)
	select {
	case data := <-w.ch:
		if el := time.Since(start); el < 200*time.Millisecond {
			t.Errorf("event after %v, want ≥ 250 ms debounce (%s)", el, data)
		}
		if !strings.Contains(string(data), `"external":true`) {
			t.Errorf("event %s", data)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no event")
	}
}

func TestWatchUnionAndReplace(t *testing.T) {
	w := newWatchTest(t)
	d1, d2 := w.mkdir("one"), w.mkdir("two")
	w.mustWatch("pageA", 1, d1)
	w.mustWatch("pageB", 1, d2)
	if got := w.api.watchHub().watchedDirs(); len(got) != 2 {
		t.Fatalf("union = %v", got)
	}
	os.WriteFile(filepath.Join(d1, "a"), nil, 0o644)
	os.WriteFile(filepath.Join(d2, "b"), nil, 0o644)
	evs := w.collect(900 * time.Millisecond)
	if changedFor(evs, d1) != 1 || changedFor(evs, d2) != 1 {
		t.Errorf("union events %v", evs)
	}
	// pageA replaces its set with d2 only → d1 no longer watched.
	w.mustWatch("pageA", 1, d2)
	os.WriteFile(filepath.Join(d1, "c"), nil, 0o644)
	w.expectNone("replaced set", d1)
	// Both pages watch d2; one clearing its set keeps it watched.
	w.mustWatch("pageA", 0)
	os.WriteFile(filepath.Join(d2, "d"), nil, 0o644)
	w.expectOne("still watched by B", d2)
}

func TestWatchPageExpiry(t *testing.T) {
	w := newWatchTest(t)
	watchPageTTL = 300 * time.Millisecond
	d1, d2 := w.mkdir("old"), w.mkdir("fresh")
	w.mustWatch("stale", 1, d1)
	time.Sleep(150 * time.Millisecond)
	w.mustWatch("live", 1, d2)
	// keep "live" alive by re-posting, like the page does every 30 s
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			case <-time.After(100 * time.Millisecond):
				w.api.watchHub().setPage("live", []string{d2}, time.Now())
			}
		}
	}()
	defer func() { close(stop); <-done }()
	time.Sleep(500 * time.Millisecond)
	if got := w.api.watchHub().watchedDirs(); len(got) != 1 || got[0] != d2 {
		t.Fatalf("after expiry union = %v", got)
	}
	w.collect(100 * time.Millisecond)
	os.WriteFile(filepath.Join(d1, "x"), nil, 0o644)
	os.WriteFile(filepath.Join(d2, "y"), nil, 0o644)
	evs := w.collect(900 * time.Millisecond)
	if changedFor(evs, d1) != 0 || changedFor(evs, d2) != 1 {
		t.Errorf("events after expiry %v", evs)
	}
}

func TestWatchCap(t *testing.T) {
	w := newWatchTest(t)
	var dirs []string
	for i := 0; i < 40; i++ {
		dirs = append(dirs, w.mkdir(fmt.Sprintf("d%02d", i)))
	}
	w.mustWatch("big", watchMaxDirs, dirs...)
	if got := w.api.watchHub().watchedDirs(); len(got) != 32 {
		t.Fatalf("union has %d dirs, want 32", len(got))
	}
	// The most recently posted page wins a slot.
	extra := w.mkdir("extra")
	time.Sleep(5 * time.Millisecond)
	w.mustWatch("small", 1, extra)
	got := w.api.watchHub().watchedDirs()
	if len(got) != 32 {
		t.Fatalf("union has %d dirs, want 32", len(got))
	}
	found := false
	for _, d := range got {
		found = found || d == extra
	}
	if !found {
		t.Errorf("newest page's dir not watched: %v", got)
	}
	os.WriteFile(filepath.Join(extra, "x"), nil, 0o644)
	w.expectOne("extra", extra)
	os.WriteFile(filepath.Join(dirs[39], "x"), nil, 0o644) // beyond the cap
	w.expectNone("beyond cap", dirs[39])
}

func TestWatchDirDeleted(t *testing.T) {
	w := newWatchTest(t)
	parent := w.mkdir("parent")
	dir := w.mkdir("parent/child")
	w.write("parent/child/f.txt", "x")
	w.mustWatch("p", 1, dir)
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	evs := w.collect(900 * time.Millisecond)
	if changedFor(evs, dir) != 1 || changedFor(evs, parent) != 1 {
		t.Errorf("delete events %v (want one for dir and one for parent)", evs)
	}
	// Recreated: the sweeper watches it again.
	os.MkdirAll(dir, 0o755)
	time.Sleep(200 * time.Millisecond)
	w.collect(400 * time.Millisecond)
	os.WriteFile(filepath.Join(dir, "again"), nil, 0o644)
	w.expectOne("recreated", dir)
}

func TestWatchValidation(t *testing.T) {
	w := newWatchTest(t)
	dir := w.mkdir("d")
	file := w.write("file.txt", "x")
	zip := makeZip(t, filepath.Join(w.root, "a.zip"), []arcEnt{{name: "in/x.txt", body: "x"}})

	for _, tc := range []struct {
		body any
		code int
	}{
		{map[string]any{"dirs": []string{dir}}, 400},
		{map[string]any{"id": "", "dirs": []string{dir}}, 400},
		{map[string]any{"id": strings.Repeat("x", 201), "dirs": []string{dir}}, 400},
		{map[string]any{"id": "p", "dirs": []string{"relative/path"}}, 400},
		{map[string]any{"id": "p", "dirs": make([]string, 1001)}, 400},
		{"not an object", 400},
	} {
		var out map[string]any
		if code := w.post("/api/watch", tc.body, &out); code != tc.code {
			t.Errorf("%v: %d %v, want %d", tc.body, code, out, tc.code)
		}
	}
	req := httptest.NewRequest(http.MethodGet, "/api/watch", nil)
	rec := httptest.NewRecorder()
	w.api.ServeHTTP(rec, req)
	if rec.Code != 405 {
		t.Errorf("GET: %d", rec.Code)
	}
	// ignored: archive paths, nonexistent dirs, files; duplicates count once
	w.mustWatch("p", 1, dir, dir, zip+"!/in", zip+"!/", filepath.Join(w.root, "missing"), file)
	w.mustWatch("p", 0)
	w.mustWatch("tilde", 1, "~/d")
}

func TestWatchClose(t *testing.T) {
	w := newWatchTest(t)
	dir := w.mkdir("d")
	w.mustWatch("p", 1, dir)
	w.api.Close()
	w.api.Close() // idempotent
	os.WriteFile(filepath.Join(dir, "x"), nil, 0o644)
	w.expectNone("after close", dir)
	if code, out := w.watch("p", dir); code != 200 || out["watching"] != float64(0) {
		t.Errorf("watch after close: %d %v", code, out)
	}
}

func TestWatchPollBackend(t *testing.T) {
	w := newWatchTest(t)
	watchBackendFactory = func(emit func(string)) watchBackend { return newPollBackend(emit, 0) }
	parent := w.mkdir("p")
	dir := w.mkdir("p/d")
	w.write("p/d/f.txt", "hello")
	w.mustWatch("p", 1, dir)
	w.expectNone("idle", dir)

	os.WriteFile(filepath.Join(dir, "new"), nil, 0o644)
	w.expectOne("create", dir)

	// in-place edit, same size: mtime changes
	time.Sleep(20 * time.Millisecond)
	os.WriteFile(filepath.Join(dir, "f.txt"), []byte("HELLO"), 0o644)
	w.expectOne("in-place", dir)

	os.RemoveAll(dir)
	evs := w.collect(900 * time.Millisecond)
	if changedFor(evs, dir) != 1 || changedFor(evs, parent) != 1 {
		t.Errorf("poll delete events %v", evs)
	}
}

func TestDirPollerSkipsBigDirs(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 3; i++ {
		os.WriteFile(filepath.Join(dir, fmt.Sprint(i)), nil, 0o644)
	}
	got := make(chan string, 10)
	p := newDirPoller(func(d string) { got <- d }, 2, 30*time.Millisecond)
	defer p.close()
	p.set([]string{dir})
	os.WriteFile(filepath.Join(dir, "x"), nil, 0o644)
	select {
	case d := <-got:
		t.Errorf("big dir polled: %s", d)
	case <-time.After(200 * time.Millisecond):
	}
	if _, ok, _ := dirSignature(dir, 0); !ok {
		t.Error("unlimited signature failed")
	}
}

func TestWatchVolumesPlaces(t *testing.T) {
	w := newWatchTest(t)
	vols := t.TempDir()
	volumesRoot = vols
	watchTunablesMu.Lock()
	watchVolumes = true
	watchTunablesMu.Unlock()
	w.mustWatch("p", 0) // starts the watcher
	os.Mkdir(filepath.Join(vols, "USB"), 0o755)
	evs := w.collect(900 * time.Millisecond)
	if countType(evs, "places") != 1 || changedFor(evs, vols) != 0 {
		t.Errorf("volume mount events %v (want one places, no changed)", evs)
	}
	// watched by a page as well → both events
	w.mustWatch("p", 1, vols)
	os.Remove(filepath.Join(vols, "USB"))
	evs = w.collect(900 * time.Millisecond)
	if countType(evs, "places") != 1 || changedFor(evs, vols) != 1 {
		t.Errorf("volume unmount events %v", evs)
	}
}

// Pages release their folders while their window is hidden; activity tells
// the window-only pollers (Finder favorites) when to wait.
func TestWatchActivity(t *testing.T) {
	w := newWatchTest(t)
	dir := w.mkdir("d")
	h := w.api.watchHub()
	if active, wake := h.activity(); active || wake == nil {
		t.Fatalf("no page: active=%v", active)
	}
	_, wake := h.activity()
	w.mustWatch("p", 1, dir)
	select {
	case <-wake:
	case <-time.After(time.Second):
		t.Fatal("wake not closed when a page started watching")
	}
	if active, _ := h.activity(); !active {
		t.Fatal("a page watches: not active")
	}
	h.setPage("p", nil, time.Now()) // hidden: released
	if active, _ := h.activity(); active {
		t.Fatal("page released: still active")
	}
}
