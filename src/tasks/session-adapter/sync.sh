#!/bin/bash
# Copy only the data readers and local RPC adapter, never team sync or credentials.
set -eu
cd "$(dirname "$0")"
repo="${1:-$HOME/session-adapter}"
src="$repo/client/adapter.mjs"
test "$(git -C "$repo" rev-parse HEAD)" = "${SESSION_SOURCE_REVISION:?set SESSION_SOURCE_REVISION}"
{
cat <<'JS'
// Vendored from session-adapter/client/adapter.mjs via sync.sh
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import {execFileSync} from 'node:child_process'
const CLAUDE_DIR=path.join(process.env.HOME,'.claude')
const log=()=>{}
JS
sed -n '48p;/^const claudeProject =/p;539,643p;658,761p' "$src"
echo 'export {Tail, readTail, claudeEvents, codexEvents, findClaudeTranscript}'
} >reader.mjs
{
echo '// Adapted from session-adapter/client/adapter.mjs via sync.sh'
echo "import {spawn} from 'node:child_process'"
echo "const VERSION='1.0.0'"
sed -n '2070,2090p' "$src" | sed -e 's/}, ms) })/}, ms).unref() })/' -e "s/spawn('codex'/spawn(process.env.COMPANION_CODEX_BIN||'codex'/" -e "s/name: 'Codex Desktop', title: 'session-adapter'/name: 'companion', title: 'Companion'/" -e 's/await fn({ req, waitFor })/await Promise.race([fn({ req, waitFor }),closed])/' -e '/let id = 0/a\
  const closed=new Promise((_,reject)=>{const fail=()=>reject(Error("Codex disconnected"));p.once("exit",fail);p.on("error",fail);p.stdin.on("error",fail)})\
  const timer=setTimeout(()=>p.kill(),timeoutMs);timer.unref()' -e "s/await req('initialize'/await Promise.race([closed,req('initialize'/" -e 's/capabilities: {} })/capabilities: {} })])/' -e 's/finally { p.kill()/finally { clearTimeout(timer);p.kill()/'
echo 'export {codexRpc}'
} >rpc.mjs
