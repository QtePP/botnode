// Generic ACP (Agent Client Protocol) / JSON-RPC 2.0 over stdio RuntimeAdapter (inspired by T3 Code).
// Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout:
//   1. initialize
//   2. session/new (cached per PeerNode sessionKey)
//   3. session/prompt
// Any ACP-compliant local agent plugs into PeerNode with zero code changes.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  DEFAULT_TIMEOUT_MS,
  appendSessionExchange,
  buildGeminiGatewayEnv,
} from '../contract.mjs'

export function createAcpAdapter(options = {}) {
  if (!options.command) {
    throw new Error('AcpAdapter requires options.command (path to ACP JSON-RPC stdio agent)')
  }
  const command = options.command
  const args = Array.isArray(options.args) ? options.args : []
  const cwd = options.cwd || process.cwd()
  const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS)
  const model = options.model || 'acp-agent'

  let child = null
  let initialized = false
  let nextId = 1
  const pending = new Map()
  const sessionIds = new Map()

  function ensureProcess() {
    if (child && !child.killed && child.exitCode === null) return child
    const env = buildGeminiGatewayEnv(process.env, options)
    child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    initialized = false
    sessionIds.clear()

    const rl = createInterface({ input: child.stdout })
    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.startsWith('{')) return
      let msg
      try { msg = JSON.parse(trimmed) } catch { return }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id)
        pending.delete(msg.id)
        clearTimeout(timer)
        if (msg.error) {
          reject(new Error(`ACP JSON-RPC error (${msg.error.code ?? 'unknown'}): ${msg.error.message || JSON.stringify(msg.error)}`))
        } else {
          resolve(msg.result)
        }
      }
    })

    child.on('exit', code => {
      for (const [id, entry] of pending.entries()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`ACP agent process exited (code ${code}) while awaiting request ${id}`))
      }
      pending.clear()
      initialized = false
    })

    return child
  }

  function rpc(method, params = {}) {
    const proc = ensureProcess()
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`ACP method "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  async function ensureInitialized() {
    if (initialized) return
    await rpc('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'peernode-runtime-daemon', version: '0.1.0' },
      capabilities: {},
    })
    initialized = true
  }

  return {
    name: 'acp',
    runtime: options.runtime || 'acp',
    model,
    async close() {
      if (child && !child.killed) {
        child.kill('SIGTERM')
        child = null
        initialized = false
      }
    },
    async executeTurn({ prompt, session }) {
      const userText = String(prompt || '').trim()
      if (!userText) throw new Error('AcpAdapter requires a non-empty prompt')

      await ensureInitialized()
      const key = session?.sessionKey || 'default'
      let acpSessionId = sessionIds.get(key)
      if (!acpSessionId) {
        const created = await rpc('session/new', { cwd, mcpServers: [] })
        acpSessionId = created?.sessionId || created?.id || `acp_${key}`
        sessionIds.set(key, acpSessionId)
      }

      const res = await rpc('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: userText }],
      })

      const reply = typeof res?.reply === 'string'
        ? res.reply
        : typeof res?.text === 'string'
          ? res.text
          : Array.isArray(res?.content)
            ? res.content.map(c => c?.text || '').join('').trim()
            : JSON.stringify(res ?? '')

      appendSessionExchange(session, userText, reply)
      return {
        status: 'completed',
        reply: String(reply).trim(),
        summary: String(reply).trim(),
        model: res?.model || model,
        meta: { acpSessionId, stopReason: res?.stopReason || 'end_turn' },
      }
    },
  }
}
