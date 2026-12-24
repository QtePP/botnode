#!/usr/bin/env bash
# PeerNode 通信广场 — 本机启动脚本
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未找到 node。请先安装 Node.js 18 或更高版本：https://nodejs.org/ （或 brew install node）"
  exit 1
fi
NODE_VER="$(node -v)"
NODE_MAJOR="$(echo "$NODE_VER" | sed 's/^v//' | cut -d. -f1)"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "❌ 当前 Node.js 版本为 $NODE_VER，需要 18 或更高版本。"
  exit 1
fi
echo "✅ Node.js $NODE_VER"

export PORT="${PORT:-3888}"
ORDER_VIEW="${PEERNODE_ORDER_VIEW:-${BOTNODE_ORDER_VIEW:-}}"
if [ -n "$ORDER_VIEW" ]; then
  export HOST=127.0.0.1
else
  export HOST="${HOST:-0.0.0.0}"
fi

echo ""
echo "🛰️  PeerNode 通信广场 启动中…"
echo "   本机访问:   http://127.0.0.1:${PORT}"

if [ -z "$ORDER_VIEW" ]; then
  LAN_IP=""
  if command -v ipconfig >/dev/null 2>&1; then
    for IF in en0 en1 en2; do
      LAN_IP="$(ipconfig getifaddr "$IF" 2>/dev/null || true)"
      [ -n "$LAN_IP" ] && break
    done
  fi
  if [ -z "$LAN_IP" ] && command -v hostname >/dev/null 2>&1; then
    LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  [ -n "$LAN_IP" ] && echo "   局域网访问: http://${LAN_IP}:${PORT}"

  TS_BIN=""
  if command -v tailscale >/dev/null 2>&1; then TS_BIN="tailscale"
  elif [ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]; then TS_BIN="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
  fi
  if [ -n "$TS_BIN" ]; then
    TS_IP="$("$TS_BIN" ip -4 2>/dev/null | head -n1 || true)"
    [ -n "$TS_IP" ] && echo "   Tailscale:  http://${TS_IP}:${PORT}  （手机可直连）"
  fi
fi
echo "   A2A Token:  首次启动后保存在 data/.a2a_token"
echo "   按 Ctrl+C 停止"
echo ""

if [ "${OPEN_BROWSER:-1}" = "1" ] && command -v open >/dev/null 2>&1; then
  (sleep 1; open "http://127.0.0.1:${PORT}" >/dev/null 2>&1 || true) &
fi

exec node server.mjs
