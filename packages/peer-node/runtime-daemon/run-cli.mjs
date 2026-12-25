#!/usr/bin/env node
// PeerNode Human -> Local Agent CLI Wrapper (人作为一个节点通信流).
// Runs a prompt through any registered RuntimeAdapter (gemini, freehand, dsh, codex, acp, custom-cli),
// prints the agent's reply, and automatically reports the observed turn (human <-> local agent)
// to PeerNode 3892 (/v1/report-turn) with observerType: "agent_observed" so it lands as a 1:1
// private envelope on 3889 and appears on 3888 Plaza.
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_GEMINI_MODEL,
  createMemorySessionStore,
  resolveSession,
  runTurn,
} from './contract.mjs'
import { createDefaultAdapterRegistry } from './adapters/index.mjs'

export const DEFAULT_REPORT_URL = 'http://127.0.0.1:3892'

export function parseCliArgs(argv) {
  const out = { _: [] }
  const BOOL = new Set(['json', 'noReport', 'help'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      if (BOOL.has(key)) { out[key] = true; continue }
      out[key] = argv[++i]
    } else {
      out._.push(a)
    }
  }
  return out
}

export async function reportObservedTurn({
  reportUrl = DEFAULT_REPORT_URL,
  reportToken = process.env.PEERNODE_MCP_TOKEN || '',
  humanSlug = 'human-nika',
  botSlug,
  channel = 'runtime-cli',
  userMessage,
  botReply,
  visibility = 'envelope',
  turnId,
  sessionId,
  observerSlug,
  fetchImpl = globalThis.fetch,
}) {
  const endpoint = reportUrl.replace(/\/+$/, '') + '/v1/report-turn'
  const headers = { 'Content-Type': 'application/json' }
  if (reportToken) headers.Authorization = `Bearer ${reportToken}`
  const payload = {
    humanSlug,
    botSlug,
    direction: 'roundtrip',
    channel,
    userMessage,
    botReply,
    visibility,
    turnId: turnId || `rtcli-${crypto.randomUUID()}`,
    sessionId,
    observerSlug: observerSlug || botSlug,
    observerType: 'agent_observed',
  }
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(`Report service error (${res.status}): ${body?.error || 'unknown'}`)
  }
  return body
}

export async function runHumanToAgentTurn(options = {}) {
  const registry = options.registry || createDefaultAdapterRegistry()
  const adapterName = String(options.adapter || 'gemini').toLowerCase()
  const prompt = String(options.prompt || '').trim()
  if (!prompt) throw new Error('run-cli requires --prompt "..."')

  const humanSlug = String(options.human || 'human-nika').trim()
  const agentSlug = String(options.agent || `agent-${adapterName}`).trim()
  const model = options.model || (['gemini', 'freehand', 'dsh'].includes(adapterName) ? DEFAULT_GEMINI_MODEL : undefined)

  const adapter = registry.create(adapterName, {
    model,
    mode: options.mode,
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    systemPrompt: options.systemPrompt,
    timeoutMs: options.timeoutMs ? Number(options.timeoutMs) : undefined,
    fetchImpl: options.fetchImpl,
  })

  const store = options.store || createMemorySessionStore()
  const envelope = {
    id: `cli_${crypto.randomUUID()}`,
    from: humanSlug,
    senderPeerId: humanSlug,
    to: [agentSlug],
    text: prompt,
    channel: options.channel || 'runtime-cli',
    mode: 'private',
  }

  try {
    const session = resolveSession(envelope, store, { botId: agentSlug, runtime: adapter.runtime })
    const outcome = await runTurn(session, envelope, {
      executor: adapter.createExecutor(),
      store,
    })

    let report = null
    if (!options.noReport) {
      const reportUrl = options.reportUrl || process.env.PEERNODE_MCP_URL || DEFAULT_REPORT_URL
      report = await reportObservedTurn({
        reportUrl,
        reportToken: options.reportToken || process.env.PEERNODE_MCP_TOKEN || '',
        humanSlug,
        botSlug: agentSlug,
        channel: options.channel || 'runtime-cli',
        userMessage: prompt,
        botReply: outcome.reply,
        visibility: options.visibility || 'envelope',
        turnId: options.turnId,
        sessionId: session.sessionId,
        observerSlug: options.observerSlug || agentSlug,
        fetchImpl: options.fetchImpl,
      })
    }

    return {
      ok: true,
      adapter: adapterName,
      runtime: adapter.runtime,
      model: outcome.model || adapter.model || model || null,
      humanSlug,
      agentSlug,
      reply: outcome.reply,
      metrics: outcome.metrics,
      report,
    }
  } finally {
    await adapter.close?.()
  }
}

const USAGE = [
  '用法: node run-cli.mjs --adapter <gemini|freehand|dsh|codex|acp|custom-cli> --prompt "..."',
  '可选参数:',
  '  --human <slug>        人类节点 slug（默认 human-nika）',
  '  --agent <slug>        本地 Agent 节点 slug（默认 agent-<adapter>）',
  '  --model <id>          模型名称（Gemini/Freehand/DSH 默认 gemini-neon-task）',
  '  --mode <gateway|cli>  适配器运行模式',
  '  --command <bin>       ACP / custom-cli / cli 模式的可执行文件',
  '  --report-url <url>    PeerNode 3892 上报地址（默认 $PEERNODE_MCP_URL 或 http://127.0.0.1:3892）',
  '  --observer-slug <s>   上报观测节点 slug（默认等于 --agent）',
  '  --no-report           仅运行不自动上报',
  '  --json                以 JSON 输出完整结果与回执',
].join('\n')

export async function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv)
  if (args.help || (!args.prompt && args._.length === 0)) {
    console.log(USAGE)
    return args.help ? 0 : 2
  }
  const prompt = args.prompt || args._.join(' ')
  const res = await runHumanToAgentTurn({
    adapter: args.adapter || 'gemini',
    prompt,
    human: args.human || 'human-nika',
    agent: args.agent,
    model: args.model,
    mode: args.mode,
    command: args.command,
    cwd: args.cwd,
    baseUrl: args.baseUrl,
    reportUrl: args.reportUrl,
    observerSlug: args.observerSlug,
    channel: args.channel,
    visibility: args.visibility,
    turnId: args.turnId,
    noReport: Boolean(args.noReport),
  })
  if (args.json) {
    console.log(JSON.stringify(res, null, 2))
  } else {
    console.log(res.reply)
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { if (code) process.exit(code) }).catch(err => {
    console.error('[run-cli] error:', err.message)
    process.exit(1)
  })
}
