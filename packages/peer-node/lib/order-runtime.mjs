import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCodexTurn } from '../adapters/codex/turn.mjs'
import { rmWithRetry } from './fs-security.mjs'
import { assertHandbook } from './order-knowledge.mjs'
import { budgetGate, readPool } from './pool.mjs'

const modelName = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const identifier = /^[\p{L}\p{N}_.:+/@-]{1,160}$/u
const usageNames = ['input_tokens', 'cached_input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_output_tokens']

// Only these local codes may cross the boundary. Adapter errors and abort
// reasons can include a complete prompt, credentials or a workstation path.
class RuntimeError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function requireValue(ok, code) {
  if (!ok) throw new RuntimeError(code)
}

function textField(text, max, empty = false) {
  return typeof text === 'string' && text.length <= max && !text.includes('\0') && (empty || text.trim())
}

function turnInput({ orderId, revision, text, checkpoint, handbook, from = 'customer', messageId = orderId }) {
  const { summary = '', next = '' } = checkpoint ?? {}
  requireValue(textField(orderId, 160) && Number.isSafeInteger(revision) && revision > 0 &&
    textField(messageId, 128) && textField(from, 128) && textField(text, 8000) &&
    textField(summary, 1200, true) && textField(next, 400, true), 'invalid_order')
  const messages = []
  if (handbook != null) {
    let edition
    try { edition = assertHandbook(handbook) } catch { throw new RuntimeError('invalid_handbook') }
    messages.push({ id: 'handbook-' + edition.version, from: 'peernode', text: JSON.stringify(edition) })
  }
  messages.push({ id: messageId, from, text })
  return { messages, checkpoint: { summary, next } }
}

function receipt(answer, name, model) {
  requireValue(textField(answer?.reply, 1600) && textField(answer.summary, 1200) &&
    textField(answer.next, 400, true), 'invalid_receipt')
  if (name === 'freehand') requireValue(answer.sandbox === 'docker', 'sandbox_mismatch')
  // Codex's adapter sets model only from a CLI event. DSH selections and
  // Freehand's result.model can be the local configuration. Only the trusted
  // driver can supply providerModel from the response to this very call.
  if (name !== 'codex') requireValue(answer.model == null || answer.model === model, 'model_mismatch')
  const observed = name === 'codex' ? answer.model : answer.providerModel
  requireValue(observed == null || observed === model, 'model_mismatch')
  const result = { reply: answer.reply, summary: answer.summary, next: answer.next, model: observed ?? null }
  // Some drivers use session for a local directory. Never export that path.
  if (textField(answer.sessionId, 128) && /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(answer.sessionId)) {
    result.sessionId = answer.sessionId
  }
  const usage = {}
  for (const key of usageNames) {
    const count = answer.usage?.[key]
    if (Number.isSafeInteger(count) && count >= 0) usage[key] = count
  }
  if (Object.keys(usage).length) result.usage = usage
  return result
}

function fresh(measuredAt, now) {
  return Number.isSafeInteger(measuredAt) && measuredAt >= 0 && measuredAt <= now && now - measuredAt < 60_000
}

function checkQuota(quota, scope, model, provider, now) {
  if (scope === 'inference') {
    requireValue(budgetGate(quota, now).allowed, 'quota')
    return
  }
  // Independent providers cannot spend a Codex snapshot, a wallet balance
  // or the previous turn's token counts.
  requireValue(quota?.scope === scope && quota.status === 'known' && quota.model === model &&
    (scope !== 'inference:dsh' || quota.provider === provider) &&
    textField(quota.source, 160) && fresh(quota.measuredAt, now) &&
    Number.isSafeInteger(quota.expiresAt) && now < quota.expiresAt &&
    Number.isFinite(quota.remaining) && quota.remaining > 0, 'quota')
}

function checkDsh(view, provider, model, allowed, tool, now) {
  const sample = view?.observation
  const tools = sample?.tools
  requireValue(view?.status === 'local' && view.scope === 'current-step' && view.provider === provider &&
    sample?.transport === 'DSH' && sample.model === model && fresh(sample.observedAt, now) &&
    Array.isArray(tools) && view.omittedCount === 0 && view.visibleCount === tools.length &&
    sample.toolCount === tools.length && tools.length === new Set(tools).size &&
    tools.every(name => allowed.has(name)) && (tool === undefined || tools.includes(tool)), 'dsh_boundary')
}

async function loadFreehand() {
  // This adapter can be delivered separately. Never fall back to a local
  // directory or a different model when the module or Docker is absent.
  try {
    const { runFreehandTurn } = await import('../adapters/freehand/turn.mjs')
    if (typeof runFreehandTurn === 'function') return runFreehandTurn
  } catch { /* no adapter paths or loader errors in public status */ }
  throw new RuntimeError('runtime_unavailable')
}

// Construct only from trusted local policy. No policy fields are read from
// the incoming order, its checkpoint, its handbook or its reply.
export function createOrderRuntime({
  name, model, risk, authorized, provider, tools = [], readStep, runTurn,
  readQuota: read = name === 'codex' ? readPool : undefined,
  timeoutMs = 90_000, clock = Date.now,
} = {}) {
  requireValue(['codex', 'dsh', 'freehand'].includes(name), 'runtime_unavailable')
  requireValue(authorized === true, 'runtime_unauthorized')
  requireValue(typeof model === 'string' && modelName.test(model) &&
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647 &&
    typeof clock === 'function' && Array.isArray(tools) && tools.length <= 256 &&
    tools.every(tool => typeof tool === 'string' && identifier.test(tool)), 'invalid_policy')
  requireValue(typeof read === 'function' && (runTurn === undefined || typeof runTurn === 'function'),
    'runtime_unavailable')
  const allowed = new Set(tools)
  const scope = name === 'codex' ? 'inference' : 'inference:' + name
  const needs = [scope]
  if (name === 'dsh') {
    requireValue(['guarded', 'desktop'].includes(risk) && typeof provider === 'string' &&
      identifier.test(provider) && typeof readStep === 'function' && typeof runTurn === 'function', 'invalid_policy')
    if (risk === 'desktop') needs.push('screen:main')
  } else {
    requireValue(!allowed.size && risk === (name === 'codex' ? 'text' : 'container'), 'invalid_policy')
    if (name === 'freehand') needs.push('container:local')
  }

  async function readQuota({ force = false } = {}) {
    const unknown = { status: 'unknown', scope: name === 'codex' ? 'codex-bots-shared' : scope }
    try { return await read({ force }) ?? unknown } catch { return unknown }
  }

  async function run(order) {
    requireValue(order && typeof order === 'object', 'invalid_order')
    const { orderId, revision, signal, assertCurrent } = order
    requireValue(signal == null || signal instanceof AbortSignal, 'invalid_order')
    requireValue(typeof assertCurrent === 'function' || (assertCurrent === undefined && name !== 'dsh'), 'invalid_order')
    const input = turnInput(order)
    // Two clients may use the same business ID and revision concurrently.
    // Give the trusted driver a fresh correlation ID, never the lease token.
    const stepContext = name === 'dsh' ? Object.freeze({ orderId, revision, signal, turnId: randomUUID() }) : null
    const checkSignal = () => requireValue(!signal?.aborted, 'aborted')
    let invoked = false, stepsOpen = false, workspaceDir, answer
    async function checkCurrent() {
      checkSignal()
      if (assertCurrent) {
        let current
        try { current = await assertCurrent() } catch { throw new RuntimeError('stale_order') }
        requireValue(current === true || current === undefined, 'stale_order')
      }
      checkSignal()
    }
    async function checkStep(tool) {
      requireValue(stepsOpen, 'stale_order')
      checkSignal()
      const modelStep = invoked && tool === undefined
      const quota = modelStep ? await readQuota() : null
      if (modelStep) checkQuota(quota, scope, model, provider, clock())
      const view = await readStep(stepContext)
      await checkCurrent()
      requireValue(stepsOpen, 'stale_order')
      checkDsh(view, provider, model, allowed, tool, clock())
      if (modelStep) checkQuota(quota, scope, model, provider, clock())
    }
    try {
      await checkCurrent()
      const execute = runTurn ?? (name === 'codex' ? runCodexTurn : await loadFreehand())
      const quota = await readQuota()
      checkSignal()
      checkQuota(quota, scope, model, provider, clock())
      const args = { ...input, model, timeoutMs, signal }
      if (name === 'freehand') {
        workspaceDir = await mkdtemp(join(tmpdir(), 'peernode-order-'))
        Object.assign(args, { workspaceDir, sandbox: 'docker', network: 'none', passEnv: [] })
      }
      if (name === 'dsh') {
        // The host must also use this gate in each pre-step and native tool
        // guard. Never give a registered-but-inactive tool implied authority.
        stepsOpen = true
        await checkStep()
        Object.assign(args, stepContext, { provider, checkStep })
      } else await checkCurrent()
      checkQuota(quota, scope, model, provider, clock())
      invoked = true
      answer = await execute(args)
    } catch (error) {
      checkSignal()
      if (error instanceof RuntimeError) throw error
      throw new RuntimeError(invoked ? 'runtime_failed' : 'runtime_unavailable')
    } finally {
      stepsOpen = false
      let cleanupFailed = false
      if (workspaceDir) {
        try { await rmWithRetry(workspaceDir, { recursive: true, force: true }) }
        catch { cleanupFailed = true }
      }
      // Failed or cancelled turns may have spent quota too. A failed refresh
      // must never cause a completed turn to be invoked again.
      if (invoked) await readQuota({ force: true })
      if (cleanupFailed) {
        process.emitWarning('Freehand workspace cleanup failed after the turn', { code: 'PEERNODE_ORDER_CLEANUP' })
      }
    }
    await checkCurrent()
    return receipt(answer, name, model)
  }
  return Object.freeze({ name, needs: Object.freeze(needs), readQuota, run })
}
