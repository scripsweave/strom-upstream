//go:build darwin && cgo

package fsapi

// FSEvents edit watcher (DESIGN §15.2): catches in-place edits in watched
// folders, which kqueue on a folder does not report. FSEvents delivers
// folder-level events, coalesced over fseventsLatency, for everything below
// the watched folders; only events for a watched folder itself count, and a
// folder is emitted only when its signature (watch_poll.go) changed. So
// Strom reads a folder only when the system says something in it changed,
// and sleeps while nothing does.

/*
#cgo LDFLAGS: -framework CoreServices
#include <CoreServices/CoreServices.h>
#include <dispatch/dispatch.h>
#include <stdlib.h>

extern void stromFSEvents(uintptr_t id, size_t n, char **paths, FSEventStreamEventFlags *flags);

static dispatch_queue_t strom_fs_queue(void) {
	static dispatch_queue_t q;
	static dispatch_once_t once;
	dispatch_once(&once, ^{ q = dispatch_queue_create("strom.watch.fsevents", DISPATCH_QUEUE_SERIAL); });
	return q;
}

static void strom_fs_callback(ConstFSEventStreamRef stream, void *info, size_t n, void *paths,
		const FSEventStreamEventFlags flags[], const FSEventStreamEventId ids[]) {
	stromFSEvents((uintptr_t)info, n, (char **)paths, (FSEventStreamEventFlags *)flags);
}

// strom_fs_start watches paths (UTF-8) and returns the running stream, or
// NULL when FSEvents refuses.
static FSEventStreamRef strom_fs_start(uintptr_t id, char **paths, int n, double latency) {
	CFMutableArrayRef arr = CFArrayCreateMutable(NULL, n, &kCFTypeArrayCallBacks);
	if (!arr) return NULL;
	for (int i = 0; i < n; i++) {
		CFStringRef s = CFStringCreateWithCString(NULL, paths[i], kCFStringEncodingUTF8);
		if (s) { CFArrayAppendValue(arr, s); CFRelease(s); }
	}
	FSEventStreamContext ctx = {0, (void *)id, NULL, NULL, NULL};
	FSEventStreamRef st = FSEventStreamCreate(NULL, strom_fs_callback, &ctx, arr,
		kFSEventStreamEventIdSinceNow, latency, kFSEventStreamCreateFlagNone);
	CFRelease(arr);
	if (!st) return NULL;
	FSEventStreamSetDispatchQueue(st, strom_fs_queue());
	if (!FSEventStreamStart(st)) {
		FSEventStreamInvalidate(st);
		FSEventStreamRelease(st);
		return NULL;
	}
	return st;
}

static void strom_fs_noop(void *ctx) {}

// strom_fs_stop stops the stream and waits until a callback that is
// already running has returned. Never call it from the callback.
static void strom_fs_stop(FSEventStreamRef st) {
	FSEventStreamStop(st);
	FSEventStreamInvalidate(st);
	dispatch_sync_f(strom_fs_queue(), NULL, strom_fs_noop);
	FSEventStreamRelease(st);
}
*/
import "C"

import (
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unsafe"
)

// fseventsLatency coalesces events: at most one delivery per second, however
// busy the watched trees are.
const fseventsLatency = 1.0

// FSEvents flags that mean "rescan everything" (events were coalesced into
// a parent, or dropped).
const fseventsRescan = C.kFSEventStreamEventFlagMustScanSubDirs |
	C.kFSEventStreamEventFlagUserDropped | C.kFSEventStreamEventFlagKernelDropped

// fseventsBatch is one delivery: folder paths, or rescan.
type fseventsBatch struct {
	paths  []string
	rescan bool
}

var (
	fseventsMu      sync.Mutex
	fseventsNext    uintptr = 1
	fseventsWatches         = map[uintptr]*fseventsWatcher{}
)

type fseventsWatcher struct {
	sigs    *dirPoller // signatures, compared on events only
	id      uintptr
	volumes string // volumesRoot when created: never streamed

	mu     sync.Mutex
	stream C.FSEventStreamRef
	paths  []string            // the running stream's paths (sorted)
	byReal map[string][]string // real (and lower-cased real) path -> watched folders
	closed bool

	batches chan fseventsBatch
	stop    chan struct{}
	done    chan struct{}
}

func newEditWatcher(emit func(string)) editWatcher {
	watchTunablesMu.RLock() // tests swap volumesRoot under this lock
	volumes := filepath.Clean(volumesRoot)
	watchTunablesMu.RUnlock()
	w := &fseventsWatcher{
		volumes: volumes,
		sigs:    newDirPoller(emit, watchPollEntries, 0),
		byReal:  map[string][]string{},
		batches: make(chan fseventsBatch, 64),
		stop:    make(chan struct{}),
		done:    make(chan struct{}),
	}
	fseventsMu.Lock()
	w.id = fseventsNext
	fseventsNext++
	fseventsWatches[w.id] = w
	fseventsMu.Unlock()
	go w.loop()
	return w
}

// deliver is called on the FSEvents queue; it must not block.
func (w *fseventsWatcher) deliver(b fseventsBatch) {
	select {
	case w.batches <- b:
	default:
		// the worker is behind: one rescan covers whatever was dropped
		select {
		case w.batches <- fseventsBatch{rescan: true}:
		default:
		}
	}
}

func (w *fseventsWatcher) loop() {
	defer close(w.done)
	for {
		select {
		case <-w.stop:
			return
		case b := <-w.batches:
			w.handle(b)
		}
	}
}

func (w *fseventsWatcher) handle(b fseventsBatch) {
	if b.rescan {
		w.sigs.pollOnce()
		return
	}
	seen := map[string]bool{}
	var dirs []string
	w.mu.Lock()
	for _, p := range b.paths {
		p = filepath.Clean(p)
		ds, ok := w.byReal[p]
		if !ok {
			ds = w.byReal[strings.ToLower(p)]
		}
		for _, d := range ds {
			if !seen[d] {
				seen[d] = true
				dirs = append(dirs, d)
			}
		}
	}
	w.mu.Unlock()
	if len(dirs) > 0 {
		w.sigs.check(dirs)
	}
}

func (w *fseventsWatcher) set(dirs []string) {
	w.sigs.set(dirs)
	byReal := map[string][]string{}
	var paths []string
	for _, d := range dirs {
		if d == w.volumes {
			continue // mounts only: kqueue covers it, and FSEvents would see every volume
		}
		real := d
		if r, err := filepath.EvalSymlinks(d); err == nil {
			real = r
		}
		if _, dup := byReal[real]; !dup {
			paths = append(paths, real)
		}
		byReal[real] = append(byReal[real], d)
		if low := strings.ToLower(real); low != real {
			byReal[low] = append(byReal[low], d)
		}
	}
	sort.Strings(paths)
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	w.byReal = byReal
	if equalStrings(paths, w.paths) {
		return
	}
	// start the new stream before stopping the old one, so no edit falls
	// into the gap (a duplicate is merged by the signature check)
	var next C.FSEventStreamRef
	if len(paths) > 0 {
		next = startFSEvents(w.id, paths)
		if next == nil {
			appLog("watch: FSEvents refused %d folders; in-place edits show at the next refresh", len(paths))
		}
	}
	if w.stream != nil {
		C.strom_fs_stop(w.stream)
	}
	w.stream, w.paths = next, paths
	if next == nil {
		w.paths = nil
	}
}

func startFSEvents(id uintptr, paths []string) C.FSEventStreamRef {
	cpaths := make([]*C.char, len(paths))
	for i, p := range paths {
		cpaths[i] = C.CString(p)
	}
	defer func() {
		for _, p := range cpaths {
			C.free(unsafe.Pointer(p))
		}
	}()
	arr := (**C.char)(C.malloc(C.size_t(len(cpaths)) * C.size_t(unsafe.Sizeof(cpaths[0]))))
	defer C.free(unsafe.Pointer(arr))
	copy(unsafe.Slice(arr, len(cpaths)), cpaths)
	return C.strom_fs_start(C.uintptr_t(id), arr, C.int(len(paths)), C.double(fseventsLatency))
}

func (w *fseventsWatcher) resync(dir string) { w.sigs.resync(dir) }

func (w *fseventsWatcher) close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	if w.stream != nil {
		C.strom_fs_stop(w.stream)
		w.stream, w.paths = nil, nil
	}
	w.mu.Unlock()
	fseventsMu.Lock()
	delete(fseventsWatches, w.id)
	fseventsMu.Unlock()
	close(w.stop)
	<-w.done
	w.sigs.close()
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
