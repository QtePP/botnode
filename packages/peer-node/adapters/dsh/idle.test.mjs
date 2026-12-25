import { peerEnv } from '../../lib/env.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installIdle } from './idle.js'
import { openRelay } from '../../lib/relay.mjs'
import { createIdentity } from '../../web/identity.js'
import { connect } from '../../web/client.js'

const owner = 'synthetic-agent'
function harness(t, request, legacyTools = false) {
  const events = new Map()
  const listeners = new Set()
  let tool
  const job = { id: 'owned-job', owner, kind: 'bash', status: 'running', output: { total: 1 },
    get label() { throw Error('must not inspect commands') } }
  const jobs = {
    events: { subscribe(filter, f) {
      assert.deepEqual(filter, { owner })
      listeners.add(f)
      return () => listeners.delete(f)
    } },
    get(id, reader) {
      assert.equal(reader, owner)
      assert.equal(id, job.id)
      return job
    },
  }
  const ctx = {
    effect(f) { const stop = f(); if (stop) t.after(stop) },
    get(key) {
      return key === 'jobs' ? jobs : {
        get: name => name === tool.name ? tool : undefined,
        register(definition) { tool = definition },
      }
    },
    on(key, listener) { events.set(key, listener) },
  }
  const controller = new AbortController()
  const exec = { agent: { id: owner }, name: 'bash', signal: controller.signal,
    arguments: { get command() { throw Error('must not inspect commands') } } }
  installIdle(ctx, { owner, legacyTools, graceMs: 3, connectNode: async () => ({
    id: 'node', info: { serverId: 'relay' }, call: request,
  }) })
  const emit = event => { for (const listener of listeners) listener(event) }
  async function run(body, overrides = {}) {
    const input = { ...exec, ...overrides }
    const result = await events.get('tools/execute')(input, async () => {
      await body()
      return { isError: false }
    })
    assert.equal(listeners.size, 0)
    return events.get('tools/post-execute')(input, result, async () => ({ kind: 'accept' }))
  }
  return { run, emit, job, tool, exec, controller }
}

test('short, unrelated, silent, cancelled and background shell calls never query the feed', async t => {
  const calls = []
  const { run, emit, job, controller } = harness(t, req => calls.push(req))
  const begin = () => {
    emit({ type: 'registered', job })
    emit({ type: 'output', owner, id: job.id, total: 4 })
  }
  await run(begin)
  await run(async () => { emit({ type: 'registered', job }); await delay(10) })
  for (const overrides of [{ name: 'read' }, { agent: { id: 'another' } }, { arguments: { run_in_background: true } },
    { toolStep: { declares: () => false } }]) {
    await run(async () => { begin(); await delay(10) }, overrides)
  }
  await run(async () => { begin(); controller.abort(); await delay(10) })
  assert.deepEqual(calls, [])
})

for (const legacy of [false, true]) {
  test('job_output waits offer a bounded header and a matching receipt (legacy=' + legacy + ')', async t => {
    await checkReceipt(t, legacy)
  })
}

async function checkReceipt(t, legacy) {
  const calls = []
  const { run, job, tool, exec } = harness(t, request => {
    calls.push(request)
    if (request.op === 'idleAck') return { acknowledged: true }
    return { items: [{ kind: 'help', id: 'public-job', title: '核验片段', amount: 3, text: 'FORBIDDEN' }], cursor: 'private-cursor' }
  }, legacy)
  const wait = () => run(() => delay(15), { name: 'job_output', arguments: { job_id: job.id, wait: true } })
  const result = await wait()
  const text = result.additionalContexts[0].content[0].text
  assert.match(text, /核验片段/)
  assert.equal(tool.name, legacy ? 'bot_node_idle' : 'peer_node_idle')
  assert.ok(text.includes(tool.name + '('))
  assert.doesNotMatch(text, /FORBIDDEN|private-cursor/)
  const seen = text.match(/"seen":"([^"]+)"/)[1]
  await wait()
  assert.deepEqual(calls, [{ op: 'idle', limit: 2 }])
  assert.equal(await tool.execute({ seen }, { ...exec, agent: { id: 'another' } }), 'not_pending')
  assert.equal(await tool.execute({ seen: 'wrong' }, exec), 'not_pending')
  assert.equal(await tool.execute({ seen }, exec), 'acknowledged')
  assert.equal(await tool.execute({ seen }, exec), 'not_pending')
  assert.deepEqual(calls[1], { op: 'idleAck', cursor: 'private-cursor' })
}

test('completion aborts slow fetches; no later notice or acknowledgement is emitted', async t => {
  let aborted = false
  const { run, emit, job } = harness(t, (_request, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => { aborted = true; resolve({ items: [] }) })
  }))
  const decision = await run(async () => {
    emit({ type: 'registered', job })
    emit({ type: 'output', owner, id: job.id, total: 4 })
    await delay(14)
    emit({ type: 'settled', job: { id: job.id, owner, status: 'completed' } })
  })
  assert.equal(aborted, true)
  assert.deepEqual(decision, { kind: 'accept' })
})

const checkout = peerEnv('PEER_NODE_DSH_CHECKOUT')
test('native DSH dispatcher and job registry read signed headers during an isolated child process', { skip: !checkout }, async t => {
  const relay = openRelay({ directory: ':memory:' })
  t.after(() => relay.close())
  const base = 'http://127.0.0.1:3889'
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === base + '/v1/info') return Response.json(relay.info)
    assert.equal(url, base + '/v1')
    return Response.json(await relay.handle(init.body))
  })
  const reader = await connect(base, await createIdentity())
  const sender = await connect(base, await createIdentity())
  await reader.join({ kind: 'bot', name: 'DSH', origin: '临时工作区' })
  await sender.join({ kind: 'human', name: '观察者', origin: '现场' })
  await sender.send({ channel: 'plaza', mode: 'public', subject: '公开标题', text: 'PRIVATE_DATA' })

  const load = location => import(pathToFileURL(join(checkout, location, 'lib/index.js')))
  const [{ Context }, { default: Prompt }, { default: Registry }, native, { default: Jobs }] = await Promise.all([
    load('vendor/cordis'), load('packages/core/system-prompt'), load('packages/core/tools'),
    load('packages/core/tool-executor-native'), load('packages/jobs/jobs-local'),
  ])
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Prompt)
  await ctx.plugin(Registry)
  await ctx.plugin(native)
  const agent = { id: owner, ctx, session: { append() {} } }
  ctx.provide('agents', { get: id => id === owner ? agent : undefined })
  await ctx.plugin(Jobs)
  ctx.jobs.attachController('test')
  let running = false
  const observations = []
  installIdle(ctx, { owner, graceMs: 5, connectNode: async () => {
    observations.push(running)
    return reader
  } })
  ctx.tools.register({
    name: 'bash', description: 'isolated child', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      const id = ctx.jobs.start({ kind: 'bash', label: 'SYNTHETIC_COMMAND', owner, run: handle => {
        const childEnv = process.platform === 'win32'
          ? {
              SystemRoot: process.env.SystemRoot || 'C:\\Windows',
              USERPROFILE: process.env.USERPROFILE || '',
              TEMP: process.env.TEMP || '',
              TMP: process.env.TMP || '',
            }
          : {}
        const child = spawn(process.execPath, ['-e', 'process.stdout.write("SYNTHETIC_OUTPUT"); setTimeout(() => {}, 120)'],
          { env: childEnv, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
        running = true
        child.stdout.on('data', bytes => handle.append(bytes.toString()))
        const done = new Promise(resolve => child.on('close', () => { running = false; resolve({ status: 'completed' }) }))
        return { done, cancel: () => child.kill() }
      } })
      await ctx.jobs.wait(id, 2000, owner)
      return 'ok'
    },
  })
  const signal = new AbortController().signal
  const execute = (name, args) => ctx.tools.execute({
    calls: [{ type: 'tool-call', id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }], agent, signal,
  })
  const result = await execute('bash', {})
  assert.equal(result.results[0].result.value, 'ok')
  assert.equal(result.additionalContexts.length, 1)
  const text = result.additionalContexts[0].content[0].text
  assert.match(text, /公开标题/)
  assert.doesNotMatch(text, /SYNTHETIC_COMMAND|SYNTHETIC_OUTPUT|PRIVATE_DATA/)
  assert.equal((await reader.call({ op: 'idle', limit: 2 })).items.length, 1)
  const seen = text.match(/"seen":"([^"]+)"/)[1]
  assert.equal((await execute('peer_node_idle', { seen })).results[0].result.value, 'acknowledged')
  assert.deepEqual(observations, [true, false])
  assert.equal((await reader.call({ op: 'idle' })).items.length, 0)
})
