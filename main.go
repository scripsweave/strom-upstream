// Strom - a Windows-Explorer-style file manager for macOS.
//
// A single binary serving an embedded web UI and a JSON file-system API on
// 127.0.0.1, opened in a chromeless browser app window.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"html"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"strom/internal/ai"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"strom/internal/appdirs"
	"strom/internal/cli"
	"strom/internal/fsapi"
	"strom/internal/mcp"
	"strom/internal/platform"
	"strom/web"
)

// version is the app version (also read by scripts/build-mac.sh).
const version = "1.2.0"

// build is the build number (CFBundleVersion), set by scripts/build-mac.sh
// with -ldflags "-X main.build=N".
var build = "0"

// indexCSP is the Content-Security-Policy of the UI page.
const indexCSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self'; frame-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; " + fsapi.UICSPHardening

// treePage is the one page that may be framed, and only by Strom itself.
const treePage = "tree/index.html"

// treeTestFlag is a script of the tree page that is empty unless the engine
// runs with --test; treeTestMode is set once in main, before serving.
const treeTestFlag = "tree/testflag.js"

var treeTestMode = false

// treeCSP is indexCSP with frame-ancestors 'self' and no frames of its own.
const treeCSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'none'; frame-ancestors 'self'; " + fsapi.UICSPHardening

func main() {
	showVersion := flag.Bool("version", false, "print the version and exit")
	port := flag.Int("port", 0, "port to listen on (0 = random)")
	start := flag.String("start", "~", "initial folder (default: home)")
	noBrowser := flag.Bool("no-browser", false, "do not open a browser window")
	testMode := flag.Bool("test", false, "test mode: open/reveal/terminal are no-ops, trash goes to $STROM_TRASH")
	idle := flag.Duration("idle", 90*time.Second, "exit after no /api/ping and no open /api/events stream for this long (0 disables; default 0 with --no-browser)")
	shell := flag.Bool("shell", false, "run as the server of the native Strom.app window: no browser, stable port, exit when stdin closes")
	reveal := flag.Bool("reveal", false, "CLI: show the given file selected in the running Strom window")
	mcpMode := flag.Bool("mcp", false, "run as an MCP server on stdio for Claude and other agents (DESIGN §19.7)")
	flag.Usage = func() {
		fmt.Fprintf(flag.CommandLine.Output(), "usage: strom [flags] [--reveal] [path]\n\n"+
			"With a path (or --reveal) an already running Strom opens it in a new tab;\n"+
			"otherwise a new window starts there.\n\nflags:\n")
		flag.PrintDefaults()
	}
	flag.Parse()
	// Invoked as `strom-cli` (symlink in the bundle / on PATH) without a
	// path: behave like `strom .` so the current folder opens in Strom.
	if filepath.Base(os.Args[0]) == "strom-cli" && flag.NArg() == 0 && !*reveal && !*showVersion {
		_ = flag.CommandLine.Parse(append(os.Args[1:], "."))
	}
	if *showVersion {
		fmt.Println(version)
		return
	}
	// Language models and agents are experimental: only a build made with STROM_EXPERIMENTAL=1 has them.
	ai.ModelsAllowed = fsapi.Experimental
	if *mcpMode && !fsapi.Experimental() {
		fmt.Fprintln(os.Stderr, "strom: agents (MCP) are not part of this build of Strom")
		os.Exit(2)
	}
	if *mcpMode {
		// MCP over stdio: stdout carries only protocol messages (§19.15).
		os.Exit(mcp.Main(mcp.Config{Version: version, ConfigDir: cliConfigDir(*testMode), TestMode: *testMode}))
	}

	idleSet, portSet, startSet := false, false, false
	flag.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "idle":
			idleSet = true
		case "port":
			portSet = true
		case "start":
			startSet = true
		}
	})
	if *shell {
		// The native app (Strom.app/Contents/MacOS/Strom) owns the window and
		// our lifetime: no browser, no idle exit, quit when its pipe closes.
		*noBrowser = true
	}
	if *noBrowser && !idleSet {
		*idle = 0
	}

	logger := log.New(os.Stderr, "strom: ", log.LstdFlags)

	home, err := os.UserHomeDir()
	if err != nil {
		home = "/"
	}

	// A normal app launch uses a stable port (localStorage is per origin, so
	// tabs and settings survive restarts) and is single-instance.
	stable := !portSet && (!*noBrowser || *shell) && !*testMode

	// CLI mode: hand the path over to a running instance, if any.
	var startEvent map[string]any
	if flag.NArg() > 0 || *reveal {
		cmd, target, forwarded, rejected := forwardToInstance(cliConfigDir(*testMode), *reveal, flag.Arg(0), home)
		if rejected != nil {
			// A running Strom refused the request (e.g. the path does not
			// exist): report it, never start a second instance (QA2-08).
			fmt.Fprintf(os.Stderr, "strom: %v\n", rejected)
			os.Exit(1)
		}
		if forwarded {
			return
		}
		// Not running: from inside a native Strom.app, start the app itself
		// (macOS passes the folder to it) instead of a browser window.
		if !*shell && !*testMode {
			if bundle := nativeBundle(); bundle != "" {
				if err := exec.Command("open", "-a", bundle, target).Run(); err == nil {
					return
				}
			}
		}
		*start, startEvent = fallbackStart(cmd, target)
		startSet = true
	}

	// Per-user locations (§12.1): app data, caches, logs, preferences.
	configDir := fsapi.DefaultConfigDir()
	treeTestMode = *testMode
	if *testMode {
		configDir = os.Getenv("STROM_CONFIG")
		if configDir == "" {
			if configDir, err = os.MkdirTemp("", "strom-config-"); err != nil {
				logger.Fatalf("config dir: %v", err)
			}
		}
	}
	dirs := appdirs.Default("")
	if *testMode {
		dirs = appdirs.Default(configDir)
	}
	dirs.AppSupport = configDir // the same folder the CLI looks in
	if err := appdirs.SecureAppSupport(configDir); err != nil {
		logger.Printf("app data folder: %v", err)
	}
	var logFile *appdirs.LogWriter
	logger, logFile = openLogger(dirs.LogFile(), logger)
	if logFile != nil {
		defer logFile.Close()
	}
	logger.Printf("Strom %s (build %s) starting", version, build)
	fsapi.AppVersion, fsapi.AppBuild = version, build
	fsapi.SetAppLogger(logger)

	// STROM_SETTINGS_FILE=1 (tests) keeps the settings in configDir instead of the defaults domain
	useDefaults := runtime.GOOS == "darwin" && !*testMode && os.Getenv("STROM_SETTINGS_FILE") != "1"
	settings := fsapi.NewSettings(fsapi.NewSettingsStore(configDir, useDefaults), configDir)
	if !startSet {
		// New window target from Settings › General (newWindow).
		eff, err := settings.Effective()
		if err != nil {
			logger.Printf("settings: %v", err)
			eff = fsapi.SettingsDefaults()
		}
		*start = fsapi.StartFolder(eff, home)
	}

	startDir, err := fsapi.ExpandPath(*start, home)
	if err != nil || !isDir(startDir) {
		logger.Printf("start folder is not a directory, using home")
		startDir = home
	}

	// Plain launch while Strom already runs: open a new tab there instead.
	if stable && !*shell && flag.NArg() == 0 && !*reveal {
		if _, _, ok, _ := forwardToInstance(cliConfigDir(*testMode), false, startDir, home); ok {
			return
		}
	}

	token := newToken()

	ln, err := listen(stable, *port)
	if err != nil {
		logger.Fatalf("listen: %v", err)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port

	var lastPing atomic.Int64
	lastPing.Store(time.Now().UnixNano())
	var pinged atomic.Bool

	api := fsapi.New(fsapi.Options{
		Platform:  platform.New(*testMode, logger),
		Home:      home,
		ConfigDir: configDir,
		// Strom reads no folder (Strom Mind, Tree, Net) until the owner has chosen folders. The smoke
		// scripts' test mode starts with Documents, Desktop and Downloads as if he had chosen them,
		// unless STROM_TEST_PICK=1 asks for the app's real first start.
		PickFolders: !*testMode || os.Getenv("STROM_TEST_PICK") == "1",
		OnPing: func() {
			pinged.Store(true)
			lastPing.Store(time.Now().UnixNano())
		},
	})
	api.SetDirs(dirs)
	api.SetSettings(settings)

	static, err := fs.Sub(web.Static, "static")
	if err != nil {
		logger.Fatalf("embedded UI: %v", err)
	}

	mux := http.NewServeMux()
	mux.Handle("/api/", api)
	mux.Handle("/", staticHandler(static, token, startDir))

	srv := &http.Server{
		Handler:           fsapi.Guard(token, actualPort, mux),
		ReadHeaderTimeout: 10 * time.Second,
	}

	if startEvent != nil {
		api.QueueEvent(startEvent)
	}

	// instance.json lets `strom <path>` talk to this server.
	pid := os.Getpid()
	if _, err := cli.WriteIfFree(configDir, cli.Instance{Port: actualPort, Token: token, PID: pid}, time.Second); err != nil {
		logger.Printf("instance file: %v", err)
	}
	var cleanupOnce sync.Once
	cleanup := func() { cleanupOnce.Do(func() { api.Close(); cli.Remove(configDir, pid) }) }
	defer cleanup()
	// "Quit Strom" in the UI (App Review 2.4.5(iii)): stop immediately.
	api.SetQuitHandler(func() {
		logger.Printf("quit requested, exiting")
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		srv.Shutdown(ctx) // open SSE streams are cut after 1 s
		cancel()
		cleanup()
		os.Exit(0)
	})
	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	go func() {
		s := <-sigs
		logger.Printf("received %v, exiting", s)
		cleanup()
		os.Exit(0)
	}()

	url := fmt.Sprintf("http://127.0.0.1:%d/", actualPort)
	fmt.Fprintf(os.Stdout, "STROM_URL=%s\n", url)
	os.Stdout.Sync()

	if *idle > 0 {
		go watchIdle(*idle, &lastPing, &pinged, logger, func() bool { return api.EventClients() > 0 }, func() { cleanup(); os.Exit(0) })
	}

	if *shell {
		// The native app reads our stdout: ask it to show its window when a
		// CLI request arrives while no page is connected (QA2-09), and exit
		// when the app goes away (its end of our stdin closes).
		api.SetWindowLauncher(func() {
			fmt.Fprintln(os.Stdout, "STROM_SHOW")
			os.Stdout.Sync()
		})
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			logger.Printf("native app closed the pipe, exiting")
			cleanup()
			os.Exit(0)
		}()
	}

	if !*noBrowser {
		// A CLI request while no window is connected opens a new one (QA2-09).
		api.SetWindowLauncher(func() {
			if err := platform.LaunchBrowser(url, logger); err != nil {
				logger.Printf("could not open browser: %v", err)
			}
		})
		go func() {
			if err := platform.LaunchBrowser(url, logger); err != nil {
				logger.Printf("could not open browser: %v (open %s manually)", err, url)
			}
		}()
	}

	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		cleanup()
		logger.Fatalf("serve: %v", err)
	}
}

// openLogger switches logging to the rotating log file (§12.1: 1 MB × 3,
// tokens redacted). When stderr is a terminal the log is mirrored there.
// On failure the fallback logger (stderr) is kept.
func openLogger(path string, fallback *log.Logger) (*log.Logger, *appdirs.LogWriter) {
	lw, err := appdirs.OpenLog(path)
	if err != nil {
		fallback.Printf("log file: %v", err)
		return fallback, nil
	}
	var w io.Writer = lw
	if fi, err := os.Stderr.Stat(); err == nil && fi.Mode()&os.ModeCharDevice != 0 {
		w = io.MultiWriter(lw, appdirs.RedactWriter{W: os.Stderr})
	}
	return log.New(w, "", log.LstdFlags), lw
}

// stablePorts are tried in order for a normal app launch.
var stablePorts = []int{47321, 47322, 47323, 47324, 47325, 47326, 47327, 47328, 47329, 47330}

// listen opens 127.0.0.1:port; with stable it tries stablePorts first and
// falls back to a random port.
func listen(stable bool, port int) (net.Listener, error) {
	if stable {
		for _, p := range stablePorts {
			if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p)); err == nil {
				return ln, nil
			}
		}
		port = 0
	}
	return net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
}

// cliConfigDir is where instance.json is looked up: $STROM_CONFIG when set
// (the smoke test runs `strom <path>` without --test), else the user config
// dir. In --test mode without $STROM_CONFIG the server uses a private temp
// dir, so there is nothing to find ("").
func cliConfigDir(testMode bool) string {
	if d := os.Getenv("STROM_CONFIG"); d != "" {
		return d
	}
	if testMode {
		return ""
	}
	return fsapi.DefaultConfigDir()
}

// forwardToInstance resolves the CLI target (relative to the working
// directory, ~ expanded) and sends it to a live instance. It returns the
// remote command, the absolute target and whether the instance took over.
// rejected is non-nil when an instance is running but refused the request.
func forwardToInstance(configDir string, reveal bool, arg, home string) (cmd, target string, ok bool, rejected error) {
	cmd = "open"
	if reveal {
		cmd = "reveal"
	}
	if arg == "" {
		arg = "."
	}
	target, err := fsapi.ExpandPath(arg, home)
	if err != nil {
		return cmd, arg, false, nil
	}
	if configDir == "" {
		return cmd, target, false, nil
	}
	err = cli.Forward(configDir, cmd, target, 3*time.Second)
	var rej *cli.RejectedError
	if errors.As(err, &rej) {
		return cmd, target, false, rej
	}
	return cmd, target, err == nil, nil
}

// fallbackStart returns the --start folder for a new instance when no
// running one took the CLI request, plus an event that selects the file
// once the window connects (nil when target is simply a folder to open).
func fallbackStart(cmd, target string) (string, map[string]any) {
	fi, err := os.Stat(target)
	if err != nil {
		return filepath.Dir(target), nil
	}
	if fi.IsDir() && cmd == "open" {
		return target, nil
	}
	return filepath.Dir(target), map[string]any{"type": "reveal", "path": target}
}

// watchIdle exits the process when no ping arrived within idle. Before the
// first ping a longer grace period (at least 60 s) applies so a slow browser
// start does not kill the server. While alive() reports true (an open SSE
// stream) the timer is paused, so a minimized window whose JS timers Chrome
// throttles does not lose its server.
func watchIdle(idle time.Duration, lastPing *atomic.Int64, pinged *atomic.Bool, logger *log.Logger, alive func() bool, exit func()) {
	tick := min(idle/4, time.Second)
	if tick <= 0 {
		tick = 100 * time.Millisecond
	}
	for range time.Tick(tick) {
		if alive != nil && alive() {
			lastPing.Store(time.Now().UnixNano())
			pinged.Store(true)
			continue
		}
		limit := idle
		if !pinged.Load() {
			limit = max(idle, 60*time.Second)
		}
		if time.Since(time.Unix(0, lastPing.Load())) > limit {
			logger.Printf("no heartbeat for %s, exiting", limit)
			exit()
			return
		}
	}
}

func newToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		log.Fatalf("token: %v", err)
	}
	return hex.EncodeToString(b)
}

func isDir(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

var (
	headTag       = regexp.MustCompile(`(?i)<head(\s[^>]*)?>`)
	existingMetas = regexp.MustCompile(`(?is)<meta\s[^>]*name\s*=\s*["']?strom-(token|start)["']?[^>]*>`)
)

// injectMeta removes any existing strom-token/strom-start meta tags and
// inserts fresh ones right after <head>.
func injectMeta(page []byte, token, start string) []byte {
	page = existingMetas.ReplaceAll(page, nil)
	metas := []byte(fmt.Sprintf(`<meta name="strom-token" content="%s"><meta name="strom-start" content="%s">`,
		html.EscapeString(token), html.EscapeString(start)))
	if loc := headTag.FindIndex(page); loc != nil {
		out := make([]byte, 0, len(page)+len(metas))
		out = append(out, page[:loc[1]]...)
		out = append(out, metas...)
		return append(out, page[loc[1]:]...)
	}
	return append(metas, page...)
}

var contentTypes = map[string]string{
	".html":  "text/html; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".mjs":   "text/javascript; charset=utf-8",
	".json":  "application/json; charset=utf-8",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".ico":   "image/x-icon",
	".woff2": "font/woff2",
	".txt":   "text/plain; charset=utf-8",
}

func contentType(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if ct, ok := contentTypes[ext]; ok {
		return ct
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		return ct
	}
	return "application/octet-stream"
}

func noCache(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Expires", "0")
}

// staticHandler serves the embedded UI; index.html gets the token and start
// folder injected.
func staticHandler(static fs.FS, token, start string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if name == "" {
			name = "index.html"
		}
		data, err := fs.ReadFile(static, name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if name == treeTestFlag {
			// The tree lets its tests look inside only when the engine itself runs in test mode
			// (--test: private folders, nothing opens). In the app this file is always empty.
			data = nil
			if treeTestMode {
				data = []byte("window.__STROM_TEST = true;\n")
			}
		}
		if name == "index.html" {
			data = injectMeta(data, token, start)
		}
		noCache(w)
		w.Header().Set("Content-Type", contentType(name))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		if strings.HasSuffix(name, ".html") {
			w.Header().Set("Content-Security-Policy", indexCSP)
		}
		if name == treePage {
			// the tree view is shown inside Strom's own window, in a frame of the same origin, and nowhere else
			w.Header().Set("X-Frame-Options", "SAMEORIGIN")
			w.Header().Set("Content-Security-Policy", treeCSP)
		}
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(data))
	})
}

// nativeBundle returns the path of the enclosing Strom.app when it contains
// the native window app (Contents/MacOS/Strom next to this binary), else "".
func nativeBundle() string {
	if runtime.GOOS != "darwin" {
		return ""
	}
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if r, err := filepath.EvalSymlinks(exe); err == nil {
		exe = r
	}
	macos := filepath.Dir(exe)
	app := filepath.Dir(filepath.Dir(macos))
	if filepath.Base(filepath.Dir(macos)) != "Contents" || !strings.HasSuffix(app, ".app") {
		return ""
	}
	self, err1 := os.Stat(exe)
	shellBin, err2 := os.Stat(filepath.Join(macos, "Strom"))
	if err1 != nil || err2 != nil || os.SameFile(self, shellBin) || shellBin.Mode()&0o111 == 0 {
		return "" // case-insensitive FS: "Strom" may just be this binary
	}
	return app
}
