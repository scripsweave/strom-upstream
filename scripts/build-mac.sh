#!/usr/bin/env bash
# Builds dist/Strom.app (universal: Apple silicon + Intel), dist/Strom.dmg
# (macOS only), dist/Strom-mac.zip, dist/strom-linux-amd64 (for testing) and
# dist/SHA256SUMS.
#
# On a Mac with Xcode / Command Line Tools the app is NATIVE: a Swift AppKit
# shell (macos/Sources → Contents/MacOS/Strom) with its own window and menu
# bar runs the Go server (Contents/MacOS/strom-server --shell) in a WKWebView.
# With full Xcode the shell is built by xcodebuild (macos/Strom.xcodeproj,
# macOS 13+, includes the Shortcuts actions); with only the Command Line Tools
# or STROM_XCODEBUILD=0 by swiftc (macOS 12+, no Shortcuts actions).
# Elsewhere (or with STROM_NATIVE=0) the Go binary is the main executable and
# the UI opens in a Chrome/Edge app window or Safari.
#
# Signing (macOS only):
#   STROM_SIGN_IDENTITY="Developer ID Application: Name (TEAMID)"
#       → hardened runtime + secure timestamp (codesign --options runtime)
#   STROM_NOTARY_PROFILE=<notarytool keychain profile>   (needs the identity)
#       → xcrun notarytool submit --wait, then xcrun stapler staple
#   neither → ad-hoc signature (codesign -s -); on Linux signing is skipped.
# Build number (CFBundleVersion): $STROM_BUILD, else `git rev-list --count HEAD`,
# else the tracked BUILD file (source zip without git). Never 0.
# Also writes dist/BUILDINFO (versions of Strom, Go, Xcode / Command Line Tools).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

GO="${GO:-}"
if [[ -z "$GO" ]]; then
  if command -v go >/dev/null 2>&1; then GO="go"; else GO="/usr/local/go/bin/go"; fi
fi

# shellcheck source=scripts/lib-build.sh
. "$ROOT/scripts/lib-build.sh"
VERSION="$(strom_version "$ROOT")"
[[ -n "$VERSION" ]] || { echo "cannot read version from main.go" >&2; exit 1; }
BUILD="$(strom_build_number "$ROOT")" || exit 1
[[ "$BUILD" =~ ^[0-9]+(\.[0-9]+){0,2}$ && "$BUILD" != "0" ]] || { echo "STROM_BUILD must be a number above 0 (e.g. 42), got '$BUILD'" >&2; exit 1; }

DIST="$ROOT/dist"
APP="$DIST/Strom.app"
ZIP="$DIST/Strom-mac.zip"
LDFLAGS="-s -w -X main.build=$BUILD"
# Experimental features are left out of a normal build: language models (Ollama, Apple's on-device model, other
# model servers and cloud services), chat, the gardener, agents (MCP) and the Pilot (steering the tree with hands in
# front of the camera). No code for them is compiled into the window, the engine refuses their routes and never
# starts or asks a model, and the app asks macOS for no camera. STROM_EXPERIMENTAL=1 builds them in.
EXPERIMENTAL="${STROM_EXPERIMENTAL:-0}"
EXP_SWIFT=()
EXP_PLIST=""
EXP_ENT=""
if [[ "$EXPERIMENTAL" == "1" ]]; then
  LDFLAGS="$LDFLAGS -X strom/internal/fsapi.ExperimentalBuild=1"
  EXP_SWIFT=(-D STROM_EXPERIMENTAL -framework AVFoundation -framework Vision)
  EXP_PLIST=$'\t<key>NSCameraUsageDescription</key>\n\t<string>Pilot (experimental, off until you start it in the tree) watches your hands so you can steer the tree without touching it. The picture is analysed on this Mac and never stored or sent.</string>'
  EXP_ENT=$'\t<key>com.apple.security.device.camera</key>\n\t<true/>'
  echo "==> experimental features are built in (STROM_EXPERIMENTAL=1): language models, chat, agents, Pilot with the camera"
fi
IS_MAC=0
[[ "$(uname -s)" == "Darwin" ]] && IS_MAC=1

echo "==> Strom $VERSION (build $BUILD)"
echo "==> cleaning $DIST"
rm -rf "$APP" "$ZIP" "$DIST/Strom.dmg" "$DIST/strom-linux-amd64" "$DIST/SHA256SUMS" "$DIST/xcodebuild.log" \
  "$DIST/BUILDINFO" "$DIST/.entitlements.plist" "$DIST/.thin"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

# The macOS engine is built with cgo when clang is there (on a Mac): it then
# watches folders with FSEvents instead of polling them every 2 s for edits
# (DESIGN §15.2). clang links it, so the deployment target is set to the
# minimum Go itself sets (13.0) instead of this Mac's version.
ENGINE_CGO=0
if [[ $IS_MAC -eq 1 ]] && xcrun --find clang >/dev/null 2>&1; then
  ENGINE_CGO=1
fi
build() { # goos goarch output
  local cgo=0
  [[ "$1" == "darwin" ]] && cgo=$ENGINE_CGO
  echo "==> building $1/$2 -> ${3#$ROOT/}$([[ $cgo -eq 1 ]] && echo ' (cgo: FSEvents)')"
  CGO_ENABLED=$cgo MACOSX_DEPLOYMENT_TARGET=13.0 GOOS="$1" GOARCH="$2" \
    "$GO" build -trimpath -ldflags "$LDFLAGS" -o "$3" .
}

THIN="$DIST/.thin"
rm -rf "$THIN"; mkdir -p "$THIN"
build darwin arm64 "$THIN/strom-arm64"
build darwin amd64 "$THIN/strom-amd64"
build linux amd64 "$DIST/strom-linux-amd64"

# Native shell? Needs swiftc from Xcode / Command Line Tools (macOS only).
NATIVE=0
if [[ $IS_MAC -eq 1 && "${STROM_NATIVE:-1}" != "0" ]] && xcrun --find swiftc >/dev/null 2>&1; then
  NATIVE=1
fi
if [[ $NATIVE -eq 1 ]]; then
  SERVER_NAME="strom-server"   # must differ from "Strom" (case-insensitive APFS)
  MAIN_EXE="Strom"
  MIN_MACOS="12.0"
else
  SERVER_NAME="strom"
  MAIN_EXE="strom"
  MIN_MACOS="11.0"
  [[ $IS_MAC -eq 1 ]] && echo "    (no swiftc found or STROM_NATIVE=0: building the browser-window variant)"
fi

# Every executable in the bundle must be a real Mach-O file (scripts can't
# carry a hardened-runtime signature), so merge both architectures.
echo "==> creating universal binary Contents/MacOS/$SERVER_NAME"
if command -v lipo >/dev/null 2>&1; then
  lipo -create -output "$APP/Contents/MacOS/$SERVER_NAME" "$THIN/strom-arm64" "$THIN/strom-amd64"
else
  "$GO" run ./scripts/fatmerge -o "$APP/Contents/MacOS/$SERVER_NAME" "$THIN/strom-arm64" "$THIN/strom-amd64"
fi
chmod 755 "$APP/Contents/MacOS/$SERVER_NAME"

# In-app updates (Sparkle). Built in only when the native shell is built and a
# public EdDSA key is set (macos/sparkle-public-key, or STROM_SPARKLE_PUBLIC_KEY
# for a test). Without a key the app is exactly what it was before: no updater,
# no update check. STROM_UPDATES=0 leaves it out; STROM_REQUIRE_UPDATES=1 (the
# release script) fails the build instead of leaving it out.
UPDATES=0
SPARKLE_DIR=""
SPARKLE_PUBLIC_KEY="${STROM_SPARKLE_PUBLIC_KEY:-$(sed -e '/^[[:space:]]*#/d' -e 's/[[:space:]]//g' -e '/^$/d' "$ROOT/macos/sparkle-public-key" 2>/dev/null | head -1)}"
SPARKLE_FEED_URL="${STROM_SPARKLE_FEED_URL:-https://github.com/hub377/Strom/releases/latest/download/appcast.xml}"
updates_missing() { # reason
  if [[ "${STROM_REQUIRE_UPDATES:-0}" == "1" ]]; then echo "in-app updates are required but $1" >&2; exit 1; fi
  echo "    (in-app updates left out: $1)"
}
if [[ "${STROM_UPDATES:-1}" == "0" ]]; then
  updates_missing "STROM_UPDATES=0"
elif [[ $NATIVE -ne 1 ]]; then
  updates_missing "they need the native shell"
elif [[ -z "$SPARKLE_PUBLIC_KEY" ]]; then
  [[ "${STROM_REQUIRE_UPDATES:-0}" == "1" ]] && updates_missing "macos/sparkle-public-key has no key"
elif SPARKLE_DIR="$("$ROOT/scripts/fetch-sparkle.sh")"; then
  UPDATES=1
  echo "==> in-app updates: Sparkle from ${SPARKLE_DIR/#$HOME/~}, feed $SPARKLE_FEED_URL"
else
  updates_missing "Sparkle could not be downloaded (offline?)"
fi

if [[ $NATIVE -eq 1 ]]; then
  # The architecture of this Mac is required; the other one is best effort:
  # newer Command Line Tools ship Swift's back-deployment libraries for arm64
  # only, so an x86_64 slice may not link there (full Xcode usually can).
  HOST_ARCH="$(uname -m)"; [[ "$HOST_ARCH" == "arm64" ]] || HOST_ARCH="x86_64"
  OTHER_ARCH="x86_64"; [[ "$HOST_ARCH" == "arm64" ]] || OTHER_ARCH="arm64"
  SHELL_BUILT=""

  # v0.8 (DESIGN §17.1): with full Xcode build the shell with xcodebuild from
  # macos/Strom.xcodeproj, which also extracts the App Intents metadata
  # (Metadata.appintents) that makes the Shortcuts actions appear.
  # STROM_XCODEBUILD=0 forces the swiftc path.
  if [[ "${STROM_XCODEBUILD:-1}" != "0" ]] && xcodebuild -version >/dev/null 2>&1; then
    echo "==> compiling the native shell with xcodebuild ($(xcodebuild -version 2>/dev/null | head -1))"
    XC_DD="$THIN/xcode-dd"
    XC_LOG="$DIST/xcodebuild.log"
    : > "$XC_LOG"
    XC_EXP=()
    XC_SWIFT='OTHER_SWIFT_FLAGS=$(inherited)'
    XC_LD='OTHER_LDFLAGS=$(inherited)'
    if [[ "$EXPERIMENTAL" == "1" ]]; then
      XC_LD="$XC_LD -framework AVFoundation -framework Vision"
      if [[ -d "$(xcrun --sdk macosx --show-sdk-path 2>/dev/null)/System/Library/Frameworks/FoundationModels.framework" ]]; then XC_LD="$XC_LD -Wl,-weak_framework,FoundationModels"; fi
      XC_SWIFT="$XC_SWIFT -D STROM_EXPERIMENTAL"
    fi
    if [[ $UPDATES -eq 1 ]]; then
      XC_LD="$XC_LD -framework Sparkle"
      XC_SWIFT="$XC_SWIFT -D STROM_SPARKLE"
      XC_EXP+=("FRAMEWORK_SEARCH_PATHS=\$(inherited) $SPARKLE_DIR")
    fi
    XC_EXP+=("$XC_SWIFT" "$XC_LD")
    xc_build() {   # universal first; a future Xcode without x86_64 still gets Shortcuts actions
      xcodebuild -project macos/Strom.xcodeproj -scheme Strom -configuration Release \
        -derivedDataPath "$XC_DD" ARCHS="$1" ONLY_ACTIVE_ARCH=NO \
        CODE_SIGNING_ALLOWED=NO MACOSX_DEPLOYMENT_TARGET=13.0 \
        ${XC_EXP[@]+"${XC_EXP[@]}"} build >> "$XC_LOG" 2>&1
    }
    if { xc_build "arm64 x86_64" || xc_build "arm64"; } \
       && [[ -x "$XC_DD/Build/Products/Release/Strom.app/Contents/MacOS/Strom" ]]; then
      XC_APP="$XC_DD/Build/Products/Release/Strom.app"
      cp "$XC_APP/Contents/MacOS/Strom" "$APP/Contents/MacOS/Strom"
      chmod 755 "$APP/Contents/MacOS/Strom"
      # Metadata.appintents and any other resources the build produced
      # (Info.plist, icon and privacy manifest are written below)
      if [[ -d "$XC_APP/Contents/Resources" ]]; then
        ditto "$XC_APP/Contents/Resources" "$APP/Contents/Resources"
      fi
      MIN_MACOS="13.0"
      SHELL_BUILT="xcodebuild"
      ARCHS_BUILT="$(lipo -archs "$APP/Contents/MacOS/Strom" 2>/dev/null || echo "?")"
      if [[ -d "$APP/Contents/Resources/Metadata.appintents" ]]; then
        echo "    native shell: xcodebuild ($ARCHS_BUILT), Shortcuts actions included (Metadata.appintents), macOS 13+"
      else
        echo "    native shell: xcodebuild ($ARCHS_BUILT), but no Metadata.appintents was produced — Shortcuts actions won't appear (see $XC_LOG)"
      fi
    else
      echo "    xcodebuild failed — falling back to swiftc (full log: $XC_LOG); first errors:"
      grep -E ' error: |^error: ' "$XC_LOG" | head -5 | sed 's/^/      /' || true
    fi
  fi

  if [[ -z "$SHELL_BUILT" ]]; then
    echo "==> compiling the native shell (Swift, swiftc)"
    MIN_MACOS="12.0"
    # STROM_NO_INTENTS compiles the App Intents out: without Xcode's metadata
    # extraction Shortcuts couldn't see them anyway.
    # v1.0 (§19.17): the Apple on-device model (FoundationModels, macOS 26+)
    # is weak-linked so the app still starts on macOS 12–15; only when the SDK
    # has the framework (older SDKs compile that code out via canImport).
    WEAK_FLAGS=()
    SDK_PATH="$(xcrun --sdk macosx --show-sdk-path 2>/dev/null)"
    if [[ "$EXPERIMENTAL" == "1" && -n "$SDK_PATH" && -d "$SDK_PATH/System/Library/Frameworks/FoundationModels.framework" ]]; then
      WEAK_FLAGS=(-Xlinker -weak_framework -Xlinker FoundationModels)
    fi
    SPARKLE_SWIFT=()
    if [[ $UPDATES -eq 1 ]]; then
      SPARKLE_SWIFT=(-D STROM_SPARKLE -F "$SPARKLE_DIR" -framework Sparkle
        -Xlinker -rpath -Xlinker @executable_path/../Frameworks)
    fi
    swift_build() { # arch
      xcrun -sdk macosx swiftc -O -module-name Strom -target "$1-apple-macos$MIN_MACOS" \
        -D STROM_NO_INTENTS \
        -framework Cocoa -framework WebKit -framework Quartz \
        ${EXP_SWIFT[@]+"${EXP_SWIFT[@]}"} \
        ${WEAK_FLAGS[@]+"${WEAK_FLAGS[@]}"} \
        ${SPARKLE_SWIFT[@]+"${SPARKLE_SWIFT[@]}"} \
        -o "$THIN/Strom-$1" macos/Sources/*.swift
    }
    swift_build "$HOST_ARCH"
    SHELL_SLICES=("$THIN/Strom-$HOST_ARCH")
    if swift_build "$OTHER_ARCH" > "$THIN/swift-$OTHER_ARCH.log" 2>&1; then
      SHELL_SLICES+=("$THIN/Strom-$OTHER_ARCH")
      SLICES_NOTE="universal ($HOST_ARCH + $OTHER_ARCH)"
    else
      SLICES_NOTE="$HOST_ARCH only — the $OTHER_ARCH slice didn't link with this toolchain"
    fi
    lipo -create -output "$APP/Contents/MacOS/Strom" "${SHELL_SLICES[@]}"
    chmod 755 "$APP/Contents/MacOS/Strom"
    SHELL_BUILT="swiftc"
    if xcodebuild -version >/dev/null 2>&1 && [[ "${STROM_XCODEBUILD:-1}" == "0" ]]; then
      WHY="STROM_XCODEBUILD=0"
    elif xcodebuild -version >/dev/null 2>&1; then
      WHY="xcodebuild failed"
    else
      WHY="no full Xcode (Command Line Tools only)"
    fi
    echo "    native shell: swiftc, $SLICES_NOTE, macOS 12+ — Shortcuts actions not included ($WHY)"
    if [[ "$SLICES_NOTE" != universal* ]]; then
      echo "    (fine for this Mac; for a build that also runs on $OTHER_ARCH Macs and has Shortcuts"
      echo "     actions use full Xcode: sudo xcode-select -s /Applications/Xcode.app)"
    fi
  fi
fi
rm -rf "$THIN"
if [[ $UPDATES -eq 1 ]]; then
  echo "==> embedding Sparkle.framework (in-app updates)"
  mkdir -p "$APP/Contents/Frameworks"
  ditto "$SPARKLE_DIR/Sparkle.framework" "$APP/Contents/Frameworks/Sparkle.framework"
  # captured first: "grep -q" ends the pipe early, which pipefail would count as a failure
  LINKED="$(otool -L "$APP/Contents/MacOS/Strom")"
  [[ "$LINKED" == *"@rpath/Sparkle.framework"* ]] || { echo "the native shell is not linked against Sparkle" >&2; exit 1; }
  LOADS="$(otool -l "$APP/Contents/MacOS/Strom")"
  [[ "$LOADS" == *"path @executable_path/../Frameworks "* ]] \
    || install_name_tool -add_rpath @executable_path/../Frameworks "$APP/Contents/MacOS/Strom"
fi
# `strom-cli` is the command-line entry point (install-cli.sh links to it);
# invoked under that name without a path it opens the current folder.
ln -sf "$SERVER_NAME" "$APP/Contents/MacOS/strom-cli"

ICON_KEYS=""
if "$GO" run scripts/mkicon.go "$APP/Contents/Resources/AppIcon.icns" "$DIST/AppIcon.png" 2>/dev/null; then
  ICON_KEYS="	<key>CFBundleIconFile</key>
	<string>AppIcon</string>"
else
  echo "    (icon generation failed, skipping)"
  rm -f "$APP/Contents/Resources/AppIcon.icns"
fi

# native app only (DESIGN §16.1/§16.2): strom:// links and the Finder
# Service "Open in Strom" (handled by the Swift shell)
NATIVE_KEYS=""
if [[ $NATIVE -eq 1 ]]; then
  NATIVE_KEYS="	<key>CFBundleURLTypes</key>
	<array>
		<dict>
			<key>CFBundleURLName</key>
			<string>cz.strom.app</string>
			<key>CFBundleURLSchemes</key>
			<array>
				<string>strom</string>
			</array>
		</dict>
	</array>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>Open in Strom</string>
			</dict>
			<key>NSMessage</key>
			<string>openInStrom</string>
			<key>NSPortName</key>
			<string>Strom</string>
			<key>NSRequiredContext</key>
			<dict/>
			<key>NSSendFileTypes</key>
			<array>
				<string>public.folder</string>
				<string>public.item</string>
			</array>
		</dict>
	</array>"
fi

# Sparkle settings. A Developer ID build asks on its second launch whether to
# check for updates automatically (Sparkle's own question); nothing is checked
# before the owner says yes. Any other build never checks in the background
# (Updates.swift also refuses it), only when you choose Check for Updates….
UPDATE_KEYS=""
if [[ $UPDATES -eq 1 ]]; then
  DISTRIBUTION="local"
  [[ -n "${STROM_SIGN_IDENTITY:-}" && $IS_MAC -eq 1 ]] && DISTRIBUTION="developer-id"
  UPDATE_KEYS="	<key>StromDistribution</key>
	<string>${DISTRIBUTION}</string>
	<key>SUFeedURL</key>
	<string>${SPARKLE_FEED_URL}</string>
	<key>SUPublicEDKey</key>
	<string>${SPARKLE_PUBLIC_KEY}</string>
	<key>SURequireSignedFeed</key>
	<true/>
	<key>SUVerifyUpdateBeforeExtraction</key>
	<true/>
	<key>SUScheduledCheckInterval</key>
	<integer>86400</integer>
	<key>SUEnableSystemProfiling</key>
	<false/>"
  if [[ "$DISTRIBUTION" != "developer-id" ]]; then
    UPDATE_KEYS="$UPDATE_KEYS
	<key>SUEnableAutomaticChecks</key>
	<false/>"
  fi
fi

echo "==> writing Info.plist and PrivacyInfo.xcprivacy"
YEAR="$(date +%Y)"
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleName</key>
	<string>Strom</string>
	<key>CFBundleDisplayName</key>
	<string>Strom</string>
	<key>CFBundleIdentifier</key>
	<string>cz.strom.app</string>
	<key>CFBundleExecutable</key>
	<string>${MAIN_EXE}</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>${VERSION}</string>
	<key>CFBundleVersion</key>
	<string>${BUILD}</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>LSMinimumSystemVersion</key>
	<string>${MIN_MACOS}</string>
	<key>NSPrincipalClass</key>
	<string>NSApplication</string>
	<key>NSSupportsAutomaticTermination</key>
	<false/>
	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSAllowsLocalNetworking</key>
		<true/>
	</dict>
	<key>CFBundleDocumentTypes</key>
	<array>
		<dict>
			<key>CFBundleTypeName</key>
			<string>Folder</string>
			<key>CFBundleTypeRole</key>
			<string>Viewer</string>
			<key>LSHandlerRank</key>
			<string>Alternate</string>
			<key>LSItemContentTypes</key>
			<array>
				<string>public.folder</string>
				<string>public.volume</string>
			</array>
		</dict>
	</array>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.productivity</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSHumanReadableCopyright</key>
	<string>Copyright © ${YEAR} Strom contributors.</string>
	<key>NSDesktopFolderUsageDescription</key>
	<string>Strom shows and manages the files in your Desktop folder when you browse it.</string>
	<key>NSDocumentsFolderUsageDescription</key>
	<string>Strom shows and manages the files in your Documents folder when you browse it.</string>
	<key>NSDownloadsFolderUsageDescription</key>
	<string>Strom shows and manages the files in your Downloads folder when you browse it.</string>
	<key>NSRemovableVolumesUsageDescription</key>
	<string>Strom shows and manages files on removable drives such as USB sticks and SD cards when you open them.</string>
	<key>NSNetworkVolumesUsageDescription</key>
	<string>Strom shows and manages files on network shares when you open them.</string>
${EXP_PLIST}
	<key>NSAppleEventsUsageDescription</key>
	<string>Strom asks Finder to move items to the Trash so that “Put Back” works, to read your Finder sidebar favorites, and to open the folder of the front Finder window when you ask for it.</string>
${ICON_KEYS}
${NATIVE_KEYS}
${UPDATE_KEYS}
</dict>
</plist>
EOF
printf 'APPL????' > "$APP/Contents/PkgInfo"

cat > "$APP/Contents/Resources/PrivacyInfo.xcprivacy" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSPrivacyTracking</key>
	<false/>
	<key>NSPrivacyTrackingDomains</key>
	<array/>
	<key>NSPrivacyCollectedDataTypes</key>
	<array/>
	<key>NSPrivacyAccessedAPITypes</key>
	<array>
		<dict>
			<key>NSPrivacyAccessedAPIType</key>
			<string>NSPrivacyAccessedAPICategoryFileTimestamp</string>
			<key>NSPrivacyAccessedAPITypeReasons</key>
			<array><string>DDA9.1</string></array>
		</dict>
		<dict>
			<key>NSPrivacyAccessedAPIType</key>
			<string>NSPrivacyAccessedAPICategoryUserDefaults</string>
			<key>NSPrivacyAccessedAPITypeReasons</key>
			<array><string>CA92.1</string></array>
		</dict>
		<dict>
			<key>NSPrivacyAccessedAPIType</key>
			<string>NSPrivacyAccessedAPICategoryDiskSpace</string>
			<key>NSPrivacyAccessedAPITypeReasons</key>
			<array><string>85F4.1</string></array>
		</dict>
	</array>
</dict>
</plist>
EOF

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "$APP/Contents/Info.plist" "$APP/Contents/Resources/PrivacyInfo.xcprivacy"
fi

# ------------------------------------------------------------------ signing
sign() { # args: codesign options... (inside-out: helper first, then the bundle)
  codesign --force "$@" "$APP/Contents/MacOS/$SERVER_NAME"
  codesign --force "$@" "$APP"
  codesign --verify --strict --verbose=2 "$APP"
}
# Sparkle, signed before the bundle, inside-out. Its helpers keep the
# entitlements Sparkle gave them and never get Strom's.
sign_sparkle() { # args: codesign options... (no --entitlements)
  local fw="$APP/Contents/Frameworks/Sparkle.framework" c
  [[ -d "$fw" ]] || return 0
  for c in XPCServices/Downloader.xpc XPCServices/Installer.xpc Autoupdate Updater.app; do
    codesign --force "$@" --preserve-metadata=entitlements "$fw/Versions/B/$c"
  done
  codesign --force "$@" "$fw"
}

SIGNED="unsigned"
if [[ $IS_MAC -eq 1 ]]; then
  if [[ -n "${STROM_SIGN_IDENTITY:-}" ]]; then
    echo "==> signing with \"$STROM_SIGN_IDENTITY\" (hardened runtime, timestamp)"
    # The hardened runtime blocks Apple Events unless entitled; Strom sends them
    # to Finder (Trash with "Put Back", sidebar favorites).
    ENT="$DIST/.entitlements.plist"
    cat > "$ENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.security.automation.apple-events</key>
	<true/>
${EXP_ENT}
</dict>
</plist>
PLIST
    sign_sparkle --options runtime --timestamp -s "$STROM_SIGN_IDENTITY"
    sign --options runtime --timestamp --entitlements "$ENT" -s "$STROM_SIGN_IDENTITY"
    rm -f "$ENT"
    SIGNED="Developer ID"
  else
    echo "==> ad-hoc signing (set STROM_SIGN_IDENTITY for a Developer ID signature)"
    sign_sparkle -s -
    sign -s -
    SIGNED="ad-hoc"
  fi
else
  echo "==> skipping code signing (not on macOS; the app stays unsigned)"
fi

# ------------------------------------------------------------------ zip
make_zip() {
  rm -f "$ZIP"
  if [[ $IS_MAC -eq 1 ]]; then
    ditto -c -k --keepParent "$APP" "$ZIP" # keeps signatures and xattrs
  elif command -v zip >/dev/null 2>&1; then
    (cd "$DIST" && zip -qry "$(basename "$ZIP")" Strom.app)
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$DIST" <<'PY'
import os, sys, zipfile
dist = sys.argv[1]
with zipfile.ZipFile(os.path.join(dist, "Strom-mac.zip"), "w", zipfile.ZIP_DEFLATED) as z:
    for base, dirs, files in os.walk(os.path.join(dist, "Strom.app")):
        for name in dirs + files:
            full = os.path.join(base, name)
            rel = os.path.relpath(full, dist)
            info = zipfile.ZipInfo(rel + ("/" if os.path.isdir(full) else ""))
            info.external_attr = (os.stat(full).st_mode & 0xFFFF) << 16
            if os.path.isdir(full):
                z.writestr(info, b"")
            else:
                with open(full, "rb") as f:
                    z.writestr(info, f.read(), zipfile.ZIP_DEFLATED)
PY
  else
    echo "    neither zip nor python3 found; skipping zip" >&2
  fi
}

echo "==> zipping"
make_zip

if [[ $IS_MAC -eq 1 && -n "${STROM_NOTARY_PROFILE:-}" ]]; then
  if [[ "$SIGNED" != "Developer ID" ]]; then
    echo "STROM_NOTARY_PROFILE needs STROM_SIGN_IDENTITY (notarization requires a Developer ID signature)" >&2
    exit 1
  fi
  echo "==> notarizing (profile $STROM_NOTARY_PROFILE) — this can take a few minutes"
  xcrun notarytool submit "$ZIP" --keychain-profile "$STROM_NOTARY_PROFILE" --wait
  echo "==> stapling the ticket"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  make_zip # re-zip with the stapled ticket
  SIGNED="Developer ID, notarized"
elif [[ -n "${STROM_NOTARY_PROFILE:-}" ]]; then
  echo "==> skipping notarization (not on macOS)"
fi

# ------------------------------------------------------------------ dmg
# Disk image with Strom.app and an Applications shortcut (drag to install).
# hdiutil exists only on macOS, so the DMG is built there; Linux builds ship the zip.
# STROM_NO_DMG=1 skips it (the Homebrew formula: hdiutil does not run in its sandbox).
DMG="$DIST/Strom.dmg"
if [[ $IS_MAC -eq 1 && "${STROM_NO_DMG:-0}" == "1" ]]; then
  echo "==> skipping Strom.dmg (STROM_NO_DMG=1)"
elif [[ $IS_MAC -eq 1 ]]; then
  echo "==> creating Strom.dmg"
  STAGE="$(mktemp -d)"
  ditto "$APP" "$STAGE/Strom.app"
  ln -s /Applications "$STAGE/Applications"
  rm -f "$DMG"
  hdiutil create -volname "Strom" -srcfolder "$STAGE" -fs HFS+ -format UDZO -ov "$DMG" >/dev/null
  rm -rf "$STAGE"
  if [[ "$SIGNED" == Developer\ ID* ]]; then
    codesign --force --timestamp -s "$STROM_SIGN_IDENTITY" "$DMG"
    if [[ -n "${STROM_NOTARY_PROFILE:-}" ]]; then
      echo "==> notarizing Strom.dmg"
      xcrun notarytool submit "$DMG" --keychain-profile "$STROM_NOTARY_PROFILE" --wait
      xcrun stapler staple "$DMG"
    fi
  fi
else
  echo "==> skipping Strom.dmg (hdiutil needs macOS; use Strom-mac.zip)"
fi

# ------------------------------------------------------------------ checksums
echo "==> writing SHA256SUMS"
(
  cd "$DIST"
  files=()
  for f in Strom.dmg Strom-mac.zip strom-linux-amd64; do [[ -f "$f" ]] && files+=("$f"); done
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${files[@]}" > SHA256SUMS
  else
    shasum -a 256 "${files[@]}" > SHA256SUMS
  fi
)

# informational only: a missing tool must never stop the build
if strom_write_buildinfo "$ROOT" "$DIST" "$VERSION" "$BUILD" "$GO"; then
  echo "==> wrote dist/BUILDINFO"
else
  echo "==> note: dist/BUILDINFO could not be written (not needed for the app)"
fi
UPDATES_NOTE="no in-app updates"; [[ $UPDATES -eq 1 ]] && UPDATES_NOTE="in-app updates from $SPARKLE_FEED_URL"
echo "==> done: Strom $VERSION (build $BUILD), signature: $SIGNED, $UPDATES_NOTE"
ls -lh "$DIST" | sed 's/^/    /'
