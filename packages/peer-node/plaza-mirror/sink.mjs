import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  DEFAULT_MAX_PAYLOAD_BYTES,
  SCHEMA_VERSION,
  ValidationError,
  describeSchema,
  validateEvent,
} from './schema.mjs'
import { PlazaMirrorStore } from './store.mjs'
import { SseHub } from './sse.mjs'

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
}

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, {
    ...BASE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
  })
  res.end(JSON.stringify(body))
}

function parseNonNegativeInt(raw, name, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(String(raw))) {
    throw new ValidationError(`Query parameter "${name}" must be a non-negative integer`, {
      status: 400,
      code: 'INVALID_QUERY_PARAM',
      errors: [{ path: name, message: 'must be a non-negative integer' }],
    })
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new ValidationError(`Query parameter "${name}" is out of range`, {
      status: 400,
      code: 'INVALID_QUERY_PARAM',
      errors: [{ path: name, message: 'out of safe integer range' }],
    })
  }
  return value
}

async function readJsonBody(req, maxBytes) {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new ValidationError('Content-Type must be application/json', {
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      errors: [{ path: 'content-type', message: 'expected application/json' }],
    })
  }

  const contentLengthHeader = req.headers['content-length']
  if (contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume()
      throw new ValidationError(`Payload exceeds maximum allowed size of ${maxBytes} bytes`, {
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        errors: [{ path: '$', message: `declared length ${declaredLength} exceeds ${maxBytes} bytes` }],
      })
    }
  }

  const chunks = []
  let totalBytes = 0
  for await (const chunk of req) {
    totalBytes += chunk.length
    if (totalBytes > maxBytes) {
      throw new ValidationError(`Payload exceeds maximum allowed size of ${maxBytes} bytes`, {
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        errors: [{ path: '$', message: `body size exceeds ${maxBytes} bytes` }],
      })
    }
    chunks.push(chunk)
  }

  const rawText = Buffer.concat(chunks).toString('utf8')
  if (!rawText.trim()) {
    throw new ValidationError('Request body must not be empty', {
      status: 400,
      code: 'INVALID_JSON',
      errors: [{ path: '$', message: 'empty body' }],
    })
  }

  try {
    return JSON.parse(rawText)
  } catch (error) {
    throw new ValidationError(`Malformed JSON body: ${error.message}`, {
      status: 400,
      code: 'INVALID_JSON',
      errors: [{ path: '$', message: 'invalid JSON syntax' }],
    })
  }
}

export async function createPlazaMirrorSink({
  host = '127.0.0.1',
  port = 0,
  dbPath = ':memory:',
  ringCapacity = 256,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  heartbeatMs = 15_000,
  clock = Date.now,
} = {}) {
  const store = new PlazaMirrorStore({ dbPath, ringCapacity })
  const hub = new SseHub({ heartbeatMs })

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host || `${host}:${server.address()?.port || 0}`}`
      const url = new URL(req.url || '/', origin)
      const pathname = url.pathname

      if (pathname === '/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          schemaVersion: SCHEMA_VERSION,
          stats: store.stats(),
          sseSubscribers: hub.subscriberCount,
        })
      }

      if (pathname === '/v1/schema' && req.method === 'GET') {
        return sendJson(res, 200, describeSchema())
      }

      if (pathname === '/v1/events' && req.method === 'POST') {
        const rawBody = await readJsonBody(req, maxPayloadBytes)
        const event = validateEvent(rawBody)
        const result = store.append(event, clock())
        if (result.duplicate) {
          return sendJson(res, 409, {
            error: `Duplicate eventId "${event.eventId}"`,
            code: 'DUPLICATE_EVENT_ID',
            eventId: event.eventId,
            existingSeq: result.record?.seq ?? null,
          })
        }
        hub.publish(result.record)
        return sendJson(res, 201, {
          ok: true,
          seq: result.record.seq,
          ingestedAt: result.record.ingestedAt,
          event: result.record.event,
        })
      }

      if (pathname === '/v1/events' && req.method === 'GET') {
        const afterSeq = parseNonNegativeInt(url.searchParams.get('afterSeq'), 'afterSeq', 0)
        const limit = parseNonNegativeInt(url.searchParams.get('limit'), 'limit', 100)
        const source = url.searchParams.get('source') || 'auto'
        if (!['auto', 'ring', 'sqlite'].includes(source)) {
          throw new ValidationError('Query parameter "source" must be auto, ring, or sqlite', {
            status: 400,
            code: 'INVALID_QUERY_PARAM',
            errors: [{ path: 'source', message: 'must be one of auto, ring, sqlite' }],
          })
        }
        const channel = url.searchParams.get('channel') || undefined
        const kind = url.searchParams.get('kind') || undefined
        const actorId = url.searchParams.get('actorId') || undefined

        const events = store.query({ afterSeq, limit, channel, kind, actorId, source })
        const nextSeq = events.length > 0 ? events[events.length - 1].seq : afterSeq
        return sendJson(res, 200, {
          events,
          nextSeq,
          stats: store.stats(),
        })
      }

      if (pathname.startsWith('/v1/events/') && req.method === 'GET') {
        const eventId = decodeURIComponent(pathname.slice('/v1/events/'.length))
        const record = store.getByEventId(eventId)
        if (!record) {
          return sendJson(res, 404, {
            error: `Event "${eventId}" not found`,
            code: 'EVENT_NOT_FOUND',
          })
        }
        return sendJson(res, 200, record)
      }

      if (pathname === '/v1/stream' && req.method === 'GET') {
        const lastEventIdHeader = req.headers['last-event-id']
        const rawAfter = lastEventIdHeader !== undefined
          ? String(lastEventIdHeader)
          : url.searchParams.get('afterSeq')
        const filter = {
          channel: url.searchParams.get('channel') || undefined,
          kind: url.searchParams.get('kind') || undefined,
          actorId: url.searchParams.get('actorId') || undefined,
        }

        let replayRecords = []
        if (rawAfter !== null && rawAfter !== undefined && rawAfter !== '') {
          const afterSeq = parseNonNegativeInt(rawAfter, 'afterSeq', 0)
          replayRecords = store.query({
            afterSeq,
            limit: 500,
            channel: filter.channel,
            kind: filter.kind,
            actorId: filter.actorId,
            source: 'auto',
          })
        }

        hub.subscribe(req, res, { filter, replayRecords })
        return
      }

      return sendJson(res, 404, {
        error: `Route ${req.method} ${pathname} not found`,
        code: 'NOT_FOUND',
      })
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendJson(res, error.status, {
          error: error.message,
          code: error.code,
          errors: error.errors,
        })
      }
      return sendJson(res, 500, {
        error: 'Internal plaza mirror sink error',
        code: 'INTERNAL_ERROR',
      })
    }
  })

  try {
    server.listen(port, host)
    await once(server, 'listening')
  } catch (error) {
    hub.closeAll()
    store.close()
    throw error
  }

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const url = `http://${host}:${actualPort}`

  let closed = false
  return {
    url,
    port: actualPort,
    store,
    hub,
    async close() {
      if (closed) return
      closed = true
      hub.closeAll()
      const closing = new Promise(resolve => server.close(resolve))
      server.closeAllConnections?.()
      await closing
      store.close()
    },
  }
}
