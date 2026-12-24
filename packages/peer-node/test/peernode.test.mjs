import test from 'node:test'
import assert from 'node:assert/strict'
import { createRelay } from '../lib/http.mjs'
import { peerEnv } from '../lib/env.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import { vaultName } from '../web/vault.js'
import { orderPrefix } from '../web/protocol.js'

test('a non-empty setting overrides the old one without clearing existing restrictions', () => {
  for (const suffix of ['KEY','SERVER','TICKET','DATA','INVITE','ORIGIN','POOL_DIR','CODEX_BINARY','QUOTA']) {
    const name = 'PEER_NODE_' + suffix
    const env = Object.freeze({ ['BOT_NODE_' + suffix]: 'previous' })
    assert.equal(peerEnv(name, env), 'previous')
    assert.equal(peerEnv(name, { ...env, [name]: '' }), 'previous')
    assert.equal(peerEnv(name, { ...env, [name]: 'selected' }), 'selected')
    assert.equal(peerEnv(name, {}), undefined)
  }
  assert.equal(peerEnv('PEERNODE_3889_DIR', { BOTNODE_3889_DIR: 'previous' }), 'previous')
  assert.throws(() => peerEnv('OTHER', {}), /PeerNode/)
})

test('existing browser vaults stay in place, new origins use the PeerNode name', async () => {
  const factory = (...names) => ({ databases: async () => names.map(name => ({ name })) })
  assert.equal(await vaultName(factory()), 'peer-node-identity')
  assert.equal(await vaultName(factory('unrelated', 'bot-node-identity')), 'bot-node-identity')
  assert.equal(await vaultName(factory('peer-node-identity')), 'peer-node-identity')
  assert.equal(await vaultName({}), 'bot-node-identity')
  await assert.rejects(vaultName({ databases: async () => { throw Error('unavailable') } }), /unavailable/)
})

test('both versions of /v1/info bind the same live relay and negotiate order support', async t => {
  const server = await createRelay({ directory: ':memory:', port: 0 })
  t.after(() => server.close())
  const legacy = await (await fetch(server.url + '/v1/info')).json()
  assert.equal(legacy.protocol, 'bot-node/1')
  assert.equal(legacy.canonicalProtocol, 'peer-node/1')
  const current = await connect(server.url, await createIdentity())
  assert.equal(current.info.serverId, legacy.serverId)
  assert.equal(current.info.protocol, 'peer-node/1')
  assert.equal(orderPrefix(current.info), 'pn32-')
  assert.equal(orderPrefix({ orderProtocol: 1 }), 'bn32-')
  assert.equal((await (await fetch(server.url + '/health')).json()).protocol, 'peer-node/1')
  assert.match(await (await fetch(server.url)).text(), /PeerNode/)
})

test('pre-rename relays remain usable, unexpected versions fail closed', async t => {
  let protocol = 'bot-node/1'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ protocol, serverId: 'relay' }))
  const client = await connect('https://example.invalid', { id: 'peer' })
  assert.equal(client.info.protocol, protocol)
  protocol = 'peer-node/2'
  await assert.rejects(connect('https://example.invalid', { id: 'peer' }), /协议版本不兼容/)
})
