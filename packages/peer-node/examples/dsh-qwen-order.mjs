// BN35: a local DSH AgentLoop with actual Qwen tool calls on a private Unix socket.
// Uses temporary data only. No DSH desktop profile, cloud adapter, or prior identity.
import { peerEnv } from '../lib/env.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { basename, join, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { withGGUF } from './local-gguf.mjs'
import { createRelay } from '../lib/http.mjs'
import { createIdentity } from '../web/identity.js'
import { connect } from '../web/client.js'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { createOrderRuntime } from '../lib/order-runtime.mjs'
import * as PeerNode from '../adapters/dsh/index.js'

const checkout = peerEnv('PEER_NODE_DSH_CHECKOUT')
assert.ok(checkout && isAbsolute(checkout), 'set PEER_NODE_DSH_CHECKOUT to a built DSH checkout')
const resolve = createRequire(join(checkout, 'packages/core/agent-loop/package.json')).resolve
const load = (name) => import(pathToFileURL(resolve('@deepseek-ai/' + name)))
const self = 'peer_node_self',
  provider = 'llama.cpp-local'
const widthSchema = {
  type: 'object',
  properties: { widthCm: { type: 'integer' } },
  required: ['widthCm'],
  additionalProperties: false,
}

function translate(history) {
  const messages = [
    {
      role: 'system',
      content:
        'You are a workshop operator. At each step call exactly ONE available function exactly ONCE. Wait for the result. Preserve the exact width in centimeters from the ticket. When no more functions are available, return JSON containing the recorded widthCm as an integer.',
    },
  ]
  for (const m of history) {
    const text = m.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('')
    if (m.role === 'user') messages.push({ role: 'user', content: text })
    if (m.role === 'assistant') {
      const calls = m.content.filter((c) => c.type === 'tool-call')
      messages.push({
        role: 'assistant',
        content: text || null,
        ...(calls.length
          ? {
              tool_calls: calls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: c.arguments },
              })),
            }
          : {}),
      })
    }
    if (m.role === 'tool') messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: text })
  }
  return messages
}

async function run({ temp, http, model: apiModel, observation }) {
  const model = observation.model
  assert.equal(observation.apiModelMatchesBlob, true)
  assert.equal(observation.modelPathMatched, true)
  const winEnv = process.platform === 'win32'
    ? Object.fromEntries(
        ['SystemRoot', 'PATH', 'ComSpec', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA']
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]])
      )
    : {}
  process.env = {
    PATH: '/usr/bin:/bin',
    ...winEnv,
    HOME: temp,
    TMPDIR: temp,
    ...(process.platform === 'win32' ? { USERPROFILE: temp, TEMP: temp, TMP: temp } : {}),
    DSH_HOME: join(temp, 'dsh'),
    DO_NOT_TRACK: '1',
  }
  const { Context } = await load('cordis')
  const { default: registry } = await load('dsh-agent')
  const { default: loop } = await load('dsh-agent-loop')
  const { default: llm, LlmAdapter, createUserMessage, ToolCallId } = await load('dsh-llm')
  const { default: store, SessionId } = await load('dsh-session')
  const { default: projection } = await load('dsh-session-projection')
  const { default: system } = await load('dsh-system-prompt')
  const { default: tools } = await load('dsh-tools')
  const native = await load('dsh-tool-executor-native')
  const ctx = new Context()
  const calls = [],
    steps = [],
    toolExecutions = [],
    slots = [],
    during = []
  const width = 147
  const specification = join(temp, 'ticket.json'),
    output = join(temp, 'label.json')
  writeFileSync(specification, JSON.stringify({ ticket: 'WALNUT', widthCm: width }), {
    mode: 0o600,
    flag: 'wx',
  })
  let desk, relay, authError, driverError
  let read = false,
    recorded = false
  class Qwen extends LlmAdapter {
    async *stream(options) {
      try {
        assert.equal(options.provider, provider)
        assert.equal(options.model, model)
        assert.ok(calls.length < 4, 'step limit')
        const tools = (options.tools ?? [])
          .filter((t) => t.name !== self)
          .map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          }))
        assert.deepEqual(
          tools.map((t) => t.function.name),
          recorded ? [] : [read ? 'record_label' : 'read_ticket']
        )
        const body = {
          model: apiModel,
          messages: translate(options.messages),
          stream: false,
          temperature: 0,
          seed: 17,
          max_tokens: 100,
          ...(tools.length
            ? { tools, tool_choice: 'auto', parallel_tool_calls: false }
            : {
                response_format: {
                  type: 'json_schema',
                  json_schema: { name: 'receipt', strict: true, schema: widthSchema },
                },
              }),
        }
        // Use the provider's slot report during the request as well as
        // admission time. Do not use lease counts to infer model capacity.
        const [completion] = await Promise.all([
          http('/v1/chat/completions', body, options.signal),
          delay(60, undefined, { signal: options.signal }).then(async () => {
            const list = await http('/slots', undefined, options.signal)
            assert.equal(list.length, 1)
            assert.equal(typeof list[0].is_processing, 'boolean')
            during.push({ busy: list[0].is_processing, leases: desk.resources()['inference:dsh'].used })
          }),
        ])
        assert.ok(completion.model === apiModel, 'unexpected model in actual response')
        assert.equal(completion.choices.length, 1)
        const { message } = completion.choices[0]
        const usage = {
          inputTokens: completion.usage.prompt_tokens,
          outputTokens: completion.usage.completion_tokens,
        }
        assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0)
        const action = message.tool_calls?.[0]
        calls.push({
          model: basename(completion.model),
          exposed: tools.map((t) => t.function.name),
          action: action?.function?.name ?? 'answer',
          count: message.tool_calls?.length ?? 0,
          finish: completion.choices[0].finish_reason,
          ...usage,
        })
        if (tools.length) {
          assert.equal(message.tool_calls?.length, 1, 'reject duplicate or missing tool calls')
          const name = action.function.name
          assert.equal(name, tools[0].function.name)
          const id = ToolCallId(action.id || crypto.randomUUID())
          assert.equal(completion.choices[0].finish_reason, 'tool_calls')
          assert.equal(typeof action.function.arguments, 'string')
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'tool-call', id, name, arguments: action.function.arguments },
          }
        } else {
          assert.equal(completion.choices[0].finish_reason, 'stop')
          assert.ok(!message.tool_calls?.length)
          const text = message.content
          assert.deepEqual(JSON.parse(text), { widthCm: width })
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        }
        yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: tools.length ? 'tool-calls' : 'stop' } }
      } catch (error) {
        driverError = error
        throw error
      }
    }
  }
  try {
    for (const p of [llm, store, projection]) await ctx.plugin(p)
    await ctx.plugin(system, { personaPrefix: '', personaSuffix: '' })
    for (const p of [tools, native, registry, PeerNode]) await ctx.plugin(p)
    await ctx.plugin(loop, { agents: [], maxParallelToolCalls: 1 })
    ctx.llm.registerAdapter([provider], new Qwen())
    const agent = await ctx.agentLoop.create(SessionId('bn35-' + crypto.randomUUID()), { provider, model })
    const definition = (name, description, parameters, when, execute) =>
      ctx.tools.register(
        {
          name,
          host: 'independent',
          description,
          parameters,
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          async execute(args) {
            const value = await execute(args)
            toolExecutions.push(name)
            return JSON.stringify(value)
          },
        },
        { when }
      )
    definition(
      'read_ticket',
      'Look up the ticket by its exact ticket code.',
      {
        type: 'object',
        properties: { ticket: { type: 'string' } },
        required: ['ticket'],
        additionalProperties: false,
      },
      () => !read,
      async (args) => {
        assert.deepEqual(args, { ticket: 'WALNUT' })
        const ticket = JSON.parse(readFileSync(specification, 'utf8'))
        read = true
        return ticket
      }
    )
    definition(
      'record_label',
      'Write the measured width (integer centimeters) to the test label.',
      widthSchema,
      () => read && !recorded,
      async (args) => {
        assert.deepEqual(args, { widthCm: width })
        writeFileSync(output, JSON.stringify(args), { mode: 0o600, flag: 'wx' })
        recorded = true
        agent.ctx.tools.restrict({ deny: ['record_label'] })
        return { ok: true, ...args }
      }
    )
    let view, probe, checkStep, assertCurrent
    const inspected = new WeakSet()
    ctx.on('system-prompt/assemble', (_assembly, context, next) => {
      if (context.scope === agent) view = context.toolSet
      return next()
    })
    ctx.on('agent/pre-step', async ({ step }, next) => {
      try {
        if (step > 4 || driverError) throw Error('step cap')
        await checkStep()
        steps.push(step)
        return next()
      } catch (error) {
        authError = error
        return { kind: 'reject' }
      }
    })
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === self) return next()
      try {
        await checkStep(exec.name)
        inspected.add(exec)
      } catch (error) {
        authError = error
      }
      return next()
    })
    agent.ctx.tools.guard((exec) => {
      if (exec.agent !== agent || exec.toolSet !== view) return 'wrong toolset'
      if (exec.name === self)
        return exec.callId === probe && !Object.keys(exec.arguments).length ? undefined : 'not host'
      if (!inspected.delete(exec)) return 'denied'
      try {
        assertCurrent()
      } catch {
        return 'lease revoked'
      }
      if (exec.name === 'read_ticket' && exec.arguments.ticket !== 'WALNUT') return 'incorrect ticket'
      if (exec.name === 'record_label' && (!read || recorded || exec.arguments.widthCm !== width))
        return 'wrong width'
    })
    const runtime = createOrderRuntime({
      name: 'dsh',
      risk: 'guarded',
      model,
      provider,
      authorized: true,
      tools: [self, 'read_ticket', 'record_label'],
      async readQuota() {
        const list = await http('/slots')
        assert.equal(list.length, 1)
        assert.equal(typeof list[0].is_processing, 'boolean')
        const remaining = list.filter((s) => s.is_processing === false).length
        slots.push(remaining)
        return {
          scope: 'inference:dsh',
          status: 'known',
          source: 'local llama.cpp /slots',
          model,
          provider,
          measuredAt: Date.now(),
          expiresAt: Date.now() + 5000,
          remaining,
        }
      },
      async readStep({ signal }) {
        const pre = !checkStep
        if (pre) view = await ctx.tools.resolve({ agent, modelSelection: agent.model.current(), signal })
        probe = ToolCallId(crypto.randomUUID())
        try {
          const { results } = await ctx.tools.execute({
            agent,
            signal,
            toolSet: view,
            calls: [{ type: 'tool-call', id: probe, name: self, arguments: '{}' }],
          })
          const info = JSON.parse(results[0].result.value)
          assert.equal(info.scope, 'current-step')
          return info
        } finally {
          probe = undefined
          if (pre) {
            view.dispose()
            view = null
          }
        }
      },
      async runTurn(args) {
        checkStep = args.checkStep
        agent.followup(
          createUserMessage({
            content: [{ type: 'text', text: args.messages.at(-1).text }],
            source: { kind: 'user' },
          })
        )
        await agent.whenIdle()
        if (driverError || authError) throw driverError ?? authError
        const events = agent.session.snapshotEvents()
        const end = events.findLast((e) => e.type === 'turn/end')
        assert.equal(end?.data.reason.kind, 'completed')
        const message = events.findLast((e) => e.type === 'assistant/message').data.message
        const final = JSON.parse(message.content.find((c) => c.type === 'text').text)
        assert.deepEqual(final, JSON.parse(readFileSync(output, 'utf8')))
        assert.equal(calls.length, 3)
        return {
          reply: final.widthCm + '厘米',
          summary: '已保存本单标签',
          next: '',
          model,
          providerModel: calls.at(-1).model,
          usage: {
            input_tokens: calls.reduce((a, x) => a + x.inputTokens, 0),
            output_tokens: calls.reduce((a, x) => a + x.outputTokens, 0),
          },
        }
      },
    })
    relay = await createRelay({ directory: join(temp, 'relay'), port: 0 })
    const identity = await createIdentity()
    const host = await connect(relay.url, identity)
    const sender = await connect(relay.url, await createIdentity())
    await host.join({ name: 'Local artisan', kind: 'bot', origin: 'BN35' })
    await sender.join({ name: 'Synthetic customer', kind: 'human', origin: 'BN35' })
    await sender.call({ op: 'meet', target: host.id })
    desk = openOrderDesk({
      client: host,
      identity,
      directory: join(temp, 'orders'),
      allow: [sender.id],
      limits: { 'inference:dsh': 1 },
    })
    const { message } = await sender.sendOrder({
      to: host.id,
      requestId: 'bn35',
      order: {
        type: 'ORDER',
        action: 'create',
        orderId: 'BN35',
        text: 'Read ticket WALNUT with read_ticket. Pass its widthCm unchanged to record_label. When done, report the recorded widthCm as JSON.',
      },
    })
    const { order } = await desk.intake(message.id)
    const result = await desk.execute({
      key: order.key,
      worker: 'dsh-qwen',
      runtime: {
        ...runtime,
        run(input) {
          assertCurrent = input.assertCurrent
          return runtime.run(input)
        },
      },
    })
    assert.equal(result.status, 'review')
    assert.equal(result.model, observation.model)
    const draft = await desk.inspect(order.key)
    assert.equal(draft.reply, width + '厘米')
    desk.accept({ ...draft, reviewer: 'independent-local-check' })
    const { replyId } = await desk.deliver(draft.key)
    const { message: answer } = await sender.call({ op: 'message', id: replyId })
    assert.equal(answer.parentId, message.id)
    const payload = JSON.parse(await sender.read(answer))
    assert.equal(payload.text, draft.reply)
    assert.equal(payload.orderId, 'BN35')
    assert.deepEqual(steps, [1, 2, 3])
    assert.deepEqual(toolExecutions, ['read_ticket', 'record_label'])
    assert.equal(during.length, calls.length)
    assert.ok(during.every((item) => item.leases === 1))
    // A failed provider refresh must not silently reuse a preflight reading.
    const finalSlots = await http('/slots')
    assert.equal(finalSlots.length, 1)
    assert.equal(finalSlots[0].is_processing, false)
    const observedBusy = during.every((item) => item.busy)
    assert.equal(desk.resources()['inference:dsh'].used, 0)
    assert.equal((await sender.wake()).status, 'sleeping')
    return {
      status: observedBusy ? 'PASS' : 'BUSY_SAMPLE_MISSED',
      runtime: 'DSH AgentLoop',
      provider,
      ...observation,
      modelReplyMatched: true,
      incoming: 'synthetic',
      wire: 'signed loopback',
      steps,
      toolExecutions,
      calls,
      usage: result.usage,
      localSlotsObserved: slots,
      duringInference: during,
      idleSlotsAfterDelivery: finalSlots.filter((slot) => slot.is_processing === false).length,
      remainingHolds: 0,
      matchedParent: true,
      output: payload.text,
    }
  } catch (err) {
    console.error(
      'Rejected order',
      JSON.stringify({ steps, toolExecutions, gate: authError?.code, driverFailed: !!driverError })
    )
    throw err
  } finally {
    desk?.close()
    await relay?.close()
    await ctx.fiber.dispose()
  }
}
const result = await withGGUF(run)
console.log(JSON.stringify(result))
if (result.status !== 'PASS') process.exitCode = 2
