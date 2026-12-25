import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { runCodexTurn } from './turn.mjs'

const input = {
  checkpoint: { summary: '已确认版本', next: '核实日志', unrelated: 'private' },
  messages: [{ id: 'm1', from: 'peer', text: '测试消息', irrelevant: 'private' }],
}
const answer = { reply: '共有两次触摸', summary: '已完成验收', next: '' }
const start = [{ type: 'thread.started', thread_id: 't1' }, { type: 'turn.started' }]
const done = { type: 'turn.completed', usage: { input_tokens: 36, output_tokens: 9, private: 'secret' } }
const output = data => ({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(data) } })

// Override the child-process seam before each invocation. No CLI or provider runs.
function intercept(t, write) {
  const invocations = []
  t.mock.method(childProcess, 'spawn', (program, args, options) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    const invocation = {
      program, args, options, text: '', killed: [], files: readdirSync(options.cwd),
      schema: JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8')),
    }
    invocations.push(invocation)
    child.kill = signal => {
      invocation.killed.push(signal)
      queueMicrotask(() => child.emit('close', null))
      return true
    }
    child.stdin.on('data', data => { invocation.text += data })
    child.stdin.on('end', () => write(child))
    return child
  })
  return invocations
}

function finish(child, records, code = 0) {
  const data = Buffer.from(records.map(rec => typeof rec === 'string' ? rec : JSON.stringify(rec)).join('\r\n'))
  for (let i = 0; i < data.length; i += 5) child.stdout.write(data.subarray(i, i + 5))
  child.stdout.end()
  queueMicrotask(() => child.emit('close', code))
}

test('isolates process, sends whitelisted data on stdin and requires a final answer', async t => {
  const calls = intercept(t, child => finish(child, [
    ...start,
    { type: 'item.completed', item: { type: 'reasoning', text: 'irrelevant' } },
    { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'progress' } },
    output(answer), done,
  ]))
  const result = await runCodexTurn({ ...input, model: 'gpt-6.3-astra' })
  assert.deepEqual(result, { ...answer, sessionId: 't1', model: null, usage: { input_tokens: 36, output_tokens: 9 } })
  const [call] = calls
  assert.equal(calls.length, 1)
  const execIndex = call.args.indexOf('exec')
  assert.ok(execIndex === 0 || (process.platform === 'win32' && execIndex > 0))
  assert.equal(call.args.at(-1), '-')
  assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only')
  assert.equal(call.args[call.args.indexOf('--web-search') + 1], 'disabled')
  for (const flag of ['--ephemeral', '--ignore-user-config', '--no-read-memories', '--no-subagents', '--json']) {
    assert.ok(call.args.includes(flag))
  }
  for (const flag of ['apps', 'plugins', 'hooks', 'multi_agent_v2', 'shell_tool', 'unified_exec']) {
    assert.equal(call.args[call.args.indexOf(flag) - 1], '--disable')
  }
  assert.doesNotMatch(JSON.stringify(call.args), /测试消息|已确认版本|dangerously/)
  assert.match(call.text, /^你是 PeerNode /)
  assert.deepEqual(JSON.parse(call.text.split('\n').at(-1)), {
    checkpoint: { summary: '已确认版本', next: '核实日志' },
    messages: [{ id: 'm1', from: 'peer', text: '测试消息' }],
  })
  assert.deepEqual(call.files, [])
  assert.ok(!existsSync(call.options.cwd))
  assert.deepEqual(call.schema.required, ['reply', 'summary', 'next'])
  assert.equal(call.schema.additionalProperties, false)
  assert.ok(!call.options.shell)
  assert.equal(call.options.stdio[2], 'ignore')
  assert.ok(!('OPENAI_API_KEY' in call.options.env))
})

test('returns observed model metadata, bounded reply, summary and next action', async t => {
  const full = { reply: '回'.repeat(1600), summary: '摘'.repeat(1200), next: '续'.repeat(400) }
  intercept(t, child => finish(child, [...start, output(full), { type: 'turn.completed', model: 'reported-slug' }]))
  const result = await runCodexTurn({ messages: input.messages })
  assert.deepEqual(result, { ...full, model: 'reported-slug', sessionId: 't1' })
})

test('rejects partial, failed, ambiguous and oversized results without returning message content', async t => {
  const examples = [
    [...start, output(answer)],
    [...start, done],
    [...start, output(answer), { type: 'turn.failed', error: 'PRIVATE_ERROR' }],
    [...start, { type: 'error', message: 'PRIVATE_ERROR' }],
    [...start, { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'PRIVATE_ERROR' } }, done],
    [...start, 'PRIVATE_ERROR', done],
    [...start, output({ ...answer, unrelated: 'PRIVATE_ERROR' }), done],
    [...start, output({ ...answer, summary: ' ' }), done],
    [...start, output({ ...answer, reply: 'x'.repeat(1601) }), done],
    [...start, output({ ...answer, summary: 'x'.repeat(1201) }), done],
    [...start, output({ ...answer, next: 'x'.repeat(401) }), done],
    [...start, output(answer), done, ...start],
    [...start, output(answer), { type: 'turn.started' }, done],
  ]
  const calls = intercept(t, child => finish(child, examples.shift()))
  while (examples.length) await assert.rejects(runCodexTurn(input), error => !/PRIVATE_ERROR|测试消息/.test(error.message))
  assert.ok(calls.every(c => !existsSync(c.options.cwd)))
})

test('tool events terminate the process immediately, never executing a second turn', async t => {
  const calls = intercept(t, child => {
    const tool = { type: 'item.started', item: { type: 'command_execution', command: 'PRIVATE_COMMAND' } }
    for (const item of [...start, tool]) child.stdout.write(JSON.stringify(item) + '\n')
  })
  await assert.rejects(runCodexTurn(input), /仅接受|只接受/)
  assert.deepEqual(calls[0].killed, ['SIGTERM'])
  assert.equal(calls.length, 1)
})

test('valid JSON plus nonzero process exit is still a failure', async t => {
  intercept(t, child => finish(child, [...start, output(answer), done], 1))
  await assert.rejects(runCodexTurn(input), /退出/)
})

test('timeout and cancellation stop the child and clear temporary files', async t => {
  const controller = new AbortController()
  let index = 0
  const calls = intercept(t, () => { if (++index === 2) controller.abort('PRIVATE_REASON') })
  await assert.rejects(runCodexTurn({ ...input, timeoutMs: 10 }), /超时/)
  await assert.rejects(runCodexTurn({ ...input, signal: controller.signal }), /取消/)
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.deepEqual(call.killed, ['SIGTERM'])
    assert.ok(!existsSync(call.options.cwd))
  }
})

test('invalid inputs fail before spawning', async t => {
  const calls = intercept(t, () => assert.fail())
  for (const overrides of [
    { model: '--invalid' }, { messages: [] }, { messages: [{ id: 'm', from: 'n', text: 'x'.repeat(8001) }] },
    { checkpoint: { summary: 'x'.repeat(1201) } }, { timeoutMs: 0 }, { signal: {} }, { signal: AbortSignal.abort() },
  ]) await assert.rejects(runCodexTurn({ ...input, ...overrides }))
  assert.equal(calls.length, 0)
})
