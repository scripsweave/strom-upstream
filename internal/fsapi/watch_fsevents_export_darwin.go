//go:build darwin && cgo

package fsapi

// The FSEvents callback into Go. It lives in its own file because a file
// with //export may only declare C in its preamble.

/*
#include <CoreServices/CoreServices.h>
*/
import "C"

import "unsafe"

//export stromFSEvents
func stromFSEvents(id C.uintptr_t, n C.size_t, paths **C.char, flags *C.FSEventStreamEventFlags) {
	fseventsMu.Lock()
	w := fseventsWatches[uintptr(id)]
	fseventsMu.Unlock()
	if w == nil || n == 0 {
		return
	}
	ps := unsafe.Slice(paths, int(n))
	fs := unsafe.Slice(flags, int(n))
	b := fseventsBatch{paths: make([]string, 0, int(n))}
	for i := range ps {
		if fs[i]&fseventsRescan != 0 {
			b.rescan = true
		}
		b.paths = append(b.paths, C.GoString(ps[i]))
	}
	if b.rescan {
		b.paths = nil
	}
	w.deliver(b)
}
