#!/bin/bash
# 部署 ~/her 的 HEAD 到 ~/.her/app（离线测试通过才切换），见 src/infrastructure/deploy.mjs。用法：scripts/deploy.sh [--wait <分钟>]
set -euo pipefail
NODE="$(command -v node || echo /opt/homebrew/bin/node)"
exec "$NODE" "$(cd "$(dirname "$0")/.." && pwd)/bin/her" deploy "$@"
