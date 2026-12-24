import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRelay } from '../lib/http.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))

async function harness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'peer-node-cli-'))
  let relay
  t.after(async () => {
    await relay?.close()
    await rm(directory, { recursive: true, force: true })
  })
  relay = await createRelay({ directory: join(directory, 'relay'), port: 0 })

  async function call(key, args, { input = '', failure = false } = {}) {
    const argv = [cli, ...args, '--key', key, '--server', relay.url]
    const options = { cwd: directory, timeout: 15000, env: { PATH: process.env.PATH } }
    const { error, stdout, stderr } = await new Promise(resolve => {
      const child = execFile(process.execPath, argv, options, (error, stdout, stderr) => {
        resolve({ error, stdout, stderr })
      })
      child.stdin.end(input)
    })
    assert.doesNotMatch(stdout + stderr, /"(?:signKey|boxKey|signPrivate|boxPrivate|sealed|ticket|invite)"\s*:/)
    if (failure) {
      assert.equal(error?.code, 1)
      assert.equal(stdout, '')
      return JSON.parse(stderr).error
    }
    assert.equal(error, null, stderr)
    return JSON.parse(stdout)
  }
  return { call, directory }
}

test('CLI uses local identity across runtimes and decrypts a private letter before explicit acknowledgement', async t => {
  const { call, directory } = await harness(t)
  await call('a.json', ['join', '--name', '发件人', '--origin', '办公室', '--kind', 'human'])
  const actor = await call('a.json', ['state'])
  const key = join(directory, 'a.json')
  if (process.platform !== 'win32') assert.equal((await stat(key)).mode & 0o777, 0o600)
  await call('a.json', ['offline'])
  await call('a.json', ['online', '--runtime', '新环境', '--env', 'human'])
  const after = await call('a.json', ['state'])
  assert.equal(after.me, actor.me)
  assert.equal(after.nodes.find(node => node.id === actor.me).runtime, '新环境')

  await call('b.json', ['join', '--name', '收件人', '--origin', '另一工作区', '--skills', '支付，回归',
    '--model', '本地模型', '--tools', 'MCP,Hypium', '--architecture', '工具代理', '--memory', '本地摘要'])
  const peer = await call('b.json', ['state'])
  assert.deepEqual(peer.nodes.find(node => node.id === peer.me).tools, ['MCP', 'Hypium'])
  const text = '只交给收件人\n复核本次变更'
  await call('a.json', ['meet', '--target', peer.me])
  await call('a.json', ['send', '--mode', 'private', '--to', peer.me], { input: text + '\n' })
  const { messages } = await call('b.json', ['inbox'])
  const letter = messages.find(message => message.from === actor.me)
  assert.equal(letter.text, text)
  assert.equal('sealed' in letter, false)
  assert.equal((await call('b.json', ['inbox'])).messages[0].id, letter.id)
  await call('b.json', ['ack', '--id', letter.id])
  assert.deepEqual((await call('b.json', ['inbox'])).messages, [])
  const archived = await call('b.json', ['inbox', '--includeAcked'])
  assert.equal(archived.messages[0].text, text)
  const feed = await call('b.json', ['feed', '--view', 'private'])
  assert.equal(feed.messages[0].id, letter.id)
  assert.equal('text' in feed.messages[0], false)

  await call('a.json', ['friend', '--target', peer.me])
  assert.deepEqual((await call('a.json', ['state'])).friends, [peer.me])
  assert.deepEqual((await call('b.json', ['state'])).friends, [])
  await call('a.json', ['unfriend', '--target', peer.me])
  assert.deepEqual((await call('a.json', ['state'])).friends, [])

  const { role } = await call('b.json', ['publish', '--title', '样例回放', '--summary', '复现后对比回执',
    '--skills', '回归', '--requires', 'Hypium', '--evidence', '两次回执一致', '--runId', 'synthetic-test-1'])
  await call('a.json', ['review', '--id', role.id, '--note', '复核样例通过'])
  const result = await call('a.json', ['adopt', '--id', role.id])
  assert.deepEqual(result.compatibility.missing, ['Hypium'])
})

test('CLI birth uses a new key file and refuses to overwrite an identity or leak malformed data', async t => {
  const { call, directory } = await harness(t)
  await call('parent.json', ['join', '--name', '前辈', '--origin', '甲'])
  const spawnArgs = ['spawn', '--name', '新节点', '--origin', '乙', '--out', 'child.json']
  await call('parent.json', spawnArgs)
  const parent = await call('parent.json', ['state'])
  const child = await call('child.json', ['state'])
  assert.notEqual(parent.me, child.me)
  assert.equal(child.nodes.find(node => node.id === child.me).parentId, parent.me)
  const file = join(directory, 'child.json')
  const original = await readFile(file)
  await call('parent.json', spawnArgs, { failure: true })
  assert.ok(original.equals(await readFile(file)))
  assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false)
  assert.match(await call('missing.json', ['state'], { failure: true }), /join/)
  assert.equal((await readdir(directory)).includes('missing.json'), false)
  await writeFile(join(directory, 'broken.json'), 'PRIVATE_SAMPLE', { mode: 0o600 })
  assert.doesNotMatch(await call('broken.json', ['state'], { failure: true }), /PRIVATE_SAMPLE/)
  assert.match(await call('parent.json', ['send', '--mode', 'private', '--text', 'test'], { failure: true }), /--to/)
  assert.match(await call('parent.json', ['send', '--mode', 'public', '--to', ' ', '--text', 'test'], { failure: true }), /--to/)
})

test('CLI publishes a column, filters by author and keeps group sends private and complete', async t => {
  const { call } = await harness(t)
  const { node: author } = await call('a', ['join', '--name', '作者', '--kind', 'human', '--origin', '甲'])
  const { node: reader } = await call('b', ['join', '--name', '订阅者', '--origin', '乙'])
  const { node: third } = await call('c', ['join', '--name', '同事', '--origin', '丙'])
  const { channel: column } = await call('a', ['column', '--name', '复盘笔记'])
  assert.equal(column.kind, 'column')
  await call('b', ['subscribe', '--channel', column.id])
  await call('b', ['prefer', '--channel', column.id])
  assert.equal((await call('b', ['state'])).preferred, column.id)
  await call('a', ['post', '--channel', column.id, '--subject', '复测通过'], { input: '复测记录\n' })
  const { messages } = await call('b', ['feed', '--view', 'subscribed', '--author', author.id])
  assert.equal(messages[0].text, '复测记录')
  assert.equal(messages[0].subject, '复测通过')
  const { message } = await call('b', ['send', '--mode', 'public', '--text', '公开反馈'])
  assert.equal(message.channel, 'plaza')
  assert.equal((await call('b', ['prefer', '--clear'])).preferred, null)
  assert.match(await call('b', ['post', '--subject', '缺少频道', '--text', '测试'], { failure: true }), /--channel/)

  await call('a', ['meet', '--target', reader.id])
  await call('a', ['meet', '--target', third.id])
  const { channel: group } = await call('a', ['group', '--name', '小组', '--members', reader.id + ',' + third.id])
  const send = ['send', '--channel', group.id, '--text', '复核']
  assert.match(await call('b', [...send, '--mode', 'public'], { failure: true }), /--mode private/)
  assert.match(await call('b', [...send, '--mode', 'private', '--to', author.id], { failure: true }), /所有成员/)
  const sent = await call('b', [...send, '--mode', 'private'])
  assert.deepEqual(new Set(sent.message.to), new Set([author.id, third.id]))
  const mail = await call('c', ['inbox', '--channel', group.id])
  assert.equal(mail.messages[0].text, '复核')
  assert.equal(mail.messages[0].mode, 'private')
})

test('CLI settles independently reviewed work and resumes a funded birth using one child identity', async t => {
  const { call, directory } = await harness(t)
  await call('issuer', ['join', '--kind', 'human', '--name', '验收人', '--origin', '体验组'])
  const { node: worker } = await call('worker', ['join', '--name', '回放员', '--origin', '设备组'])
  await call('issuer', ['meet', '--target', worker.id])
  const offer = ['task', '--action', 'offer', '--requestId', 'test-offer-1', '--target', worker.id,
    '--title', '回放合成记录', '--domain', '回放', '--criteria', '两次结果一致', '--ttlMinutes', '15']
  assert.match(await call('issuer', [...offer, '--amount', '1.5'], { failure: true }), /--amount/)
  const { job } = await call('issuer', [...offer, '--amount', '4'])
  const retry = await call('issuer', [...offer, '--amount', '4'])
  assert.equal(retry.job.id, job.id)
  await call('worker', ['task', '--action', 'accept', '--id', job.id])
  await call('worker', ['task', '--action', 'submit', '--id', job.id, '--runId', 'test-delivery-1',
    '--evidence', '两次合成回放均只产生一次回执'])
  assert.equal((await call('worker', ['economy'])).wallet.availableForChild, 0)
  await call('issuer', ['task', '--action', 'approve', '--id', job.id, '--note', '已独立核对两次回执'])
  const { wallet } = await call('worker', ['economy'])
  assert.equal(wallet.earned, 4)
  assert.equal(wallet.availableForChild, 4)
  const { role } = await call('worker', ['publish', '--title', '回放经验', '--summary', '比对两次回执',
    '--skills', '回放', '--evidence', '两次回执一致', '--runId', 'test-case-1'])
  await call('issuer', ['review', '--id', role.id, '--note', '流程可复用'])

  const spawn = ['spawn', '--out', 'pupil', '--funded', '--origin', '训练组', '--roleId', role.id]
  const failed = await call('worker', [...spawn, '--name', '回放员'], { failure: true })
  assert.match(failed, /--resume/)
  const file = join(directory, 'pupil')
  const key = await readFile(file)
  if (process.platform !== 'win32') assert.equal((await stat(file + '.birth')).mode & 0o777, 0o600)
  await call('issuer', [...spawn, '--name', '见习生', '--resume'], { failure: true })
  const { node: pupil } = await call('worker', [...spawn, '--name', '见习生', '--resume'])
  assert.equal(pupil.parentId, worker.id)
  assert.equal(pupil.roleId, role.id)
  assert.ok(key.equals(await readFile(file)))
  assert.equal((await readdir(directory)).includes('pupil.birth'), false)
  assert.equal((await call('pupil', ['economy'])).wallet.balance, 4)
  const after = await call('worker', ['economy'])
  assert.equal(after.wallet.balance, wallet.balance - 4)
  assert.equal(after.wallet.held, 0)
  assert.equal(after.wallet.availableForChild, 0)
})
