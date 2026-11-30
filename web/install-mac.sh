#!/bin/bash
# Installs (or updates) AnySystem Agent on a Mac.
#
#   curl -fsSL https://<your-anysystem-server>/install-mac.sh | bash
#
# It downloads the latest release for this Mac's chip, copies the app into
# /Applications (or ~/Applications if that isn't writable) and opens it.
# Files downloaded by curl aren't marked as "from the internet", so macOS
# doesn't show the "Apple could not verify…" warning for unsigned apps.
#
# Optional environment variables:
#   ANYSYSTEM_SITE         the AnySystem website to download from (default below)
#   ANYSYSTEM_DMG_URL      download this exact file instead
#   ANYSYSTEM_INSTALL_DIR  install somewhere other than /Applications
#
# Everything is inside main() so a partially downloaded script never runs.

TMP_DIR=""
cleanup() {
  [ -n "$TMP_DIR" ] || return 0
  hdiutil detach -quiet "$TMP_DIR/mnt" >/dev/null 2>&1 || true
  rm -rf "$TMP_DIR"
}

main() {
  set -euo pipefail

  local repo="mohammadamir0762-arch/anysystem"
  local app="AnySystem Agent.app"
  local arch dest

  if [ "$(uname -s)" != Darwin ]; then
    echo "This installer is for macOS. Other systems: download the app from the website." >&2
    exit 1
  fi

  case "$(uname -m)" in
    arm64) arch=arm64 ;;
    x86_64)
      # A Terminal running under Rosetta reports x86_64 on Apple chips too.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; else arch=x64; fi ;;
    *) echo "Unsupported processor: $(uname -m)" >&2; exit 1 ;;
  esac

  local file="AnySystem-Agent-mac-$arch.dmg"
  local site="${ANYSYSTEM_SITE:-https://anysystem.onrender.com}"
  dest="${ANYSYSTEM_INSTALL_DIR:-/Applications}"
  if [ ! -w "$dest" ]; then
    dest="$HOME/Applications"
    mkdir -p "$dest"
  fi

  TMP_DIR="$(mktemp -d)"
  trap cleanup EXIT
  local tmp="$TMP_DIR"

  echo "Downloading AnySystem Agent for Mac ($arch)…"
  if [ -n "${ANYSYSTEM_DMG_URL:-}" ]; then
    curl -fL --progress-bar -o "$tmp/app.dmg" "$ANYSYSTEM_DMG_URL"
  # Through the website first (some networks block GitHub's download host), then GitHub.
  elif ! curl -fL --progress-bar -o "$tmp/app.dmg" "$site/download/$file"; then
    echo "Trying GitHub instead…"
    curl -fL --progress-bar -o "$tmp/app.dmg" "https://github.com/$repo/releases/latest/download/$file"
  fi

  mkdir "$tmp/mnt"
  hdiutil attach -nobrowse -noautoopen -readonly -quiet -mountpoint "$tmp/mnt" "$tmp/app.dmg" </dev/null

  # Close the old copy before replacing it.
  local exe="$dest/$app/Contents/MacOS/AnySystem Agent"
  if pgrep -f "$exe" >/dev/null 2>&1; then
    echo "Closing the running AnySystem Agent…"
    pkill -f "$exe" || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      pgrep -f "$exe" >/dev/null 2>&1 || break
      sleep 0.5
    done
  fi

  rm -rf "${dest:?}/$app"
  ditto "$tmp/mnt/$app" "$dest/$app"
  xattr -dr com.apple.quarantine "$dest/$app" 2>/dev/null || true

  echo "Installed: $dest/$app"
  echo "Opening it now. Allow Screen Recording and Accessibility when it asks, then reopen it."
  open "$dest/$app"
}

main "$@"
