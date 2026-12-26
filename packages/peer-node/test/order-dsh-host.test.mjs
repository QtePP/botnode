// Optional native-kernel integration. PEER_NODE_DSH_CHECKOUT points to a built
// DSH checkout. No application profile, provider, persistence plugin or socket.
// From packages/peer-node with PEER_NODE_DSH_CHECKOUT set to an absolute path:
// node --permission --allow-fs-read="$PWD" --allow-fs-read="$PEER_NODE_DSH_CHECKOUT" --test --test-isolation=none test/order-dsh-host.test.mjs
import { peerEnv } from '../lib/env.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { createOrderRuntime } from '../lib/order-runtime.mjs'
import { openRelay } from '../lib/relay.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'

const checkout = peerEnv('PEER_NODE_DSH_CHECKOUT')
const self = 'peer_node_self'
const choice = { provider: 'mock', model: 'mock' }
const receipt = { reply: '书房桌 140 厘米', summary: '尺寸已核实', next: '' }

async function kernel() {
  const loop = resolve(checkout, 'packages/core/agent-loop')
  const require = createRequire(join(loop, 'package.json'))
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)))
  const fixture = pathToFileURL(join(loop, 'tests/mock-adapter.ts'))
  const observation = new URL('../lib/runtime.mjs', import.meta.url).href
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      // Skip macOS power probes. Leave DSH tool discovery and dispatch intact.
      if (context.parentURL === observation && specifier === 'node:child_process') {
        return { shortCircuit: true, url: 'data:text/javascript,export function execFile(){throw Error()}' }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url !== fixture.href) return next(url, context)
      const source = stripTypeScriptTypes(readFileSync(fixture, 'utf8'), { mode: 'transform' })
      return { shortCircuit: true, format: 'module', source }
    },
  })
  try {
    const { Context } = await load('cordis')
    const { default: AgentRegistry } = await load('dsh-agent')
    const { default: AgentLoop } = await load('dsh-agent-loop')
    const { default: LlmRuntime, createUserMessage, ToolCallId } = await load('dsh-llm')
    const { default: SessionStore, SessionId } = await load('dsh-session')
    const { default: Projections } = await load('dsh-session-projection')
    const { default: SystemPrompt } = await load('dsh-system-prompt')
    const { default: Tools } = await load('dsh-tools')
    const Native = await load('dsh-tool-executor-native')
    const { defineContentToolFixture } = await load('dsh-tool-testkit')
    const { MockAdapter, textResponse } = await import(fixture)
    const PeerNode = await import('../adapters/dsh/index.js')
    return { Context, AgentRegistry, AgentLoop, LlmRuntime, createUserMessage, ToolCallId, SessionStore, SessionId,
      Projections, SystemPrompt, Tools, Native, defineContentToolFixture, MockAdapter, textResponse, PeerNode }
  } finally { hooks.deregister() }
}

async function mailbox(t) {
  const relay = openRelay({ directory: ':memory:' })
  t.after(() => relay.close())
  const base = 'https://dsh-orders.invalid'
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === base + '/v1/info') return Response.json(relay.info)
    assert.equal(url, base + '/v1')
    return Response.json(await relay.handle(options.body))
  })
  const identity = await createIdentity()
  const expert = await connect(base, identity)
  const customer = await connect(base, await createIdentity())
  await expert.join({ name: 'Builder', kind: 'bot', origin: 'test' })
  await customer.join({ name: 'Customer', kind: 'human', origin: 'test' })
  await customer.call({ op: 'meet', target: expert.id })
  let authorized = true
  const desk = openOrderDesk({ client: expert, identity, directory: ':memory:', allow: [customer.id],
    authorize: () => authorized, limits: { 'inference:dsh': 1 } })
  t.after(() => desk.close())
  async function post(action, text) {
    const order = { type: 'ORDER', orderId: 'A', action, text, ...(action === 'revise' && { revision: 1 }) }
    const { message } = await customer.sendOrder({ to: expert.id, requestId: action, order })
    assert.equal(message.orderRequest, true)
    const { order: saved } = await desk.intake(message.id)
    return { saved, id: message.id }
  }
  const { saved, id } = await post('create', '书房桌 140 厘米')
  return { customer, desk, key: saved.key, id, revise: () => post('revise', '书房桌 160 厘米'),
    revoke: () => { authorized = false } }
}

async function exercise(t, dsh, scenario) {
  const { customer, desk, key, id, revise, revoke } = await mailbox(t)
  const ctx = new dsh.Context()
  t.after(() => ctx.fiber.dispose())
  for (const plugin of [dsh.LlmRuntime, dsh.SessionStore, dsh.Projections]) await ctx.plugin(plugin)
  await ctx.plugin(dsh.SystemPrompt, { personaPrefix: '', personaSuffix: '' })
  for (const plugin of [dsh.Tools, dsh.Native, dsh.AgentRegistry, dsh.PeerNode]) await ctx.plugin(plugin)
  await ctx.plugin(dsh.AgentLoop, { agents: [], maxParallelToolCalls: 1 })

  function batch(...calls) {
    const chunks = calls.flatMap(([id, name, width], index) => [
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'block-end', index, block: { type: 'tool-call', id: dsh.ToolCallId(id), name,
        arguments: JSON.stringify(name === self ? { sync: true } : { width }) } },
    ])
    return [...chunks, { type: 'finish', reason: { kind: 'tool-calls' } }]
  }
  const mock = new dsh.MockAdapter([
    batch(['spoof', self], ['measure', 'measure'], ['premature', 'cut', '140']),
    batch(['stale', 'measure'], ['bad', 'cut', '999'], ['commit', 'cut', '140'], ['repeat', 'cut', '140']),
    dsh.textResponse(JSON.stringify(receipt)),
  ])
  ctx.llm.registerAdapter(['mock'], mock)
  const agent = await ctx.agentLoop.create(dsh.SessionId('test-' + scenario), choice)
  const bodies = [], dispatches = [], guards = [], views = [], admissions = []
  let measured = false, toolSet, probe, checkStep, assertCurrent, stopped
  ctx.tools.register(dsh.defineContentToolFixture({
    name: 'measure', description: 'Read the in-memory fixture', parameters: {},
    async execute(_args, exec) {
      measured = true
      bodies.push(exec.callId)
      return [{ type: 'text', text: '140' }]
    },
  }), { when: () => !measured })
  ctx.tools.register(dsh.defineContentToolFixture({
    name: 'cut', description: 'Record one in-memory action', parameters: { width: { type: 'string', required: true } },
    async execute(_args, exec) {
      bodies.push(exec.callId)
      agent.ctx.tools.restrict({ deny: ['cut'] })
      return [{ type: 'text', text: 'recorded' }]
    },
  }), { when: () => measured })

  // AgentLoop resolves its set before agent/pre-step. Capture the exact set
  // used to assemble this request, never a registry listing or a second resolve.
  ctx.on('system-prompt/assemble', (_assembly, context, next) => {
    if (context.scope === agent) toolSet = context.toolSet
    return next()
  })
  ctx.on('agent/pre-step', async ({ step }, next) => {
    try {
      await checkStep()
      admissions.push(step)
      return next()
    } catch (error) {
      stopped = error
      return { kind: 'reject' }
    }
  })
  // DSH guards are synchronous. Bind async approval to this exact execution,
  // then check the lease again in the native mandatory guard after middleware.
  const approved = new WeakSet()
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === self) return next()
    if (scenario === 'revision' && exec.callId === 'commit') await revise()
    try {
      await checkStep(exec.name)
      approved.add(exec)
    } catch (error) {
      // An unavailable tool is an individual denied proposal. A live order
      // may still finish without it. Revocation must block the whole turn.
      if (error.code !== 'dsh_boundary' || toolSet.view(agent).has(exec.name)) stopped = error
    }
    if (scenario === 'revocation' && exec.callId === 'commit') revoke()
    return { kind: 'allow' }
  })
  agent.ctx.tools.guard(exec => {
    if (exec.agent !== agent || exec.toolSet !== toolSet) return 'scope mismatch'
    if (exec.name === self) {
      if (exec.callId !== probe || Object.keys(exec.arguments).length) return 'host only'
      return
    }
    const allowed = approved.delete(exec)
    guards.push([exec.callId, allowed])
    if (!allowed) return 'no admission'
    try { assertCurrent() } catch { return 'authority changed' }
    if (exec.name === 'cut' && exec.arguments.width !== '140') return 'wrong width'
  })
  ctx.on('tools/execute', (exec, next) => {
    if (exec.name !== self) dispatches.push(exec.callId)
    return next()
  })

  const runtime = createOrderRuntime({
    name: 'dsh', ...choice, risk: 'guarded', authorized: true, tools: [self, 'measure', 'cut'],
    readQuota: async () => ({ ...choice, scope: 'inference:dsh', status: 'known', source: 'mock',
      measuredAt: Date.now(), expiresAt: Date.now() + 30_000, remaining: 1 }),
    async readStep({ signal }) {
      // Only the preflight before followup() needs its own temporary resolution.
      const preflight = !checkStep
      if (preflight) toolSet = await ctx.tools.resolve({ agent, modelSelection: agent.model.current(), signal })
      assert.ok(toolSet)
      probe = dsh.ToolCallId(crypto.randomUUID())
      try {
        const { results } = await ctx.tools.execute({ agent, signal, toolSet,
          calls: [{ type: 'tool-call', id: probe, name: self, arguments: '{}' }] })
        const view = JSON.parse(results[0].result.value)
        assert.equal(view.scope, 'current-step')
        assert.equal(view.observation.quota.status, 'unknown')
        views.push(view.observation.tools.slice().sort())
        return view
      } finally {
        probe = undefined
        if (preflight) { toolSet.dispose(); toolSet = undefined }
      }
    },
    async runTurn(args) {
      checkStep = args.checkStep
      const text = JSON.stringify({ messages: args.messages, checkpoint: args.checkpoint })
      agent.followup(dsh.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
      if (stopped) throw stopped
      const events = agent.session.snapshotEvents()
      assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed')
      const { message, usage } = events.findLast(e => e.type === 'assistant/message').data
      const payload = JSON.parse(message.content[0].text)
      return { ...payload, model: message.source.model,
        usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens } }
    },
  })
  const attempt = desk.execute({ worker: 'test-dsh', key, runtime: { ...runtime, run(input) {
    assertCurrent = input.assertCurrent
    return runtime.run(input)
  } } })
  if (scenario === 'success') {
    const result = await attempt
    assert.equal(result.status, 'review')
    assert.equal(result.model, null, 'a configured DSH route does not prove which model answered')
    assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: JSON.stringify(receipt).length })
    const draft = await desk.inspect(key)
    assert.equal(draft.reply, receipt.reply)
    desk.accept({ ...draft, reviewer: 'test-reviewer' })
    const { replyId } = await desk.deliver(key)
    const { message } = await customer.call({ op: 'message', id: replyId })
    assert.equal(message.parentId, id)
    assert.deepEqual(JSON.parse(await customer.read(message)),
      { type: 'ORDER_RESULT', orderId: 'A', revision: 1, text: receipt.reply })
  } else {
    await assert.rejects(attempt, { code: 'stale_order' })
    assert.equal(desk.list()[0].revision, scenario === 'revision' ? 2 : 1)
    assert.equal(desk.list()[0].state, 'queued')
    assert.equal((await customer.call({ op: 'thread', id })).replies.length, 0)
  }
  const completed = scenario === 'success'
  assert.equal(desk.resources()['inference:dsh'].used, 0)
  assert.deepEqual(bodies, completed ? ['measure', 'commit'] : ['measure'])
  assert.deepEqual(dispatches, bodies)
  assert.deepEqual(admissions, completed ? [1, 2, 3] : [1, 2])
  assert.ok(JSON.stringify(mock.requests[0].messages).includes('书房桌 140 厘米'))
  const schemas = [[self, 'measure'], [self, 'cut'], ...(completed ? [[self]] : [])].map(names => names.sort())
  assert.deepEqual(mock.requests.map(r => r.tools.map(tool => tool.name).sort()), schemas)
  assert.deepEqual(views.filter((v, i) => !i || v.join() !== views[i - 1].join()), schemas)
  assert.deepEqual(guards, [['measure', true], ['premature', false], ['stale', false], ['bad', true],
    ['commit', scenario !== 'revision'], ['repeat', false]])
  const events = agent.session.snapshotEvents()
  assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind),
    [completed ? 'completed' : 'blocked'])
  const outcomes = Object.fromEntries(events.filter(e => e.type === 'tool/result').map(({ data }) =>
    [data.message.toolCallId, data.error?.code ?? (data.message.isError ? data.message.content[0].text : 'ok')]))
  assert.deepEqual(outcomes, {
    spoof: 'Error: host only',
    measure: 'ok', premature: 'Error: no admission', stale: 'Error: no admission', bad: 'Error: wrong width',
    commit: completed ? 'ok' : scenario === 'revision' ? 'Error: no admission' : 'Error: authority changed',
    repeat: 'Error: no admission',
  })
}

test('signed orders use the DSH AgentLoop, current-step self observation and native guards',
  { skip: !checkout, timeout: 15_000 }, async t => {
    const env = process.env
    process.env = process.platform === 'win32'
      ? {
          PATH: '',
          SystemRoot: env.SystemRoot || 'C:\\Windows',
          USERPROFILE: env.USERPROFILE || '',
          TEMP: env.TEMP || '',
          TMP: env.TMP || '',
        }
      : { PATH: '' }
    t.after(() => { process.env = env })
    const dsh = await kernel()
    for (const scenario of ['success', 'revision', 'revocation']) {
      await t.test(scenario, child => exercise(child, dsh, scenario))
    }
  })
