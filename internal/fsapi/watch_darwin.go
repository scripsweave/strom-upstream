//go:build darwin

package fsapi

// macOS backend (DESIGN §15.2): kqueue EVFILT_VNODE on every folder, opened
// with O_EVTONLY (doesn't keep volumes from unmounting), reports entries
// added/removed/renamed at once; the edit watcher (FSEvents, or a 2 s
// signature poll in builds without cgo) catches in-place edits, which change
// no folder vnode. Nothing here wakes up while nothing changes.

import (
	"sync"
	"syscall"
	"time"
)

// oEvtOnly is O_EVTONLY from <fcntl.h> (not in package syscall).
const oEvtOnly = 0x8000

const kqVnodeFlags = syscall.NOTE_WRITE | syscall.NOTE_DELETE | syscall.NOTE_RENAME |
	syscall.NOTE_EXTEND | syscall.NOTE_ATTRIB | syscall.NOTE_LINK | syscall.NOTE_REVOKE

const kqGoneFlags = syscall.NOTE_DELETE | syscall.NOTE_RENAME | syscall.NOTE_REVOKE

// editWatcher reports folders whose entries were edited in place.
type editWatcher interface {
	set(dirs []string)
	// resync stores dir's current state after another source reported it,
	// so the edit watcher doesn't report the same change again.
	resync(dir string)
	close()
}

// kqStopIdent identifies the EVFILT_USER event that ends the loop.
const kqStopIdent = 1

type kqueueBackend struct {
	kq   int
	emit func(string)
	poll editWatcher
	stop chan struct{}
	done chan struct{}

	mu      sync.Mutex
	fds     map[string]int
	byFD    map[int]string
	resyncs map[string]*time.Timer
}

// resyncLater stores dir's state for the edit watcher once the hub's
// debounce is over, when the page reloads the folder: a file still being
// written right after kqueue reported its creation is then not reported a
// second time as an edit.
func (b *kqueueBackend) resyncLater(d string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.resyncs == nil || b.resyncs[d] != nil {
		return
	}
	b.resyncs[d] = time.AfterFunc(watchDebounce, func() {
		b.mu.Lock()
		delete(b.resyncs, d)
		b.mu.Unlock()
		b.poll.resync(d)
	})
}

func newWatchBackend(emit func(string)) watchBackend {
	kq, err := syscall.Kqueue()
	if err != nil {
		appLog("watch: kqueue unavailable (%v), polling instead", err)
		return newPollBackend(emit, 0)
	}
	syscall.CloseOnExec(kq)
	var stopEv syscall.Kevent_t
	syscall.SetKevent(&stopEv, kqStopIdent, syscall.EVFILT_USER, syscall.EV_ADD|syscall.EV_CLEAR)
	if _, err := syscall.Kevent(kq, []syscall.Kevent_t{stopEv}, nil, nil); err != nil {
		syscall.Close(kq)
		appLog("watch: kqueue user event unavailable (%v), polling instead", err)
		return newPollBackend(emit, 0)
	}
	b := &kqueueBackend{kq: kq, emit: emit, stop: make(chan struct{}), done: make(chan struct{}),
		fds: map[string]int{}, byFD: map[int]string{}, resyncs: map[string]*time.Timer{}}
	b.poll = newEditWatcher(emit)
	go b.loop()
	return b
}

func (b *kqueueBackend) set(dirs []string) {
	b.poll.set(dirs)
	want := make(map[string]bool, len(dirs))
	for _, d := range dirs {
		want[d] = true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for d, fd := range b.fds {
		if !want[d] {
			b.dropLocked(d, fd)
		}
	}
	for d := range want {
		if _, ok := b.fds[d]; ok {
			continue
		}
		fd, err := syscall.Open(d, oEvtOnly|syscall.O_CLOEXEC, 0)
		if err != nil {
			continue // retried at the next set
		}
		var ev syscall.Kevent_t
		syscall.SetKevent(&ev, fd, syscall.EVFILT_VNODE, syscall.EV_ADD|syscall.EV_ENABLE|syscall.EV_CLEAR)
		ev.Fflags = kqVnodeFlags
		if _, err := syscall.Kevent(b.kq, []syscall.Kevent_t{ev}, nil, nil); err != nil {
			syscall.Close(fd)
			continue
		}
		b.fds[d] = fd
		b.byFD[fd] = d
	}
}

// dropLocked closes fd (which also removes its kevent).
func (b *kqueueBackend) dropLocked(d string, fd int) {
	delete(b.fds, d)
	delete(b.byFD, fd)
	syscall.Close(fd)
}

func (b *kqueueBackend) loop() {
	defer close(b.done)
	events := make([]syscall.Kevent_t, 64)
	for {
		// Blocks until a folder changes or close triggers kqStopIdent: no
		// timeout, so an idle Strom doesn't wake up here.
		n, err := syscall.Kevent(b.kq, nil, events, nil)
		if err != nil {
			if err == syscall.EINTR {
				continue
			}
			select {
			case <-b.stop:
				return
			case <-time.After(100 * time.Millisecond):
			}
			continue
		}
		var changed, resync []string
		b.mu.Lock()
		stop := false
		for i := 0; i < n; i++ {
			ev := events[i]
			if ev.Filter == syscall.EVFILT_USER {
				stop = true
				continue
			}
			if ev.Filter != syscall.EVFILT_VNODE {
				continue
			}
			fd := int(ev.Ident)
			d, ok := b.byFD[fd]
			if !ok {
				continue
			}
			changed = append(changed, d)
			resync = append(resync, d) // so the poll doesn't report it again
			if ev.Fflags&kqGoneFlags != 0 {
				if pd := parentDir(d); pd != "" {
					changed = append(changed, pd)
				}
				b.dropLocked(d, fd)
			}
		}
		b.mu.Unlock()
		if stop {
			return
		}
		for _, d := range resync {
			b.resyncLater(d)
		}
		for _, d := range changed {
			b.emit(d)
		}
	}
}

func (b *kqueueBackend) close() {
	close(b.stop)
	var ev syscall.Kevent_t
	syscall.SetKevent(&ev, kqStopIdent, syscall.EVFILT_USER, 0)
	ev.Fflags = syscall.NOTE_TRIGGER
	if _, err := syscall.Kevent(b.kq, []syscall.Kevent_t{ev}, nil, nil); err != nil {
		appLog("watch: could not stop the kqueue loop: %v", err)
	}
	<-b.done
	b.mu.Lock()
	for d, t := range b.resyncs {
		t.Stop()
		delete(b.resyncs, d)
	}
	b.resyncs = nil
	b.mu.Unlock()
	b.poll.close()
	b.mu.Lock()
	for d, fd := range b.fds {
		b.dropLocked(d, fd)
	}
	b.mu.Unlock()
	syscall.Close(b.kq)
}
