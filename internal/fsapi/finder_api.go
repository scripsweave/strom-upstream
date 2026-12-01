package fsapi

// Finder setup adoption (DESIGN 11.2 as revised by 12): favorites, prefs,
// tags. The logic lives in internal/finder; this file only adapts it to
// HTTP.
//
//	GET  /api/finder            → finder.Snapshot
//	POST /api/finder/favorites  {"add":path} | {"remove":path} → {"ok":true,"favorites":[...]}
//	                            501 {"error":"Writing Finder favorites isn't supported on this Mac","canWrite":false}
//	POST /api/tags              {"paths":[...]} → {"tags":{path:[{"name","color"}]},"errors"?:{path:msg}}
//	POST /api/tags/set          {"paths":[...],"add":[{"name","color"}],"remove":["name"]} → same shape
//
// Events: {"type":"finder"} is broadcast when the favorites file changes
// (5 s mtime poller, started lazily by the first GET /api/finder) and after
// favorites/prefs writes.

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"strom/internal/finder"
	"strom/internal/platform"
)

// finderPollInterval is the favorites-file mtime poll period.
var finderPollInterval = 5 * time.Second

const maxTagPaths = 10000

type finderState struct {
	svc      *finder.Service
	pollOnce sync.Once
}

func init() {
	RegisterExtension(func(a *API, get, post func(string, http.HandlerFunc)) {
		get("/api/finder", a.finderGet)
		post("/api/finder/favorites", a.finderFavorites)
		post("/api/tags", a.tagsGet)
		post("/api/tags/set", a.tagsSet)
	})
	// settings.newWindow = "finder": open where Finder's "New Finder windows
	// show" points (macOS only; elsewhere the caller falls back to home).
	RegisterFinderNewWindow(func(home string) (string, bool) {
		if runtime.GOOS != "darwin" {
			return "", false
		}
		ctx, cancel := context.WithTimeout(context.Background(), finder.CommandTimeout)
		defer cancel()
		dir := finder.NewService(finder.Options{Home: home}).NewWindowTarget(ctx)
		return dir, dir != ""
	})
}

// finderUseSystem is turned off by the package's TestMain so that no test
// reads or writes the real Finder preferences of the person running them.
var finderUseSystem = true

func (a *API) finderTestMode() bool {
	if !finderUseSystem {
		return true
	}
	_, ok := a.opts.Platform.(*platform.Test)
	return ok
}

func (a *API) finderState() *finderState {
	return a.State("finder", func() any {
		o := finder.Options{Home: a.opts.Home}
		if a.finderTestMode() {
			o.TestDir = filepath.Join(a.opts.ConfigDir, "finder")
			finder.SetTagTestMode(true)
		}
		return &finderState{svc: finder.NewService(o)}
	}).(*finderState)
}

// FinderService exposes the shared finder.Service (e.g. for settings code).
func (a *API) FinderService() *finder.Service { return a.finderState().svc }

func (a *API) finderBroadcast() {
	a.eventHub().Broadcast(map[string]any{"type": "finder"})
}

// startFinderPoller checks the favorites every finderPollInterval while a
// window shows Strom (a page watches folders), and not at all while every
// window is hidden; it checks once when one shows again.
func (a *API) startFinderPoller(st *finderState) {
	st.pollOnce.Do(func() {
		last := st.svc.FavoritesStamp()
		interval := finderPollInterval // read here, not in the goroutine
		go func() {
			t := time.NewTimer(interval)
			defer t.Stop()
			for {
				<-t.C
				if a.closing.Load() {
					return
				}
				if active, wake := a.watchHub().activity(); !active {
					<-wake
				}
				if a.closing.Load() {
					return
				}
				cur := st.svc.FavoritesStamp()
				if cur != last {
					last = cur
					a.finderBroadcast()
				}
				t.Reset(interval)
			}
		}()
	})
}

func (a *API) finderGet(w http.ResponseWriter, r *http.Request) {
	st := a.finderState()
	a.startFinderPoller(st)
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	snap := st.svc.Snapshot(ctx)
	out := struct {
		finder.Snapshot
		// SettingsURL opens Full Disk Access when the favorites could not
		// be read for lack of permission.
		SettingsURL string `json:"settingsUrl,omitempty"`
	}{Snapshot: snap}
	if snap.FavoritesStatus == finder.StatusPermission {
		out.SettingsURL = FullDiskAccessURL
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *API) finderFavorites(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Add    string `json:"add"`
		Remove string `json:"remove"`
	}
	if err := decode(w, r, &req); err != nil {
		fail(w, err)
		return
	}
	if (req.Add == "") == (req.Remove == "") {
		writeErr(w, http.StatusBadRequest, "Send either \"add\" or \"remove\"")
		return
	}
	svc := a.finderState().svc
	var err error
	if req.Add != "" {
		p, perr := a.cleanPath(req.Add)
		if perr != nil {
			fail(w, perr)
			return
		}
		if _, serr := os.Stat(p); serr != nil {
			fail(w, serr)
			return
		}
		err = svc.AddFavorite(r.Context(), p)
	} else {
		p, perr := a.cleanPath(req.Remove)
		if perr != nil {
			fail(w, perr)
			return
		}
		err = svc.RemoveFavorite(r.Context(), p)
	}
	if errors.Is(err, finder.ErrWriteUnsupported) {
		resp := map[string]any{"error": finder.ErrWriteUnsupported.Error(), "canWrite": false}
		var we *finder.WriteError
		if errors.As(err, &we) && we.Detail != "" {
			resp["detail"] = we.Detail // A-10: the real reason (osascript error)
		}
		writeJSON(w, http.StatusNotImplemented, resp)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	a.finderBroadcast()
	favs, _, _ := svc.Favorites(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "favorites": favs})
}

type tagsReq struct {
	Paths  []string     `json:"paths"`
	Add    []finder.Tag `json:"add"`
	Remove []string     `json:"remove"`
}

func (a *API) tagPaths(w http.ResponseWriter, r *http.Request) (*tagsReq, bool) {
	var req tagsReq
	if err := decode(w, r, &req); err != nil {
		fail(w, err)
		return nil, false
	}
	if len(req.Paths) == 0 {
		writeErr(w, http.StatusBadRequest, "No paths given")
		return nil, false
	}
	if len(req.Paths) > maxTagPaths {
		writeErr(w, http.StatusBadRequest, "Too many paths")
		return nil, false
	}
	return &req, true
}

func tagsResponse(w http.ResponseWriter, tags map[string][]finder.Tag, errs map[string]string) {
	resp := map[string]any{"tags": tags}
	if len(errs) > 0 {
		resp["errors"] = errs
	}
	writeJSON(w, http.StatusOK, resp)
}

func tagErr(err error) string {
	if errors.Is(err, finder.ErrXattrUnsupported) {
		return "Tags aren't supported on this volume"
	}
	return errMessage(err)
}

func (a *API) tagsGet(w http.ResponseWriter, r *http.Request) {
	req, ok := a.tagPaths(w, r)
	if !ok {
		return
	}
	a.finderState() // ensures test-mode attribute naming
	tags := map[string][]finder.Tag{}
	errs := map[string]string{}
	for _, raw := range req.Paths {
		p, err := a.cleanPath(raw)
		if err != nil {
			errs[raw] = errMessage(err)
			continue
		}
		t, err := finder.ReadTags(p)
		if err != nil {
			errs[raw] = tagErr(err)
			continue
		}
		tags[raw] = t
	}
	tagsResponse(w, tags, errs)
}

func (a *API) tagsSet(w http.ResponseWriter, r *http.Request) {
	req, ok := a.tagPaths(w, r)
	if !ok {
		return
	}
	if len(req.Add) == 0 && len(req.Remove) == 0 {
		writeErr(w, http.StatusBadRequest, "Nothing to change: send \"add\" and/or \"remove\"")
		return
	}
	a.finderState()
	tags := map[string][]finder.Tag{}
	errs := map[string]string{}
	var dirs []string
	for _, raw := range req.Paths {
		p, err := a.cleanPath(raw)
		if err != nil {
			errs[raw] = errMessage(err)
			continue
		}
		t, err := finder.ChangeTags(p, req.Add, req.Remove)
		if err != nil {
			errs[raw] = tagErr(err)
			continue
		}
		tags[raw] = t
		dirs = append(dirs, filepath.Dir(p))
	}
	a.NotifyChanged(dirs...)
	tagsResponse(w, tags, errs)
}
