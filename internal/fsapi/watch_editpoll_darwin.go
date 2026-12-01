//go:build darwin && !cgo

package fsapi

// Builds without cgo (no FSEvents): a 2 s signature poll of the watched
// folders with ≤ 5 000 entries catches in-place edits. Release builds use
// FSEvents (watch_fsevents_darwin.go).
func newEditWatcher(emit func(string)) editWatcher {
	_, poll, _ := watchTunables()
	return newDirPoller(emit, watchPollEntries, poll)
}
