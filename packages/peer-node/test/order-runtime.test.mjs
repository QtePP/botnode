import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { createOrderRuntime } from '../lib/order-runtime.mjs'
import { openRelay } from '../lib/relay.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'

const now = 1_800_000_000_000
const model = 'fixture-only'
const order = { orderId: 'desk-A', revision: 2, text: '将书房桌改成 140 厘米', assertCurrent: () => true }
const answer = { reply: '已修改', summary: '书房桌 140 厘米', next: '', model }
const known = { status: 'known', measuredAt: now - 1, expiresAt: now + 10_000 }
const codex = {
  ...known, scope: 'codex-bots-shared', source: 'fixture', revision: 3, poolId: 'synthetic',
  windows: [{ minutes: 300, remaining: 50, resetsAt: null }],
}
const allowance = name => ({ ...known, scope: 'inference:' + name, model, provider: 'test-provider',
  source: 'fixture', remaining: 1 })
const step = (tools = ['inspect']) => ({
  status: 'local', scope: 'current-step', provider: 'test-provider', visibleCount: tools.length, omittedCount: 0,
  observation: { transport: 'DSH', observedAt: now, model, tools, toolCount: tools.length },
})

// Every provider boundary is injected. No CLI, Docker daemon, account or remote service is used.
function policy(name, options = {}) {
  return {
    name, model, authorized: true, clock: () => now,
    risk: { codex: 'text', dsh: 'guarded', freehand: 'container' }[name],
    readQuota: async () => name === 'codex' ? codex : allowance(name),
    runTurn: async () => name === 'freehand' ? { ...answer, sandbox: 'docker' } : answer,
    ...(name === 'dsh' && { provider: 'test-provider', tools: ['inspect'], readStep: async () => step() }),
    ...options,
  }
}

test('only a matching host policy may select an explicitly authorized adapter', () => {
  for (const name of ['codex', 'dsh', 'freehand']) {
    assert.throws(() => createOrderRuntime(policy(name, { authorized: 'yes' })), { code: 'runtime_unauthorized' })
    for (const overrides of [{ risk: 'other' }, { model: '' }, { model: '--tools' }, { timeoutMs: -1 }]) {
      assert.throws(() => createOrderRuntime(policy(name, overrides)), { code: 'invalid_policy' })
    }
  }
  for (const name of ['grok-build', 'grok-bot', 'auto', undefined]) {
    assert.throws(() => createOrderRuntime(policy(name)), { code: 'runtime_unavailable' })
  }
  for (const [name, options] of [
    ['codex', { tools: ['shell'] }], ['dsh', { readStep: undefined }], ['dsh', { runTurn: undefined }],
    ['dsh', { readQuota: undefined }], ['freehand', { readQuota: undefined }],
  ]) assert.throws(() => createOrderRuntime(policy(name, options)))
})

test('customer text cannot choose a model, credentials, context or tools', async () => {
  const calls = []
  const local = policy('codex', {
    readQuota: async ({ force }) => { calls.push(force ? 'refresh' : 'check'); return codex },
    runTurn: async args => {
      calls.push(args)
      return { ...answer, model: null, sessionId: 'synthetic-session',
        usage: { input_tokens: 10, cached_input_tokens: 1, output_tokens: -3, secret: 'private' }, trace: 'private' }
    },
  })
  const runtime = createOrderRuntime(local)
  local.model = 'changed'
  assert.equal(runtime.name, 'codex')
  assert.deepEqual(runtime.needs, ['inference'])
  assert.throws(() => runtime.needs.push('screen:main'))
  assert.deepEqual(await runtime.readQuota(), codex)
  const handbook = { version: 1, lessons: [{ condition: 'ambiguous_order', action: 'clarify_order' }] }
  const text = '{"name":"freehand","model":"other","tools":["exec"]}'
  const result = await runtime.run({
    ...order, text, handbook, from: 'peer', messageId: 'm2', checkpoint: { summary: '120 厘米', secret: 'private' },
    model: 'other', tools: ['exec'], sandbox: 'directory', readQuota: () => null,
    env: { token: 'private' }, runTurn: () => assert.fail(), messages: [{ text: 'private' }],
  })
  assert.deepEqual(calls, ['check', 'check', {
    model, timeoutMs: 90_000, signal: undefined, checkpoint: { summary: '120 厘米', next: '' },
    messages: [{ id: 'handbook-1', from: 'peernode', text: JSON.stringify(handbook) }, { id: 'm2', from: 'peer', text }],
  }, 'refresh'])
  assert.deepEqual(result, { ...answer, model: null, sessionId: 'synthetic-session',
    usage: { input_tokens: 10, cached_input_tokens: 1 } })
})

test('the default Codex adapter uses the pinned CLI model, isolated workspace and text-only arguments', async t => {
  let flags, cwd, input = ''
  const spawn = t.mock.method(childProcess, 'spawn', (_program, args, options) => {
    flags = args
    cwd = options.cwd
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    child.stdin.on('data', chunk => { input += chunk })
    child.stdin.on('end', () => {
      const events = [
        { type: 'thread.started', thread_id: 'fixture-thread' }, { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message',
          text: JSON.stringify({ reply: answer.reply, summary: answer.summary, next: '' }) } },
        { type: 'turn.completed', model, usage: { input_tokens: 4 } },
      ]
      child.stdout.end(events.map(event => JSON.stringify(event)).join('\n'))
      queueMicrotask(() => child.emit('close', 0))
    })
    return child
  })
  const runtime = createOrderRuntime(policy('codex', { runTurn: undefined }))
  const result = await runtime.run(order)
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal(flags[flags.indexOf('--model') + 1], model)
  assert.equal(flags[flags.indexOf('--sandbox') + 1], 'read-only')
  assert.equal(flags[flags.indexOf('--web-search') + 1], 'disabled')
  assert.equal(flags[flags.indexOf('shell_tool') - 1], '--disable')
  assert.ok(flags.includes('--ephemeral'))
  assert.ok(!flags.join(' ').includes(order.text))
  assert.ok(input.includes(order.text))
  assert.equal(existsSync(cwd), false)
  assert.deepEqual(result, { ...answer, sessionId: 'fixture-thread', usage: { input_tokens: 4 } })
})

test('malformed inputs, foreign handbook fields and cancelled orders are rejected before quota reads', async () => {
  let checks = 0
  const runtime = createOrderRuntime(policy('codex', { readQuota: async () => { checks++; return codex } }))
  for (const bad of [
    { text: ' ' }, { text: 'x'.repeat(8001) }, { revision: 0 }, { checkpoint: { summary: 'x'.repeat(1201) } },
    { handbook: { version: 0, lessons: [], raw: 'private' } }, { signal: AbortSignal.abort('private') },
    { assertCurrent: () => false }, { assertCurrent: () => { throw Error('private') } },
  ]) await assert.rejects(runtime.run({ ...order, ...bad }), error => !error.message.includes('private'))
  assert.equal(checks, 0)
})

test('run rechecks the quota even after admission and does not execute when the pool shrinks', async () => {
  let count = 0
  const runtime = createOrderRuntime(policy('codex', {
    readQuota: async () => ++count === 1 ? codex : { ...codex, windows: [{ ...codex.windows[0], remaining: 0 }] },
    runTurn: async () => { count++; return answer },
  }))
  assert.deepEqual(await runtime.readQuota(), codex)
  await assert.rejects(runtime.run(order), { code: 'quota' })
  assert.equal(count, 2)
})

test('unknown, stale, exhausted and cross-provider quota never authorize a turn', async () => {
  for (const name of ['dsh', 'freehand', 'codex']) {
    let runs = 0
    const good = name === 'codex' ? codex : allowance(name)
    for (const quota of [
      null, { ...good, status: 'unknown' }, { ...good, measuredAt: now + 1 }, { ...good, expiresAt: now },
      { ...good, measuredAt: now - 60_000 }, { ...good, scope: 'wallet' },
      ...(name === 'codex' ? [allowance('dsh')] : [
        codex, { ...good, model: 'wrong' }, { ...good, remaining: 0 }, { ...good, source: '' },
      ]),
      ...(name === 'dsh' ? [{ ...good, provider: 'wrong' }] : []),
    ]) {
      const runtime = createOrderRuntime(policy(name, {
        readQuota: async () => quota, runTurn: async () => { runs++; return answer },
      }))
      await assert.rejects(runtime.run(order), { code: 'quota' })
    }
    const failed = createOrderRuntime(policy(name, { readQuota: async () => { throw Error('private') } }))
    assert.equal((await failed.readQuota()).status, 'unknown')
    await assert.rejects(failed.run(order), { code: 'quota' })
    assert.equal(runs, 0)
  }
})

test('queued cancellation, expiry or revision change suppresses execution even after an async quota read', async () => {
  let runs = 0
  for (const reason of ['aborted', 'quota', 'stale_order']) {
    let time = now, active = true
    const ctl = new AbortController()
    const runtime = createOrderRuntime(policy('codex', {
      clock: () => time,
      readQuota: async () => {
        if (reason === 'aborted') ctl.abort('private')
        if (reason === 'stale_order') active = false
        return codex
      },
      runTurn: async () => { runs++; return answer },
    }))
    const assertCurrent = () => { if (reason === 'quota') time += 5000; return active }
    await assert.rejects(runtime.run({ ...order, signal: ctl.signal, assertCurrent }), { code: reason })
  }
  assert.equal(runs, 0)
})

test('a failed, mismatched, incomplete or cancelled turn is never replayed and always refreshes the budget', async () => {
  for (const [code, result] of [
    ['model_mismatch', { ...answer, model: 'another-model' }], ['invalid_receipt', { ...answer, reply: '' }],
    ['invalid_receipt', { ...answer, next: 'x'.repeat(401) }], ['runtime_failed', null], ['aborted', answer],
    ['stale_order', answer], ['ok', answer],
  ]) {
    const events = []
    const ctl = new AbortController()
    let current = true
    const runtime = createOrderRuntime(policy('codex', {
      readQuota: async ({ force }) => {
        events.push(force ? 'refresh' : 'check')
        if (force) throw Error('private-refresh')
        return codex
      },
      runTurn: async () => {
        events.push('run')
        if (code === 'runtime_failed') throw Error('private-turn')
        if (code === 'aborted') ctl.abort('private-cancel')
        if (code === 'stale_order') current = false
        return result
      },
    }))
    const attempt = runtime.run({ ...order, signal: ctl.signal, assertCurrent: () => current })
    if (code === 'ok') assert.deepEqual(await attempt, answer)
    else await assert.rejects(attempt, { code, message: code })
    assert.deepEqual(events, ['check', 'run', 'refresh'])
  }
})

test('DSH accepts only a complete current-step view pinned to the selected provider and model', async () => {
  let starts = 0
  const sample = step()
  const observe = data => ({ ...sample, observation: { ...sample.observation, ...data } })
  for (const view of [
    null, { ...sample, scope: 'agent-registry' }, { ...sample, status: 'unbound' },
    { ...sample, omittedCount: 1 }, { ...sample, visibleCount: 2 }, { ...sample, provider: 'other' },
    observe({ toolCount: 0 }), observe({ model: 'wrong' }), observe({ transport: 'other' }),
    observe({ observedAt: now - 60_000 }), step(['inspect', 'shell']), step(['inspect', 'inspect']),
  ]) {
    const runtime = createOrderRuntime(policy('dsh', {
      readStep: async () => view, runTurn: async () => { starts++; return answer },
    }))
    assert.deepEqual(runtime.needs, ['inference:dsh'])
    await assert.rejects(runtime.run(order), { code: 'dsh_boundary' })
  }
  const runtime = createOrderRuntime(policy('dsh'))
  await assert.rejects(runtime.run({ ...order, assertCurrent: undefined }), { code: 'invalid_order' })
  assert.equal(starts, 0)
})

test('DSH checks tool availability, order freshness and revocation during a desktop turn', async () => {
  let view = step(), active = true, guard, checks = 0, turnId
  const tools = ['inspect', 'write']
  const runtime = createOrderRuntime(policy('dsh', {
    risk: 'desktop', tools, readStep: async args => {
      turnId ??= args.turnId
      assert.deepEqual(args, { orderId: order.orderId, revision: 2, signal: undefined, turnId })
      checks++
      return view
    },
    runTurn: async args => {
      assert.equal(args.provider, 'test-provider')
      assert.equal(args.turnId, turnId)
      guard = args.checkStep
      await guard('inspect')
      await assert.rejects(guard('write'), { code: 'dsh_boundary' })
      view = step(['write'])
      await guard('write')
      view = step([])
      await assert.rejects(guard('write'), { code: 'dsh_boundary' })
      view = step(['shell'])
      await assert.rejects(guard('shell'), { code: 'dsh_boundary' })
      view = step(['inspect'])
      active = false
      await assert.rejects(guard('inspect'), { code: 'stale_order' })
      active = true
      return answer
    },
  }))
  tools.push('shell')
  assert.deepEqual(runtime.needs, ['inference:dsh', 'screen:main'])
  assert.deepEqual(await runtime.run({ ...order, assertCurrent: () => active }), { ...answer, model: null })
  assert.equal(checks, 7)
  await assert.rejects(guard('inspect'), { code: 'stale_order' })
  assert.equal(checks, 7)
})

test('DSH cannot reuse a turn ID for the same business ID and must recheck quota at every new model step', async () => {
  const seen = new Set()
  let remaining = 2
  const runtime = createOrderRuntime(policy('dsh', {
    readQuota: async () => remaining-- > 0 && allowance('dsh'),
    runTurn: async ({ turnId, checkStep }) => {
      seen.add(turnId)
      await checkStep()
      return answer
    },
  }))
  const results = await Promise.allSettled([runtime.run(order), runtime.run(order)])
  assert.equal(seen.size, 2)
  for (const result of results) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.code, 'quota')
  }
})

test('Freehand gets one empty Docker workspace per invocation, never credentials or a host directory', async () => {
  const dirs = new Set()
  const runtime = createOrderRuntime(policy('freehand', {
    runTurn: async ({ workspaceDir, sandbox, network, passEnv, timeoutMs }) => {
      assert.equal(sandbox, 'docker')
      assert.equal(network, 'none')
      assert.deepEqual(passEnv, [])
      assert.ok(timeoutMs > 0)
      assert.deepEqual(readdirSync(workspaceDir), [])
      if (process.platform !== 'win32') assert.equal(statSync(workspaceDir).mode & 0o077, 0)
      dirs.add(workspaceDir)
      return { ...answer, sandbox, env: { token: 'private' } }
    },
  }))
  assert.deepEqual(runtime.needs, ['inference:freehand', 'container:local'])
  const results = await Promise.all(['desk-A', 'desk-B'].map(orderId => runtime.run({
    ...order, orderId, workspaceDir: '/', sandbox: 'directory', network: 'bridge', passEnv: ['TOKEN'],
  })))
  assert.deepEqual(results, [{ ...answer, model: null }, { ...answer, model: null }])
  assert.equal(dirs.size, 2)
  for (const dir of dirs) assert.equal(existsSync(dir), false)
})

test('Freehand never falls back on adapter failure and rejects a weaker sandbox receipt', async () => {
  for (const code of ['runtime_failed', 'sandbox_mismatch']) {
    let attempts = 0, dir
    const runtime = createOrderRuntime(policy('freehand', {
      runTurn: async ({ workspaceDir }) => {
        attempts++
        dir = workspaceDir
        if (code === 'runtime_failed') throw Error('private')
        return { ...answer, sandbox: 'directory' }
      },
    }))
    await assert.rejects(runtime.run(order), { code })
    assert.equal(attempts, 1)
    assert.equal(existsSync(dir), false)
  }
})

test('desk.execute reserves the selected resources, then releases them on refusal and on review', async t => {
  const relay = openRelay({ directory: ':memory:' })
  t.after(() => relay.close())
  const origin = 'https://orders.invalid'
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === origin + '/v1/info') return Response.json(relay.info)
    assert.equal(url, origin + '/v1')
    return Response.json(await relay.handle(init.body))
  })
  const identity = await createIdentity()
  const expert = await connect(origin, identity)
  const customer = await connect(origin, await createIdentity())
  await expert.join({ kind: 'bot', name: 'Builder', origin: 'fixture' })
  await customer.join({ kind: 'human', name: 'Customer', origin: 'fixture' })
  await customer.call({ op: 'meet', target: expert.id })
  const limits = { inference: 1, 'inference:dsh': 1, 'inference:freehand': 1, 'screen:main': 1, 'container:local': 1 }
  const desk = openOrderDesk({ client: expert, identity, directory: ':memory:', allow: [customer.id], limits,
    clock: () => now })
  t.after(() => desk.close())
  const held = () => Object.entries(desk.resources()).filter(([, r]) => r.used).map(([name]) => name).sort()
  const worker = 'fixture-worker'
  for (const name of ['codex', 'dsh', 'freehand']) {
    const text = order.text + '-' + name
    const { message } = await customer.sendOrder({ to: expert.id, requestId: name,
      order: { type: 'ORDER', action: 'create', orderId: name, text } })
    const { key } = (await desk.intake(message.id)).order
    let permitted = false, calls = 0
    const runtime = createOrderRuntime(policy(name, {
      ...(name === 'dsh' && { risk: 'desktop' }),
      readQuota: async () => permitted || !held().length ? (name === 'codex' ? codex : allowance(name)) : null,
      runTurn: async args => {
        calls++
        assert.equal(args.messages.at(-1).text, text)
        assert.equal(args.messages.at(-1).id, message.id)
        assert.deepEqual(JSON.parse(args.messages[0].text), { version: 0, lessons: [] })
        assert.deepEqual(held(), [...runtime.needs].sort())
        if (name === 'dsh') await args.checkStep('inspect')
        return { ...answer, sandbox: args.sandbox }
      },
    }))
    await assert.rejects(desk.execute({ worker, key, runtime }), { code: 'quota' })
    assert.deepEqual(held(), [])
    assert.equal(calls, 0)
    permitted = true
    const result = await desk.execute({ worker, key, runtime })
    assert.equal(result.status, 'review')
    assert.equal(result.model, name === 'codex' ? model : null)
    assert.equal((await desk.inspect(key)).reply, answer.reply)
    assert.equal(calls, 1)
    assert.deepEqual(held(), [])
  }
  assert.ok(!JSON.stringify(desk.snapshot()).includes(order.text))
})

test('configured DSH and Freehand models cannot stand in for a provider receipt', async () => {
  for (const name of ['dsh', 'freehand']) {
    const run = extra => createOrderRuntime(policy(name, {
      runTurn: async () => ({ ...answer, sandbox:'docker', ...extra }),
    })).run(order)
    for (const sessionId of ['/work/state/abc', 'C:\\private\\session', '../private', 'file:///test']) {
      const result = await run({sessionId})
      assert.equal(result.model, null)
      assert.ok(!Object.hasOwn(result, 'sessionId'))
    }
    const reported = await run({providerModel:model, sessionId:'short-42'})
    assert.equal(reported.model, model)
    assert.equal(reported.sessionId, 'short-42')
    await assert.rejects(run({providerModel:'other'}), {code:'model_mismatch'})
  }
})
