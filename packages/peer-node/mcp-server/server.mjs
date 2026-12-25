#!/usr/bin/env node
// PeerNode unified reporting gateway: MCP (Streamable HTTP POST /mcp + --stdio), REST /v1/*, one core.
import { createServer } from 'node:http'
import { timingSafeEqual, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { createCore, TOOL_DEFINITIONS, ToolError, PROTOCOL_VERSION } from './core.mjs'

const SERVER_INFO = { name: 'peernode-report', version: '1.0.0' }
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

function tokenOk(header, token) {
  if (!token) return true
  const provided = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const a = Buffer.from(provided), b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function handleRpc(core, msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  const { id, method, params } = msg
  const isNotification = id === undefined || id === null
  const ok = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result })
  const fail = (code, message, data) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion
      return ok({ protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: 'PeerNode 统一上报协议 ' + PROTOCOL_VERSION + '：peernode_register / peernode_report_turn / peernode_send / peernode_directory' })
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOL_DEFINITIONS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
    case 'tools/call': {
      const name = params?.name
      if (!TOOL_DEFINITIONS.some((t) => t.name === name)) return fail(-32602, 'Unknown tool: ' + name)
      try {
        const result = await core.callTool(name, params?.arguments || {})
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: result?.ok === false })
      } catch (err) {
        if (err instanceof ToolError) return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message, status: err.status }) }], structuredContent: { ok: false, error: err.message, status: err.status }, isError: true })
        return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message }) }], isError: true })
      }
    }
    default:
      if (typeof method === 'string' && method.startsWith('notifications/')) return null
      return fail(-32601, 'Method not found: ' + method)
  }
}

async function readBody(req, max = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) { size += c.length; if (size > max) throw new ToolError('请求体过大', 413); chunks.push(c) }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

function sendJson(res, status, body, headers = {}) {
  const data = body == null ? '' : JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(data)
}

const REST = Object.fromEntries(TOOL_DEFINITIONS.map((t) => [t.rest, t.name]))

export function createHttpServer({ core = createCore(), token = process.env.PEERNODE_MCP_TOKEN || '' } = {}) {
  const sessions = new Set()
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1'))
    const p = url.pathname.replace(/\/+$/, '') || '/'
    try {
      if (p === '/health' && req.method === 'GET') return sendJson(res, 200, { ...(await core.health()), auth: token ? 'bearer' : 'none' })
      if (p === '/' && req.method === 'GET') return sendJson(res, 200, { service: SERVER_INFO, protocol: PROTOCOL_VERSION, mcp: 'POST /mcp', rest: Object.keys(REST), health: '/health', auth: token ? 'bearer' : 'none' })
      const isMcp = p === '/mcp'
      const tool = REST[p]
      if (!isMcp && !tool) return sendJson(res, 404, { ok: false, error: 'not found' })
      if (!tokenOk(req.headers.authorization, token)) return sendJson(res, 401, { ok: false, error: '需要 Authorization: Bearer <PEERNODE_MCP_TOKEN>' }, { 'WWW-Authenticate': 'Bearer' })
      if (isMcp) {
        if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST, DELETE' }); return res.end() }
        if (req.method === 'DELETE') return sendJson(res, 200, { ok: true })
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); return res.end() }
        let body
        try { body = await readBody(req) } catch (err) { return sendJson(res, err.status || 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
        if (Array.isArray(body)) {
          const out = (await Promise.all(body.map((m) => handleRpc(core, m)))).filter(Boolean)
          const init = body.find((m) => m?.method === 'initialize')
          const headers = {}
          if (init) { const sid = randomUUID(); sessions.add(sid); headers['Mcp-Session-Id'] = sid }
          return out.length ? sendJson(res, 200, out, headers) : sendJson(res, 202, null, headers)
        }
        const out = await handleRpc(core, body)
        const headers = {}
        if (body?.method === 'initialize') { const sid = randomUUID(); sessions.add(sid); headers['Mcp-Session-Id'] = sid }
        return out ? sendJson(res, 200, out, headers) : sendJson(res, 202, null, headers)
      }
      let args = {}
      if (req.method === 'POST') {
        try { args = await readBody(req) } catch { return sendJson(res, 400, { ok: false, error: 'JSON 无效' }) }
      } else if (req.method === 'GET' && tool === 'peernode_directory') {
        args = Object.fromEntries(url.searchParams)
      } else {
        res.writeHead(405, { Allow: tool === 'peernode_directory' ? 'GET, POST' : 'POST' }); return res.end()
      }
      try {
        const result = await core.callTool(tool, args)
        return sendJson(res, result?.ok === false ? 502 : 200, result)
      } catch (err) {
        if (err instanceof ToolError) return sendJson(res, err.status, { ok: false, error: err.message })
        return sendJson(res, 500, { ok: false, error: err.message })
      }
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message })
    }
  })
}

export async function runStdio(core = createCore(), input = process.stdin, output = process.stdout) {
  let buffer = ''
  let chain = Promise.resolve()
  input.setEncoding('utf8')
  for await (const chunk of input) {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      chain = chain.then(async () => {
        let msg
        try { msg = JSON.parse(line) } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); return }
        const replies = Array.isArray(msg) ? (await Promise.all(msg.map((m) => handleRpc(core, m)))).filter(Boolean) : await handleRpc(core, msg)
        if (replies && (!Array.isArray(replies) || replies.length)) output.write(JSON.stringify(replies) + '\n')
      })
    }
  }
  await chain
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--stdio')) {
    await runStdio()
  } else {
    const port = Number(process.env.PEERNODE_MCP_PORT || 3892)
    const host = process.env.PEERNODE_MCP_HOST || '127.0.0.1'
    const server = createHttpServer()
    server.listen(port, host, () => console.log('PeerNode MCP/REST 上报服务 http://' + host + ':' + server.address().port + ' auth=' + (process.env.PEERNODE_MCP_TOKEN ? 'bearer' : 'none')))
    const stop = () => server.close(() => process.exit(0))
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  }
}
