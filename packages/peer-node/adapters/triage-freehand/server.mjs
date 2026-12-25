import { createServer } from 'node:http'
import { once } from 'node:events'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createIdentity } from '../../web/identity.js'
import { connect } from '../../web/client.js'
import { loadIdentity } from '../../lib/key-file.mjs'
import { createFreehandTriageNode, FREEHAND_RUNTIME } from './index.mjs'

async function ensureIdentity(identityFile) {
  if (!identityFile) {
    return createIdentity()
  }
  const absPath = resolve(identityFile)
  try {
    await access(absPath)
    return await loadIdentity(absPath)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
    const id = await createIdentity()
    await mkdir(dirname(absPath), { recursive: true })
    await writeFile(absPath, JSON.stringify(id, null, 2) + '\n', { mode: 0o600 })
    return id
  }
}

export async function startTriageServer(config = {}) {
  const relayUrl = config.relayUrl || process.env.PEERNODE_RELAY_URL || 'http://127.0.0.1:3889'
  const plazaUrl = config.plazaUrl ?? process.env.PEERNODE_PLAZA_URL ?? 'http://127.0.0.1:3888'
  const plazaAuthToken = config.plazaAuthToken ?? process.env.PLAZA_A2A_TOKEN ?? ''
  const plazaRoomId = config.plazaRoomId || process.env.PEERNODE_PLAZA_ROOM_ID || 'all'
  const channel = config.channel || process.env.PEERNODE_TRIAGE_CHANNEL || 'plaza'
  const identityFile = config.identityFile ?? process.env.TRIAGE_IDENTITY_FILE ?? ''
  const fallbackOwnerId = config.fallbackOwnerId || process.env.TRIAGE_FALLBACK_OWNER_ID || ''
  const freehandBin = config.freehandBin || process.env.FREEHAND_BIN || 'freehand'
  const freehandModel = config.freehandModel ?? process.env.FREEHAND_MODEL ?? ''
  const freehandEffort = config.freehandEffort || process.env.FREEHAND_EFFORT || 'low'
  const pollIntervalMs = Number(config.pollIntervalMs ?? process.env.TRIAGE_POLL_MS ?? 2500)
  const healthHost = config.healthHost || process.env.TRIAGE_HEALTH_HOST || '127.0.0.1'
  const healthPort = Number(config.healthPort ?? process.env.TRIAGE_HEALTH_PORT ?? 3891)
  const nodeName = config.nodeName || process.env.TRIAGE_NODE_NAME || 'Freehand Triage Router'

  if (!fallbackOwnerId) {
    throw new Error('TRIAGE_FALLBACK_OWNER_ID (fallbackOwnerId) is required to prevent unowned black-hole messages')
  }

  const identity = config.identity || (await ensureIdentity(identityFile))
  const relayClient = config.relayClient || (await connect(relayUrl, identity))

  const triageNode = createFreehandTriageNode({
    relayClient,
    plazaUrl,
    plazaAuthToken,
    plazaRoomId,
    channel,
    fallbackOwnerId,
    recognizer: config.recognizer || null,
    freehandBin,
    freehandModel,
    freehandEffort,
    fetchImpl: config.fetchImpl || globalThis.fetch,
    clock: config.clock || Date.now,
  })

  const registration = await triageNode.registerTriageNode({
    name: nodeName,
    plazaRegister: Boolean(plazaUrl),
  })

  let polling = false
  let stopped = false

  async function tick() {
    if (stopped || polling) return []
    polling = true
    try {
      return await triageNode.pollOnce()
    } finally {
      polling = false
    }
  }

  let timer = null
  if (pollIntervalMs > 0) {
    timer = setInterval(() => {
      tick().catch((err) => {
        console.error('[triage-freehand] poll error:', err?.message || err)
      })
    }, pollIntervalMs)
    timer.unref()
  }

  const healthServer = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          ok: true,
          runtime: FREEHAND_RUNTIME,
          nodeId: triageNode.id,
          relayUrl,
          plazaUrl: plazaUrl || null,
          channel,
          fallbackOwnerId,
          stats: triageNode.getStats(),
        })
      )
      return
    }
    if (url.pathname === '/stats' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(triageNode.getStats()))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'not found' }))
  })

  healthServer.listen(healthPort, healthHost)
  await once(healthServer, 'listening')
  const addr = healthServer.address()
  const healthUrl = `http://${healthHost}:${addr.port}`

  async function close() {
    stopped = true
    if (timer) clearInterval(timer)
    await new Promise((resolveClose) => healthServer.close(resolveClose))
  }

  return {
    nodeId: triageNode.id,
    registration,
    triageNode,
    healthUrl,
    tick,
    close,
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  startTriageServer()
    .then((srv) => {
      console.log(
        JSON.stringify({
          event: 'triage_freehand_started',
          nodeId: srv.nodeId,
          runtime: FREEHAND_RUNTIME,
          healthUrl: srv.healthUrl,
        })
      )
      const shutdown = async (signal) => {
        console.log(JSON.stringify({ event: 'triage_freehand_stopping', signal }))
        await srv.close()
        process.exit(0)
      }
      process.on('SIGINT', () => shutdown('SIGINT'))
      process.on('SIGTERM', () => shutdown('SIGTERM'))
    })
    .catch((err) => {
      console.error('[triage-freehand] fatal:', err?.message || err)
      process.exit(1)
    })
}
