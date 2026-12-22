#!/bin/bash
# Stage under the stable agent root. Neither the bridge nor SQLite changes path.
set -euo pipefail
umask 077
cd "$HOME/.her/mac-link/agent139"
base=$PWD
release=${1:?staged release directory}
[[ "$(dirname "$release")" == "$base/releases" && -d "$release" && ! -L "$release" ]]
cmp profile "$release/profile"
node --check "$release/worker.mjs"
node --check "$release/agent.mjs"
test -s "$release/probe.mjs"
node --check "$release/probe.mjs"
[[ "$(cat "$release/queue-mode")" =~ ^(cli|desktop)$ ]]
node "$release/agent.mjs" --verify-queue
label=org.example.her.mac-agent
job=gui/$(id -u)/$label
pid=$(launchctl list "$label" | awk '/"PID"/ {gsub(/;/,"",$3);print $3}')
[[ "$pid" =~ ^[0-9]+$ ]]
backup=$(mktemp -d "$base/backup.XXXXXX")
echo "backup $backup"
cp -p agent.mjs worker.mjs profile "$backup/"
sqlite3 -readonly receipts.sqlite ".backup '$backup/receipts.sqlite'"
test "$(sqlite3 -readonly "$backup/receipts.sqlite" 'pragma quick_check')" = ok
# Loader selects an immutable pair in a single rename. An already running
# agent continues using its previous worker until the idle restart.
cat > "$backup/loader.mjs" <<EOF
import {pathToFileURL} from 'node:url'
process.argv[1]='$release/agent.mjs'
await import(pathToFileURL(process.argv[1]))
EOF
node --check "$backup/loader.mjs"
idle(){
  if ps -axo ppid=,comm= | awk -v parent="$pid" '$1==parent && $0 !~ /\/mac-power$/ {busy=1} END{exit !busy}'; then echo 'Mac agent busy';return 1;fi
  test "$(cat current)" = "$base/agent-$pid.sock"
}
restore(){
  trap - ERR
  cp "$backup/agent.mjs" "$backup/restore.mjs"
  mv "$backup/restore.mjs" agent.mjs
  launchctl kickstart -k "$job"
  echo 'restored previous release' >&2
  exit 1
}
idle
trap restore ERR
mv "$backup/loader.mjs" agent.mjs
launchctl kickstart -k "$job"
for i in {1..50}; do
  if [[ "$(cat current)" != "$base/agent-$pid.sock" && -S "$(cat current)" ]]; then break; fi
  sleep .2
done
node --input-type=module <<'JS'
import {connect} from 'node:net'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const timer=setTimeout(()=>process.exit(1),90000)
const current=readFileSync('current','utf8')
function inspect(){
  assert.equal(readFileSync('current','utf8'),current)
  const s=connect(current)
  let buf=''
  s.setEncoding('utf8').on('data',data=>{
    buf+=data
    if(!buf.includes('\n'))return
    const hello=JSON.parse(buf.split('\n')[0])
    s.destroy()
    assert.equal(hello.profile,readFileSync('profile','utf8'))
    assert.equal(hello.protocol,146)
    if(hello.codex.checking)return setTimeout(inspect,2000)
    assert.equal(hello.codex.queue,true)
    console.log(hello.protocol,hello.codex)
    clearTimeout(timer)
  })
}
inspect()
JS
trap - ERR
