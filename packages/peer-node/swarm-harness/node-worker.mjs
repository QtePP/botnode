import { chmod, mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { createIdentity } from '../web/identity.js'
import { loadIdentity } from '../lib/key-file.mjs'
import { connect } from '../web/client.js'

const bootStart = performance.now()

const index = Number(process.env.SWARM_NODE_INDEX ?? 0)
const nodeName = process.env.SWARM_NODE_NAME || `swarm-node-${index}`
const relayUrl = process.env.SWARM_RELAY_URL
const nodeDir = process.env.SWARM_NODE_DIR
const runtimeLabel = process.env.SWARM_RUNTIME || 'swarm-harness'

if (!relayUrl || !nodeDir) {
  process.send?.({ type: 'fatal', index, error: 'Missing SWARM_RELAY_URL or SWARM_NODE_DIR' })
  process.exit(2)
}

let identity = null
let client = null
let identityFile = null
let protocolCalls = 0

async function initIdentity() {
  const t0 = performance.now()
  await mkdir(nodeDir, { recursive: true, mode: 0o700 })
  identityFile = join(nodeDir, 'identity.json')
  const generated = await createIdentity()
  const handle = await open(identityFile, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(generated, null, 2) + '\n')
  } finally {
    await handle.close()
  }
  await chmod(identityFile, 0o600)
  // Reload through real key-file security validation (0600 + key integrity)
  identity = await loadIdentity(identityFile)
  return {
    peerId: identity.id,
    identityFile,
    keygenAndSaveMs: performance.now() - t0,
    bootToReadyMs: performance.now() - bootStart,
    pid: process.pid,
  }
}

async function pollInboxFor(predicate, { timeoutMs = 20000, pollIntervalMs = 25 } = {}) {
  const deadline = performance.now() + timeoutMs
  let attempts = 0
  while (performance.now() < deadline) {
    attempts++
    protocolCalls++
    const res = await client.call({ op: 'inbox', limit: 100 })
    const match = (res.messages || []).find(predicate)
    if (match) return { message: match, attempts }
    await delay(pollIntervalMs)
  }
  throw new Error(`Timed out waiting for inbox message after ${timeoutMs}ms (${attempts} polls)`)
}

async function handleCommand(msg) {
  const t0 = performance.now()
  const callsBefore = protocolCalls
  try {
    switch (msg.type) {
      case 'register': {
        protocolCalls++ // GET /v1/info inside connect
        client = await connect(relayUrl, identity, { session: `swarm-session-${index}` })
        protocolCalls++ // POST join
        const joined = await client.join({
          name: nodeName,
          origin: 'ephemeral-swarm-harness',
          kind: 'bot',
          env: 'local',
          runtime: runtimeLabel,
          model: 'ephemeral-client-node',
        })
        return {
          ok: true,
          peerId: identity.id,
          created: Boolean(joined.created),
          online: Boolean(joined.node?.online),
          durationMs: performance.now() - t0,
          protocolCalls: protocolCalls - callsBefore,
        }
      }

      case 'heartbeat': {
        protocolCalls++
        const res = await client.call({
          op: 'presence',
          status: 'online',
          env: 'local',
          runtime: runtimeLabel,
          model: 'ephemeral-client-node',
        })
        return {
          ok: true,
          peerId: identity.id,
          online: Boolean(res.online),
          at: res.at,
          durationMs: performance.now() - t0,
          protocolCalls: protocolCalls - callsBefore,
        }
      }

      case 'dm_send': {
        const { targetPeerId, text, requestId } = msg
        protocolCalls++
        await client.call({ op: 'meet', target: targetPeerId })
        // send() performs directory + send (2 protocol calls)
        protocolCalls += 2
        const res = await client.send({
          mode: 'private',
          channel: 'plaza',
          to: [targetPeerId],
          text,
          requestId,
        })
        const m = res.message
        const ciphertextStr = JSON.stringify(m.sealed || {})
        const leakedPlaintext = ciphertextStr.includes(text)
        return {
          ok: true,
          messageId: m.id,
          seq: m.seq,
          mode: m.mode,
          sealed: Boolean(m.sealed),
          leakedPlaintext,
          duplicate: Boolean(res.duplicate),
          durationMs: performance.now() - t0,
          protocolCalls: protocolCalls - callsBefore,
        }
      }

      case 'dm_receive_and_receipt': {
        const { fromPeerId, expectedPrefix, receiptPrefix, timeoutMs } = msg
        const { message, attempts } = await pollInboxFor(
          (m) => m.mode === 'private' && m.from === fromPeerId && !m.parentId,
          { timeoutMs: timeoutMs || 25000 },
        )
        const plaintext = await client.read(message)
        if (!plaintext || !plaintext.startsWith(expectedPrefix)) {
          throw new Error(`Decrypted DM mismatch: got "${plaintext}", expected prefix "${expectedPrefix}"`)
        }
        const ciphertextStr = JSON.stringify(message.sealed || {})
        if (ciphertextStr.includes(plaintext)) {
          throw new Error('Ciphertext leaked plaintext')
        }
        // 1. Relay-level delivery acknowledgment (ack)
        protocolCalls++
        const acked = await client.call({ op: 'ack', id: message.id })
        // 2. Application-level encrypted 1:1 private receipt DM back to sender
        const receiptText = `${receiptPrefix}:${message.id}:seq=${message.seq}`
        protocolCalls += 2 // directory + send
        const receiptRes = await client.send({
          mode: 'private',
          channel: 'plaza',
          to: [fromPeerId],
          parentId: message.id,
          text: receiptText,
          requestId: `rcpt-${index}-${message.seq}`,
        })
        return {
          ok: true,
          receivedId: message.id,
          receivedSeq: message.seq,
          decryptedText: plaintext,
          ackedAt: acked.ackedAt,
          receiptId: receiptRes.message.id,
          receiptSeq: receiptRes.message.seq,
          receiptText,
          pollAttempts: attempts,
          durationMs: performance.now() - t0,
          protocolCalls: protocolCalls - callsBefore,
        }
      }

      case 'dm_verify_receipt': {
        const { sentMessageId, fromPeerId, expectedReceiptPrefix, timeoutMs } = msg
        // 1. Wait for encrypted 1:1 receipt DM from recipient
        const { message: receiptMsg, attempts } = await pollInboxFor(
          (m) => m.mode === 'private' && m.from === fromPeerId && m.parentId === sentMessageId,
          { timeoutMs: timeoutMs || 25000 },
        )
        const receiptText = await client.read(receiptMsg)
        if (!receiptText || !receiptText.startsWith(expectedReceiptPrefix)) {
          throw new Error(`Receipt mismatch: got "${receiptText}", expected prefix "${expectedReceiptPrefix}"`)
        }
        // 2. Acknowledge receipt DM
        protocolCalls++
        const receiptAck = await client.call({ op: 'ack', id: receiptMsg.id })
        // 3. Verify original message has relay-level ackedAt on hop
        protocolCalls++
        const orig = await client.call({ op: 'message', id: sentMessageId })
        const hopAckedAt = orig.message?.hops?.[0]?.ackedAt ?? null
        if (!hopAckedAt) {
          throw new Error(`Original message ${sentMessageId} missing relay ackedAt`)
        }
        return {
          ok: true,
          sentMessageId,
          hopAckedAt,
          receiptId: receiptMsg.id,
          receiptSeq: receiptMsg.seq,
          receiptText,
          receiptAckedAt: receiptAck.ackedAt,
          pollAttempts: attempts,
          durationMs: performance.now() - t0,
          protocolCalls: protocolCalls - callsBefore,
        }
      }

      case 'probe_third_party_read': {
        const { messageId } = msg
        protocolCalls++
        try {
          await client.call({ op: 'message', id: messageId })
          return { ok: false, error: 'Third-party was unexpectedly allowed to read private message' }
        } catch (err) {
          return {
            ok: true,
            deniedStatus: err.status ?? null,
            deniedMessage: err.message,
            durationMs: performance.now() - t0,
            protocolCalls: protocolCalls - callsBefore,
          }
        }
      }

      case 'peers_count': {
        protocolCalls++
        const res = await client.call({ op: 'peers' })
        return {
          ok: true,
          count: (res.nodes || []).length,
          durationMs: performance.now() - t0,
          protocolCalls: protocolCalls - callsBefore,
        }
      }

      case 'stats': {
        return {
          ok: true,
          pid: process.pid,
          memory: process.memoryUsage(),
          cpu: process.cpuUsage(),
          totalProtocolCalls: protocolCalls,
        }
      }

      case 'shutdown': {
        if (client) {
          try {
            protocolCalls++
            await client.call({ op: 'presence', status: 'offline' })
          } catch {
            // best-effort offline notice
          }
        }
        return { ok: true, durationMs: performance.now() - t0 }
      }

      default:
        return { ok: false, error: `Unknown command: ${msg.type}` }
    }
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err),
      status: err?.status ?? null,
      code: err?.code ?? null,
      durationMs: performance.now() - t0,
      protocolCalls: protocolCalls - callsBefore,
    }
  }
}

try {
  const readyInfo = await initIdentity()
  process.send?.({ type: 'ready', index, ...readyInfo })
} catch (err) {
  process.send?.({ type: 'fatal', index, error: err?.message || String(err) })
  process.exit(1)
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return
  const result = await handleCommand(msg)
  process.send?.({ type: 'reply', id: msg.id, index, ...result })
  if (msg.type === 'shutdown') {
    process.exit(0)
  }
})
