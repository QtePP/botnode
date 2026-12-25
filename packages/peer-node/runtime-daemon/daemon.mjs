#!/usr/bin/env node
// PeerNode Multi-Runtime, Multi-Node Parallel Local Agent Adapter Daemon.
// Inspired by Multica (local multi-CLI daemon), T3 Code (unified Agent Server + Adapters/ + ACP),
// and Orca (parallel multi-CLI fleet orchestration).
//
// Features:
//   - Activates multiple independent PeerNode agent nodes simultaneously (each with own identity & isolated session store)
//   - Non-blocking parallel envelope dispatch across nodes with configurable concurrency pool
//   - Reuses PeerNode's 4-interface Universal Bot Adapter (registerBot / resolveSession / runTurn / emitReceipt)
//   - Local HTTP control plane on 127.0.0.1:3893 (/health, /nodes, POST /nodes, POST /dispatch)
import http from 'node:http'
import crypto from 'node:crypto'
import { mkdir, readFile, rename, writeFile as fsWriteFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import { loadIdentity } from '../lib/key-file.mjs'
import {
  DEFAULT_GEMINI_MODEL,
  createMemorySessionStore,
  emitReceipt,
  isLoopOrReceiptMessage,
  registerBot,
  resolveSession,
  runTurn,
} from './contract.mjs'
import { createDefaultAdapterRegistry } from './adapters/index.mjs'

export const DEFAULT_DAEMON_PORT = 3893
export const DEFAULT_RELAY_URL = 'http://127.0.0.1:3889'
export const DEFAULT_REPORT_URL = 'http://127.0.0.1:3892'

function createSemaphore(limit) {
  let active = 0
  let maxObserved = 0
  const queue = []
  return {
    get active() { return active },
    get maxObserved() { return maxObserved },
    async run(fn) {
      if (active >= limit) {
        await new Promise(r => queue.push(r))
      }
      active += 1
      if (active > maxObserved) maxObserved = active
      try {
        return await fn()
      } finally {
        active -= 1
        const next = queue.shift()
        if (next) next()
      }
    },
  }
}

async function ensureIdentity(identityFile) {
  await mkdir(dirname(identityFile), { recursive: true, mode: 0o700 })
  if (existsSync(identityFile)) {
    return loadIdentity(identityFile)
  }
  const identity = await createIdentity()
  const tmp = `${identityFile}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 6)}`
  await fsWriteFile(tmp, JSON.stringify(identity, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, identityFile)
  return identity
}

async function registerOnReportService({ reportUrl, reportToken, slug, peerId, name, runtime, role, fetchImpl = globalThis.fetch }) {
  if (!reportUrl) return { ok: false, skipped: true }
  const headers = { 'Content-Type': 'application/json' }
  if (reportToken) headers.Authorization = `Bearer ${reportToken}`
  try {
    const res = await fetchImpl(reportUrl.replace(/\/+$/, '') + '/v1/register', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug,
        peerId,
        name,
        runtime,
        role: role || `${runtime} runtime node`,
        createOnPlaza: true,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    const body = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, body }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolveBody, reject) => {
    let raw = ''
    req.on('data', chunk => {
      raw += chunk.toString('utf8')
      if (raw.length > maxBytes) reject(new Error('Request body too large'))
    })
    req.on('end', () => {
      if (!raw.trim()) return resolveBody({})
      try { resolveBody(JSON.parse(raw)) } catch { reject(new Error('Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

export async function createRuntimeDaemon(config = {}) {
  const registry = config.registry || createDefaultAdapterRegistry()
  const relayUrl = config.relayUrl || process.env.PEERNODE_RELAY_URL || DEFAULT_RELAY_URL
  const reportUrl = config.reportUrl !== undefined ? config.reportUrl : (process.env.PEERNODE_MCP_URL || '')
  const reportToken = config.reportToken || process.env.PEERNODE_MCP_TOKEN || ''
  const identitiesDir = resolve(config.identitiesDir || join(process.cwd(), '.peernode-runtime-identities'))
  const maxConcurrency = Math.max(1, Number(config.maxConcurrency || 8))
  const pollIntervalMs = Math.max(150, Number(config.pollIntervalMs || 1500))
  const port = config.port !== undefined ? Number(config.port) : DEFAULT_DAEMON_PORT
  const host = config.host || '127.0.0.1'
  const connectImpl = config.connectImpl || connect
  const fetchImpl = config.fetchImpl || globalThis.fetch
  const logger = config.logger || (() => {})

  const semaphore = createSemaphore(maxConcurrency)
  const nodes = new Map() // slug -> ManagedNode
  const startedAt = Date.now()
  let pollTimer = null
  let server = null
  let closed = false

  async function activateNode(nodeSpec) {
    if (!nodeSpec || !nodeSpec.slug) throw new Error('Node spec requires slug')
    const slug = String(nodeSpec.slug).trim()
    if (nodes.has(slug)) {
      throw new Error(`Node "${slug}" is already active`)
    }
    const adapterName = String(nodeSpec.adapter || nodeSpec.runtime || 'gemini').toLowerCase()
    const runtime = String(nodeSpec.runtime || adapterName).trim()
    const name = String(nodeSpec.name || nodeSpec.displayName || slug).trim()
    const model = nodeSpec.model || (['gemini', 'freehand', 'dsh'].includes(adapterName) ? DEFAULT_GEMINI_MODEL : undefined)
    const adapter = registry.create(adapterName, {
      ...(nodeSpec.adapterOptions || {}),
      runtime,
      model,
      mode: nodeSpec.mode,
      command: nodeSpec.command,
      args: nodeSpec.args,
      cwd: nodeSpec.cwd,
      baseUrl: nodeSpec.baseUrl,
      apiKey: nodeSpec.apiKey,
      systemPrompt: nodeSpec.systemPrompt,
      timeoutMs: nodeSpec.timeoutMs,
      fetchImpl: nodeSpec.fetchImpl || fetchImpl,
    })

    const identityFile = nodeSpec.identityFile
      ? resolve(nodeSpec.identityFile)
      : join(identitiesDir, `${slug}.json`)
    const identity = nodeSpec.identity || await ensureIdentity(identityFile)
    const sessionStore = createMemorySessionStore()

    let client = null
    let registration = null
    let plazaRegistration = null
    let lastSeq = Number(nodeSpec.startAfterSeq || 0)

    if (nodeSpec.connectToRelay !== false && relayUrl) {
      client = await connectImpl(nodeSpec.relayUrl || relayUrl, identity)
      registration = await registerBot(client, {
        name,
        runtime,
        model: adapter.model,
        office: nodeSpec.office,
        ownerPeerId: nodeSpec.ownerPeerId,
        work: nodeSpec.work || `PeerNode ${runtime} runtime node`,
        skills: nodeSpec.skills || [runtime, adapterName],
        tools: nodeSpec.tools || ['peernode_directory', 'peernode_send', 'peernode_reply'],
        topics: nodeSpec.topics || [runtime],
        invite: nodeSpec.invite || config.invite || process.env.PEERNODE_INVITE,
        contacts: nodeSpec.contacts || config.contacts || [],
      })
      // Advance cursor to current latest seq unless explicitly instructed to replay history
      if (nodeSpec.replayExisting !== true && lastSeq === 0) {
        try {
          const initial = await client.call({ op: 'inbox', limit: 20 })
          const msgs = initial?.messages || []
          if (msgs.length > 0) {
            lastSeq = Math.max(...msgs.map(m => Number(m.seq || 0)))
          }
        } catch {}
      }
    }

    if (reportUrl && nodeSpec.registerOnPlaza !== false) {
      plazaRegistration = await registerOnReportService({
        reportUrl,
        reportToken,
        slug,
        peerId: identity.id,
        name,
        runtime,
        role: nodeSpec.role || nodeSpec.work,
        fetchImpl,
      })
    }

    const managed = {
      slug,
      name,
      runtime,
      adapterName,
      model: adapter.model || model || null,
      peerId: identity.id,
      identityFile,
      identity,
      adapter,
      executor: adapter.createExecutor(),
      sessionStore,
      client,
      registration,
      plazaRegistration,
      lastSeq,
      inFlightIds: new Set(),
      activeTurns: 0,
      completedTurns: 0,
      failedTurns: 0,
      lastTurn: null,
      recentTurns: [],
      online: Boolean(client),
      activatedAt: Date.now(),
    }

    nodes.set(slug, managed)
    logger('node_activated', { slug, peerId: managed.peerId, runtime, adapter: adapterName, model: managed.model })
    return managed
  }

  async function processEnvelopeForNode(managed, rawMessage) {
    const msgId = rawMessage.id
    if (!msgId || managed.inFlightIds.has(msgId)) return null
    if (managed.sessionStore.hasProcessed(msgId)) return null
    managed.inFlightIds.add(msgId)
    managed.activeTurns += 1

    const turnStart = Date.now()
    try {
      let text = rawMessage.text
      if (text === undefined && rawMessage.mode !== 'public' && managed.client) {
        text = await managed.client.read(rawMessage)
      }
      const envelope = {
        ...rawMessage,
        text: String(text || ''),
        senderPeerId: rawMessage.from || rawMessage.senderPeerId,
      }

      if (isLoopOrReceiptMessage(envelope, managed.peerId)) {
        return { skipped: true, reason: 'loop_or_receipt', messageId: msgId }
      }

      const session = resolveSession(envelope, managed.sessionStore, {
        botId: managed.peerId,
        runtime: managed.runtime,
      })

      const outcome = await runTurn(session, envelope, {
        client: managed.client,
        executor: managed.executor,
        store: managed.sessionStore,
      })

      if (outcome.skipped) {
        return outcome
      }

      let replySent = null
      let receiptSent = null
      if (managed.client && envelope.from && envelope.from !== managed.peerId) {
        const replyText = String(outcome.reply || outcome.summary || '').trim()
        if (replyText) {
          const sameChannel = (envelope.channel || 'plaza') === (envelope.channel || 'plaza')
          const canThread = sameChannel && (
            envelope.mode === 'public' ||
            envelope.from === envelope.from ||
            (envelope.to || []).includes(envelope.from)
          )
          try { await managed.client.call({ op: 'meet', target: envelope.from }) } catch {}
          replySent = await managed.client.send({
            mode: 'private',
            channel: envelope.channel || 'plaza',
            to: [envelope.from],
            ...(canThread && envelope.id ? { parentId: envelope.id } : {}),
            text: replyText,
            requestId: `rd-reply-${managed.slug}-${envelope.id}`.slice(0, 100),
          })
        }
        receiptSent = await emitReceipt(managed.client, envelope, outcome, {
          responsibleNode: managed.peerId,
          channel: envelope.channel || 'plaza',
        })
      }

      const turnEnd = Date.now()
      const timing = {
        messageId: msgId,
        seq: rawMessage.seq ?? null,
        from: envelope.from || null,
        startedAt: turnStart,
        finishedAt: turnEnd,
        durationMs: turnEnd - turnStart,
        replySeq: replySent?.message?.seq ?? null,
        receiptSeq: receiptSent?.message?.seq ?? null,
        replyPreview: String(outcome.reply || '').slice(0, 160),
        status: outcome.status,
      }
      managed.completedTurns += 1
      managed.lastTurn = timing
      managed.recentTurns.push(timing)
      if (managed.recentTurns.length > 20) managed.recentTurns.shift()
      logger('turn_completed', { slug: managed.slug, ...timing })
      return { outcome, replySent, receiptSent, timing }
    } catch (err) {
      managed.failedTurns += 1
      logger('turn_failed', { slug: managed.slug, messageId: msgId, error: err.message })
      return { ok: false, error: err.message, messageId: msgId }
    } finally {
      managed.activeTurns = Math.max(0, managed.activeTurns - 1)
      managed.inFlightIds.delete(msgId)
    }
  }

  /**
   * Polls all active nodes' 3889 inboxes concurrently and dispatches incoming envelopes
   * in parallel via the shared semaphore pool (non-blocking across nodes).
   */
  async function pollOnce() {
    if (closed) return []
    const dispatched = []
    await Promise.all([...nodes.values()].map(async managed => {
      if (!managed.client) return
      try {
        const res = await managed.client.call({ op: 'inbox', after: managed.lastSeq, limit: 50 })
        const messages = res?.messages || []
        for (const msg of messages) {
          if (typeof msg.seq === 'number' && msg.seq > managed.lastSeq) {
            managed.lastSeq = msg.seq
          }
          if (msg.from === managed.peerId) continue
          if (managed.inFlightIds.has(msg.id) || managed.sessionStore.hasProcessed(msg.id)) continue
          // Fire concurrently through the semaphore pool without blocking other nodes
          const p = semaphore.run(() => processEnvelopeForNode(managed, msg))
          dispatched.push(p)
        }
      } catch (err) {
        logger('poll_error', { slug: managed.slug, error: err.message })
      }
    }))
    return Promise.all(dispatched)
  }

  /**
   * Dispatches parallel local turns across specified nodes (used by POST /dispatch & tests).
   */
  async function dispatchParallel(tasks = []) {
    const batchStart = Date.now()
    const results = await Promise.all(tasks.map(task => semaphore.run(async () => {
      const managed = nodes.get(task.slug)
      if (!managed) throw new Error(`Unknown active node "${task.slug}"`)
      const envelope = {
        id: task.id || `local_${crypto.randomUUID()}`,
        from: task.from || 'local-dispatcher',
        senderPeerId: task.from || 'local-dispatcher',
        to: [managed.peerId],
        text: String(task.prompt || task.text || ''),
        channel: 'plaza',
        mode: 'private',
      }
      const turnStart = Date.now()
      managed.activeTurns += 1
      try {
        const session = resolveSession(envelope, managed.sessionStore, {
          botId: managed.peerId,
          runtime: managed.runtime,
        })
        const outcome = await runTurn(session, envelope, {
          client: managed.client,
          executor: managed.executor,
          store: managed.sessionStore,
        })
        const turnEnd = Date.now()
        const record = {
          slug: managed.slug,
          peerId: managed.peerId,
          runtime: managed.runtime,
          model: managed.model,
          status: outcome.status,
          reply: outcome.reply,
          startedAt: turnStart,
          finishedAt: turnEnd,
          durationMs: turnEnd - turnStart,
        }
        managed.completedTurns += 1
        managed.lastTurn = record
        return record
      } finally {
        managed.activeTurns = Math.max(0, managed.activeTurns - 1)
      }
    })))
    const batchEnd = Date.now()
    return {
      ok: true,
      wallClockMs: batchEnd - batchStart,
      sumDurationMs: results.reduce((acc, r) => acc + r.durationMs, 0),
      maxObservedConcurrency: semaphore.maxObserved,
      results,
    }
  }

  function snapshotNodes() {
    return [...nodes.values()].map(m => ({
      slug: m.slug,
      name: m.name,
      peerId: m.peerId,
      runtime: m.runtime,
      adapter: m.adapterName,
      model: m.model,
      online: m.online,
      lastSeq: m.lastSeq,
      activeTurns: m.activeTurns,
      completedTurns: m.completedTurns,
      failedTurns: m.failedTurns,
      lastTurn: m.lastTurn,
      activatedAt: m.activatedAt,
    }))
  }

  async function startHttpServer() {
    if (config.http === false) return null
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${host}`)
      const json = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(body))
      }
      try {
        if (req.method === 'GET' && url.pathname === '/health') {
          return json(200, {
            ok: true,
            service: 'peernode-runtime-daemon',
            uptimeMs: Date.now() - startedAt,
            relayUrl,
            nodeCount: nodes.size,
            activeTurns: semaphore.active,
            maxConcurrency,
            maxObservedConcurrency: semaphore.maxObserved,
            adapters: registry.list(),
          })
        }
        if (req.method === 'GET' && url.pathname === '/nodes') {
          return json(200, { ok: true, nodes: snapshotNodes() })
        }
        if (req.method === 'POST' && url.pathname === '/nodes') {
          const body = await readJsonBody(req)
          const specs = Array.isArray(body.nodes) ? body.nodes : [body]
          const activated = await Promise.all(specs.map(s => activateNode(s)))
          return json(201, {
            ok: true,
            activated: activated.map(m => ({
              slug: m.slug,
              peerId: m.peerId,
              name: m.name,
              runtime: m.runtime,
              adapter: m.adapterName,
              model: m.model,
            })),
          })
        }
        if (req.method === 'POST' && url.pathname === '/dispatch') {
          const body = await readJsonBody(req)
          const tasks = Array.isArray(body.tasks)
            ? body.tasks
            : (Array.isArray(body.targets) ? body.targets : [...nodes.keys()]).map(slug => ({
                slug,
                prompt: body.prompt,
              }))
          const result = await dispatchParallel(tasks)
          return json(200, result)
        }
        json(404, { ok: false, error: 'Not found' })
      } catch (err) {
        json(400, { ok: false, error: err.message })
      }
    })
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, host, () => resolveListen())
    })
    return server
  }

  // Activate all initial nodes in parallel!
  const initialSpecs = Array.isArray(config.nodes) ? config.nodes : []
  if (initialSpecs.length > 0) {
    await Promise.all(initialSpecs.map(spec => activateNode(spec)))
  }

  await startHttpServer()

  if (config.autoPoll !== false) {
    let polling = false
    pollTimer = setInterval(async () => {
      if (polling || closed) return
      polling = true
      try { await pollOnce() } finally { polling = false }
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  return {
    registry,
    nodes,
    activateNode,
    pollOnce,
    processEnvelopeForNode,
    dispatchParallel,
    snapshotNodes,
    get port() { return server?.address()?.port ?? null },
    get url() { return server ? `http://${host}:${server.address().port}` : null },
    async close() {
      closed = true
      if (pollTimer) clearInterval(pollTimer)
      for (const m of nodes.values()) {
        try { await m.adapter.close?.() } catch {}
      }
      if (server) {
        await new Promise(r => server.close(r))
      }
    },
  }
}

export function parseSpawnSpecs(spawnArg) {
  if (!spawnArg) return []
  return String(spawnArg)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(item => {
      const [slug, adapter = 'gemini', model] = item.split(':').map(x => x.trim())
      return {
        slug,
        name: slug,
        adapter,
        runtime: adapter,
        ...(model ? { model } : {}),
      }
    })
}

export async function main(argv = process.argv.slice(2)) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) args[key] = true
      else { args[key] = next; i++ }
    }
  }

  let fileConfig = {}
  if (args.config) {
    fileConfig = JSON.parse(await readFile(resolve(args.config), 'utf8'))
  }

  const cliNodes = parseSpawnSpecs(args.spawn)
  const mergedNodes = [...(fileConfig.nodes || []), ...cliNodes]
  if (mergedNodes.length === 0) {
    mergedNodes.push(
      { slug: 'gemini-alpha', name: 'Gemini · Alpha', adapter: 'gemini', runtime: 'gemini', model: DEFAULT_GEMINI_MODEL },
      { slug: 'freehand-gemini', name: 'Freehand · Gemini', adapter: 'freehand', runtime: 'freehand', mode: 'gateway', model: DEFAULT_GEMINI_MODEL },
      { slug: 'dsh-gemini', name: 'DSH · Gemini', adapter: 'dsh', runtime: 'dsh', mode: 'gateway', model: DEFAULT_GEMINI_MODEL },
    )
  }

  const daemon = await createRuntimeDaemon({
    ...fileConfig,
    nodes: mergedNodes,
    relayUrl: args.relayUrl || fileConfig.relayUrl || DEFAULT_RELAY_URL,
    reportUrl: args.reportUrl !== undefined ? args.reportUrl : (fileConfig.reportUrl || DEFAULT_REPORT_URL),
    identitiesDir: args.identitiesDir || fileConfig.identitiesDir,
    port: args.port !== undefined ? Number(args.port) : (fileConfig.port ?? DEFAULT_DAEMON_PORT),
    maxConcurrency: args.concurrency ? Number(args.concurrency) : (fileConfig.maxConcurrency || 8),
    pollIntervalMs: args.pollMs ? Number(args.pollMs) : (fileConfig.pollIntervalMs || 1500),
    logger: (event, data) => console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...data })),
  })

  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'daemon_ready',
    url: daemon.url,
    nodes: daemon.snapshotNodes().map(n => ({ slug: n.slug, peerId: n.peerId, runtime: n.runtime, model: n.model })),
  }))

  const shutdown = async () => {
    await daemon.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  return daemon
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error('[runtime-daemon] fatal:', err.message)
    process.exit(1)
  })
}
