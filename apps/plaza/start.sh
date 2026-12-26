#!/usr/bin/env bash
# PeerNode 通信广场 — 本机启动脚本
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node。请先安装 Node.js 18 或更高版本：https://nodejs.org/ （或 brew install node）" >&2
  exit 1
fi

exec node "$DIR/start.mjs" "$@"
