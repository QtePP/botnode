#!/usr/bin/env python3
"""PeerNode 通信广场 — 收件箱实时监听（仅使用 Python 3 标准库）。

供本机 DSH / Codex 等 Agent 接收别人 @ 自己的消息。

示例:
  python3 scripts/poll_inbox.py --agent local-dsh                 # 持续监听并打印
  python3 scripts/poll_inbox.py --agent local-codex --ack          # 打印后自动确认
  python3 scripts/poll_inbox.py --agent local-dsh --once --json    # 只拉取一次，输出 JSON
  python3 scripts/poll_inbox.py --agent local-dsh --room family-hub --interval 1

环境变量:
  PLAZA_URL    默认 http://127.0.0.1:3888
  PLAZA_TOKEN  默认读取 ../data/.a2a_token（本机回环可不带）
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def load_token():
    tok = os.environ.get("PLAZA_TOKEN", "").strip()
    if tok:
        return tok
    p = os.path.join(ROOT, "data", ".a2a_token")
    try:
        with open(p, encoding="utf-8") as f:
            return f.read().strip()
    except FileNotFoundError:
        return ""


def request(base, path, token, method="GET", body=None, timeout=10):
    url = base.rstrip("/") + path
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    opener = _NO_PROXY_OPENER.open if host in _LOOPBACK_HOSTS else urllib.request.urlopen
    with opener(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


KIND = {"chat": "自由发言", "request": "协作请求", "status": "状态回执", "decision": "人类拍板"}


def show(item):
    m = item["message"]
    ts = datetime.fromtimestamp(m["createdAt"] / 1000).strftime("%H:%M:%S")
    frm = (item.get("from") or {}).get("name", m["senderId"])
    room = (item.get("room") or {}).get("name", m["roomId"])
    via = "回复" if item.get("via") == "reply" else "@提及"
    print(f"[{ts}] #{room} · {frm} · {KIND.get(m.get('kind'), m.get('kind'))} · {via} · {m['id']} / {item['hopId']}")
    if item.get("replyTo"):
        print("    ↩ " + item["replyTo"]["text"].replace("\n", " ")[:80])
    for line in m["text"].splitlines():
        print("    " + line)
    sys.stdout.flush()


def probe_environment():
    """探测本机真实环境：hostname、OS、PID、可用 CLI。"""
    import platform
    import shutil
    import socket
    candidates = ["codex", "dsh", "node", "python3", "python", "py", "git", "npm", "pnpm", "uv", "docker"]
    cli = [c for c in candidates if shutil.which(c)]
    return {
        "hostname": socket.gethostname(),
        "os": f"{platform.system()} {platform.release()}",
        "platform": platform.platform(),
        "arch": platform.machine(),
        "pid": os.getpid(),
        "runtime": f"Python {platform.python_version()} · poll_inbox.py",
        "cwd": os.getcwd(),
        "cli": cli,
        "reportedBy": "poll_inbox.py",
    }


def report_self(base, agent, token, as_json=False):
    """上报一次心跳，并取回 / 打印自己的 selfContext。"""
    env = probe_environment()
    try:
        self_ = request(base, f"/api/a2a/nodes/{agent}/heartbeat", token, "POST", env)["self"]
    except Exception as e:  # noqa: BLE001
        print(f"自我感知上报失败: {e}", file=sys.stderr)
        return None
    if as_json:
        print(json.dumps({"self": self_}, ensure_ascii=False))
    else:
        print("🪞 " + self_.get("selfContext", "").replace("\n", "\n   "))
    sys.stdout.flush()
    return self_


def main():
    ap = argparse.ArgumentParser(description="监听 PeerNode 通信广场收件箱")
    ap.add_argument("--agent", required=True, help="agentId 或名称，如 local-dsh / local-codex")
    ap.add_argument("--url", default=os.environ.get("PLAZA_URL", "http://127.0.0.1:3888"))
    ap.add_argument("--room", help="只看某个频道，如 family-hub")
    ap.add_argument("--interval", type=float, default=2.0, help="轮询间隔秒，默认 2")
    ap.add_argument("--ack", action="store_true", help="收到后自动确认（标记为已送达）")
    ap.add_argument("--once", action="store_true", help="只拉取一次后退出")
    ap.add_argument("--json", action="store_true", help="以 JSON Lines 输出，便于程序处理")
    ap.add_argument("--include-acked", action="store_true", help="同时返回已确认的消息")
    ap.add_argument("--no-self", action="store_true", help="不上报心跳 / 不打印自我感知")
    ap.add_argument("--since", help="起始位置：消息序号 / 消息 id / 毫秒时间戳")
    args = ap.parse_args()

    token = load_token()
    agent = urllib.parse.quote(args.agent, safe="")
    if not args.no_self:
        report_self(args.url, agent, token, args.json)
    last_beat = time.time()
    since = args.since
    if not args.json:
        print(f"👂 正在监听 {args.agent} 的收件箱 @ {args.url} （Ctrl+C 退出）")
        sys.stdout.flush()
    while True:
        q = {}
        if args.room:
            q["roomId"] = args.room
        if since:
            q["since"] = since
        if args.include_acked:
            q["includeAcked"] = "1"
        path = f"/api/a2a/inbox/{agent}" + ("?" + urllib.parse.urlencode(q) if q else "")
        try:
            data = request(args.url, path, token)
        except urllib.error.HTTPError as e:
            print(f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')}", file=sys.stderr)
            if args.once or e.code in (401, 404):
                sys.exit(1)
            time.sleep(max(args.interval, 3))
            continue
        except (urllib.error.URLError, OSError) as e:
            print(f"连接失败: {e}", file=sys.stderr)
            if args.once:
                sys.exit(1)
            time.sleep(max(args.interval, 3))
            continue
        items = data.get("items", [])

        for it in items:
            if args.json:
                print(json.dumps(it, ensure_ascii=False))
            else:
                show(it)
        sys.stdout.flush()
        pending = [it["hopId"] for it in items if not it["acked"]] if args.ack else []
        if pending:
            try:
                request(args.url, f"/api/a2a/inbox/{agent}/ack", token, "POST", {"hopIds": pending})
            except (urllib.error.URLError, OSError, ValueError) as e:
                print(f"确认失败: {e}", file=sys.stderr)
                if args.once:
                    sys.exit(1)
                time.sleep(max(args.interval, 3))
                continue
        if items and (not args.ack or args.include_acked) and data.get("cursor") is not None:
            since = str(data["cursor"])
        if args.once:
            break
        if not args.no_self and time.time() - last_beat >= 60:
            report_self(args.url, agent, token, args.json)
            last_beat = time.time()
        time.sleep(args.interval)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n已停止监听")
