#!/bin/bash
# Run from the deployed checkout. Pass the already paired device serial once.
set -eu
cd "$(dirname "$0")"
label=org.example.companion.health
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
if [[ ${1:-} == stop ]]; then
    launchctl disable "$domain/$label"
    launchctl bootout "$domain/$label" || true
    exit 0
fi
node="$(command -v node)"
if [[ ! -d "$HOME/.her/voice/mdns/zeroconf" && -x /opt/homebrew/bin/python3 ]]; then
  /opt/homebrew/bin/python3 -m pip install --target "$HOME/.her/voice/mdns" zeroconf==0.154.1 || echo "mDNS fallback unavailable" >&2
fi
"$node" health.mjs enroll "${1:?Provide the paired device serial}"
mkdir -p "$HOME/Library/LaunchAgents"
cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>$node</string><string>$PWD/health.mjs</string><string>check</string></array>
<key>StartInterval</key><integer>30</integer>
<key>RunAtLoad</key><true/>
</dict></plist>
PLIST
plutil -lint "$plist"
launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl enable "$domain/$label"
launchctl bootstrap "$domain" "$plist"
