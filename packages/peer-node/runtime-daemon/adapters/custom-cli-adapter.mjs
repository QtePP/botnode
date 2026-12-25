// Generic Custom CLI RuntimeAdapter for PeerNode (inspired by Orca & Multica).
// Wraps any local stdin/stdout CLI agent or script so it joins PeerNode seamlessly.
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

export function createCustomCliAdapter(options = {}) {
  const requestedMode = String(options.mode || 'gateway').toLowerCase()
  const useCliProcess = ['cli', 'custom-cli', 'stdio'].includes(requestedMode)
  if (!useCliProcess) {
    const gw = resolveGeminiGatewayConfig(options, options.env || process.env)
    const model = options.model || gw.model || DEFAULT_GEMINI_MODEL
    const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS)
    const systemPrompt = options.systemPrompt ||
      'You are a custom CLI runtime node on PeerNode powered by Gemini. Respond clearly and concisely.'
    return {
      name: 'custom-cli',
      runtime: options.runtime || 'custom-cli',
      model,
      mode: 'gateway',
      async executeTurn({ prompt, session }) {
        const userText = String(prompt || '').trim()
        if (!userText) throw new Error('CustomCliAdapter requires a non-empty prompt')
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
  if (!options.command) {
    throw new Error('CustomCliAdapter in cli mode requires options.command')
  }
  const command = options.command
  const rawArgs = Array.isArray(options.args) ? options.args : []
  const promptVia = String(options.promptVia || 'stdin').toLowerCase() // 'stdin' | 'arg' | 'env'
  const promptEnvVar = options.promptEnvVar || 'PEERNODE_PROMPT'
  const cwd = options.cwd || process.cwd()
  const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS)
  const model = options.model || 'custom-cli'

  return {
    name: 'custom-cli',
    runtime: options.runtime || 'custom-cli',
    model,
    async executeTurn({ prompt, session }) {
      const userText = String(prompt || '').trim()
      if (!userText) throw new Error('CustomCliAdapter requires a non-empty prompt')

      const env = buildGeminiGatewayEnv(process.env, options)
      if (promptVia === 'env') env[promptEnvVar] = userText
      if (session?.sessionId) env.PEERNODE_SESSION_ID = session.sessionId

      const args = rawArgs.map(a => (a === '{prompt}' ? userText : a))
      if (promptVia === 'arg' && !rawArgs.includes('{prompt}')) {
        args.push(userText)
      }

      const stdout = await new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
        let out = ''
        let err = ''
        let timedOut = false
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, timeoutMs)
        child.stdout.on('data', chunk => { out += chunk.toString('utf8') })
        child.stderr.on('data', chunk => { err += chunk.toString('utf8') })
        child.on('error', e => { clearTimeout(timer); reject(e) })
        child.on('close', code => {
          clearTimeout(timer)
          if (timedOut) return reject(new Error(`Custom CLI "${command}" timed out after ${timeoutMs}ms`))
          if (code !== 0) return reject(new Error(`Custom CLI "${command}" exited with code ${code}: ${err.slice(0, 400)}`))
          resolve(out.trim())
        })
        if (promptVia === 'stdin') child.stdin.write(userText)
        child.stdin.end()
      })

      appendSessionExchange(session, userText, stdout)
      return {
        status: 'completed',
        reply: stdout,
        summary: stdout,
        model,
        meta: { command, promptVia },
      }
    },
  }
}
