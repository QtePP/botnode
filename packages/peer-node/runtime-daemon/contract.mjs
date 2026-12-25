// Shared RuntimeAdapter contract & Gemini NEON gateway helpers for PeerNode multi-runtime daemon.
// Aligns with PeerNode's 4-interface Universal Bot Adapter (registerBot / resolveSession / runTurn / emitReceipt)
// and T3 Code / Multica / Orca pluggable adapter registry pattern.
import crypto from 'node:crypto'
import {
  registerBot,
  resolveSession,
  runTurn,
  emitReceipt,
  createMemorySessionStore,
  isLoopOrReceiptMessage,
  RECEIPT_SCHEMA,
} from '../adapters/bot-adapter/index.mjs'

export {
  registerBot,
  resolveSession,
  runTurn,
  emitReceipt,
  createMemorySessionStore,
  isLoopOrReceiptMessage,
  RECEIPT_SCHEMA,
}

export const DEFAULT_GEMINI_GATEWAY_BASE_URL = 'https://gateway.leonhart-he.online/v1'
export const DEFAULT_GEMINI_MODEL = 'gemini-neon-task'
export const DEFAULT_TIMEOUT_MS = 90_000

/**
 * Resolves Gemini NEON gateway config from adapter options + process.env without ever logging keys.
 */
export function resolveGeminiGatewayConfig(options = {}, env = process.env) {
  const baseUrl = String(
    options.baseUrl ||
    options.gatewayBaseUrl ||
    env.GEMINI_GATEWAY_BASE_URL ||
    env.OPENAI_BASE_URL ||
    DEFAULT_GEMINI_GATEWAY_BASE_URL
  ).replace(/\/+$/, '')

  const apiKey = String(
    options.apiKey ||
    env.GEMINI_NEON_GATEWAY_API_KEY ||
    env.FREEHAND_LEONHART_API_KEY ||
    env.GEMINI_API_KEY ||
    env.OPENAI_API_KEY ||
    ''
  ).trim()

  const model = String(
    options.model ||
    env.GEMINI_MODEL ||
    DEFAULT_GEMINI_MODEL
  ).trim()

  return { baseUrl, apiKey, model }
}

/**
 * Builds child-process environment with Gemini NEON gateway variables passed through cleanly
 * for Freehand, DSH, Codex, or custom CLI adapters. Never logs or serializes secrets.
 */
export function buildGeminiGatewayEnv(baseEnv = process.env, options = {}) {
  const cfg = resolveGeminiGatewayConfig(options, baseEnv)
  const out = { ...baseEnv }
  out.GEMINI_GATEWAY_BASE_URL = cfg.baseUrl
  out.GEMINI_MODEL = cfg.model
  if (cfg.apiKey) {
    out.GEMINI_NEON_GATEWAY_API_KEY = cfg.apiKey
    out.FREEHAND_LEONHART_API_KEY = out.FREEHAND_LEONHART_API_KEY || cfg.apiKey
    out.OPENAI_BASE_URL = out.OPENAI_BASE_URL || cfg.baseUrl
    out.OPENAI_API_KEY = out.OPENAI_API_KEY || cfg.apiKey
  }
  if (options.env && typeof options.env === 'object') {
    Object.assign(out, options.env)
  }
  return out
}

/**
 * Calls an OpenAI-compatible Gemini gateway (/chat/completions).
 */
export async function callGeminiGateway({
  baseUrl,
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  messages,
  systemPrompt,
  maxTokens = 1024,
  temperature,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
}) {
  if (!baseUrl) throw new Error('Gemini gateway requires baseUrl')
  if (!apiKey) throw new Error('Gemini gateway requires GEMINI_NEON_GATEWAY_API_KEY (or apiKey option)')
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('Gemini gateway requires non-empty messages array')
  }

  const fullMessages = []
  if (systemPrompt) fullMessages.push({ role: 'system', content: String(systemPrompt) })
  for (const m of messages) {
    if (!m || !m.role) continue
    fullMessages.push({ role: m.role, content: String(m.content ?? '') })
  }

  const endpoint = baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const payload = {
    model,
    messages: fullMessages,
    max_tokens: maxTokens,
    ...(typeof temperature === 'number' ? { temperature } : {}),
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`Gemini gateway timeout after ${timeoutMs}ms`)), timeoutMs)
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const rawText = await res.text()
    let data = null
    try { data = rawText ? JSON.parse(rawText) : null } catch {}
    if (!res.ok) {
      const errMsg = data?.error?.message || data?.message || rawText.slice(0, 300) || `HTTP ${res.status}`
      throw new Error(`Gemini gateway error (${res.status}): ${errMsg}`)
    }
    const choice = data?.choices?.[0]
    const content = extractAssistantContent(choice?.message?.content)
    if (!content) {
      throw new Error('Gemini gateway returned empty assistant content')
    }
    return {
      reply: content,
      model: data?.model || model,
      usage: data?.usage || null,
      responseId: data?.id || null,
      finishReason: choice?.finish_reason || null,
    }
  } finally {
    clearTimeout(timer)
  }
}

export function extractAssistantContent(content) {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim()
  }
  return ''
}

/**
 * Maintains bounded per-session chat history (user/assistant messages) on the session object
 * resolved by PeerNode's resolveSession().
 */
export function getSessionMessages(session, maxMessages = 20) {
  if (!session || typeof session !== 'object') return []
  if (!Array.isArray(session.messages)) session.messages = []
  return session.messages.slice(-maxMessages)
}

export function appendSessionExchange(session, userText, assistantText, maxMessages = 24) {
  if (!session || typeof session !== 'object') return
  if (!Array.isArray(session.messages)) session.messages = []
  session.messages.push({ role: 'user', content: String(userText || '') })
  session.messages.push({ role: 'assistant', content: String(assistantText || '') })
  if (session.messages.length > maxMessages) {
    session.messages = session.messages.slice(-maxMessages)
  }
}

/**
 * Validates and normalizes a RuntimeAdapter instance.
 * Every adapter exposes:
 *   - name: string (e.g. 'gemini', 'freehand', 'dsh', 'codex', 'acp', 'custom-cli')
 *   - runtime: string (e.g. 'gemini', 'freehand', 'dsh', 'codex', 'acp', 'custom-cli')
 *   - executeTurn({ prompt, session, envelope, tools }): Promise<{ status, reply, summary, model?, usage?, artifacts?, checkpoint? }>
 *   - createExecutor(): executor function compatible with PeerNode's runTurn(session, envelope, { executor })
 */
export function defineRuntimeAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new Error('defineRuntimeAdapter requires an object')
  if (!adapter.name || typeof adapter.name !== 'string') throw new Error('RuntimeAdapter requires name')
  if (!adapter.runtime || typeof adapter.runtime !== 'string') throw new Error('RuntimeAdapter requires runtime')
  if (typeof adapter.executeTurn !== 'function') throw new Error(`RuntimeAdapter "${adapter.name}" requires executeTurn()`)

  const createExecutor = () => async ({ session, envelope, tools }) => {
    const prompt = String(envelope?.text ?? '').trim()
    const res = await adapter.executeTurn({ prompt, session, envelope, tools })
    const reply = String(res?.reply ?? res?.summary ?? '').trim()
    return {
      status: res?.status || 'completed',
      reply,
      summary: String(res?.summary || reply).slice(0, 600),
      model: res?.model || adapter.model || null,
      usage: res?.usage || null,
      artifacts: Array.isArray(res?.artifacts) ? res.artifacts : [],
      checkpoint: res?.checkpoint || {
        summary: String(res?.summary || reply).slice(0, 1000),
        next: '',
      },
      meta: res?.meta || null,
    }
  }

  return {
    ...adapter,
    id: adapter.id || `adapter_${adapter.name}_${crypto.randomUUID().slice(0, 8)}`,
    createExecutor,
    async health() {
      if (typeof adapter.health === 'function') return adapter.health()
      return { ok: true, adapter: adapter.name, runtime: adapter.runtime, model: adapter.model || null }
    },
    async close() {
      if (typeof adapter.close === 'function') return adapter.close()
    },
  }
}

/**
 * T3 Code-style pluggable RuntimeAdapter registry.
 */
export function createAdapterRegistry() {
  const factories = new Map()
  return {
    register(name, factory) {
      const key = String(name || '').trim().toLowerCase()
      if (!key) throw new Error('Adapter name is required')
      if (typeof factory !== 'function') throw new Error(`Adapter factory for "${key}" must be a function`)
      factories.set(key, factory)
      return this
    },
    has(name) {
      return factories.has(String(name || '').trim().toLowerCase())
    },
    list() {
      return [...factories.keys()]
    },
    create(name, options = {}) {
      const key = String(name || '').trim().toLowerCase()
      const factory = factories.get(key)
      if (!factory) {
        throw new Error(`Unknown runtime adapter "${name}". Registered: ${[...factories.keys()].join(', ')}`)
      }
      return defineRuntimeAdapter(factory(options))
    },
  }
}
