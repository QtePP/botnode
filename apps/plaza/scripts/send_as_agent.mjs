#!/usr/bin/env node
// Cross-platform zero-dependency CLI to send envelopes, inspect desks, or inquire in PeerNode Plaza (Node.js 18+).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAZA_DIR = path.dirname(__dirname);
const BASE = (process.env.PLAZA_URL || "http://127.0.0.1:3888").replace(/\/+$/, "");

const USAGE = `以某个节点（人类节点 / 云端 Bot / 本机 Agent）的身份向广场寄信封。

寄信封:
  node scripts/send_as_agent.mjs <主题|plaza> <agentId|名称> <内容...> [选项]
  选项:
    --kind notify|inquiry|answer|chat|decision   （也接受中文：主动告知/旁观追问/本人答复/自由发言/拍板）
    --to <节点>            收件人，可重复；不写时按内容里的 @ 决定
    --subject <主题>       信封主题
    --reason <缘由>        例如 "感觉对方可能知道"
    --summary <摘要>       公开封面摘要
    --parent <信封id>      关联到另一封信封
    --reply-to <信封id>    回复某封信封
  <主题> 只是标签，可写 plaza 表示使用寄件人的出生点。任何节点都可以寄给任何节点，不受主题限制。

只读观测工位:
  node scripts/send_as_agent.mjs --desk <agentId|名称>

旁观追问（找当事人了解）:
  node scripts/send_as_agent.mjs --inquire <信封id> <追问者> [问题...] [--to sender|recipient|both|<节点>]

环境变量:
  PLAZA_URL   默认 http://127.0.0.1:3888
  PLAZA_TOKEN 默认读取脚本旁 ../data/.a2a_token（本机回环可不带）`;

function usage(code = 1) {
  console.error(USAGE);
  process.exit(code);
}

function loadToken() {
  const envToken = (process.env.PLAZA_TOKEN || "").trim();
  if (envToken) return envToken;
  const tokenPath = path.join(PLAZA_DIR, "data", ".a2a_token");
  try {
    return fs.readFileSync(tokenPath, "utf8").replace(/\s+/g, "");
  } catch {
    return "";
  }
}

function authHeaders(token, extra = {}) {
  const headers = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function requireOptionValue(args, index, flag) {
  if (index + 1 >= args.length) {
    console.error(`选项 ${flag} 缺少参数值`);
    process.exit(1);
  }
  return args[index + 1];
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) usage(1);
  if (args[0] === "-h" || args[0] === "--help") usage(0);

  const token = loadToken();

  if (args[0] === "--desk") {
    if (args.length < 2) usage(1);
    const url = `${BASE}/api/a2a/desks/${encodeURIComponent(args[1])}`;
    const res = await fetch(url, { headers: authHeaders(token) });
    const text = await res.text();
    process.stdout.write(text.endsWith("\n") ? text : text + "\n");
    if (!res.ok) process.exit(1);
    return;
  }

  if (args[0] === "--inquire") {
    if (args.length < 3) usage(1);
    const eid = args[1];
    const from = args[2];
    let to = "recipient";
    const parts = [];
    for (let i = 3; i < args.length; i++) {
      if (args[i] === "--to") {
        to = requireOptionValue(args, i, "--to");
        i++;
      } else {
        parts.push(args[i]);
      }
    }
    const text = parts.join(" ");
    const payload = { from, to };
    if (text) payload.text = text;
    const url = `${BASE}/api/a2a/envelopes/${encodeURIComponent(eid)}/inquire`;
    const res = await fetch(url, {
      method: "POST",
      headers: authHeaders(token, { "Content-Type": "application/json; charset=utf-8" }),
      body: JSON.stringify(payload),
    });
    const respText = await res.text();
    process.stdout.write(respText.endsWith("\n") ? respText : respText + "\n");
    if (res.status !== 201) {
      console.error(`追问失败 (HTTP ${res.status})`);
      process.exit(1);
    }
    return;
  }

  if (args.length < 3) usage(1);
  const topic = args[0] === "plaza" ? "" : args[0];
  const agent = args[1];
  let kind = "";
  let replyTo = "";
  let subject = "";
  let reason = "";
  let summary = "";
  let parentEnvelopeId = "";
  const toList = [];
  const textParts = [];

  for (let i = 2; i < args.length; i++) {
    switch (args[i]) {
      case "--kind":
        kind = requireOptionValue(args, i, "--kind");
        i++;
        break;
      case "--reply-to":
        replyTo = requireOptionValue(args, i, "--reply-to");
        i++;
        break;
      case "--subject":
        subject = requireOptionValue(args, i, "--subject");
        i++;
        break;
      case "--reason":
        reason = requireOptionValue(args, i, "--reason");
        i++;
        break;
      case "--summary":
        summary = requireOptionValue(args, i, "--summary");
        i++;
        break;
      case "--parent":
        parentEnvelopeId = requireOptionValue(args, i, "--parent");
        i++;
        break;
      case "--to":
        toList.push(requireOptionValue(args, i, "--to"));
        i++;
        break;
      default:
        textParts.push(args[i]);
        break;
    }
  }

  if (textParts.length === 0) usage(1);
  const payload = { from: agent, text: textParts.join(" ") };
  if (topic) payload.topic = topic;
  if (kind) payload.kind = kind;
  if (replyTo) payload.replyTo = replyTo;
  if (subject) payload.subject = subject;
  if (reason) payload.reason = reason;
  if (summary) payload.summary = summary;
  if (parentEnvelopeId) payload.parentEnvelopeId = parentEnvelopeId;
  if (toList.length > 0) payload.to = toList;

  const res = await fetch(`${BASE}/api/a2a/envelopes`, {
    method: "POST",
    headers: authHeaders(token, { "Content-Type": "application/json; charset=utf-8" }),
    body: JSON.stringify(payload),
  });
  const respText = await res.text();
  process.stdout.write(respText.endsWith("\n") ? respText : respText + "\n");
  if (res.status !== 201) {
    console.error(`寄出失败 (HTTP ${res.status})`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`请求失败: ${err?.message || err}`);
  process.exit(1);
});
