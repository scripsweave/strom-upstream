//go:build darwin && cgo

package fsapi

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The FSEvents edit watcher alone (no kqueue): in-place edits of a watched
// folder's files are reported, nothing else is.
func TestFSEventsEditWatcher(t *testing.T) {
	// t.TempDir is below /var/folders, a symlink to /private/var: FSEvents
	// reports the real path, the watcher must map it back.
	dir := filepath.Join(t.TempDir(), "watched")
	deep := filepath.Join(dir, "sub", "deeper")
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "a.txt")
	os.WriteFile(file, []byte("hello"), 0o644)
	os.WriteFile(filepath.Join(deep, "b.txt"), []byte("hello"), 0o644)
	time.Sleep(1500 * time.Millisecond) // let FSEvents deliver the setup before the stream exists

	got := make(chan string, 16)
	w := newEditWatcher(func(d string) { got <- d })
	defer w.close()
	w.set([]string{dir})

	expectNone := func(what string, d time.Duration) {
		t.Helper()
		select {
		case e := <-got:
			t.Fatalf("%s: unexpected change %s", what, e)
		case <-time.After(d):
		}
	}
	expectNone("idle", 2500*time.Millisecond)

	// a deeper folder changes: not this folder's listing
	f, _ := os.OpenFile(filepath.Join(deep, "b.txt"), os.O_WRONLY, 0)
	f.WriteAt([]byte("HELLO"), 0)
	f.Close()
	expectNone("deep edit", 2500*time.Millisecond)

	// in place, same size: only the mtime changes
	f, err := os.OpenFile(file, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	f.WriteAt([]byte("HELLO"), 0)
	f.Close()
	select {
	case e := <-got:
		if e != dir {
			t.Fatalf("change reported for %s, want %s", e, dir)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("in-place edit not reported")
	}
	expectNone("after the edit", 2500*time.Millisecond)

	// released folders are not reported any more
	w.set(nil)
	f, _ = os.OpenFile(file, os.O_WRONLY, 0)
	f.WriteAt([]byte("hello"), 0)
	f.Close()
	expectNone("released", 2500*time.Millisecond)
}
