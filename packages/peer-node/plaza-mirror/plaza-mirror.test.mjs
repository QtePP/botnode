import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPlazaMirrorSink, SCHEMA_VERSION } from './index.mjs'

function makeEvent(overrides = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
    ts: 1766680000000,
    kind: 'human.message',
    channel: 'plaza',
    actor: { id: 'human-1', role: 'human', name: 'Alice' },
    payload: { text: 'hello plaza' },
    ...overrides,
  }
}

async function openSse(url, headers = {}) {
  const controller = new AbortController()
  const res = await fetch(url, {
    headers: { Accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events = []
  let connected = false

  async function readNextFrame(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    while (true) {
      const sep = buffer.indexOf('\n\n')
      if (sep !== -1) {
        const block = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        if (block.startsWith(':')) {
          if (block.includes('connected')) connected = true
          continue
        }
        const frame = { id: null, event: null, data: null }
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) frame.id = line.slice(4)
          else if (line.startsWith('event: ')) frame.event = line.slice(7)
          else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6))
        }
        events.push(frame)
        return frame
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out waiting for SSE frame')
      let timer
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out waiting for SSE chunk')), remaining) }),
      ]).finally(() => clearTimeout(timer))
      if (chunk.done) throw new Error('SSE stream ended unexpectedly')
      buffer += decoder.decode(chunk.value, { stream: true })
      if (!connected && buffer.includes(': connected\n\n')) {
        connected = true
      }
    }
  }

  async function waitConnected(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs
    while (!connected) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out waiting for SSE connected comment')
      let timer
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out waiting for SSE connect')), remaining) }),
      ]).finally(() => clearTimeout(timer))
      if (chunk.done) throw new Error('SSE stream closed before connected')
      buffer += decoder.decode(chunk.value, { stream: true })
      if (buffer.includes(': connected\n\n')) {
        connected = true
      }
    }
  }

  return {
    events,
    waitConnected,
    readNextFrame,
    async close() {
      controller.abort()
      try { await reader.cancel() } catch {}
    },
  }
}

test('E2E: ingest -> validate -> persist -> read back -> SSE live push', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plaza-mirror-e2e-'))
  const dbPath = join(dir, 'mirror.sqlite')
  const sink = await createPlazaMirrorSink({ port: 0, dbPath, ringCapacity: 16 })
  t.after(async () => {
    await sink.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const healthRes = await fetch(`${sink.url}/health`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.ok, true)
  assert.equal(health.schemaVersion, SCHEMA_VERSION)

  const schemaRes = await fetch(`${sink.url}/v1/schema`)
  assert.equal(schemaRes.status, 200)
  const schema = await schemaRes.json()
  assert.equal(schema.schemaVersion, SCHEMA_VERSION)
  assert.equal(schema.additionalProperties, false)

  const sse = await openSse(`${sink.url}/v1/stream`)
  t.after(() => sse.close())
  await sse.waitConnected()

  const ev1 = makeEvent({
    eventId: 'evt-human-1',
    kind: 'human.message',
    actor: { id: 'human-alice', role: 'human', name: 'Alice' },
    payload: { text: 'Ping from 3888 human runtime' },
    source: 'plaza-3888',
  })
  const ev2 = makeEvent({
    eventId: 'evt-bot-1',
    kind: 'bot.message',
    actor: { id: 'bot-pee3', role: 'bot', name: 'Pee3' },
    targets: ['human-alice'],
    parentEventId: 'evt-human-1',
    correlationId: 'corr-1',
    payload: { text: 'Pong from bot', latencyMs: 12 },
    tags: ['plaza', 'e2e'],
  })

  const post1 = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ev1),
  })
  assert.equal(post1.status, 201)
  const body1 = await post1.json()
  assert.equal(body1.ok, true)
  assert.equal(body1.seq, 1)

  const post2 = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ev2),
  })
  assert.equal(post2.status, 201)
  const body2 = await post2.json()
  assert.equal(body2.seq, 2)

  const frame1 = await sse.readNextFrame()
  const frame2 = await sse.readNextFrame()
  assert.equal(frame1.id, '1')
  assert.equal(frame1.event, 'plaza.observation')
  assert.equal(frame1.data.event.eventId, 'evt-human-1')
  assert.equal(frame2.id, '2')
  assert.equal(frame2.data.event.eventId, 'evt-bot-1')

  const listRes = await fetch(`${sink.url}/v1/events?afterSeq=0&limit=10`)
  assert.equal(listRes.status, 200)
  const listBody = await listRes.json()
  assert.equal(listBody.events.length, 2)
  assert.equal(listBody.nextSeq, 2)
  assert.equal(listBody.events[0].event.eventId, 'evt-human-1')
  assert.equal(listBody.events[1].event.eventId, 'evt-bot-1')

  const singleRes = await fetch(`${sink.url}/v1/events/evt-bot-1`)
  assert.equal(singleRes.status, 200)
  const single = await singleRes.json()
  assert.equal(single.seq, 2)
  assert.equal(single.event.correlationId, 'corr-1')
})

test('Persistence: bounded ring-buffer eviction while SQLite retains full history', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plaza-mirror-ring-'))
  const dbPath = join(dir, 'ring.sqlite')
  const sink = await createPlazaMirrorSink({ port: 0, dbPath, ringCapacity: 3 })
  t.after(async () => {
    await sink.close()
    rmSync(dir, { recursive: true, force: true })
  })

  for (let i = 1; i <= 5; i++) {
    const res = await fetch(`${sink.url}/v1/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeEvent({ eventId: `ring-evt-${i}`, payload: { index: i } })),
    })
    assert.equal(res.status, 201)
  }

  const ringRes = await fetch(`${sink.url}/v1/events?source=ring`)
  const ringBody = await ringRes.json()
  assert.deepEqual(ringBody.events.map(r => r.seq), [3, 4, 5])
  assert.equal(ringBody.stats.ringSize, 3)
  assert.equal(ringBody.stats.ringCapacity, 3)
  assert.equal(ringBody.stats.ringEvicted, 2)
  assert.equal(ringBody.stats.totalPersisted, 5)

  const autoRes = await fetch(`${sink.url}/v1/events?afterSeq=0&source=auto`)
  const autoBody = await autoRes.json()
  assert.deepEqual(autoBody.events.map(r => r.seq), [1, 2, 3, 4, 5])
})

test('SSE: channel filtering and Last-Event-ID catch-up replay without duplicates', async (t) => {
  const sink = await createPlazaMirrorSink({ port: 0, dbPath: ':memory:', ringCapacity: 16 })
  t.after(() => sink.close())

  for (const [id, channel] of [['c1', 'plaza'], ['c2', 'ops'], ['c3', 'plaza']]) {
    const res = await fetch(`${sink.url}/v1/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeEvent({ eventId: id, channel })),
    })
    assert.equal(res.status, 201)
  }

  const sse = await openSse(`${sink.url}/v1/stream?channel=plaza`, { 'Last-Event-ID': '1' })
  t.after(() => sse.close())

  const replayed = await sse.readNextFrame()
  assert.equal(replayed.id, '3')
  assert.equal(replayed.data.event.eventId, 'c3')

  const post4 = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeEvent({ eventId: 'c4', channel: 'ops' })),
  })
  assert.equal(post4.status, 201)

  const post5 = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeEvent({ eventId: 'c5', channel: 'plaza' })),
  })
  assert.equal(post5.status, 201)

  const live = await sse.readNextFrame()
  assert.equal(live.id, '5')
  assert.equal(live.data.event.eventId, 'c5')
})

test('Negative cases: bad schema, unknown fields, malformed JSON, wrong Content-Type, duplicate eventId', async (t) => {
  const sink = await createPlazaMirrorSink({ port: 0, dbPath: ':memory:' })
  t.after(() => sink.close())

  // 1. Missing required fields
  const rMissing = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ schemaVersion: SCHEMA_VERSION }),
  })
  assert.equal(rMissing.status, 400)
  const bMissing = await rMissing.json()
  assert.equal(bMissing.code, 'INVALID_EVENT_SCHEMA')
  assert.ok(Array.isArray(bMissing.errors) && bMissing.errors.length >= 4)

  // 2. Unknown top-level field (never silently dropped)
  const rUnknown = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeEvent({ unexpectedField: 'boom' })),
  })
  assert.equal(rUnknown.status, 400)
  const bUnknown = await rUnknown.json()
  assert.equal(bUnknown.code, 'INVALID_EVENT_SCHEMA')
  assert.ok(bUnknown.errors.some(e => e.path === 'unexpectedField'))

  // 3. Invalid enum kind & actor.role
  const rEnum = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeEvent({ kind: 'unknown.kind', actor: { id: 'a', role: 'alien' } })),
  })
  assert.equal(rEnum.status, 400)
  const bEnum = await rEnum.json()
  assert.ok(bEnum.errors.some(e => e.path === 'kind'))
  assert.ok(bEnum.errors.some(e => e.path === 'actor.role'))

  // 4. Malformed JSON
  const rBadJson = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"broken": ',
  })
  assert.equal(rBadJson.status, 400)
  const bBadJson = await rBadJson.json()
  assert.equal(bBadJson.code, 'INVALID_JSON')

  // 5. Wrong Content-Type
  const rWrongCt = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(makeEvent()),
  })
  assert.equal(rWrongCt.status, 415)
  const bWrongCt = await rWrongCt.json()
  assert.equal(bWrongCt.code, 'UNSUPPORTED_MEDIA_TYPE')

  // Verify zero events were silently persisted
  const afterInvalid = await (await fetch(`${sink.url}/v1/events`)).json()
  assert.equal(afterInvalid.events.length, 0)
  assert.equal(afterInvalid.stats.totalPersisted, 0)

  // 6. Duplicate eventId rejected with 409
  const dupEvent = makeEvent({ eventId: 'dup-1' })
  const first = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(dupEvent),
  })
  assert.equal(first.status, 201)

  const second = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(dupEvent),
  })
  assert.equal(second.status, 409)
  const dupBody = await second.json()
  assert.equal(dupBody.code, 'DUPLICATE_EVENT_ID')
  assert.equal(dupBody.existingSeq, 1)
})

test('Negative case: oversized payload rejected with 413 and not persisted', async (t) => {
  const sink = await createPlazaMirrorSink({
    port: 0,
    dbPath: ':memory:',
    maxPayloadBytes: 512,
  })
  t.after(() => sink.close())

  const oversized = makeEvent({
    eventId: 'too-big-1',
    payload: { blob: 'x'.repeat(1024) },
  })
  const res = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(oversized),
  })
  assert.equal(res.status, 413)
  const body = await res.json()
  assert.equal(body.code, 'PAYLOAD_TOO_LARGE')

  const list = await (await fetch(`${sink.url}/v1/events`)).json()
  assert.equal(list.stats.totalPersisted, 0)
})

test('Durability: events survive full sink restart from SQLite and hydrate ring buffer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plaza-mirror-restart-'))
  const dbPath = join(dir, 'durable.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Instance 1: ingest 3 events then shut down
  const sink1 = await createPlazaMirrorSink({ port: 0, dbPath, ringCapacity: 2 })
  for (let i = 1; i <= 3; i++) {
    const res = await fetch(`${sink1.url}/v1/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeEvent({ eventId: `durable-${i}`, payload: { step: i } })),
    })
    assert.equal(res.status, 201)
  }
  await sink1.close()

  // Instance 2: restart against same SQLite file on a new ephemeral port
  const sink2 = await createPlazaMirrorSink({ port: 0, dbPath, ringCapacity: 2 })
  t.after(() => sink2.close())

  const health = await (await fetch(`${sink2.url}/health`)).json()
  assert.equal(health.stats.totalPersisted, 3)
  assert.equal(health.stats.newestSeq, 3)
  assert.equal(health.stats.ringSize, 2)
  assert.equal(health.stats.oldestRingSeq, 2)

  // Read back all 3 events from SQLite
  const all = await (await fetch(`${sink2.url}/v1/events?afterSeq=0`)).json()
  assert.deepEqual(all.events.map(e => e.event.eventId), ['durable-1', 'durable-2', 'durable-3'])

  // Ingest a 4th event after restart -> monotonic seq=4
  const post4 = await fetch(`${sink2.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeEvent({ eventId: 'durable-4', payload: { step: 4 } })),
  })
  assert.equal(post4.status, 201)
  const body4 = await post4.json()
  assert.equal(body4.seq, 4)

  // SSE replay from seq=2 across restart delivers seq 3 and 4
  const sse = await openSse(`${sink2.url}/v1/stream?afterSeq=2`)
  t.after(() => sse.close())
  const f3 = await sse.readNextFrame()
  const f4 = await sse.readNextFrame()
  assert.equal(f3.data.event.eventId, 'durable-3')
  assert.equal(f4.data.event.eventId, 'durable-4')
})

test('Negative case: chunked oversized payload without Content-Length rejected with 413', async (t) => {
  const sink = await createPlazaMirrorSink({
    port: 0,
    dbPath: ':memory:',
    maxPayloadBytes: 256,
  })
  t.after(() => sink.close())

  const stream = new ReadableStream({
    start(controller) {
      const chunk = JSON.stringify(makeEvent({ eventId: 'chunked-big', payload: { data: 'a'.repeat(512) } }))
      controller.enqueue(new TextEncoder().encode(chunk.slice(0, 120)))
      controller.enqueue(new TextEncoder().encode(chunk.slice(120)))
      controller.close()
    },
  })

  const res = await fetch(`${sink.url}/v1/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: stream,
    duplex: 'half',
  })
  assert.equal(res.status, 413)
  const body = await res.json()
  assert.equal(body.code, 'PAYLOAD_TOO_LARGE')

  const list = await (await fetch(`${sink.url}/v1/events`)).json()
  assert.equal(list.stats.totalPersisted, 0)
})

test('Query filtering, single-event 404, and invalid query parameter rejection', async (t) => {
  const sink = await createPlazaMirrorSink({ port: 0, dbPath: ':memory:', ringCapacity: 2 })
  t.after(() => sink.close())

  const fixtures = [
    makeEvent({ eventId: 'q1', channel: 'plaza', kind: 'human.message', actor: { id: 'h1', role: 'human' } }),
    makeEvent({ eventId: 'q2', channel: 'plaza', kind: 'bot.action', actor: { id: 'b1', role: 'bot' } }),
    makeEvent({ eventId: 'q3', channel: 'ops', kind: 'bot.action', actor: { id: 'b1', role: 'bot' } }),
  ]
  for (const ev of fixtures) {
    const r = await fetch(`${sink.url}/v1/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ev),
    })
    assert.equal(r.status, 201)
  }

  const filtered = await (await fetch(`${sink.url}/v1/events?channel=plaza&kind=bot.action&actorId=b1&source=sqlite`)).json()
  assert.deepEqual(filtered.events.map(e => e.event.eventId), ['q2'])

  const missing = await fetch(`${sink.url}/v1/events/does-not-exist`)
  assert.equal(missing.status, 404)
  assert.equal((await missing.json()).code, 'EVENT_NOT_FOUND')

  const badQuery = await fetch(`${sink.url}/v1/events?afterSeq=-5`)
  assert.equal(badQuery.status, 400)
  assert.equal((await badQuery.json()).code, 'INVALID_QUERY_PARAM')

  const badSource = await fetch(`${sink.url}/v1/events?source=invalid`)
  assert.equal(badSource.status, 400)
  assert.equal((await badSource.json()).code, 'INVALID_QUERY_PARAM')
})
