package fsapi

// Folder signatures. On macOS they tell the FSEvents edit watcher whether a
// reported folder really changed (and, in builds without cgo, are polled
// every 2 s to catch in-place edits, which kqueue on a folder does not
// report). On OSes without inotify/kqueue the 2 s poll is the whole backend.
// A folder's signature hashes the names, sizes, mtimes and modes of its
// entries.

import (
	"errors"
	"hash/fnv"
	"io"
	"io/fs"
	"os"
	"sort"
	"strconv"
	"sync"
	"time"
)

type pollSig struct {
	sum   uint64
	valid bool // false: too big to poll, or unreadable
	gone  bool // folder no longer exists (reported once)
}

type dirPoller struct {
	mu         sync.Mutex
	sigs       map[string]pollSig
	maxEntries int  // 0 = unlimited
	onDemand   bool // no own poll: only check (an event source reports changes)
	emit       func(string)
	stop       chan struct{}
	done       chan struct{}
	closeOnce  sync.Once
}

// newDirPoller polls every interval; with interval <= 0 it never polls by
// itself and only compares the folders passed to check.
func newDirPoller(emit func(string), maxEntries int, interval time.Duration) *dirPoller {
	p := &dirPoller{sigs: map[string]pollSig{}, maxEntries: maxEntries, emit: emit,
		stop: make(chan struct{}), done: make(chan struct{})}
	if interval > 0 {
		go p.loop(interval)
	} else {
		p.onDemand = true
		close(p.done)
	}
	return p
}

// dirSignature hashes dir's entries. ok is false when the folder has more
// than maxEntries entries or can't be read; gone reports that it vanished.
func dirSignature(dir string, maxEntries int) (sum uint64, ok, gone bool) {
	f, err := os.Open(dir)
	if err != nil {
		return 0, false, errors.Is(err, fs.ErrNotExist)
	}
	defer f.Close()
	n := -1
	if maxEntries > 0 {
		n = maxEntries + 1
	}
	des, err := f.ReadDir(n)
	if err != nil && len(des) == 0 && !errors.Is(err, io.EOF) {
		return 0, false, false
	}
	if maxEntries > 0 && len(des) > maxEntries {
		return 0, false, false
	}
	sort.Slice(des, func(i, j int) bool { return des[i].Name() < des[j].Name() })
	h := fnv.New64a()
	var buf []byte
	for _, de := range des {
		buf = append(buf[:0], de.Name()...)
		buf = append(buf, 0)
		if info, err := de.Info(); err == nil {
			buf = strconv.AppendInt(buf, info.Size(), 10)
			buf = append(buf, ' ')
			buf = strconv.AppendInt(buf, info.ModTime().UnixNano(), 10)
			buf = append(buf, ' ')
			buf = strconv.AppendUint(buf, uint64(info.Mode()), 10)
		}
		buf = append(buf, '\n')
		h.Write(buf)
	}
	return h.Sum64(), true, false
}

// set replaces the polled folders; new folders get their baseline now.
func (p *dirPoller) set(dirs []string) {
	want := make(map[string]bool, len(dirs))
	for _, d := range dirs {
		want[d] = true
	}
	p.mu.Lock()
	for d := range p.sigs {
		if !want[d] {
			delete(p.sigs, d)
		}
	}
	var added []string
	for d := range want {
		if _, ok := p.sigs[d]; !ok {
			added = append(added, d)
		}
	}
	p.mu.Unlock()
	for _, d := range added {
		sum, ok, gone := dirSignature(d, p.maxEntries)
		p.mu.Lock()
		p.sigs[d] = pollSig{sum: sum, valid: ok, gone: gone}
		p.mu.Unlock()
	}
}

// resync stores dir's current signature (after a change reported by
// another source) so the next poll doesn't report it again.
func (p *dirPoller) resync(dir string) {
	sum, ok, gone := dirSignature(dir, p.maxEntries)
	p.mu.Lock()
	if _, watched := p.sigs[dir]; watched {
		p.sigs[dir] = pollSig{sum: sum, valid: ok, gone: gone}
	}
	p.mu.Unlock()
}

func (p *dirPoller) loop(interval time.Duration) {
	defer close(p.done)
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-p.stop:
			return
		case <-t.C:
			p.pollOnce()
		}
	}
}

func (p *dirPoller) pollOnce() {
	p.check(p.dirs())
}

// dirs returns the watched folders.
func (p *dirPoller) dirs() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	dirs := make([]string, 0, len(p.sigs))
	for d := range p.sigs {
		dirs = append(dirs, d)
	}
	return dirs
}

// check compares the signatures of dirs (watched ones only) with the stored
// ones and emits the folders that changed.
func (p *dirPoller) check(dirs []string) {
	var changed []string
	for _, d := range dirs {
		select {
		case <-p.stop:
			return
		default:
		}
		sum, ok, gone := dirSignature(d, p.maxEntries)
		p.mu.Lock()
		old, watched := p.sigs[d]
		if watched {
			switch {
			case gone && !old.gone:
				changed = append(changed, d)
				if pd := parentDir(d); pd != "" {
					changed = append(changed, pd)
				}
			case !gone && old.gone:
				changed = append(changed, d)
			case ok && old.valid && sum != old.sum:
				changed = append(changed, d)
			case !ok && !gone && p.onDemand:
				// too big to compare (or unreadable): trust the event source
				changed = append(changed, d)
			}
			p.sigs[d] = pollSig{sum: sum, valid: ok, gone: gone}
		}
		p.mu.Unlock()
	}
	for _, d := range changed {
		p.emit(d)
	}
}

func (p *dirPoller) close() {
	p.closeOnce.Do(func() {
		close(p.stop)
		<-p.done
	})
}

// pollBackend is a watchBackend made of the poller alone.
type pollBackend struct{ p *dirPoller }

func newPollBackend(emit func(string), maxEntries int) watchBackend {
	return &pollBackend{newDirPoller(emit, maxEntries, func() time.Duration { _, p, _ := watchTunables(); return p }())}
}

func (b *pollBackend) set(dirs []string) { b.p.set(dirs) }
func (b *pollBackend) close()            { b.p.close() }
