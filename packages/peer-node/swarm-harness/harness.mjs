import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { cpus, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const RELAY_SCRIPT = fileURLToPath(new URL('./relay-server.mjs', import.meta.url))
const WORKER_SCRIPT = fileURLToPath(new URL('./node-worker.mjs', import.meta.url))

function round2(n) {
  return Math.round(n * 100) / 100
}

export function summarizeLatencies(values) {
  if (!values.length) {
    return { count: 0, min: null, p50: null, p95: null, p99: null, max: null, mean: null }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    count: sorted.length,
    min: round2(sorted[0]),
    p50: round2(at(0.5)),
    p95: round2(at(0.95)),
    p99: round2(at(0.99)),
    max: round2(sorted[sorted.length - 1]),
    mean: round2(sum / sorted.length),
  }
}

export async function startEphemeralRelay({ directory = ':memory:', timeoutMs = 15000 } = {}) {
  const t0 = performance.now()
  const child = fork(RELAY_SCRIPT, [], {
    env: { ...process.env, SWARM_RELAY_DIR: directory },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })

  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8') })

  let reqSeq = 0
  const pending = new Map()

  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Ephemeral relay failed to start within ${timeoutMs}ms. stderr=${stderr}`))
    }, timeoutMs)

    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`Ephemeral relay exited prematurely (code=${code}, signal=${signal}). stderr=${stderr}`))
    })

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'ready') {
        clearTimeout(timer)
        resolve(msg)
      } else if (msg.type === 'stats' && pending.has(msg.id)) {
        const { res, timer: t } = pending.get(msg.id)
        clearTimeout(t)
        pending.delete(msg.id)
        res(msg)
      }
    })
  })

  const bootMs = performance.now() - t0
  const parsedUrl = new URL(ready.url)
  const port = Number(parsedUrl.port)

  async function stats() {
    if (child.exitCode !== null || child.killed) return null
    const id = ++reqSeq
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve(null)
      }, 3000)
      pending.set(id, { res: resolve, timer })
      child.send({ type: 'stats', id })
    })
  }

  async function close() {
    if (child.exitCode !== null) return
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        resolve()
      }, 5000)
      child.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      try {
        if (child.connected) child.send({ type: 'stop' })
        else child.kill('SIGTERM')
      } catch {
        try { child.kill('SIGTERM') } catch {}
      }
    })
  }

  return { url: ready.url, port, pid: ready.pid, directory: ready.directory, bootMs, stats, close, getStderr: () => stderr }
}

function spawnNodeWorker({ index, name, relayUrl, nodeDir, timeoutMs = 30000 }) {
  const spawnStart = performance.now()
  const child = fork(WORKER_SCRIPT, [], {
    env: {
      ...process.env,
      SWARM_NODE_INDEX: String(index),
      SWARM_NODE_NAME: name,
      SWARM_RELAY_URL: relayUrl,
      SWARM_NODE_DIR: nodeDir,
      SWARM_RUNTIME: 'swarm-harness',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })

  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8') })

  let reqSeq = 0
  const pending = new Map()

  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Worker ${index} timed out waiting for ready (${timeoutMs}ms). stderr=${stderr}`))
    }, timeoutMs)

    const onExit = (code, signal) => {
      clearTimeout(timer)
      for (const [, p] of pending) {
        clearTimeout(p.timer)
        p.reject(new Error(`Worker ${index} exited (code=${code}, signal=${signal}). stderr=${stderr}`))
      }
      pending.clear()
      reject(new Error(`Worker ${index} exited before ready (code=${code}, signal=${signal}). stderr=${stderr}`))
    }
    child.once('exit', onExit)

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'ready') {
        clearTimeout(timer)
        child.removeListener('exit', onExit)
        child.once('exit', (code, signal) => {
          for (const [, p] of pending) {
            clearTimeout(p.timer)
            p.reject(new Error(`Worker ${index} exited mid-command (code=${code}, signal=${signal}). stderr=${stderr}`))
          }
          pending.clear()
        })
        resolve({ ...msg, spawnWallMs: performance.now() - spawnStart })
      } else if (msg.type === 'fatal') {
        clearTimeout(timer)
        reject(new Error(`Worker ${index} fatal: ${msg.error}`))
      } else if (msg.type === 'reply' && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        clearTimeout(p.timer)
        pending.delete(msg.id)
        p.resolve(msg)
      }
    })
  })

  function command(payload, cmdTimeoutMs = 30000) {
    const id = ++reqSeq
    return new Promise((resolve, reject) => {
      if (child.exitCode !== null || !child.connected) {
        return reject(new Error(`Worker ${index} is not connected (exitCode=${child.exitCode})`))
      }
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Worker ${index} command "${payload.type}" timed out after ${cmdTimeoutMs}ms`))
      }, cmdTimeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.send({ ...payload, id })
    })
  }

  async function terminate() {
    if (child.exitCode !== null) return
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        resolve()
      }, 4000)
      child.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      if (child.connected) {
        try {
          child.send({ type: 'shutdown', id: ++reqSeq })
        } catch {
          try { child.kill('SIGTERM') } catch {}
        }
      } else {
        try { child.kill('SIGTERM') } catch {}
      }
    })
  }

  return { index, name, nodeDir, child, readyPromise, command, terminate, getStderr: () => stderr }
}

export async function runSwarmScenario({
  count = 10,
  storage = 'disk',
  verifyPrivacy = true,
  commandTimeoutMs = 30000,
  keepTemp = false,
} = {}) {
  if (!Number.isInteger(count) || count < 2) {
    throw new Error('count must be an integer >= 2')
  }

  const scenarioStart = performance.now()
  const runId = randomUUID().slice(0, 8)
  const rootDir = await mkdtemp(join(tmpdir(), `peernode-swarm-${runId}-`))
  const relayDir = storage === 'memory' ? ':memory:' : join(rootDir, 'relay')

  let relay = null
  const workers = []
  const errors = []

  try {
    // Phase 0: Start ephemeral relay on port 0
    relay = await startEphemeralRelay({ directory: relayDir })
    const relayBootMs = relay.bootMs
    const relayPort = relay.port
    const relayUrl = relay.url

    // Phase 1: Spawn N isolated child-process nodes + temp-dir 0600 identities
    const spawnPhaseStart = performance.now()
    for (let i = 0; i < count; i++) {
      workers.push(spawnNodeWorker({
        index: i,
        name: `sw-${runId}-${i}`,
        relayUrl: relay.url,
        nodeDir: join(rootDir, 'nodes', `node-${i}`),
        timeoutMs: commandTimeoutMs,
      }))
    }
    const readySettled = await Promise.allSettled(workers.map((w) => w.readyPromise))
    const spawnAndIdentityWallMs = performance.now() - spawnPhaseStart

    const activeWorkers = []
    const spawnLatencies = []
    const keygenLatencies = []
    for (let i = 0; i < readySettled.length; i++) {
      const r = readySettled[i]
      if (r.status === 'fulfilled') {
        workers[i].peerId = r.value.peerId
        workers[i].identityFile = r.value.identityFile
        workers[i].pid = r.value.pid
        activeWorkers.push(workers[i])
        spawnLatencies.push(r.value.spawnWallMs)
        keygenLatencies.push(r.value.keygenAndSaveMs)
      } else {
        errors.push({ phase: 'spawn', index: i, error: r.reason?.message || String(r.reason) })
      }
    }

    // Verify file mode 0600 on sample identity file
    let sampleIdentityMode = null
    if (activeWorkers.length > 0) {
      const st = await stat(activeWorkers[0].identityFile)
      sampleIdentityMode = (st.mode & 0o777).toString(8).padStart(4, '0')
    }

    // Phase 2: Concurrent registration (join)
    const regStart = performance.now()
    const regSettled = await Promise.allSettled(
      activeWorkers.map((w) => w.command({ type: 'register' }, commandTimeoutMs)),
    )
    const registerWallMs = performance.now() - regStart

    const registeredWorkers = []
    const regLatencies = []
    let regProtocolCalls = 0
    for (let i = 0; i < regSettled.length; i++) {
      const r = regSettled[i]
      const w = activeWorkers[i]
      if (r.status === 'fulfilled' && r.value.ok && r.value.created && r.value.online) {
        registeredWorkers.push(w)
        regLatencies.push(r.value.durationMs)
        regProtocolCalls += r.value.protocolCalls || 0
      } else {
        const err = r.status === 'rejected' ? r.reason?.message : (r.value?.error || 'register failed')
        errors.push({ phase: 'register', index: w.index, error: err })
      }
    }

    // Phase 3: Concurrent heartbeats (presence)
    const hbStart = performance.now()
    const hbSettled = await Promise.allSettled(
      registeredWorkers.map((w) => w.command({ type: 'heartbeat' }, commandTimeoutMs)),
    )
    const heartbeatWallMs = performance.now() - hbStart

    const hbLatencies = []
    let hbSuccess = 0
    let hbProtocolCalls = 0
    for (let i = 0; i < hbSettled.length; i++) {
      const r = hbSettled[i]
      const w = registeredWorkers[i]
      if (r.status === 'fulfilled' && r.value.ok && r.value.online) {
        hbSuccess++
        hbLatencies.push(r.value.durationMs)
        hbProtocolCalls += r.value.protocolCalls || 0
      } else {
        const err = r.status === 'rejected' ? r.reason?.message : (r.value?.error || 'heartbeat failed')
        errors.push({ phase: 'heartbeat', index: w.index, error: err })
      }
    }

    // Phase 4: Concurrent encrypted 1:1 private DMs + receipt delivery (relay ack + encrypted receipt DM)
    const pairCount = Math.floor(registeredWorkers.length / 2)
    const dmStart = performance.now()
    const dmSendLatencies = []
    const dmReceiveLatencies = []
    const dmVerifyLatencies = []
    let dmPairsSucceeded = 0
    let dmProtocolCalls = 0
    let firstMessageId = null
    let ciphertextLeakCount = 0

    const pairTasks = []
    for (let k = 0; k < pairCount; k++) {
      const sender = registeredWorkers[2 * k]
      const receiver = registeredWorkers[2 * k + 1]
      const dmPrefix = `SWARM-DM-${runId}-p${k}`
      const dmText = `${dmPrefix}:secret-${randomUUID().slice(0, 8)}`
      const receiptPrefix = `SWARM-RCPT-${runId}-p${k}`

      pairTasks.push((async () => {
        // Start receiver inbox poll concurrently with sender send
        const recvPromise = receiver.command({
          type: 'dm_receive_and_receipt',
          fromPeerId: sender.peerId,
          expectedPrefix: dmPrefix,
          receiptPrefix,
          timeoutMs: commandTimeoutMs,
        }, commandTimeoutMs + 5000)

        const sendRes = await sender.command({
          type: 'dm_send',
          targetPeerId: receiver.peerId,
          text: dmText,
          requestId: `dm-${runId}-${k}`,
        }, commandTimeoutMs)

        if (!sendRes.ok || !sendRes.sealed) {
          errors.push({ phase: 'dm_send', pair: k, index: sender.index, error: sendRes.error || 'not sealed' })
          await recvPromise.catch(() => {})
          return
        }
        if (sendRes.leakedPlaintext) ciphertextLeakCount++
        dmSendLatencies.push(sendRes.durationMs)
        dmProtocolCalls += sendRes.protocolCalls || 0
        if (k === 0) firstMessageId = sendRes.messageId

        const recvRes = await recvPromise
        if (!recvRes.ok || !recvRes.ackedAt || !recvRes.receiptId) {
          errors.push({ phase: 'dm_receive_and_receipt', pair: k, index: receiver.index, error: recvRes.error || 'receipt missing' })
          return
        }
        dmReceiveLatencies.push(recvRes.durationMs)
        dmProtocolCalls += recvRes.protocolCalls || 0

        const verifyRes = await sender.command({
          type: 'dm_verify_receipt',
          sentMessageId: sendRes.messageId,
          fromPeerId: receiver.peerId,
          expectedReceiptPrefix: receiptPrefix,
          timeoutMs: commandTimeoutMs,
        }, commandTimeoutMs + 5000)

        if (!verifyRes.ok || !verifyRes.hopAckedAt || !verifyRes.receiptAckedAt) {
          errors.push({ phase: 'dm_verify_receipt', pair: k, index: sender.index, error: verifyRes.error || 'verify failed' })
          return
        }
        dmVerifyLatencies.push(verifyRes.durationMs)
        dmProtocolCalls += verifyRes.protocolCalls || 0
        dmPairsSucceeded++
      })().catch((err) => {
        errors.push({ phase: 'dm_pair', pair: k, error: err?.message || String(err) })
      }))
    }

    await Promise.all(pairTasks)
    const dmAndReceiptWallMs = performance.now() - dmStart

    // Optional privacy probe: third-party node cannot read pair 0's private DM
    let thirdPartyDenied = null
    if (verifyPrivacy && firstMessageId && registeredWorkers.length >= 3) {
      const bystander = registeredWorkers[2]
      const probe = await bystander.command({ type: 'probe_third_party_read', messageId: firstMessageId }, commandTimeoutMs)
      thirdPartyDenied = Boolean(probe.ok && probe.deniedStatus === 404)
      dmProtocolCalls += probe.protocolCalls || 0
      if (!thirdPartyDenied) {
        errors.push({ phase: 'privacy_probe', index: bystander.index, error: probe.error || `status=${probe.deniedStatus}` })
      }
    }

    // Collect memory & CPU stats while all N processes + relay are still alive
    const [relayStats, ...workerStats] = await Promise.all([
      relay.stats(),
      ...activeWorkers.map((w) => w.command({ type: 'stats' }, 5000).catch(() => null)),
    ])

    const workerRssBytes = workerStats
      .filter((s) => s && s.ok && s.memory?.rss)
      .map((s) => s.memory.rss)
    const relayRssBytes = relayStats?.memory?.rss ?? 0
    const aggregateRssBytes = relayRssBytes + workerRssBytes.reduce((a, b) => a + b, 0)
    const totalProtocolCalls = workerStats
      .filter((s) => s && s.ok)
      .reduce((acc, s) => acc + (s.totalProtocolCalls || 0), 0)

    // Phase 5: Teardown
    const teardownStart = performance.now()
    await Promise.allSettled(workers.map((w) => w.terminate()))
    await relay.close()
    relay = null
    if (!keepTemp) {
      await rm(rootDir, { recursive: true, force: true })
    }
    const teardownWallMs = performance.now() - teardownStart
    const totalWallMs = performance.now() - scenarioStart

    const protocolActiveWallMs = registerWallMs + heartbeatWallMs + dmAndReceiptWallMs
    const harnessOverheadWallMs = relayBootMs + spawnAndIdentityWallMs + teardownWallMs

    return {
      runId,
      count,
      storage,
      host: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        cpuCount: cpus().length,
        totalMemGB: round2(totalmem() / (1024 ** 3)),
      },
      relay: {
        url: relayUrl,
        port: relayPort,
        portNotLive3888Or3889: relayPort !== 3888 && relayPort !== 3889,
        rssMB: round2(relayRssBytes / (1024 ** 2)),
      },
      isolation: {
        tempRootRemoved: !keepTemp,
        sampleIdentityMode,
        ciphertextLeakCount,
        thirdPartyDenied,
      },
      counts: {
        requested: count,
        spawned: activeWorkers.length,
        registered: registeredWorkers.length,
        heartbeatsOk: hbSuccess,
        dmPairsAttempted: pairCount,
        dmPairsVerified: dmPairsSucceeded,
        errorCount: errors.length,
      },
      timingsMs: {
        relayBootMs: round2(relayBootMs),
        spawnAndIdentityWallMs: round2(spawnAndIdentityWallMs),
        registerWallMs: round2(registerWallMs),
        heartbeatWallMs: round2(heartbeatWallMs),
        dmAndReceiptWallMs: round2(dmAndReceiptWallMs),
        teardownWallMs: round2(teardownWallMs),
        protocolActiveWallMs: round2(protocolActiveWallMs),
        harnessOverheadWallMs: round2(harnessOverheadWallMs),
        totalWallMs: round2(totalWallMs),
        harnessTaxPercent: round2((harnessOverheadWallMs / totalWallMs) * 100),
      },
      latenciesMs: {
        spawn: summarizeLatencies(spawnLatencies),
        keygenAndSave: summarizeLatencies(keygenLatencies),
        register: summarizeLatencies(regLatencies),
        heartbeat: summarizeLatencies(hbLatencies),
        dmSend: summarizeLatencies(dmSendLatencies),
        dmReceiveAndReceipt: summarizeLatencies(dmReceiveLatencies),
        dmVerifyReceipt: summarizeLatencies(dmVerifyLatencies),
      },
      throughput: {
        totalProtocolCalls,
        regProtocolCalls,
        hbProtocolCalls,
        dmProtocolCalls,
        protocolOpsPerSec: round2(totalProtocolCalls / (protocolActiveWallMs / 1000)),
        dmPairsPerSec: round2(dmPairsSucceeded / (dmAndReceiptWallMs / 1000)),
      },
      memory: {
        relayRssMB: round2(relayRssBytes / (1024 ** 2)),
        workerRssMB: summarizeLatencies(workerRssBytes.map((b) => b / (1024 ** 2))),
        aggregateRssMB: round2(aggregateRssBytes / (1024 ** 2)),
      },
      passed:
        activeWorkers.length === count &&
        registeredWorkers.length === count &&
        hbSuccess === count &&
        dmPairsSucceeded === pairCount &&
        ciphertextLeakCount === 0 &&
        (thirdPartyDenied === null || thirdPartyDenied === true) &&
        errors.length === 0,
      errors,
    }
  } finally {
    await Promise.allSettled(workers.map((w) => w.terminate()))
    if (relay) {
      await relay.close().catch(() => {})
    }
    if (!keepTemp) {
      await rm(rootDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
