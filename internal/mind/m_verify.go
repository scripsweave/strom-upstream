package mind

// Proposal safety (WP M): file stamps, content proof for destructive
// proposals and the re-check that runs again when a proposal is accepted.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Limits of the content proof. Files above the cap are never offered for the
// Trash as duplicates.
const (
	dupHashMaxSize = 256 << 20 // largest file that is hashed
	dupHashBudget  = 2 << 30   // bytes hashed in one generation run
	dupMaxFiles    = 3000      // files hashed in one generation run
)

// FileStamp is what a proposal knew about one target file when it was made.
// SHA256 is only set for proposals that offer to trash a file.
type FileStamp struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	Mtime  int64  `json:"mtime"` // unix ms
	SHA256 string `json:"sha256,omitempty"`
}

// FileResult is the outcome for one file of an accept (or of its re-check).
type FileResult struct {
	Path    string `json:"path"`
	OK      bool   `json:"ok"`
	Reason  string `json:"reason,omitempty"`
	NewPath string `json:"newPath,omitempty"`
}

// ErrStale: the proposal no longer matches the files; nothing was changed.
var ErrStale = errors.New("this suggestion is out of date")

// StaleError is returned by Accept when the re-check fails. It is a bad
// request (HTTP 400) and errors.Is(err, ErrStale) is true.
type StaleError struct {
	Reason string
	Files  []FileResult
}

func (e *StaleError) Error() string {
	return "This suggestion is out of date: " + e.Reason + ". Nothing was changed."
}
func (e *StaleError) Is(t error) bool { return t == ErrStale }
func (e *StaleError) Unwrap() error   { return &badRequestError{e.Error()} }

// hashRegular returns the SHA-256 of the regular file at path, which must
// have the given size. It never reads placeholders, links, devices or files
// above the cap, and fails when the file changes while it is read.
func hashRegular(path string, wantSize int64) (string, error) {
	lst, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if ok, why := mReadable(path, lst); !ok {
		return "", errors.New(why)
	}
	if lst.Size() != wantSize {
		return "", errors.New("the size changed")
	}
	if lst.Size() > dupHashMaxSize {
		return "", errors.New("is too large to compare")
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	fst, err := f.Stat()
	if err != nil || !os.SameFile(lst, fst) {
		return "", errors.New("changed while it was opened")
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, wantSize+1))
	if err != nil {
		return "", err
	}
	if n != wantSize {
		return "", errors.New("the size changed")
	}
	again, err := os.Lstat(path)
	if err != nil || again.Size() != lst.Size() || !again.ModTime().Equal(lst.ModTime()) {
		return "", errors.New("changed while it was read")
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// stampsLocked records size and mtime (from the index) of the file targets.
func (m *Mind) stampsLocked(p *Proposal) []FileStamp {
	var out []FileStamp
	for _, t := range p.Targets {
		if n := m.g.Nodes[t]; n != nil && n.Kind == KindFile && n.Path != "" {
			out = append(out, FileStamp{Path: n.Path, Size: n.Size, Mtime: n.Mtime})
		}
	}
	return out
}

func stampFor(stamps []FileStamp, path string) (FileStamp, bool) {
	for _, s := range stamps {
		if s.Path == path {
			return s, true
		}
	}
	return FileStamp{}, false
}

type checkTarget struct {
	id, path, kind, name string
	gone, missing        bool
	size, mtime          int64
}

// checkAccept re-checks everything a proposal relies on. nil: all good.
// The caller must not hold m.mu.
func (m *Mind) checkAccept(p *Proposal) *StaleError {
	if p.Kind == PropWatchFolder {
		return nil
	}
	m.mu.RLock()
	var ts []checkTarget
	for _, t := range p.Targets {
		n := m.g.Nodes[t]
		if n == nil {
			ts = append(ts, checkTarget{id: t, path: t, missing: true})
			continue
		}
		ts = append(ts, checkTarget{id: t, path: n.Path, kind: n.Kind, name: n.Name, gone: n.Gone != 0, size: n.Size, mtime: n.Mtime})
	}
	m.mu.RUnlock()

	var files []FileResult
	bad := ""
	fail := func(path, reason string) {
		files = append(files, FileResult{Path: path, Reason: reason})
		if bad == "" {
			bad = "“" + filepath.Base(path) + "” " + reason
		}
	}
	if strings.HasPrefix(p.CreatedBy, "agent") && (p.Kind == PropVersion || p.Kind == PropMerge) {
		return &StaleError{Reason: "agents may not propose to trash or merge"}
	}
	if p.Kind == PropMerge {
		return m.checkMerge(p, ts)
	}
	exemptScope := p.CreatedBy == "rule" && (p.Kind == PropPlace || p.Kind == PropName)
	var keepHash string
	var keepSize int64
	seenPath := map[string]bool{}
	for i, t := range ts {
		if p.Kind == PropVersion && t.path != "" {
			if seenPath[t.path] {
				fail(t.path, "is listed twice")
				continue
			}
			seenPath[t.path] = true
		}
		if t.missing || t.gone {
			fail(t.path, "no longer exists")
			continue
		}
		if t.kind != KindFile {
			files = append(files, FileResult{Path: t.path, OK: true})
			continue
		}
		if !exemptScope && !m.InScope(t.path) {
			fail(t.path, "is no longer in a folder Strom Mind may change")
			continue
		}
		fi, err := os.Lstat(t.path)
		if err != nil {
			fail(t.path, "no longer exists")
			continue
		}
		if !fi.Mode().IsRegular() {
			fail(t.path, "is no longer a regular file")
			continue
		}
		st, found := stampFor(p.Verify, t.path)
		if !found {
			if len(p.Verify) > 0 {
				fail(t.path, "is not the file the suggestion was made for")
				continue
			}
			if p.Kind == PropVersion {
				fail(t.path, "was not checked when the suggestion was made")
				continue
			}
			st = FileStamp{Path: t.path, Size: t.size, Mtime: t.mtime}
		}
		if fi.Size() != st.Size || fi.ModTime().UnixMilli() != st.Mtime {
			fail(t.path, "has changed since the suggestion was made")
			continue
		}
		if p.Kind == PropVersion {
			if st.SHA256 == "" {
				fail(t.path, "was not checked when the suggestion was made")
				continue
			}
			sum, err := hashRegular(t.path, st.Size)
			if err != nil {
				fail(t.path, "could not be compared ("+err.Error()+")")
				continue
			}
			if sum != st.SHA256 {
				fail(t.path, "has different content than when the suggestion was made")
				continue
			}
			if i == 0 {
				keepHash, keepSize = sum, st.Size
			} else if sum != keepHash || st.Size != keepSize {
				fail(t.path, "is not identical to the file that is kept")
				continue
			}
		}
		files = append(files, FileResult{Path: t.path, OK: true})
	}
	if p.Kind == PropVersion && len(ts) < 2 {
		fail("", "nothing to remove")
	}
	if p.Kind == PropPlace {
		d := p.Dest
		if fi, err := os.Stat(d); err != nil || !fi.IsDir() {
			fail(d, "the destination folder no longer exists")
		} else if !m.InScope(d) {
			fail(d, "the destination is no longer in a folder Strom Mind may change")
		}
	}
	if bad != "" {
		return &StaleError{Reason: bad, Files: files}
	}
	return nil
}

// dupMember is one file of a proven duplicate set.
type dupMember struct {
	ID, Path, Name string
	Size, Mtime    int64 // from the file system, mtime in ms
	Hash           string
	Gone           bool
}

// dupHashFile hashes a duplicate candidate (tests count the calls).
var dupHashFile = hashRegular

// dupHash is a remembered SHA-256 of a duplicate candidate, valid while
// the file has the same identity (dev+inode), size and mtime.
type dupHash struct {
	key         string
	size, mtime int64 // mtime in ns
	sum         string
}

// duplicateSets finds files that are byte-identical to another file in the
// same folder: same size and the same SHA-256. A file is read only when it
// is new or changed since the last run (dupCache); proposals runs every
// 15 min would otherwise re-read up to dupMaxFiles / dupHashBudget each
// time. Applying a proposal hashes the files again (verifyProposal). The
// first member of a set is the one to keep. Runs without m.mu held during IO.
func (m *Mind) duplicateSets() [][]dupMember {
	type cand struct{ id, path, name string }
	m.mu.RLock()
	groups := map[string][]cand{}
	for _, n := range m.g.Nodes {
		if n.Kind != KindFile || n.Gone != 0 || n.Size <= 0 || n.Size > dupHashMaxSize || n.Path == "" {
			continue
		}
		k := m.parentOf(n.ID) + "|" + itoa64(n.Size)
		groups[k] = append(groups[k], cand{n.ID, n.Path, n.Name})
	}
	m.mu.RUnlock()
	keys := make([]string, 0, len(groups))
	for k, g := range groups {
		if len(g) >= 2 {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	m.dupMu.Lock()
	defer m.dupMu.Unlock()
	old := m.dupCache
	next := map[string]dupHash{}
	defer func() {
		// keep what is still a candidate (also beyond this run's budget)
		for _, k := range keys {
			for _, c := range groups[k] {
				if _, done := next[c.path]; !done {
					if e, ok := old[c.path]; ok {
						next[c.path] = e
					}
				}
			}
		}
		m.dupCache = next
	}()
	var out [][]dupMember
	files, budget := 0, int64(0)
	for _, k := range keys {
		g := groups[k]
		sort.Slice(g, func(i, j int) bool { return g[i].id < g[j].id })
		byHash := map[string][]dupMember{}
		var order []string
		for _, c := range g {
			fi, err := os.Lstat(c.path)
			if err != nil || fi.Size() <= 0 {
				continue
			}
			id := fileKey(c.path, fi)
			sum := ""
			if e, ok := old[c.path]; ok && e.key == id && e.size == fi.Size() && e.mtime == fi.ModTime().UnixNano() {
				sum = e.sum
			} else {
				if files >= dupMaxFiles || budget+fi.Size() > dupHashBudget {
					continue // over this run's budget: only remembered hashes from here on
				}
				files++
				budget += fi.Size()
				if sum, err = dupHashFile(c.path, fi.Size()); err != nil {
					continue
				}
			}
			next[c.path] = dupHash{key: id, size: fi.Size(), mtime: fi.ModTime().UnixNano(), sum: sum}
			if _, ok := byHash[sum]; !ok {
				order = append(order, sum)
			}
			byHash[sum] = append(byHash[sum], dupMember{ID: c.id, Path: c.path, Name: c.name,
				Size: fi.Size(), Mtime: fi.ModTime().UnixMilli(), Hash: sum})
		}
		for _, sum := range order {
			if ms := byHash[sum]; len(ms) >= 2 {
				out = append(out, chooseKeep(ms))
			}
		}
	}
	return out
}

func itoa64(n int64) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

// chooseKeep orders a duplicate set: the file to keep first (a file whose
// name carries no copy or version marker is preferred, then the newest),
// the others newest first.
func chooseKeep(ms []dupMember) []dupMember {
	sort.Slice(ms, func(i, j int) bool {
		_, mi := versionParts(ms[i].Name)
		_, mj := versionParts(ms[j].Name)
		if mi != mj {
			return !mi
		}
		if ms[i].Mtime != ms[j].Mtime {
			return ms[i].Mtime > ms[j].Mtime
		}
		return ms[i].ID < ms[j].ID
	})
	return ms
}

// proveTargets hashes the targets of an externally made version proposal and
// returns the stamps when all are identical to the first (the kept) file.
func (m *Mind) proveTargets(targets []string) ([]FileStamp, error) {
	m.mu.RLock()
	var paths []string
	for _, t := range targets {
		n := m.resolveTargetLocked(t)
		if n == nil || n.Kind != KindFile || n.Gone != 0 {
			m.mu.RUnlock()
			return nil, errors.New("unknown target " + t)
		}
		paths = append(paths, n.Path)
	}
	m.mu.RUnlock()
	if len(paths) < 2 {
		return nil, errors.New("needs at least 2 targets")
	}
	var out []FileStamp
	seen := map[string]bool{}
	for i, p := range paths {
		if seen[p] {
			return nil, errors.New("the same file is listed twice")
		}
		seen[p] = true
		if !m.InScope(p) {
			return nil, errors.New("“" + filepath.Base(p) + "” is not in a folder Strom Mind may change")
		}
		fi, err := os.Lstat(p)
		if err != nil {
			return nil, errors.New("“" + filepath.Base(p) + "” no longer exists")
		}
		sum, err := hashRegular(p, fi.Size())
		if err != nil {
			return nil, errors.New("“" + filepath.Base(p) + "” could not be compared (" + err.Error() + ")")
		}
		if fi.Size() == 0 {
			return nil, errors.New("empty files are not proven duplicates")
		}
		st := FileStamp{Path: p, Size: fi.Size(), Mtime: fi.ModTime().UnixMilli(), SHA256: sum}
		if i > 0 && (st.SHA256 != out[0].SHA256 || st.Size != out[0].Size) {
			return nil, errors.New("only files with identical content can be offered for the Trash")
		}
		out = append(out, st)
	}
	return out, nil
}
