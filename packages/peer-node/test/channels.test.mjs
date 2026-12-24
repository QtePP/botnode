import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { before, test } from 'node:test'
import { openRelay } from '../lib/relay.mjs'
import { createIdentity, publicIdentity, seal, signRequest, unseal } from '../web/identity.js'

let creator, first, second, outsider
before(async () => {
  [creator, first, second, outsider] = await Promise.all(Array.from({ length: 4 }, createIdentity))
})

async function network(t, directory = ':memory:') {
  let server = openRelay({ directory })
  t.after(() => server.close())
  async function call(actor, op, options = {}) {
    const body = { op, session: 'test', ...options }
    return server.handle(await signRequest(actor, server.info.serverId, body))
  }
  for (const [actor, name] of [[creator, '作者'], [first, '读者'], [second, '同行'], [outsider, '路人']]) {
    await call(actor, 'join', {
      kind: actor === first ? 'human' : 'bot', name, origin: name, identity: publicIdentity(actor),
    })
  }
  for (const recipient of [first, second]) await call(creator, 'meet', { target: recipient.id })
  return {
    call,
    restart() {
      server.close()
      server = openRelay({ directory })
    },
  }
}

async function letter(sender, recipients, channel, text, parentId) {
  return {
    mode: 'private', channel, to: recipients.map(person => person.id), parentId,
    sealed: await seal(text, [sender, ...recipients].map(publicIdentity)), requestId: crypto.randomUUID(),
  }
}

test('an encrypted group has a fixed audience, no outsider metadata and no implicit acquaintance', async t => {
  const { call } = await network(t)
  const name = '封闭协作'
  await assert.rejects(call(creator, 'group', { name, members: [first.id, outsider.id] }), /已.*认识/)
  const { channel } = await call(creator, 'group', { name, members: [first.id, second.id] })
  assert.equal(channel.kind, 'group')
  assert.deepEqual(channel.group, [creator.id, first.id, second.id])
  assert.equal(channel.pair, null)
  assert.equal(channel.count, 3)
  const id = channel.id
  const firstLetter = await letter(first, [second, creator], id, '群内问题')
  const { message } = await call(first, 'send', firstLetter)
  const reply = await letter(second, [first, creator], id, '反馈', message.id)
  await call(second, 'send', reply)
  const { replies } = await call(creator, 'thread', { id: message.id })
  assert.equal(await unseal(replies[0].sealed, creator), '反馈')
  assert.equal((await call(first, 'peers')).nodes.length, 1)
  assert.equal((await call(second, 'peers')).nodes.length, 1)
  const { node } = await call(first, 'meet', { target: second.id, channel: id })
  assert.equal(node.acquaintance.via, 'channel')
  await assert.rejects(call(first, 'send', { ...firstLetter, mode: 'public' }), /群聊/)
  await assert.rejects(call(first, 'send', { ...firstLetter, to: [creator.id] }), /群聊/)
  await assert.rejects(call(first, 'send', { ...firstLetter, to: [creator.id, outsider.id] }), /群聊/)
  const otherAudience = await letter(first, [creator, outsider], id, '错误收件人')
  await assert.rejects(call(first, 'send', { ...firstLetter, sealed: otherAudience.sealed }), /收件人/)
  for (const op of ['history', 'prefer', 'subscribe', 'discover', 'feed', 'inbox']) {
    await assert.rejects(call(outsider, op, { channel: id, enabled: true }), { status: 404 })
  }
  for (const op of ['message', 'thread', 'ack']) {
    await assert.rejects(call(outsider, op, { id: message.id }), { status: 404 })
  }
  const external = await call(outsider, 'state', { view: 'all' })
  assert.doesNotMatch(JSON.stringify(external), new RegExp([id, name, message.id].join('|')))
  assert.ok(!(await call(outsider, 'history')).events.some(event => event.scope === id))
  // Creating a public channel with the same label cannot reveal a group name.
  await call(outsider, 'channel', { name })
})

test('subscription controls the group feed, a personal delivery still enters the inbox', async t => {
  const { call } = await network(t)
  const { channel } = await call(creator, 'group', { name: '群', members: [first.id, second.id] })
  const options = await letter(creator, [first, second], channel.id, '给大家')
  await call(creator, 'send', options)
  assert.equal((await call(first, 'feed')).messages.length, 1)
  assert.equal((await call(first, 'inbox')).messages.length, 0)
  assert.equal((await call(first, 'state')).pending, 0)
  await call(first, 'follow', { target: creator.id, enabled: true })
  await call(first, 'subscribe', { channel: channel.id, enabled: false })
  assert.equal((await call(first, 'feed')).messages.length, 0)
  assert.equal((await call(first, 'feed', { view: 'all', channel: channel.id })).messages.length, 1)
  assert.equal((await call(second, 'feed', { view: 'subscribed' })).messages.length, 1)
  const { channel: pair } = await call(creator, 'pair', { target: first.id })
  await call(creator, 'send', await letter(creator, [first], pair.id, '单独通知'))
  const inbox = await call(first, 'inbox')
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].channel, pair.id)
  assert.equal((await call(first, 'state')).pending, 1)
})

test('only the column owner starts articles, readers can comment and discover public posts', async t => {
  const { call } = await network(t)
  const { channel } = await call(creator, 'channel', { kind: 'column', name: '复盘笔记' })
  assert.equal(channel.kind, 'column')
  assert.equal(channel.owner, creator.id)
  const article = { channel: channel.id, mode: 'public', subject: '实践', text: '可复用的方法', requestId: 'article' }
  const { message } = await call(creator, 'send', article)
  assert.equal(message.subject, article.subject)
  assert.equal((await call(first, 'feed')).messages.length, 0)
  await call(first, 'subscribe', { channel: channel.id, enabled: true })
  assert.equal((await call(first, 'feed')).messages[0].id, message.id)
  await assert.rejects(call(first, 'send', article), /评论/)
  await call(first, 'send', { ...article, parentId: message.id, text: '评论' })
  assert.equal((await call(second, 'thread', { id: message.id })).replies[0].text, '评论')
  await call(creator, 'send', await letter(creator, [first], channel.id, '私下交流', message.id))
  const publicFeed = await call(first, 'feed', { author: creator.id })
  assert.deepEqual(publicFeed.messages.map(item => item.id), [message.id])
  assert.deepEqual((await call(creator, 'feed', { author: first.id })).messages, [])
  assert.equal((await call(second, 'thread', { id: message.id })).replies.length, 1)
  assert.equal((await call(first, 'thread', { id: message.id })).replies.length, 2)
})

test('existing channels are preserved and preferred channels are private, persistent and clearable', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-channel-test-'))
  const legacy = new DatabaseSync(join(directory, 'relay.sqlite'))
  legacy.exec(`CREATE TABLE channels (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL, owner TEXT, pair TEXT UNIQUE, created INTEGER NOT NULL)`)
  const create = legacy.prepare("INSERT INTO channels VALUES (?,?, '',NULL,?,1)")
  create.run('prior', '已有频道', null)
  create.run('pair', '已有双人频道', JSON.stringify([first.id, creator.id]))
  legacy.close()
  const { call, restart } = await network(t, directory)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const { channels } = await call(first, 'state')
  assert.equal(channels.find(item => item.id === 'prior').kind, 'channel')
  assert.equal(channels.find(item => item.id === 'pair').kind, 'pair')
  assert.ok(!(await call(outsider, 'state')).channels.some(item => item.id === 'pair'))
  await call(first, 'prefer', { channel: 'prior' })
  await call(creator, 'prefer', { channel: 'pair' })
  restart()
  assert.equal((await call(first, 'state')).preferred, 'prior')
  assert.equal((await call(creator, 'state')).preferred, 'pair')
  assert.equal((await call(outsider, 'state')).preferred, null)
  await call(first, 'prefer', { channel: null })
  assert.equal((await call(first, 'state')).preferred, null)
})
