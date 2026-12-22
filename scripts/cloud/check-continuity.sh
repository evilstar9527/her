#!/bin/bash
# Isolated regression checks only. No live MCP writes or user sessions.
set -euo pipefail
cd "$(dirname "$0")/../.."
modules="$PWD/src/channels/voice/node_modules"
if [[ ! -d "$modules/ws" ]]; then modules="$HOME/.her/voice/node_modules"; fi
export HER_TEST_MODULES="${HER_TEST_MODULES:-$modules}"
export NODE_PATH="$HER_TEST_MODULES${NODE_PATH:+:$NODE_PATH}"
export HOME="$(mktemp -d)" HER_OFFLINE=1
node --test --test-concurrency=1 test/{mobile-lifetime,continuity-1{35,37,38,39,40,41,43,46,47,53,54,55,56,57,58,59},state,agent-runtime,runtime-contract,horizon,architecture,github,claude-channel,health,mac-link,node-directory,private-work,ssh-sessions,session-stream,session-events,private-memory,task-board,task-hub,phone,voice,mobile-opration,mobile-permissions,mobile-dialogue,service-split,voice-core}.test.mjs
