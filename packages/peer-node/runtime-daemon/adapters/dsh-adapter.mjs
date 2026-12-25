// Pluggable DeepSeek Harness (DSH) RuntimeAdapter for PeerNode (inspired by dsh-multica-runtime).
// Supports:
//   - mode: 'gateway' (default): runs DSH PeerNode worker on the user's Gemini NEON gateway.
//   - mode: 'cli': runs an EXPLICITLY configured external DSH command with Gemini NEON gateway env pass-through
//     (OPENAI_BASE_URL / OPENAI_API_KEY / GEMINI_GATEWAY_BASE_URL / GEMINI_NEON_GATEWAY_API_KEY).
// Safety guardrail: NEVER invokes deprecated local Mac grok-pro or unconfigured local dsh binaries.
import { spawn } from 'node:child_process'
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_TIMEOUT_MS,
  appendSessionExchange,
  buildGeminiGatewayEnv,
  callGeminiGateway,
  getSessionMessages,
  resolveGeminiGatewayConfig,
} from '../contract.mjs'

const FORBIDDEN_BASENAMES = new Set(['grok-pro'])

function assertSafeCommand(command) {
  if (!command || typeof command !== 'string') {
    throw new Error('DshAdapter in cli mode requires an explicit external command option')
  }
  const base = command.split('/').pop()
  if (FORBIDDEN_BASENAMES.has(base)) {
    throw new Error(`Refusing to invoke deprecated binary: ${base}`)
  }
}

function runDshSubprocess(command, args, { cwd, env, timeoutMs, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', err => { clearTimeout(timer); reject(err) })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) return reject(new Error(`DSH command timed out after ${timeoutMs}ms`))
      if (code !== 0) return reject(new Error(`DSH command exited with code ${code}: ${stderr.slice(0, 400)}`))
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() })
    })
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

export function createDshAdapter(options = {}) {
  const gw = resolveGeminiGatewayConfig(options, options.env || process.env)
  const model = options.model || gw.model || DEFAULT_GEMINI_MODEL
  // Default to Gemini NEON gateway mode unless an explicit external CLI command is supplied.
  const mode = String(options.mode || (options.command ? 'cli' : 'gateway')).toLowerCase()
  const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS)
  const systemPrompt = options.systemPrompt ||
    'You are a DSH (DeepSeek Harness) runtime node on PeerNode powered by Gemini. Respond clearly and concisely.'

  if (mode === 'cli') {
    assertSafeCommand(options.command)
  }

  return {
    name: 'dsh',
    runtime: options.runtime || 'dsh',
    model,
    mode,
    async health() {
      const cfg = resolveGeminiGatewayConfig(options, options.env || process.env)
      return {
        ok: mode === 'cli' ? Boolean(options.command) : Boolean(cfg.apiKey),
        adapter: 'dsh',
        runtime: options.runtime || 'dsh',
        mode,
        model,
        apiKeyConfigured: Boolean(cfg.apiKey),
      }
    },
    async executeTurn({ prompt, session }) {
      const userText = String(prompt || '').trim()
      if (!userText) throw new Error('DshAdapter requires a non-empty prompt')

      if (mode === 'cli') {
        assertSafeCommand(options.command)
        const env = buildGeminiGatewayEnv(process.env, { ...options, model })
        const args = Array.isArray(options.args)
          ? options.args.map(a => (a === '{prompt}' ? userText : a))
          : []
        const { stdout } = await runDshSubprocess(options.command, args, {
          cwd: options.cwd || process.cwd(),
          env,
          timeoutMs,
          input: options.promptVia === 'arg' ? undefined : userText,
        })
        appendSessionExchange(session, userText, stdout)
        return { status: 'completed', reply: stdout, summary: stdout, model, meta: { mode: 'cli' } }
      }

      const cfg = resolveGeminiGatewayConfig(options, options.env || process.env)
      const history = getSessionMessages(session, options.maxHistoryMessages || 20)
      const result = await callGeminiGateway({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model,
        messages: [...history, { role: 'user', content: userText }],
        systemPrompt,
        maxTokens: Number(options.maxTokens || 1024),
        temperature: options.temperature,
        timeoutMs,
        fetchImpl: options.fetchImpl,
      })
      appendSessionExchange(session, userText, result.reply)
      return {
        status: 'completed',
        reply: result.reply,
        summary: result.reply,
        model: result.model,
        usage: result.usage,
        meta: { mode: 'gateway', responseId: result.responseId, baseUrl: cfg.baseUrl },
      }
    },
  }
}
