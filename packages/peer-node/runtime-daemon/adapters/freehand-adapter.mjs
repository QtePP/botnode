// Freehand RuntimeAdapter for PeerNode.
// Matches /Users/apple/.freehand/peernode/ conventions and natively routes through
// the user's Gemini NEON gateway (https://gateway.leonhart-he.online/v1) in both:
//   - mode: 'gateway' (direct Gemini NEON gateway execution with Freehand runtime identity)
//   - mode: 'cli' (spawns freehand CLI with GEMINI_NEON_GATEWAY_API_KEY / FREEHAND_LEONHART_API_KEY / OPENAI_* env pass-through)
//   - mode: 'auto' (uses CLI if preferCli && binary exists, otherwise Gemini NEON gateway)
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_TIMEOUT_MS,
  appendSessionExchange,
  buildGeminiGatewayEnv,
  callGeminiGateway,
  getSessionMessages,
  resolveGeminiGatewayConfig,
} from '../contract.mjs'

export const DEFAULT_FREEHAND_BIN = '/Users/apple/.local/bin/freehand'

function isExecutable(filePath) {
  try { accessSync(filePath, constants.X_OK); return true } catch { return false }
}

function runFreehandCli(command, args, { cwd, env, timeoutMs, input } = {}) {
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
      if (timedOut) return reject(new Error(`Freehand CLI timed out after ${timeoutMs}ms`))
      if (code !== 0) return reject(new Error(`Freehand CLI exited with code ${code}: ${stderr.slice(0, 400)}`))
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() })
    })
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

export function createFreehandAdapter(options = {}) {
  const gw = resolveGeminiGatewayConfig(options, options.env || process.env)
  const model = options.model || gw.model || DEFAULT_GEMINI_MODEL
  const command = options.command || DEFAULT_FREEHAND_BIN
  const requestedMode = String(options.mode || 'auto').toLowerCase() // 'gateway' | 'cli' | 'auto'
  const effectiveMode = requestedMode === 'auto'
    ? (options.preferCli && isExecutable(command) ? 'cli' : 'gateway')
    : requestedMode
  const cwd = options.cwd || process.cwd()
  const timeoutMs = Number(options.timeoutMs || 180_000)
  const systemPrompt = options.systemPrompt ||
    'You are a Freehand runtime agent node on PeerNode powered by Gemini. Be pragmatic, structured, and concise.'

  return {
    name: 'freehand',
    runtime: options.runtime || 'freehand',
    model,
    mode: effectiveMode,
    async health() {
      const cfg = resolveGeminiGatewayConfig(options, options.env || process.env)
      return {
        ok: effectiveMode === 'cli' ? isExecutable(command) : Boolean(cfg.apiKey),
        adapter: 'freehand',
        runtime: options.runtime || 'freehand',
        mode: effectiveMode,
        model,
        command,
        apiKeyConfigured: Boolean(cfg.apiKey),
      }
    },
    async executeTurn({ prompt, session }) {
      const userText = String(prompt || '').trim()
      if (!userText) throw new Error('FreehandAdapter requires a non-empty prompt')

      if (effectiveMode === 'cli') {
        const env = buildGeminiGatewayEnv(process.env, { ...options, model })
        const args = Array.isArray(options.args)
          ? options.args.map(a => (a === '{prompt}' ? userText : a))
          : ['run', '--model', model, '--prompt', userText]
        const { stdout } = await runFreehandCli(command, args, {
          cwd,
          env,
          timeoutMs,
          input: options.promptViaStdin ? userText : undefined,
        })
        appendSessionExchange(session, userText, stdout)
        return { status: 'completed', reply: stdout, summary: stdout, model, meta: { mode: 'cli', command } }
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
        timeoutMs: Math.min(timeoutMs, DEFAULT_TIMEOUT_MS),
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
