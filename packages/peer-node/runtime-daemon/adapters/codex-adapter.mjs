// Codex RuntimeAdapter for PeerNode.
// Default mode is the user's Gemini NEON gateway (gemini-neon-task), so a Codex-runtime
// node does not spend Codex or other paid quotas unless cli mode is explicitly requested.
// Optional mode: 'cli' wraps non-interactive `codex exec`.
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

function runCodexProcess(command, args, { cwd, env, timeoutMs, input } = {}) {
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
      if (timedOut) return reject(new Error(`Codex CLI timed out after ${timeoutMs}ms`))
      if (code !== 0) return reject(new Error(`Codex CLI exited with code ${code}: ${stderr.slice(0, 400)}`))
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() })
    })
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

export function createCodexAdapter(options = {}) {
  const mode = String(options.mode || 'gateway').toLowerCase()
  const command = options.command || 'codex'
  const gw = resolveGeminiGatewayConfig(options, options.env || process.env)
  const model = mode === 'cli'
    ? (options.model || process.env.CODEX_MODEL || 'gpt-5-codex')
    : (options.model || gw.model || DEFAULT_GEMINI_MODEL)
  const cwd = options.cwd || process.cwd()
  const timeoutMs = Number(options.timeoutMs || (mode === 'cli' ? 180_000 : DEFAULT_TIMEOUT_MS))
  const systemPrompt = options.systemPrompt ||
    'You are a Codex runtime node on PeerNode powered by Gemini. Respond clearly and concisely.'

  return {
    name: 'codex',
    runtime: options.runtime || 'codex',
    model,
    mode,
    async health() {
      const cfg = resolveGeminiGatewayConfig(options, options.env || process.env)
      return {
        ok: mode === 'cli' ? true : Boolean(cfg.apiKey),
        adapter: 'codex',
        runtime: options.runtime || 'codex',
        mode,
        model,
        apiKeyConfigured: Boolean(cfg.apiKey),
      }
    },
    async executeTurn({ prompt, session }) {
      const userText = String(prompt || '').trim()
      if (!userText) throw new Error('CodexAdapter requires a non-empty prompt')

      if (mode === 'cli') {
        const history = getSessionMessages(session, 10)
        const contextualPrompt = history.length > 0
          ? history.map(m => `[${m.role}] ${m.content}`).join('\n') + `\n[user] ${userText}`
          : userText

        const env = buildGeminiGatewayEnv(process.env, options)
        const args = Array.isArray(options.args)
          ? options.args.map(a => (a === '{prompt}' ? contextualPrompt : a))
          : ['exec', '--skip-git-repo-check', ...(model ? ['-m', model] : []), contextualPrompt]

        const { stdout } = await runCodexProcess(command, args, {
          cwd,
          env,
          timeoutMs,
          input: options.promptViaStdin ? contextualPrompt : undefined,
        })

        appendSessionExchange(session, userText, stdout)
        return {
          status: 'completed',
          reply: stdout,
          summary: stdout,
          model,
          meta: { mode: 'cli', command, cwd },
        }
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
