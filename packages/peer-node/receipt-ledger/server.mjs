import { createServer } from 'node:http'
import { once } from 'node:events'
import { openReceiptLedger } from './ledger.mjs'
import { createReceiptDeliveryGuard } from './anti-loop.mjs'
import { LedgerError } from './errors.mjs'

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(data))
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 256 * 1024) throw new LedgerError('PAYLOAD_TOO_LARGE', 'Request body exceeds 256 KiB', 413)
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new LedgerError('INVALID_JSON', 'Request body must be valid JSON', 400)
  }
}

export async function createReceiptLedgerServer({
  directory = ':memory:',
  port = 0,
  signingKeyPem = null,
  signerPeerId = null,
  clock = Date.now,
} = {}) {
  const ledger = openReceiptLedger({ directory, signingKeyPem, signerPeerId, clock })
  const guard = createReceiptDeliveryGuard(ledger)

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true })
      }
      if (req.method === 'GET' && path === '/verify') {
        const verify = ledger.verifyChain()
        const antiLoop = guard.verifyAntiLoopInvariant()
        return sendJson(res, verify.ok && antiLoop.holds ? 200 : 409, { verify, antiLoop })
      }
      if (req.method === 'GET' && path.startsWith('/sessions/')) {
        const parts = path.slice('/sessions/'.length).split('/').map(decodeURIComponent)
        if (parts.length !== 2) throw new LedgerError('NOT_FOUND', 'Expected /sessions/:issueId/:senderPeerId', 404)
        return sendJson(res, 200, ledger.getSessionView(parts[0], parts[1]))
      }
      if (req.method === 'POST' && path === '/dispatch') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, ledger.recordDispatch(body))
      }
      if (req.method === 'POST' && path === '/ack/transport') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, ledger.recordTransportAck(body))
      }
      if (req.method === 'POST' && path === '/ack/verified-done') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, ledger.recordVerifiedDone(body))
      }
      if (req.method === 'POST' && path === '/inbound') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, guard.processInbound(body))
      }
      throw new LedgerError('NOT_FOUND', `Route not found: ${req.method} ${path}`, 404)
    } catch (err) {
      if (err instanceof LedgerError) {
        return sendJson(res, err.status, { error: err.message, code: err.code, details: err.details ?? null })
      }
      return sendJson(res, 500, { error: err.message, code: 'INTERNAL_ERROR' })
    }
  })

  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    server,
    ledger,
    guard,
    port: address.port,
    baseUrl,
    async close() {
      await new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
      ledger.close()
    },
  }
}
