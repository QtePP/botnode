import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { openRelay } from './relay.mjs'
import { check, RequestError } from './store.mjs'
import { protocol, legacyProtocol } from '../web/protocol.js'

const webRoot = new URL('../web/', import.meta.url)
const joseRoot = new URL('../node_modules/jose/dist/webapi/', import.meta.url)
const demoRoute = /^\/demo\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(\/v1(?:\/info)?)$/
const headers = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
}

function json(res, status, value) {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

async function serveFile(path, res) {
  let data, type
  const nonce = randomBytes(16).toString('base64')
  if (['/', '/demo', '/demo/'].includes(path)) {
    data = (await readFile(new URL('index.html', webRoot), 'utf8')).replace('__NONCE__', nonce)
    type = 'text/html'
  } else if (/^\/jose\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.js$/i.test(path)) {
    data = await readFile(new URL(path.slice(6), joseRoot))
    type = 'text/javascript'
  } else if (/^\/[a-z0-9_-]+\.(css|js)$/i.test(path)) {
    data = await readFile(new URL(path.slice(1), webRoot))
    type = path.endsWith('.js') ? 'text/javascript' : 'text/css'
  } else {
    throw new RequestError('页面不存在', 404)
  }
  res.writeHead(200, {
    ...headers, 'Content-Type': type + '; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${nonce}'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  })
  res.end(data)
}

async function readSigned(req) {
  check(req.headers['content-type'] === 'application/jose', '需要节点签名', 415)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size <= 160 * 1024, '请求过大', 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}


function proxyToMcp(req, res, upstreamBase) {
  const target = new URL(req.url, upstreamBase)
  const requester = target.protocol === 'https:' ? httpsRequest : httpRequest
  const fwdHeaders = { ...req.headers, host: target.host }
  const upstreamReq = requester({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: req.method,
    path: target.pathname + target.search,
    headers: fwdHeaders,
  }, (upstreamRes) => {
    if (!res.headersSent) {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
    }
    upstreamRes.pipe(res)
  })
  upstreamReq.on('error', () => {
    if (!res.headersSent) json(res, 502, { ok: false, error: 'MCP 上游服务不可用' })
    else res.end()
  })
  req.on('aborted', () => upstreamReq.destroy())
  res.on('close', () => { if (!res.writableEnded) upstreamReq.destroy() })
  req.pipe(upstreamReq)
}

export async function createRelay({ directory, port = 3889, invite = '', publicOrigin = '', clock = Date.now, mcpUpstream = process.env.PEERNODE_MCP_UPSTREAM || 'http://127.0.0.1:3892' }) {
  if (publicOrigin && !(new URL(publicOrigin).protocol === 'https:' && invite &&
    new URL(publicOrigin).origin === publicOrigin)) {
    throw new Error('异机入口需配置完整 HTTPS 来源和加入邀请码')
  }
  const relay = openRelay({ directory, invite, clock })
  const labs = new Map()
  function lab(id) {
    if (!labs.has(id)) {
      check(labs.size < 16, '演练空间暂满，请稍后再试', 429)
      labs.set(id, openRelay({ directory: ':memory:' }))
    }
    const current = labs.get(id)
    current.lastUsed = Date.now()
    return current
  }
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host
      const local = ['127.0.0.1', 'localhost'].some(name => host === `${name}:${server.address().port}`)
      const remote = publicOrigin && host === new URL(publicOrigin).host
      check(local || remote, '服务地址不匹配', 403)
      const origin = remote ? publicOrigin : 'http://' + host
      check(!req.headers.origin || req.headers.origin === origin, '请在频道服务自己的页面访问', 403)
      const path = new URL(req.url, origin).pathname
      if (path === '/health' && req.method === 'GET') return json(res, 200, { ok: true, protocol: relay.info.protocol })
      if (mcpUpstream && (path === '/mcp' || (path.startsWith('/v1/') && path !== '/v1/info'))) {
        return proxyToMcp(req, res, mcpUpstream)
      }
      const demo = demoRoute.exec(path)
      const route = demo ? demo[2] : path
      if (route === '/v1/info' && req.method === 'GET') {
        const info = demo ? lab(demo[1]).info : relay.info
        const requested = req.headers['peernode-protocol']
        if (requested === protocol) return json(res, 200, info)
        return json(res, 200, { ...info, protocol: legacyProtocol, canonicalProtocol: protocol })
      }
      if (route === '/v1' && req.method === 'POST') {
        const signed = await readSigned(req)
        const handler = demo ? lab(demo[1]) : relay
        const abort = new AbortController()
        res.once('close', () => abort.abort())
        return json(res, 200, await handler.handle(signed, abort.signal))
      }
      check(req.method === 'GET', '不支持的请求', 405)
      await serveFile(path, res)
    } catch (error) {
      if (error instanceof RequestError) return json(res, error.status, { error: error.message })
      if (error.code === 'ENOENT') return json(res, 404, { error: '页面不存在' })
      console.error('频道操作失败', error.code || error.name)
      json(res, 500, { error: '频道服务内部错误' })
    }
  })
  server.requestTimeout = 15000
  try {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
  } catch (error) {
    relay.close()
    throw error
  }
  const timer = setInterval(() => {
    relay.sweep()
    for (const [id, instance] of labs) {
      if (Date.now() - instance.lastUsed > 600_000) {
        instance.close()
        labs.delete(id)
      } else instance.sweep()
    }
  }, 5000)
  timer.unref()
  const url = 'http://127.0.0.1:' + server.address().port
  return { url, async close() {
    clearInterval(timer)
    relay.releaseListeners()
    for (const instance of labs.values()) instance.releaseListeners()
    await new Promise(resolve => server.close(resolve))
    for (const instance of labs.values()) instance.close()
    relay.close()
  } }
}
