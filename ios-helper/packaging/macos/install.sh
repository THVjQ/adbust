#!/bin/sh
# SOS iOS Helper on macOS: installs into ~/Library/Application Support and
# starts at login with a LaunchAgent. macOS already has Apple's device
# support built in, so nothing else is needed.
#   curl -fsSL https://raw.githubusercontent.com/THVjQ/adbust/main/ios-helper/packaging/macos/install.sh | sh
# or, from a checkout:  sh ios-helper/packaging/macos/install.sh
set -eu
LABEL=au.com.thvjq.sos-ios-helper
DIR="$HOME/Library/Application Support/SOS iOS Helper"
SRC=$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd || true)
PY=$(command -v python3 || true)
[ -n "$PY" ] || { echo "python3 is needed: install it from python.org"; exit 1; }

mkdir -p "$DIR"
if [ -n "$SRC" ] && [ -f "$SRC/sos_ios_helper.py" ]; then
  rm -rf "$DIR/app" && mkdir -p "$DIR/app"
  cp -R "$SRC/sos_ios_helper.py" "$SRC/soshelper" "$SRC/requirements.txt" "$DIR/app/"
else
  echo "downloading helper source"
  rm -rf "$DIR/app" && mkdir -p "$DIR/app"
  curl -fsSL https://github.com/THVjQ/adbust/archive/refs/heads/main.tar.gz \
    | tar -xz -C "$DIR/app" --strip-components=2 adbust-main/ios-helper
fi

"$PY" -m venv "$DIR/venv"
"$DIR/venv/bin/pip" install -q --upgrade pip
"$DIR/venv/bin/pip" install -q -r "$DIR/app/requirements.txt"

PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$DIR/venv/bin/python</string><string>$DIR/app/sos_ios_helper.py</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>$DIR/helper.log</string>
  <key>StandardOutPath</key><string>$DIR/helper.log</string>
</dict></plist>
PL
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
sleep 2
curl -fsS http://127.0.0.1:47320/health && echo "  <- SOS iOS Helper is running"
