#!/usr/bin/env node
// peernode CLI: register / report-turn / send / directory.
// Default: call the local 3892 REST API. --direct calls the shared core module in-process.
import { pathToFileURL } from 'node:url'
import { createCore, ToolError } from './core.mjs'

const COMMANDS = { register: '/v1/register', 'report-turn': '/v1/report-turn', send: '/v1/send', directory: '/v1/directory' }
const BOOL = new Set(['createOnPlaza', 'direct', 'help'])

export function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      if (BOOL.has(key)) { out[key] = true; continue }
      const v = argv[++i]
      if (key === 'to' && out.to !== undefined) out.to = [].concat(out.to, v)
      else out[key] = v
    } else out._.push(a)
  }
  return out
}

const USAGE = '用法: node cli.mjs <register|report-turn|send|directory> [--key value ...] [--json {...}] [--direct]\n' +
  '  report-turn --human-slug human-nika --bot-slug wx-nika --direction roundtrip --channel wechat --user-message "..." --bot-reply "..." [--turn-id ID] [--visibility envelope]\n' +
  '  send --from wx-nika --to human-nika --text "..." [--visibility envelope]\n' +
  '  register --slug human-father [--runtime earth] [--name 爸爸]\n' +
  '  directory [--kind human] [--runtime earth] [--query 爸爸]\n' +
  '环境: PEERNODE_MCP_URL (默认 http://127.0.0.1:3892), PEERNODE_MCP_TOKEN (可选 Bearer)'

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  const cmd = args._[0]
  if (!cmd || args.help || !COMMANDS[cmd]) { console.log(USAGE); return cmd && !args.help ? 2 : 0 }
  let payload = {}
  if (args.json) payload = JSON.parse(args.json)
  for (const [k, v] of Object.entries(args)) if (!['_', 'json', 'direct', 'help', 'url'].includes(k)) payload[k] = v
  let result
  if (args.direct) {
    const core = createCore()
    try { result = await core.callTool({ register: 'peernode_register', 'report-turn': 'peernode_report_turn', send: 'peernode_send', directory: 'peernode_directory' }[cmd], payload) }
    catch (err) { result = { ok: false, error: err.message, status: err instanceof ToolError ? err.status : 500 } }
  } else {
    const base = (args.url || process.env.PEERNODE_MCP_URL || 'http://127.0.0.1:3892').replace(/\/+$/, '')
    const headers = { 'Content-Type': 'application/json' }
    if (process.env.PEERNODE_MCP_TOKEN) headers.Authorization = 'Bearer ' + process.env.PEERNODE_MCP_TOKEN
    const res = await fetch(base + COMMANDS[cmd], { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) })
    result = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }))
  }
  console.log(JSON.stringify(result, null, 2))
  return result?.ok === false ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
