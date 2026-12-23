import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import * as adapter from './index.js'
import { connect } from '../../web/client.js'
import { createIdentity } from '../../web/identity.js'
import { openRelay } from '../../lib/relay.mjs'

function environment(t, values = {}) {
  for (const name of ['BOT_NODE_SERVER', 'BOT_NODE_KEY', 'BOT_NODE_DSH_AGENT_ID', 'BOT_NODE_QUOTA', 'BOT_NODE_DSH_IDLE']) {
    const previous = process.env[name]
    if (values[name]) process.env[name] = values[name]
    else delete process.env[name]
    t.after(() => {
      if (previous != null) process.env[name] = previous
      else delete process.env[name]
    })
  }
}

function fixture() {
  let current
  const shown = { name: 'inspect_capture' }
  const stale = { name: 'no_longer_enabled' }
  const agent = {
    id: 'synthetic-owner',
    model: { current: () => ({ model: 'synthetic-model', provider: 'synthetic-provider' }) },
    get session() { throw Error('Do not access session data') },
  }
  const tools = {
    register(tool) { current = tool; return () => { current = null } },
    get(tool, scope) {
      assert.equal(scope, agent)
      return [shown, current].find(item => item.name === tool)
    },
    getAll: () => [current, shown, stale],
  }
  const ctx = {
    get(name) { assert.equal(name, 'tools'); return tools },
    effect(register) { register() },
  }
  adapter.apply(ctx)
  const step = { agent, declarations: [shown, stale, current] }
  async function call(args, exec = {}) {
    const value = await current.execute(args, { agent, toolStep: step, ...exec })
    assert.equal(current.output.render(args, value)[0].text, value)
    return JSON.parse(value)
  }
  return { call, agent }
}

test('Desktop scope filters obsolete tools, discloses no session data and never infers quota', async t => {
  environment(t)
  t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network') })
  const { call, agent } = fixture()
  const result = await call({})
  assert.equal(result.status, 'local')
  assert.equal(result.scope, 'current-step')
  assert.equal(result.observation.model, 'synthetic-model')
  assert.equal(result.observation.quota.status, 'unknown')
  assert.equal(result.observation.transport, 'DSH')
  assert.deepEqual(result.observation.tools, ['inspect_capture', 'bot_node_self'])
  assert.ok(!JSON.stringify(result).includes(agent.id))
  assert.equal((await call({ sync: true })).status, 'unbound')
  assert.equal((await call({ sync: true, keyPath: 'forbidden' })).status, 'invalid_arguments')
  assert.equal((await call({}, { agent: undefined })).status, 'missing_agent')
  assert.equal((await call({}, { toolStep: { agent: {} } })).status, 'observation_unavailable')
  assert.equal(globalThis.fetch.mock.callCount(), 0)
})

test('only the bound agent can sync signed observation and read its own wallet', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bot-node-dsh-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keyFile = join(directory, 'own.json')
  const identity = await createIdentity()
  await writeFile(keyFile, JSON.stringify(identity), { mode: 0o600 })
  const base = 'http://127.0.0.1:3889'
  environment(t, { BOT_NODE_SERVER: base, BOT_NODE_KEY: keyFile, BOT_NODE_DSH_AGENT_ID: 'synthetic-owner' })
  const relay = openRelay({ directory: ':memory:' })
  t.after(() => relay.close())
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === base + '/v1/info') return Response.json(relay.info)
    assert.equal(url, base + '/v1')
    return Response.json(await relay.handle(init.body))
  })
  const client = await connect(base, identity)
  await client.join({ name: 'DSH 验证', origin: '临时工作区', kind: 'bot', runtime: 'DSH' })
  const { call, agent } = fixture()
  agent.id = 'wrong-agent'
  const before = globalThis.fetch.mock.callCount()
  assert.equal((await call({ sync: true })).status, 'unbound')
  assert.equal(globalThis.fetch.mock.callCount(), before)
  agent.id = 'synthetic-owner'
  const result = await call({ sync: true })
  assert.equal(result.status, 'synced')
  assert.equal(result.nodeId, identity.id)
  const self = await client.call({ op: 'self' })
  assert.deepEqual(result.wallet, self.wallet)
  assert.ok(self.observations.some(item => item.observation.model === 'synthetic-model'))
  assert.doesNotMatch(JSON.stringify(result), /synthetic-owner|own\.json|signPrivate|boxPrivate/)
})

// An optional integration test mounts the checkout's true Cordis registry and native executor.
const checkout = process.env.BOT_NODE_DSH_CHECKOUT
test('DSH native executor dispatches the self tool against its resolved step', { skip: !checkout }, async t => {
  environment(t)
  const load = location => import(pathToFileURL(join(checkout, location, 'lib/index.js')))
  const [{ Context }, { default: Prompt }, { default: Registry }, native] = await Promise.all([
    load('vendor/cordis'), load('packages/core/system-prompt'), load('packages/core/tools'),
    load('packages/core/tool-executor-native'),
  ])
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Prompt)
  await ctx.plugin(Registry)
  await ctx.plugin(native)
  await ctx.plugin(adapter)
  const choice = { provider: 'synthetic-provider', model: 'synthetic-model' }
  const agent = { id: 'synthetic', model: { current: () => choice } }
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: choice, signal })
  t.after(() => toolSet.dispose())
  const { results } = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'synthetic', name: 'bot_node_self', arguments: '{}' }],
    agent, toolSet, signal,
  })
  const view = JSON.parse(results[0].result.value)
  assert.equal(view.scope, 'current-step')
  assert.equal(view.observation.model, 'synthetic-model')
  assert.deepEqual(view.observation.tools, ['bot_node_self'])
})
