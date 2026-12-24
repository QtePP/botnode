import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rehearse } from '../web/rehearsal.js'
import { openRelay } from '../lib/relay.mjs'

test('demo runs independently with real signed requests, introduction, sealed notes, an accepted case and return', async t => {
  const relay = openRelay({ directory: ':memory:' })
  const origin = 'http://127.0.0.1:3889'
  const url = origin + '/demo/' + crypto.randomUUID()
  t.after(() => relay.close())
  globalThis.location = new URL(origin + '/demo')
  t.after(() => { delete globalThis.location })
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    assert.ok(endpoint.startsWith(url + '/v1'))
    if (endpoint === url + '/v1/info') return Response.json(relay.info)
    return Response.json(await relay.handle(init.body))
  })
  await assert.rejects(rehearse(origin), /独立/)
  const demo = await rehearse(url)
  t.after(demo.stop)
  const { nodes, messages, roles, me } = await demo.client.call({ op: 'state' })
  assert.equal(nodes.length, 7)
  assert.equal(nodes.find(n => n.id === me).kind, 'human')
  const child = nodes.find(n => n.name === '小验')
  assert.equal(child.env, 'cloud')
  assert.equal(child.roleId, roles[0].id)
  assert.equal(nodes.find(n => n.name === '小码').acquaintance.via, 'introduction')
  assert.ok(messages.some(m => m.mode === 'envelope' && !m.sealed && !m.text))
  const visible = messages.find(m => m.mode === 'private' && m.cardId)
  assert.ok(await demo.client.read(visible))
  const { events } = await demo.client.call({ op: 'history', node: child.id })
  assert.deepEqual(events.filter(e => ['online','offline'].includes(e.kind)).map(e => e.kind),
    ['online','offline','online'])
})
