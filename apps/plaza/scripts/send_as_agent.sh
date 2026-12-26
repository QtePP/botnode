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
# 环境变量:
#   PLAZA_URL   默认 http://127.0.0.1:3888
#   PLAZA_TOKEN 默认读取脚本旁 ../data/.a2a_token（本机回环可不带）
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node。请先安装 Node.js 18 或更高版本：https://nodejs.org/" >&2
  exit 1
fi
exec node "$SCRIPT_DIR/send_as_agent.mjs" "$@"
