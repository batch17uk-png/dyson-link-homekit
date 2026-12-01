#!/bin/bash
# One-off setup on an always-on Mac (e.g. a Mac mini): Homebridge + Dyson plugin + Dyson Autopilot -> Home app + Siri.
# Install steps follow the official Homebridge macOS guide (homebridge wiki, "Install-Homebridge-on-macOS").
# Run AFTER `python3 dyson.py join-wifi` has put the fan on your Wi-Fi.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PLUGIN="homebridge-dyson-pure-cool@2.12.1"   # exact version tested end-to-end on 30 Nov 2026
PY="$(command -v python3 || true)"
# Global npm installs: no sudo when the npm prefix is yours (Homebrew Node), sudo otherwise (nodejs.org installer).
npm_g() { if [ -w "$(npm prefix -g)/lib/node_modules" ]; then npm install -g "$@"; else sudo npm install -g "$@"; fi; }
[ -n "$PY" ] || { echo "python3 is missing: run  xcode-select --install  then re-run this."; exit 1; }

echo "== 1/5 Node.js"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found. Install the LTS macOS installer (.pkg, default options) from https://nodejs.org/en/download , then re-run."
  exit 1
fi
node -v

echo "== 2/5 Homebridge (asks for your Mac login password)"
if command -v hb-service >/dev/null 2>&1; then
  echo "Homebridge already installed — leaving it as is."
else
  npm_g --allow-scripts=homebridge-config-ui-x,@homebridge/node-pty-prebuilt-multiarch,macos-temperature-sensor,osx-temperature-sensor homebridge homebridge-config-ui-x
  sudo hb-service install
fi

echo "== 3/5 Dyson plugin ($PLUGIN) + Dyson Autopilot (this repo)"
npm_g "$PLUGIN"
(cd "$HERE/homebridge-dyson-autopilot" && npm install --omit=dev --no-audit --no-fund)
npm_g "$HERE/homebridge-dyson-autopilot"   # a link to this folder: keep the folder where it is

echo "== 4/5 Fan"
if [ ! -f "$HOME/.dyson-fan/config.json" ]; then
  "$PY" "$HERE/dyson.py" setup
fi
"$PY" "$HERE/dyson.py" find
"$PY" "$HERE/dyson.py" status

echo "== 5/5 Pointing Homebridge at the fan"
for _ in $(seq 1 30); do [ -f "$HOME/.homebridge/config.json" ] && break; sleep 2; done
[ -f "$HOME/.homebridge/config.json" ] || { echo "~/.homebridge/config.json not found — is Homebridge running? (sudo hb-service status)"; exit 1; }
"$PY" "$HERE/dyson.py" homebridge --write "$HOME/.homebridge/config.json"
sudo hb-service restart

cat <<'MSG'

Done. Last step (on your iPhone, same Wi-Fi):
  1. On this Mac open  http://localhost:8581  and log in / create the Homebridge UI account.
  2. iPhone: Home app -> + -> Add Accessory -> scan the QR code shown on that page.
  3. Add all the Dyson tiles. Then:  "Hey Siri, turn on the Dyson",
     "Hey Siri, set the Dyson to 70 percent",  "Hey Siri, set the Dyson heater to 22 degrees".
If the fan shows "No Response": System Settings > Privacy & Security > Local Network -> make sure 'node' is ON.
MSG

read -r -p "Install the 30-minute health check (macOS notification only when the fan goes down / comes back)? [y/N] " ans
if [[ "${ans:-}" =~ ^[Yy] ]]; then
  LABEL="com.dyson-fan.health"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.dyson-fan"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$PY</string><string>$HERE/dyson.py</string><string>health</string></array>
  <key>StartInterval</key><integer>1800</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$HOME/.dyson-fan/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$HOME/.dyson-fan/launchd.err.log</string>
</dict></plist>
PL
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  sleep 5
  echo "Health check installed. Latest result:"; tail -1 "$HOME/.dyson-fan/health.log" 2>/dev/null || echo "(no result yet — check ~/.dyson-fan/launchd.err.log)"
  echo "If you move this folder, re-run this script (the job points at $HERE/dyson.py)."
fi
