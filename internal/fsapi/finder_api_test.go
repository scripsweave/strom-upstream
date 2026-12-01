package fsapi

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"strom/internal/finder"
)

type finderResp struct {
	Available         bool              `json:"available"`
	Favorites         []finder.Favorite `json:"favorites"`
	Prefs             map[string]any    `json:"prefs"`
	Tags              []finder.Tag      `json:"tags"`
	CanWriteFavorites bool              `json:"canWriteFavorites"`
	Warnings          []string          `json:"warnings"`
	Error             string            `json:"error"`
	OK                bool              `json:"ok"`
	CanWrite          *bool             `json:"canWrite"`
	Restart           bool              `json:"finderRestartNeeded"`
}

// waitEvent reads events from ch until one has the wanted type.
func waitEvent(t *testing.T, ch chan []byte, typ string, d time.Duration) map[string]any {
	t.Helper()
	deadline := time.After(d)
	for {
		select {
		case b := <-ch:
			var ev map[string]any
			json.Unmarshal(b, &ev)
			if ev["type"] == typ {
				return ev
			}
		case <-deadline:
			t.Fatalf("no %q event", typ)
			return nil
		}
	}
}

func TestFinderAPITestMode(t *testing.T) {
	f := newFixture(t)
	var r finderResp
	if code := f.get("/api/finder", nil, &r); code != 200 {
		t.Fatalf("code %d", code)
	}
	if !r.Available || !r.CanWriteFavorites || len(r.Favorites) != 8 || len(r.Tags) != 7 || r.Warnings == nil {
		t.Fatalf("%+v", r)
	}
	for _, k := range []string{"showAllFiles", "showAllExtensions", "newWindowTarget", "newWindowPath", "preferredView",
		"foldersFirst", "extensionChangeWarning", "removeOldTrashItems", "warnOnEmptyTrash", "showDevices"} {
		if _, ok := r.Prefs[k]; !ok {
			t.Errorf("prefs.%s missing", k)
		}
	}
	if r.Favorites[1].Kind != "special" || r.Favorites[1].Special != "airdrop" || r.Favorites[6].Path != f.root {
		t.Fatalf("favorites %+v", r.Favorites)
	}

	ch := f.api.eventHub().subscribe()
	defer f.api.eventHub().unsubscribe(ch)
	proj := f.mkdir("Projects")
	r = finderResp{}
	if code := f.post("/api/finder/favorites", map[string]string{"add": proj}, &r); code != 200 || !r.OK {
		t.Fatalf("add: %d %+v", code, r)
	}
	if last := r.Favorites[len(r.Favorites)-1]; last.Path != proj || last.Kind != "folder" {
		t.Fatalf("add result %+v", r.Favorites)
	}
	waitEvent(t, ch, "finder", time.Second)
	if code := f.post("/api/finder/favorites", map[string]string{"remove": proj}, &r); code != 200 || len(r.Favorites) != 8 {
		t.Fatalf("remove: %d %+v", code, r)
	}
	if code := f.post("/api/finder/favorites", map[string]string{"add": filepath.Join(f.root, "nope")}, &r); code != 404 {
		t.Fatalf("missing add: %d", code)
	}
	if code := f.post("/api/finder/favorites", map[string]string{}, &r); code != 400 {
		t.Fatalf("empty: %d", code)
	}
	data, _ := os.ReadFile(filepath.Join(f.api.opts.ConfigDir, "finder", "writes.json"))
	if !strings.Contains(string(data), `"op": "add"`) || !strings.Contains(string(data), `"op": "remove"`) {
		t.Fatalf("writes.json: %s", data)
	}

	if code := f.post("/api/finder/prefs", map[string]bool{"showAllFiles": true}, &r); code != 404 && code != 405 {
		t.Fatalf("the unused prefs route is gone: %d", code)
	}
}

func TestFinderAPIUnsupportedWrite(t *testing.T) {
	f := newFixture(t)
	f.api.State("finder", func() any {
		return &finderState{svc: finder.NewService(finder.Options{Home: f.root, GOOS: "linux"})}
	})
	var r finderResp
	f.get("/api/finder", nil, &r)
	if r.Available || r.CanWriteFavorites {
		t.Fatalf("%+v", r)
	}
	code := f.post("/api/finder/favorites", map[string]string{"add": f.root}, &r)
	if code != http.StatusNotImplemented || r.Error != "Writing Finder favorites isn't supported on this Mac" || r.CanWrite == nil || *r.CanWrite {
		t.Fatalf("%d %+v", code, r)
	}
}

func TestFinderPoller(t *testing.T) {
	old := finderPollInterval
	finderPollInterval = 20 * time.Millisecond
	defer func() { finderPollInterval = old }()
	f := newFixture(t)
	f.get("/api/finder", nil, nil)
	ch := f.api.eventHub().subscribe()
	defer f.api.eventHub().unsubscribe(ch)
	sfl := filepath.Join(f.api.opts.ConfigDir, "finder", "FavoriteItems.sfl3")
	touch := func(d time.Duration) {
		t.Helper()
		at := time.Now().Add(d)
		if err := os.Chtimes(sfl, at, at); err != nil {
			t.Fatal(err)
		}
	}
	// no page watches (every window hidden): the poller waits
	touch(time.Hour)
	expectNoEvent(t, ch, "finder", 300*time.Millisecond)
	// a page watches again: the change is reported
	f.api.watchHub().setPage("p", []string{f.root}, time.Now())
	waitEvent(t, ch, "finder", 2*time.Second)
	touch(2 * time.Hour)
	waitEvent(t, ch, "finder", 2*time.Second)
}

func expectNoEvent(t *testing.T, ch chan []byte, typ string, d time.Duration) {
	t.Helper()
	deadline := time.After(d)
	for {
		select {
		case data := <-ch:
			var ev map[string]any
			json.Unmarshal(data, &ev)
			if ev["type"] == typ {
				t.Fatalf("unexpected %s event: %s", typ, data)
			}
		case <-deadline:
			return
		}
	}
}

type tagsResp struct {
	Tags   map[string][]finder.Tag `json:"tags"`
	Errors map[string]string       `json:"errors"`
	Error  string                  `json:"error"`
}

func TestTagsAPI(t *testing.T) {
	f := newFixture(t)
	a := f.write("a.txt", "x")
	b := f.mkdir("dir")
	finder.SetTagTestMode(true)
	if err := finder.WriteTags(a, nil); err != nil {
		t.Fatal(err)
	}
	if err := finder.WriteTags(a, []finder.Tag{{Name: "probe", Color: "red"}}); err != nil {
		t.Skipf("file system lacks user xattrs: %v", err)
	}
	finder.WriteTags(a, nil)

	ch := f.api.eventHub().subscribe()
	defer f.api.eventHub().unsubscribe(ch)
	var r tagsResp
	code := f.post("/api/tags/set", map[string]any{"paths": []string{a, b, filepath.Join(f.root, "missing")},
		"add": []finder.Tag{{Name: "Red", Color: "red"}, {Name: "Work", Color: "blue"}}}, &r)
	if code != 200 || len(r.Tags[a]) != 2 || len(r.Tags[b]) != 2 || r.Errors[filepath.Join(f.root, "missing")] == "" {
		t.Fatalf("%d %+v", code, r)
	}
	if ev := waitEvent(t, ch, "changed", time.Second); ev["dir"] != f.root {
		t.Fatalf("changed event %v", ev)
	}
	r = tagsResp{}
	f.post("/api/tags/set", map[string]any{"paths": []string{a}, "remove": []string{"red"}}, &r)
	if len(r.Tags[a]) != 1 || r.Tags[a][0].Name != "Work" {
		t.Fatalf("%+v", r)
	}
	r = tagsResp{}
	if code := f.post("/api/tags", map[string]any{"paths": []string{a, b}}, &r); code != 200 {
		t.Fatal(code)
	}
	if len(r.Tags[a]) != 1 || r.Tags[a][0].Color != "blue" || len(r.Tags[b]) != 2 {
		t.Fatalf("%+v", r)
	}
	if code := f.post("/api/tags", map[string]any{"paths": []string{}}, &r); code != 400 {
		t.Fatal(code)
	}
	if code := f.post("/api/tags/set", map[string]any{"paths": []string{a}}, &r); code != 400 {
		t.Fatal(code)
	}
	// Real attribute name is never touched in test mode.
	if finder.TagAttrName() != "user."+finder.TagXattr {
		t.Fatal(finder.TagAttrName())
	}
}
