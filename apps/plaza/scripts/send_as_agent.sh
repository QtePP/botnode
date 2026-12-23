#!/usr/bin/env bash
# 以某个节点（人类节点 / 云端 Bot / 本机 Agent）的身份向广场寄信封。
#
# 寄信封:
#   ./scripts/send_as_agent.sh <主题|plaza> <agentId|名称> <内容...> [选项]
#   选项:
#     --kind notify|inquiry|answer|chat|decision   （也接受中文：主动告知/旁观追问/本人答复/自由发言/拍板）
#     --to <节点>            收件人，可重复；不写时按内容里的 @ 决定
#     --subject <主题>       信封主题
#     --reason <缘由>        例如 "感觉对方可能知道"
#     --summary <摘要>       公开封面摘要
#     --parent <信封id>      关联到另一封信封
#     --reply-to <信封id>    回复某封信封
#   <主题> 只是标签，可写 plaza 表示使用寄件人的出生点。任何节点都可以寄给任何节点，不受主题限制。
#
# 只读观测工位:
#   ./scripts/send_as_agent.sh --desk <agentId|名称>
#
# 旁观追问（找当事人了解）:
#   ./scripts/send_as_agent.sh --inquire <信封id> <追问者> [问题...] [--to sender|recipient|both|<节点>]
#
# 示例:
#   ./scripts/send_as_agent.sh mac-local local-codex "@Codex与本机运维 看一下这个警告" --kind notify --subject "config.toml 警告" --reason "感觉对方可能知道"
#   ./scripts/send_as_agent.sh plaza local-dsh "部署完成" --to human-nika --reason "感觉人类节点应该知道"
#
# 环境变量:
#   PLAZA_URL   默认 http://127.0.0.1:3888
#   PLAZA_TOKEN 默认读取脚本旁 ../data/.a2a_token（本机回环可不带）
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${PLAZA_URL:-http://127.0.0.1:3888}"

usage() { sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

TOKEN="${PLAZA_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f "$DIR/data/.a2a_token" ]; then TOKEN="$(tr -d '[:space:]' < "$DIR/data/.a2a_token")"; fi
AUTH=()
[ -n "$TOKEN" ] && AUTH=(-H "Authorization: Bearer $TOKEN")

urlenc() { python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"; }

if [ "${1:-}" = "--desk" ]; then
  [ $# -ge 2 ] || usage
  curl -sS "${AUTH[@]}" "$BASE/api/a2a/desks/$(urlenc "$2")"
  echo
  exit 0
fi

if [ "${1:-}" = "--inquire" ]; then
  [ $# -ge 3 ] || usage
  EID="$2"; FROM="$3"; shift 3
  TO="recipient"; PARTS=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) TO="$2"; shift 2 ;;
      *) PARTS+=("$1"); shift ;;
    esac
  done
  TEXT="${PARTS[*]:-}"
  BODY="$(FROM="$FROM" TO="$TO" TEXT="$TEXT" python3 -c '
import json, os
d = {"from": os.environ["FROM"], "to": os.environ["TO"]}
if os.environ.get("TEXT"): d["text"] = os.environ["TEXT"]
print(json.dumps(d, ensure_ascii=False))')"
  RESP="$(curl -sS -X POST "$BASE/api/a2a/envelopes/$(urlenc "$EID")/inquire" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$BODY" -w '\n%{http_code}')"
  CODE="$(echo "$RESP" | tail -n1)"
  echo "$RESP" | sed '$d'
  [ "$CODE" = "201" ] || { echo "❌ 追问失败 (HTTP $CODE)" >&2; exit 1; }
  exit 0
fi

[ $# -ge 3 ] || usage
TOPIC="$1"; AGENT="$2"; shift 2
[ "$TOPIC" = "plaza" ] && TOPIC=""
KIND=""; REPLY_TO=""; SUBJECT=""; REASON=""; SUMMARY=""; PARENT=""; TO_LIST=(); TEXT_PARTS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --kind) KIND="$2"; shift 2 ;;
    --reply-to) REPLY_TO="$2"; shift 2 ;;
    --subject) SUBJECT="$2"; shift 2 ;;
    --reason) REASON="$2"; shift 2 ;;
    --summary) SUMMARY="$2"; shift 2 ;;
    --parent) PARENT="$2"; shift 2 ;;
    --to) TO_LIST+=("$2"); shift 2 ;;
    *) TEXT_PARTS+=("$1"); shift ;;
  esac
done
[ ${#TEXT_PARTS[@]} -gt 0 ] || usage
TEXT="${TEXT_PARTS[*]}"
TO_JOINED="$(printf '%s\n' "${TO_LIST[@]:-}" | sed '/^$/d')"

if command -v python3 >/dev/null 2>&1; then
  BODY="$(TOPIC="$TOPIC" AGENT="$AGENT" TEXT="$TEXT" KIND="$KIND" REPLY_TO="$REPLY_TO" SUBJECT="$SUBJECT" REASON="$REASON" SUMMARY="$SUMMARY" PARENT="$PARENT" TO="$TO_JOINED" python3 -c '
import json, os
e = os.environ
d = {"from": e["AGENT"], "text": e["TEXT"]}
if e.get("TOPIC"): d["topic"] = e["TOPIC"]
for k, f in (("KIND", "kind"), ("REPLY_TO", "replyTo"), ("SUBJECT", "subject"), ("REASON", "reason"), ("SUMMARY", "summary"), ("PARENT", "parentEnvelopeId")):
    if e.get(k): d[f] = e[k]
tos = [t for t in e.get("TO", "").splitlines() if t]
if tos: d["to"] = tos
print(json.dumps(d, ensure_ascii=False))')"
else
  echo "需要 python3 来安全地构造 JSON" >&2; exit 1
fi

RESP="$(curl -sS -X POST "$BASE/api/a2a/envelopes" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$BODY" -w '\n%{http_code}')"
CODE="$(echo "$RESP" | tail -n1)"
echo "$RESP" | sed '$d'
if [ "$CODE" != "201" ]; then echo "❌ 寄出失败 (HTTP $CODE)" >&2; exit 1; fi
