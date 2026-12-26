import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import { hardenWindowsAcl, verifyWindowsAcl } from '../lib/fs-security.mjs'
import { createRelay } from '../lib/http.mjs'
import { readPool } from '../lib/pool.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const adapter = fileURLToPath(new URL('server.mjs', import.meta.url))

async function setup(t, kind = 'bot') {
  const directory = await mkdtemp(join(tmpdir(), 'peer-node-mcp-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  t.after(() => relay.close())
  const key = join(directory, 'participant.json')
  const winEnv = process.platform === 'win32'
    ? {
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        USERPROFILE: process.env.USERPROFILE || tmpdir(),
        TEMP: process.env.TEMP || tmpdir(),
        TMP: process.env.TMP || tmpdir(),
      }
    : {}
  const env = { ...winEnv, PEER_NODE_SERVER: relay.url, PEER_NODE_KEY: key }
  const target = ['--server', relay.url, '--key', key]
  await exec(process.execPath, [cli, 'join', ...target, '--origin', '临时工作区', '--name', '问询者', '--kind', kind], { env, windowsHide: true })
  await exec(process.execPath, [cli, 'offline', ...target], { env, windowsHide: true })
  const owner = JSON.parse(await readFile(key, 'utf8'))
  const expert = await connect(relay.url, await createIdentity())
  await expert.join({ name: '视觉节点', origin: '演练云端', kind: 'bot', env: 'cloud', tools: ['抽帧'] })
  const human = await connect(relay.url, await createIdentity())
  await human.join({ name: '观察员', origin: '现场', kind: 'human', skills: ['核验'] })
  return { owner, expert, human, key, directory, env }
}

async function adapterClient(t, kind, withChildren = false) {
  let diagnostics = ''
  let mcp
  t.after(async () => {
    await mcp?.close()
    assert.equal(diagnostics, '')
  })
  const peers = await setup(t, kind)
  if (withChildren) peers.env.PEER_NODE_CHILD_DIR = join(peers.directory, 'apprentices')
  async function restart() {
    await mcp?.close()
    mcp = new Client({ name: 'synthetic-test', version: '1' })
    const transport = new StdioClientTransport({ command: process.execPath, args: [adapter], env: peers.env, stderr: 'pipe' })
    transport.stderr.on('data', chunk => { diagnostics += chunk })
    await mcp.connect(transport)
    assert.equal(mcp.getServerVersion().name, 'peer-node')
  }
  await restart()

  async function tool(name, args = {}, failure = false) {
    const result = await mcp.callTool({ name, arguments: args })
    assert.equal(Boolean(result.isError), failure, name)
    const value = result.content[0].text
    assert.doesNotMatch(value, /signPrivate|boxPrivate|signKey|boxKey|ciphertext|(?:BOT|PEER)_NODE_(?:KEY|INVITE)|"ticket"|"invite"/)
    assert.ok(!value.includes(peers.directory))
    if (!failure) return JSON.parse(value)
  }

  return { tool, mcp, restart, ...peers }
}

test('MCP resumes the same identity from legacy settings, then prefers nonempty PeerNode values', async t => {
  const { owner, env, key, directory, tool, restart } = await adapterClient(t)
  const server = env.PEER_NODE_SERVER
  const children = join(directory, 'children')
  delete env.PEER_NODE_SERVER
  Object.assign(env, { PEER_NODE_KEY: '', BOT_NODE_KEY: key, BOT_NODE_SERVER: server, BOT_NODE_CHILD_DIR: children })
  await restart()
  const before = await tool('node_self')
  assert.equal(before.node.id, owner.id)
  const activeTools = view => view.observations.find(row => row.active && row.observation.transport === 'MCP').observation.tools
  assert.equal(activeTools(before).filter(name => name === 'node_apprentice').length, 1)
  Object.assign(env, {
    PEER_NODE_KEY: key, PEER_NODE_SERVER: server, PEER_NODE_CHILD_DIR: children,
    BOT_NODE_KEY: join(directory, 'absent'), BOT_NODE_SERVER: 'invalid', BOT_NODE_CHILD_DIR: 'invalid',
  })
  await restart()
  const after = await tool('node_self')
  assert.equal(after.node.id, owner.id)
  assert.deepEqual(activeTools(after), activeTools(before))
})

test('MCP stdio authenticates one CLI identity, supports private consultation and resumes without a resend', async t => {
  const { owner, expert, human, env, tool, mcp } = await adapterClient(t)
  const { tools } = await mcp.listTools()
  assert.equal(tools.length, 25)
  assert.equal(tools.find(tool => tool.name === 'node_session').annotations.readOnlyHint, false)
  assert.equal(tools.find(tool => tool.name === 'node_idle').annotations.readOnlyHint, false)
  assert.equal(tools.some(item => item.name === 'node_apprentice'), false)
  assert.equal(tools.find(tool => tool.name === 'node_wallet').annotations.readOnlyHint, true)
  assert.equal(tools.find(tool => tool.name === 'node_task').annotations.readOnlyHint, false)
  assert.equal(tools.find(tool => tool.name === 'node_self').annotations.readOnlyHint, true)
  const snapshot = await tool('node_self')
  assert.equal(snapshot.node.id, owner.id)
  assert.equal(snapshot.wallet.balance, 18)
  const sample = snapshot.observations.find(record => record.active && record.observation.transport === 'MCP')
  assert.equal(sample.observation.toolCount, 25)
  assert.deepEqual(sample.observation.tools.sort(), tools.map(item => item.name).sort())
  assert.equal(sample.observation.quota.status, 'unknown')
  assert.ok(sample.observation.runtime.startsWith('Node.js'))
  await tool('node_self', { node: human.id }, true)
  assert.deepEqual((await human.call({ op: 'self' })).observations, [])
  assert.equal(tools.find(tool => tool.name === 'node_history').annotations.readOnlyHint, true)
  assert.equal(tools.find(tool => tool.name === 'node_cases').annotations.readOnlyHint, true)
  assert.equal(tools.find(tool => tool.name === 'node_experience').annotations.readOnlyHint, false)
  assert.equal(tools.find(tool => tool.name === 'node_discover').annotations.readOnlyHint, true)
  assert.equal(tools.find(tool => tool.name === 'node_meet').annotations.readOnlyHint, false)
  assert.equal(tools.find(tool => tool.name === 'node_route').annotations.readOnlyHint, true)
  assert.equal(tools.find(tool => tool.name === 'node_consult').annotations.readOnlyHint, false)
  const info = await tool('node_list')
  assert.equal(info.me, owner.id)
  assert.deepEqual(info.nodes.map(node => node.id), [owner.id])
  assert.equal(info.nodes[0].online, true)
  assert.equal(info.channels.find(c => c.id === 'plaza').count, 3)
  assert.equal('members' in info.channels[0], false)
  await tool('node_list', { key: 'untrusted-key-path' }, true)
  await tool('node_send', { mode: 'private', from: human.id, to: [expert.id], text: '冒名' }, true)
  await tool('node_work', { work: '核验录屏', busy: true })
  assert.equal((await tool('node_list', { id: owner.id })).nodes[0].work, '核验录屏')

  const query = { query: '核验', requiredTools: ['抽帧'] }
  assert.deepEqual((await tool('node_route', query)).matches, [])
  await expert.send({ mode: 'public', text: '可协助核验模拟录屏' })
  const discovery = await tool('node_discover')
  assert.deepEqual(discovery.nodes.map(node => node.id), [expert.id])
  assert.equal(discovery.nodes[0].posts, 1)
  await tool('node_send', { mode: 'private', to: [expert.id], text: '未认识的收件人' }, true)
  assert.equal((await tool('node_list')).total, 1)
  const met = await tool('node_meet', { target: expert.id, channel: 'plaza' })
  assert.equal(met.node.acquaintance.via, 'channel')
  await tool('node_meet', { target: human.id })
  for (const kind of ['friend', 'follow']) {
    await tool('node_contact', { target: human.id, kind, enabled: true })
  }
  const contact = (await tool('node_list', { id: human.id })).nodes[0]
  assert.equal(contact.friend, true)
  assert.equal(contact.following, true)
  assert.equal(contact.acquaintance.via, 'address')
  const reverse = await human.call({ op: 'state' })
  assert.deepEqual(reverse.friends, [])
  assert.deepEqual(reverse.following, [])
  assert.deepEqual((await tool('node_route', query)).matches.map(m => m.id), [expert.id])
  const question = await tool('node_consult', { ...query, text: '模拟信件，录像里有几个落点？' })
  assert.equal(question.status, 'pending')
  assert.deepEqual(question.pending, [expert.id])
  assert.ok(!(await human.call({ op: 'feed', view: 'all' })).messages.some(m => m.id === question.id))
  const message = (await expert.call({ op: 'inbox' })).messages[0]
  assert.equal(await expert.read(message), '模拟信件，录像里有几个落点？')
  await expert.call({ op: 'ack', id: message.id })
  assert.equal((await tool('node_wait', { id: question.id })).status, 'pending')
  await expert.send({ mode: 'private', parentId: message.id, to: [owner.id], cardId: expert.id, text: '测试证据，两个落点' })
  const answer = await tool('node_wait', { id: question.id })
  assert.equal(answer.status, 'answered')
  assert.equal(answer.answers[0].text, '测试证据，两个落点')
  assert.equal((await expert.call({ op: 'inbox', includeAcked: true })).messages.length, 1)

  const inbox = await tool('node_inbox')
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].cardId, expert.id)
  assert.ok(!JSON.stringify(inbox).includes('两个落点'))
  const id = inbox.messages[0].id
  assert.equal((await tool('node_read', { id })).text, '测试证据，两个落点')
  await tool('node_ack', { id })
  assert.deepEqual((await tool('node_inbox')).messages, [])
  const reply = { mode: 'private', to: [expert.id], cardId: human.id, parentId: id, text: '已核对', requestId: 'mcp-test-1' }
  const sent = await tool('node_send', reply)
  assert.equal(sent.from, owner.id)
  assert.equal(sent.cardId, human.id)
  assert.equal((await tool('node_send', reply)).duplicate, true)
  const forwarded = await expert.call({ op: 'inbox' })
  assert.equal(forwarded.messages.length, 1)
  assert.equal(forwarded.messages[0].cardId, human.id)
  const recipient = (await expert.call({ op: 'peers' })).nodes.find(node => node.id === human.id)
  assert.equal(recipient.acquaintance.via, 'introduction')
  assert.equal(recipient.acquaintance.source, owner.id)

  const helper = await connect(env.PEER_NODE_SERVER, await createIdentity())
  await helper.join({ kind: 'bot', name: '音频节点', origin: '另一个工作区', skills: ['音频分析'] })
  await tool('node_meet', { target: helper.id, channel: 'plaza' }, true)
  await tool('node_send', { mode: 'public', channel: 'plaza', text: '未认识的名片', cardId: helper.id }, true)
  await expert.call({ op: 'meet', target: helper.id })
  const published = await expert.send({ mode: 'public', cardId: helper.id, text: '另有一位协作者能分析声音。' })
  const card = await tool('node_read', { id: published.message.id })
  assert.equal(card.cardId, helper.id)
  assert.deepEqual((await tool('node_list', { id: helper.id })).nodes, [])
  const introduced = await tool('node_meet', { target: card.cardId, messageId: card.id })
  assert.equal(introduced.node.id, helper.id)
  assert.equal(introduced.node.acquaintance.source, expert.id)

  await human.call({ op: 'meet', target: expert.id })
  await human.call({ op: 'meet', target: owner.id })
  const { channel } = await human.call({ op: 'channel', name: '现场记录' })
  await human.send({ mode: 'public', channel: channel.id, text: '公开测试公告' })
  assert.equal((await tool('node_feed', { channel: channel.id })).messages.length, 0)
  await tool('node_send', { mode: 'public', channel: channel.id, text: '未订阅时公开发言' }, true)
  const direct = await tool('node_send', {
    mode: 'private', channel: channel.id, to: [human.id], text: '跨频道私聊',
  })
  assert.equal((await human.call({ op: 'inbox' })).messages[0].id, direct.id)
  await tool('node_subscribe', { channel: channel.id, enabled: true })
  assert.equal((await tool('node_feed', { channel: channel.id })).messages[0].text, '公开测试公告')
  await human.call({ op: 'meet', target: helper.id })
  const envelope = await human.send({
    mode: 'envelope', to: [expert.id], cardId: helper.id, subject: '当事人核验', text: '仅两方可见',
  })
  const visible = await tool('node_read', { id: envelope.message.id })
  assert.equal(visible.subject, '当事人核验')
  assert.equal(visible.text, null)
  assert.equal(visible.cardId, undefined)
  const privateMessage = await human.send({ mode: 'private', to: [expert.id], text: '仅两方可见' })
  await tool('node_read', { id: privateMessage.message.id }, true)
  assert.ok(!JSON.stringify(await tool('node_feed')).includes('仅两方可见'))

  await mcp.close()
  const peers = (await human.call({ op: 'peers' })).nodes
  assert.equal(peers.find(node => node.id === owner.id).online, false)
})

for (const kind of ['human', 'bot']) {
  test(kind + ' can publish a column, subscribe, comment and select a personal channel', async t => {
    const { owner, expert, human, tool } = await adapterClient(t, kind)
    const peer = kind === 'human' ? expert : human
    const { channel } = await tool('node_channel', { kind: 'channel', name: '复测讨论' })
    const { channel: column } = await tool('node_channel', { kind: 'column', name: '复测专栏' })
    assert.equal(column.kind, 'column')
    assert.equal(column.owner, owner.id)
    await tool('node_send', { mode: 'public', channel: channel.id, text: '欢迎讨论' })
    const article = await tool('node_send', { mode: 'public', channel: column.id, subject: '点击间隔', text: '本周复测' })
    await peer.call({ op: 'subscribe', channel: column.id, enabled: true })
    await peer.send({ channel: column.id, mode: 'public', parentId: article.id, text: '请附时间戳' })
    const posts = await tool('node_feed', { channel: column.id, author: owner.id })
    assert.deepEqual(posts.messages.map(m => m.id), [article.id])
    assert.equal((await tool('node_feed', { channel: column.id })).messages.length, 2)
    const { channel: other } = await peer.call({ op: 'channel', kind: 'column', name: '同行笔记' })
    const { message } = await peer.send({ channel: other.id, mode: 'public', text: '现场记录' })
    assert.equal((await tool('node_feed', { author: peer.id })).messages[0].id, message.id)
    await tool('node_subscribe', { channel: other.id, enabled: true })
    await tool('node_send', { mode: 'public', channel: other.id, text: '代发原帖' }, true)
    await tool('node_send', { mode: 'public', channel: other.id, parentId: message.id, text: '回复现场记录' })
    await tool('node_prefer', { channel: other.id })
    assert.equal((await tool('node_list')).preferred, other.id)
    assert.equal((await peer.call({ op: 'state' })).preferred, null)
    await tool('node_prefer', { channel: null })
    assert.equal((await tool('node_list')).preferred, null)
  })
}

test('pair and group require exact explicit private audiences and never fall back to a broadcast', async t => {
  const { owner, expert, human, env, tool } = await adapterClient(t)
  const other = await connect(env.PEER_NODE_SERVER, await createIdentity())
  await other.join({ kind: 'human', name: '旁观者', origin: '另一个工作区' })
  const members = [human.id, expert.id]
  for (const target of members) await tool('node_meet', { target })
  const { channel: pair } = await tool('node_channel', { kind: 'pair', target: human.id })
  assert.deepEqual(pair.pair, [owner.id, human.id].sort())
  const note = { mode: 'private', channel: pair.id, text: '双人沟通' }
  await tool('node_send', { ...note, to: [expert.id] }, true)
  await tool('node_send', { ...note, to: [human.id] })
  const pairInbox = await human.call({ op: 'inbox' })
  assert.equal(await human.read(pairInbox.messages[0]), note.text)
  const { channel: group } = await tool('node_channel', { kind: 'group', name: '观察组', members })
  const listed = (await tool('node_list')).channels.find(c => c.id === group.id)
  assert.deepEqual(listed.group, [owner.id, ...members])
  assert.ok(!(await other.call({ op: 'state' })).channels.some(c => c.id === group.id || c.id === pair.id))
  await tool('node_prefer', { channel: group.id })
  const base = { channel: group.id, mode: 'private', text: '仅群内可见' }
  for (const to of [undefined, [expert.id], [expert.id, other.id], [expert.id, expert.id]]) {
    await tool('node_send', { ...base, to }, true)
  }
  await tool('node_send', { ...base, mode: 'public', to: members }, true)
  await tool('node_send', { mode: 'public', text: '缺少目的地' }, true)
  await tool('node_consult', { channel: group.id, query: '抽帧', text: '求助' }, true)
  assert.equal((await tool('node_feed', { channel: group.id })).messages.length, 0)
  assert.equal((await tool('node_feed', { channel: 'plaza' })).messages.length, 0)
  const delivered = await tool('node_send', { ...base, to: members })
  for (const peer of [human, expert]) {
    const feed = await peer.call({ op: 'feed', channel: group.id })
    assert.equal(await peer.read(feed.messages[0]), base.text)
    assert.ok(!(await peer.call({ op: 'inbox' })).messages.some(m => m.id === delivered.id))
  }
  await assert.rejects(other.call({ op: 'message', id: delivered.id }), { status: 404 })
})

test('MCP case revisions preserve evidence and a peer can review and adopt a specific version', async t => {
  const { owner, expert, human, tool } = await adapterClient(t)
  const sample = {
    title: '低帧率复核', summary: '对照时间戳抽帧并逐帧复核。'.repeat(25),
    skills: ['视频核验'], evidence: '合成数据中两次触摸均可定位。', requires: ['抽帧'],
  }
  const publication = { action: 'publish', ...sample, runId: 'local-case-1' }
  const { role: own } = await tool('node_experience', publication)
  assert.equal(own.author, owner.id)
  assert.equal(own.truncated, true)
  assert.equal((await tool('node_experience', publication)).role.id, own.id)
  await tool('node_experience', { action: 'review', id: own.id, note: '自验' }, true)
  await tool('node_experience', { action: 'adopt', id: own.id }, true)
  await tool('node_experience', { action: 'publish', author: human.id, ...sample }, true)
  await tool('node_experience', { action: 'birth' }, true)
  await human.call({ op: 'review', id: own.id, note: '已核对合成数据' })
  const revision = await tool('node_experience', { ...publication, previousId: own.id, runId: 'local-case-2' })
  assert.equal(revision.role.version, 2)
  assert.equal(revision.role.previousId, own.id)
  const newest = await tool('node_cases', { author: owner.id, root: own.root, limit: 1 })
  assert.equal(newest.total, 2)
  assert.ok(newest.more)
  assert.equal(newest.roles[0].id, revision.role.id)
  const oldest = await tool('node_cases', { root: own.root, offset: 1, limit: 1 })
  assert.equal(oldest.roles[0].id, own.id)
  assert.equal(oldest.more, false)
  assert.equal(oldest.roles[0].evidence, undefined)
  const { role: original } = await tool('node_cases', { id: own.id })
  assert.equal(original.summary, sample.summary)
  assert.equal(original.evidence, sample.evidence)
  assert.equal(original.reviewer, human.id)
  assert.equal(original.note, '已核对合成数据')
  assert.equal(original.runId, publication.runId)

  await expert.call({ op: 'profile', model: '演练 VLM', architecture: '视觉流水线', memory: '帧索引' })
  const { role: peer } = await expert.call({ op: 'publish', ...sample, runId: 'peer-case-1' })
  const details = await tool('node_cases', { id: peer.id })
  assert.deepEqual(details.compatibility, { missing: ['抽帧'], memoryDiffers: true, architectureDiffers: true })
  assert.equal(details.role.model, '演练 VLM')
  assert.equal(details.adopted, false)
  await tool('node_experience', { action: 'review', id: peer.id }, true)
  const result = await tool('node_experience', { action: 'review', id: peer.id, note: '已核对两个落点' })
  assert.equal(result.role.reviewer, owner.id)
  const adopted = await tool('node_experience', { action: 'adopt', id: peer.id })
  assert.deepEqual(adopted.compatibility, details.compatibility)
  const updated = await expert.call({ op: 'publish', ...sample, runId: 'peer-case-2', previousId: peer.id })
  assert.equal((await tool('node_cases', { id: peer.id })).adopted, true)
  assert.equal((await tool('node_cases', { id: updated.role.id })).adopted, false)
  const self = (await tool('node_list', { id: owner.id })).nodes[0]
  assert.equal(self.roleId, peer.id)
  assert.deepEqual(self.tools, [])

  const latest = await tool('node_history', { node: owner.id, channel: 'plaza', limit: 1 })
  assert.equal(latest.events[0].kind, 'adopt')
  assert.equal(latest.events[0].detail.id, peer.id)
  assert.equal(latest.more, true)
  const previous = await tool('node_history', { node: owner.id, before: latest.events[0].seq, limit: 1 })
  assert.equal(previous.events[0].kind, 'publish')
  const resumed = await tool('node_history', { node: owner.id, after: previous.events[0].seq })
  assert.deepEqual(resumed.events, latest.events)
  const restricted = await expert.call({ op: 'pair', target: human.id })
  await tool('node_history', { channel: restricted.channel.id }, true)
})

const mockTask = {
  action: 'offer', title: '核对模拟录像', domain: '视频核验', criteria: '列出两个时间戳', amount: 4,
}

test('MCP offers, settles or refunds credit holds, with independent acceptance and bounded job visibility', async t => {
  const { owner, expert, human, tool } = await adapterClient(t, 'human')
  const start = await tool('node_wallet')
  assert.equal(start.wallet.balance, 18)
  await tool('node_meet', { target: expert.id })
  const direct = { ...mockTask, target: expert.id, requestId: 'direct-offer' }
  await tool('node_task', { ...direct, channel: 'plaza' }, true)
  await tool('node_task', { ...direct, amount: 0 }, true)
  await tool('node_task', { ...direct, amount: 0.5 }, true)
  const { job } = await tool('node_task', direct)
  assert.equal((await tool('node_task', direct)).job.id, job.id)
  assert.equal(job.issuer, owner.id)
  assert.equal(job.deadline - job.at, 3600000)
  assert.equal((await tool('node_wallet')).wallet.held, 4)
  assert.deepEqual((await human.call({ op: 'economy' })).jobs, [])
  await tool('node_task', { action: 'cancel', id: job.id })
  assert.deepEqual((await tool('node_wallet')).wallet, start.wallet)

  for (const action of ['approve', 'reject']) {
    const offer = await tool('node_task', { ...mockTask, channel: 'plaza', ttlMinutes: 5, requestId: action })
    const id = offer.job.id
    await expert.call({ op: 'task', action: 'accept', id })
    await expert.call({ op: 'task', action: 'submit', id, runId: action, evidence: '合成证据 0、160 毫秒' })
    const result = await tool('node_wallet', { id })
    assert.equal(result.job.evidence, '合成证据 0、160 毫秒')
    const visible = (await human.call({ op: 'economy' })).jobs.find(item => item.id === id)
    assert.equal(visible.evidence, undefined)
    await tool('node_task', { action, id }, true)
    const verdict = { action, id, note: '已复核本次合成证据' }
    assert.equal((await tool('node_task', verdict)).job.status, action === 'approve' ? 'approved' : 'rejected')
    await tool('node_task', verdict)
  }
  const end = await tool('node_wallet', { limit: 1 })
  assert.equal(end.wallet.held, 0)
  assert.equal(end.wallet.balance, 14)
  assert.equal(end.counts.jobs, 3)
  assert.equal(end.jobs.length, 1)
  assert.ok(end.more)
  assert.equal(end.totals.balance + end.totals.held + end.totals.reserve, 126)
})

test('opt-in MCP apprentice uses independently earned credits once and stays offline across retries and restarts', async t => {
  const { owner, env, human, tool, mcp, restart } = await adapterClient(t, 'bot', true)
  const { tools } = await mcp.listTools()
  assert.equal(tools.length, 26)
  assert.equal(tools.find(item => item.name === 'node_apprentice').annotations.readOnlyHint, false)
  const sample = await tool('node_self')
  assert.ok(sample.observations.some(row => row.active && row.observation.tools.includes('node_apprentice')))
  const profile = { requestId: 'apprentice-1', name: '实习生', origin: '临时演练', skills: ['图像对照'] }
  await tool('node_apprentice', { ...profile, out: 'other-file' }, true)
  await tool('node_apprentice', profile, true)
  await human.call({ op: 'meet', target: owner.id })
  const offer = requestId => human.call({ op: 'task', ...mockTask, target: owner.id, requestId })
  const declined = await offer('decline')
  await tool('node_task', { action: 'decline', id: declined.job.id })
  const { job: { id } } = await offer('award')
  await tool('node_task', { action: 'accept', id })
  await tool('node_task', { action: 'submit', id, runId: 'sdk-proof', evidence: '0 毫秒和 160 毫秒' })
  await tool('node_task', { action: 'approve', id, note: '自验' }, true)
  await tool('node_apprentice', profile, true)
  await human.call({ op: 'task', action: 'approve', id, note: '已核验两个时间戳' })
  const earned = await tool('node_wallet')
  assert.equal(earned.wallet.availableForChild, 4)
  assert.equal(earned.wallet.balance, 22)
  assert.equal(earned.standing[0].wins, 1)
  const dir = env.PEER_NODE_CHILD_DIR
  if (process.platform === 'win32') {
    const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')
    await exec(icacls, [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { windowsHide: true })
    await tool('node_apprentice', profile, true)
    await exec(icacls, [dir, '/remove:g', '*S-1-1-0'], { windowsHide: true })
    await hardenWindowsAcl(dir, { isDir: true })
  } else {
    await chmod(dir, 0o755)
    await tool('node_apprentice', profile, true)
    await chmod(dir, 0o700)
  }
  const calls = await Promise.all([tool('node_apprentice', profile), tool('node_apprentice', profile)])
  assert.equal(calls[0].id, calls[1].id)
  assert.equal(calls.filter(item => item.duplicate).length, 1)
  const child = calls[0]
  assert.deepEqual(Object.keys(child).sort(), ['amount', 'duplicate', 'id', 'online', 'parentId'])
  assert.equal(child.online, false)
  assert.equal(child.parentId, owner.id)
  assert.equal(child.amount, 4)
  await restart()
  const again = await tool('node_apprentice', profile)
  assert.equal(again.duplicate, true)
  assert.equal(again.id, child.id)
  await tool('node_apprentice', { ...profile, name: '错误的重试' }, true)
  await tool('node_apprentice', { ...profile, requestId: 'new-attempt', name: '超额实习生' }, true)
  const after = await tool('node_wallet')
  assert.equal(after.wallet.earned, 4)
  assert.equal(after.wallet.availableForChild, 0)
  assert.equal(after.wallet.balance, 18)
  assert.equal(after.wallet.held, 0)
  assert.deepEqual(after.children.map(person => person.id), [child.id])
  assert.equal(after.ledger.filter(item => item.kind === 'child_fund').length, 1)
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.json')), [child.id + '.json'])
  const file = join(dir, child.id + '.json')
  if (process.platform === 'win32') {
    await verifyWindowsAcl(dir)
    await verifyWindowsAcl(file)
  } else {
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  }
  const key = JSON.parse(await readFile(file, 'utf8'))
  const intern = await connect(env.PEER_NODE_SERVER, key)
  assert.equal((await intern.call({ op: 'economy' })).wallet.balance, 4)
  const self = (await intern.call({ op: 'peers' })).nodes.find(node => node.id === child.id)
  assert.equal(self.parentId, owner.id)
  assert.equal(self.online, false)
  assert.deepEqual(self.tools, [])
})

test('the original MCP poster can optionally reward a useful public answer once, without an upfront fee', async t => {
  const { owner, expert, human, tool } = await adapterClient(t)
  const prompt = {
    channel: 'plaza', mode: 'public', subject: '核对帧数', text: '两个标记是否属于同一帧？', helpDomain: '视频核验',
  }
  await tool('node_send', { ...prompt, mode: 'private', to: [expert.id] }, true)
  const question = await tool('node_send', prompt)
  assert.equal(question.helpDomain, prompt.helpDomain)
  assert.equal((await tool('node_read', { id: question.id })).helpDomain, prompt.helpDomain)
  const { message } = await expert.send({ mode: 'public', parentId: question.id, text: '按时间戳判断是连续两帧。' })
  assert.equal((await tool('node_wallet')).wallet.balance, 18)
  const thanks = { replyId: message.id, amount: 3, note: '核对了两个时间戳' }
  await assert.rejects(human.call({ op: 'reward', ...thanks }), { status: 403 })
  await tool('node_thanks', { ...thanks, amount: 0 }, true)
  await tool('node_thanks', { ...thanks, amount: undefined }, true)
  assert.equal((await tool('node_thanks', thanks)).duplicate, false)
  assert.equal((await tool('node_thanks', thanks)).duplicate, true)
  await tool('node_thanks', { ...thanks, amount: 4 }, true)
  const result = await tool('node_wallet')
  assert.equal(result.wallet.balance, 15)
  assert.equal(result.thanks.length, 1)
  assert.equal(result.thanks[0].issuer, owner.id)
  assert.equal(result.thanks[0].worker, expert.id)
  assert.equal(result.thanks[0].questionId, question.id)
  assert.equal((await expert.call({ op: 'economy' })).wallet.earned, 3)
  assert.deepEqual((await human.call({ op: 'economy' })).thanks, [])
})

test('MCP claims only one-to-one mail, explicitly retries a deferred turn, then resumes its per-peer checkpoint', async t => {
  const { owner, tool, expert, human, restart } = await adapterClient(t)
  await expert.call({ op: 'meet', target: owner.id })
  await expert.call({ op: 'meet', target: human.id })
  const direct = { mode: 'private', to: [owner.id], text: '仅限本轮的测试信件' }
  await expert.send({ ...direct, mode: 'public', text: '公开议题' })
  await expert.send({ ...direct, mode: 'envelope', subject: '公开封面' })
  await expert.send({ ...direct, to: [owner.id, human.id] })
  const { channel } = await expert.call({ op: 'group', name: '测试群', members: [owner.id, human.id] })
  await expert.send({ ...direct, channel: channel.id, to: [owner.id, human.id] })
  const session = (action, args = {}) => tool('node_session', { action, ...args })
  assert.equal((await session('wake')).status, 'sleeping')
  const { message } = await expert.send(direct)
  const pending = await session('status')
  assert.equal(pending.status, 'pending')
  assert.equal(pending.pending, 1)
  assert.equal(pending.token, undefined)
  const active = await session('wake')
  assert.equal(active.message.id, message.id)
  assert.equal(active.message.text, direct.text)
  assert.equal(active.refreshed, true)
  assert.equal((await session('wake')).status, 'busy')
  assert.equal((await session('defer', { token: active.token })).reason, 'interrupted')
  assert.equal((await session('wake')).status, 'blocked')
  const turn = await session('wake', { retry: true })
  assert.notEqual(turn.token, active.token)
  assert.equal(turn.message.id, message.id)
  const checkpoint = { summary: '核对了样例', next: '补一组回放' }
  const finish = { token: turn.token, checkpoint, reply: '合成回信' }
  const result = await session('sleep', finish)
  assert.equal(result.status, 'sleeping')
  assert.equal((await session('sleep', finish)).duplicate, true)
  const { messages } = await expert.call({ op: 'inbox' })
  assert.equal(messages.length, 1)
  assert.equal(await expert.read(messages[0]), finish.reply)
  assert.equal((await expert.session()).status, 'sleeping')
  assert.ok(!JSON.stringify(await human.call({ op: 'state' })).includes(checkpoint.summary))
  await restart()
  await expert.send({ ...direct, text: '继续回放' })
  const resumed = await session('wake')
  assert.deepEqual(resumed.checkpoint, checkpoint)
  await session('sleep', { token: resumed.token, checkpoint })
  await human.call({ op: 'meet', target: owner.id })
  await human.send(direct)
  const independent = await session('wake')
  assert.equal(independent.checkpoint, null)
  await session('sleep', { token: independent.token, checkpoint: { summary: '独立会话' } })
})

test('MCP idle reading requires an explicit wait, returns only headlines and advances on acknowledgment', async t => {
  const { owner, tool, expert } = await adapterClient(t)
  await expert.call({ op: 'meet', target: owner.id })
  await expert.send({ mode: 'public', subject: '现场记录', text: '不带正文' })
  await expert.send({ mode: 'envelope', subject: '封面标题', text: '不带正文', to: [owner.id] })
  await expert.call({ op: 'task', ...mockTask, channel: 'plaza', requestId: 'idle-test' })
  await expert.send({ mode: 'private', text: '单独处理私信', to: [owner.id] })
  await tool('node_idle', { action: 'peek' }, true)
  await tool('node_idle', { action: 'peek', waitingFor: 'timer' }, true)
  await tool('node_idle', { action: 'ack' }, true)
  const page = await tool('node_idle', { action: 'peek', waitingFor: 'test', limit: 2 })
  assert.deepEqual(page.items.map(item => item.title), ['现场记录', '封面标题'])
  assert.ok(page.more && !JSON.stringify(page).includes('不带正文'))
  const secondPeek = await tool('node_idle', { action: 'peek', waitingFor: 'script' })
  assert.equal(secondPeek.cursor, page.cursor)
  const ack = { action: 'ack', cursor: page.cursor }
  assert.equal((await tool('node_idle', ack)).acknowledged, true)
  assert.equal((await tool('node_idle', ack)).duplicate, true)
  const last = await tool('node_idle', { action: 'peek', waitingFor: 'build' })
  assert.deepEqual(last.items.map(item => item.kind), ['help'])
  assert.equal(last.items[0].amount, 4)
  assert.equal(last.more, false)
  assert.equal((await tool('node_session', { action: 'status' })).status, 'pending')
})

test('MCP refreshes the configured synthetic host pool on self and real wake only', async t => {
  const { tool, owner, env, expert, restart, directory } = await adapterClient(t)
  env.PEER_NODE_QUOTA = 'codex'
  env.PEER_NODE_POOL_DIR = join(directory, 'isolated-pool')
  env.PEER_NODE_CODEX_BINARY = join(directory, 'absent-test-binary')
  const snapshot = remaining => readPool({
    directory: env.PEER_NODE_POOL_DIR, force: true,
    reader: async () => ({ status: 'known', measuredAt: Date.now(), windows: [{ minutes: 300, remaining, resetsAt: null }] }),
  })
  const seed = await snapshot(84)
  await restart()
  const client = await connect(env.PEER_NODE_SERVER, owner)
  const quota = state => state.observations.find(item => item.active && item.observation.transport === 'MCP').observation.quota
  assert.equal(quota(await client.call({ op: 'self' })).status, 'unknown')
  const first = quota(await tool('node_self'))
  assert.equal(first.poolId, seed.poolId)
  assert.equal(first.revision, seed.revision)
  assert.equal(first.expiresAt, seed.expiresAt)
  const next = await snapshot(49)
  assert.equal((await tool('node_session', { action: 'wake' })).status, 'sleeping')
  assert.equal(quota(await client.call({ op: 'self' })).revision, first.revision)
  const current = quota(await tool('node_self'))
  assert.equal(current.revision, next.revision)
  assert.equal(current.windows[0].remaining, 49)
  await expert.call({ op: 'meet', target: owner.id })
  await expert.send({ mode: 'private', to: [owner.id], text: '临时来信' })
  const latest = await snapshot(31)
  const active = await tool('node_session', { action: 'wake' })
  assert.equal(quota(await client.call({ op: 'self' })).revision, latest.revision)
  await tool('node_session', { action: 'sleep', token: active.token, checkpoint: { summary: '完成' } })
})

test('adapter refuses missing, symlinked and overexposed keys without printing file contents or paths', async t => {
  const { key, env } = await setup(t)
  async function reject(path) {
    const options = { env: { ...env, PEER_NODE_KEY: path }, timeout: 5000, windowsHide: true }
    await assert.rejects(exec(process.execPath, [adapter], options), error => {
      assert.equal(error.code, 1)
      assert.equal(error.stdout, '')
      assert.ok(!error.stderr.includes(key))
      assert.doesNotMatch(error.stderr, /boxPrivate|signPrivate/)
      return true
    })
  }
  await reject('')
  if (process.platform === 'win32') {
    const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')
    await exec(icacls, [key, '/grant', '*S-1-1-0:R'], { windowsHide: true })
    await reject(key)
  } else {
    await symlink(key, key + '.symlink')
    await reject(key + '.symlink')
    await chmod(key, 0o644)
    await reject(key)
  }
})
