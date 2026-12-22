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
# rpc.mjs and flight.mjs contain local transport, history binding and delivery checks.
# Keep both adaptations when refreshing the transcript reader.
