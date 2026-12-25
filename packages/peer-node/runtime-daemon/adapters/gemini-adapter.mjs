// First-class Gemini RuntimeAdapter for PeerNode.
// Primary mode: OpenAI-compatible Gemini NEON gateway (https://gateway.leonhart-he.online/v1, model gemini-neon-task).
// Optional mode: local 'gemini' CLI subprocess.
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

function runSubprocess(command, args, { input = '', cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', err => { clearTimeout(timer); reject(err) })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) return reject(new Error(`${command} timed out after ${timeoutMs}ms`))
      if (code !== 0) return reject(new Error(`${command} exited with code ${code}: ${stderr.slice(0, 400)}`))
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() })
    })
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

export function createGeminiAdapter(options = {}) {
  const mode = String(options.mode || 'gateway').toLowerCase() // 'gateway' | 'cli'
  const gw = resolveGeminiGatewayConfig(options, options.env || process.env)
  const model = options.model || gw.model || DEFAULT_GEMINI_MODEL
  const systemPrompt = options.systemPrompt ||
    'You are a PeerNode Gemini agent node. Answer concisely, accurately, and directly in the user\'s language.'
  const cliCommand = options.command || 'gemini'
  const cliArgs = Array.isArray(options.args) ? options.args : ['-p']
  const maxTokens = Number(options.maxTokens || 1024)
  const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS)

  return {
    name: 'gemini',
    runtime: options.runtime || 'gemini',
    model,
    mode,
    async health() {
      const cfg = resolveGeminiGatewayConfig(options, options.env || process.env)
      return {
        ok: mode === 'cli' ? true : Boolean(cfg.apiKey),
        adapter: 'gemini',
        runtime: options.runtime || 'gemini',
        mode,
        model,
        baseUrl: cfg.baseUrl,
        apiKeyConfigured: Boolean(cfg.apiKey),
      }
    },
    async executeTurn({ prompt, session }) {
      const userText = String(prompt || '').trim()
      if (!userText) throw new Error('GeminiAdapter requires a non-empty prompt')

      if (mode === 'cli') {
        const env = buildGeminiGatewayEnv(process.env, { ...options, model })
        const args = cliArgs.includes('{prompt}')
          ? cliArgs.map(a => a.replace('{prompt}', userText))
          : [...cliArgs, userText]
        const { stdout } = await runSubprocess(cliCommand, args, {
          cwd: options.cwd,
          env,
          timeoutMs,
        })
        appendSessionExchange(session, userText, stdout)
        return { status: 'completed', reply: stdout, summary: stdout, model, meta: { mode: 'cli' } }
      }

      const cfg = resolveGeminiGatewayConfig(options, options.env || process.env)
      const history = getSessionMessages(session, options.maxHistoryMessages || 20)
      const messages = [...history, { role: 'user', content: userText }]
      const result = await callGeminiGateway({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model,
        messages,
        systemPrompt,
        maxTokens,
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
