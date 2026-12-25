import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, link, mkdir, mkdtemp, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hardenWindowsAcl, isWindows, rmWithRetry } from '../lib/fs-security.mjs'
import { createRelay } from '../lib/http.mjs'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { orderCommand } from '../orders.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'

const entry = fileURLToPath(new URL('../../../apps/plaza/server.mjs', import.meta.url))
const token = 'synthetic-' + randomUUID()
const secret = 'must-not-leak-' + randomUUID()
const auth = { Authorization: 'Bearer ' + token }

function fixture(generatedAt = Date.now()) {
  const row = (orderId, state, resources = []) => ({
    orderId, key: randomUUID(), revision: 1, state, updatedAt: generatedAt - 2000,
    waitId: state === 'waiting' ? randomUUID() : null, resources, senderId: secret, input: secret, leaseId: secret,
  })
  return {
    schema: 'peernode.orders/1', expert: '木工师傅', generatedAt, token: secret, signature: secret,
    orders: [row('A', 'waiting'), row('B', 'running', ['inference', 'screen:main']), row('A', 'waiting'), row('C', 'sent')],
    resources: {
      inference: { capacity: 8, used: 1, available: 7, private: secret },
      'screen:main': { capacity: 1, used: 1, available: 0 },
    },
  }
}

async function plaza(t, { enabled = true, strict = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'peernode-orders-plaza-'))
  const data = join(dir, 'data')
  const file = join(dir, 'snapshot.json')
  let child, exited
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
    await rmWithRetry(dir, { recursive: true, force: true })
  })
  await mkdir(data)
  const tokenFile = join(data, '.a2a_token')
  await writeFile(tokenFile, token, { mode: 0o600 })
  if (isWindows) await hardenWindowsAcl(tokenFile)
  const save = async snapshot => {
    await writeFile(file, JSON.stringify(snapshot), { mode: 0o600 })
    if (isWindows) await hardenWindowsAcl(file)
  }
  const initial = fixture()
  await save(initial)

  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  const base = 'http://127.0.0.1:' + port
  child = spawn(process.execPath, [entry], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: {
      HOME: dir, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data, ALLOW_LOCAL_NO_AUTH: strict ? '0' : '1',
      ...(isWindows ? {
        USERPROFILE: process.env.USERPROFILE || dir,
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        TEMP: process.env.TEMP || tmpdir(),
        TMP: process.env.TMP || tmpdir(),
      } : {}),
      ...(enabled ? { PEERNODE_ORDER_VIEW: file } : {}),
    },
  })
  exited = once(child, 'close')
  const [line] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }), exited])
  assert.ok(Buffer.isBuffer(line) && line.toString().includes('127.0.0.1:' + port), 'isolated Plaza did not start')

  async function get(path, status = 200, headers = {}, method = 'GET') {
    const response = await fetch(base + path, { method, headers, redirect: 'error', signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, status, method + ' ' + path)
    const body = await response.text()
    if (enabled && (path.startsWith('/api/orders') || path === '/orders')) {
      assert.equal(response.headers.get('access-control-allow-origin'), null)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      for (const value of [file, dir, secret, token]) assert.ok(!body.includes(value), 'private data escaped')
    }
    return response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(body) : body
  }
  return { base, get, initial, file, save }
}

test('Plaza keeps its existing state and routes when the view is disabled', async t => {
  const { get } = await plaza(t, { enabled: false })
  assert.equal((await get('/api/health')).ok, true)
  assert.equal((await get('/api/state')).orderView, undefined)
  await get('/orders', 404)
  await get('/api/orders', 404)
})

test('local order view projects public fields without reading or storing private content in Plaza', async t => {
  const { get, initial, file, base } = await plaza(t)
  assert.equal((await get('/api/state')).orderView, true)
  const page = await get('/orders')
  assert.match(page, /order-view\.js/)
  assert.match(page, /client\.sendOrder/)
  assert.match(page, /orders\.mjs send/)
  assert.match(page, /普通私聊不会恢复订单/)
  assert.doesNotMatch(page, /<(?:form|input|textarea)\b/i)
  const script = await get('/order-view.js')
  assert.match(script, /查看确认方式/)
  assert.doesNotMatch(script, /sendOrder|\/api\/a2a|\.signPrivate|\.boxPrivate/)
  assert.match(await get('/order-view.css'), /#filters/)
  const list = await get('/api/orders', 200, { Origin: base, Referer: base + '/orders' })
  assert.equal(list.expert, initial.expert)
  assert.equal(list.stale, false)
  assert.equal(list.expiresAt - list.generatedAt, 300_000)
  assert.deepEqual(list.resources.inference, { capacity: 8, used: 1, available: 7 })
  assert.deepEqual(list.orders.map(o => o.state), ['waiting', 'running', 'waiting', 'sent'])
  assert.ok(list.orders.every(row => !('waitId' in row)))
  const [a, b, another] = list.orders
  assert.notEqual(a.key, another.key)
  assert.equal(b.etag, undefined)
  const guide = '/api/orders/' + a.key + '/confirmation'
  const { fields } = await get(guide, 200, { 'If-Match': a.etag })
  assert.deepEqual(fields, { type: 'ORDER', action: 'resume', orderId: 'A', revision: 1, waitId: initial.orders[0].waitId })
  await get(guide, 412)
  await get(guide, 412, { 'If-Match': another.etag })
  await get('/api/orders/' + b.key + '/confirmation', 412, { 'If-Match': a.etag })
  await get(guide, 405, { 'If-Match': a.etag }, 'POST')
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), initial)
})

test('order reads require the local gate and same-origin host, including preflight and forwarded requests', async t => {
  const { base, get } = await plaza(t, { strict: true })
  assert.equal((await get('/api/state')).orderView, undefined)
  await get('/orders', 401)
  await get('/api/orders', 401, { Authorization: 'Bearer bad' })
  await get('/api/orders', 200, auth)
  const foreign = 'https://example.invalid'
  for (const headers of [{ Origin: foreign }, { Origin: 'null' }, { Referer: foreign }, { 'Sec-Fetch-Site': 'cross-site' },
    { 'X-Forwarded-For': '127.0.0.1' }, { Forwarded: 'for=127.0.0.1' }]) {
    await get('/api/orders', 403, { ...auth, ...headers })
  }
  await get('/api/orders', 403, { ...auth, Origin: foreign }, 'OPTIONS')
  await get('/api/orders', 405, auth, 'OPTIONS')
  await get('/api/orders?file=elsewhere', 400, auth)
  await get('/api/orders/secret', 404, auth)
  const req = request(base + '/api/orders', { headers: { ...auth, Host: 'example.invalid' } })
  const response = once(req, 'response')
  req.end()
  const [res] = await response
  res.resume()
  assert.equal(res.statusCode, 403)
})

test('checking A revalidates that exact wait and preserves unrelated work, stale snapshots are read-only history', async t => {
  const { get, initial, save } = await plaza(t)
  const [a, b, other] = (await get('/api/orders')).orders
  const check = (row, status) => get('/api/orders/' + row.key + '/confirmation', status, { 'If-Match': row.etag })
  initial.orders[0].waitId = randomUUID()
  await save(initial)
  await check(a, 412)
  const [next] = (await get('/api/orders')).orders
  initial.orders[0].revision++
  initial.generatedAt = Date.now()
  await save(initial)
  await check(next, 412)
  await check(other, 200)
  await check({ ...other, etag: other.etag.replace(/^"\d+/, '"1') }, 409)
  assert.deepEqual((await get('/api/orders')).orders[1], b)
  initial.generatedAt -= 300_001
  initial.orders.forEach(row => { row.updatedAt = initial.generatedAt })
  await save(initial)
  const old = await get('/api/orders')
  assert.equal(old.stale, true)
  assert.ok(old.orders.every(row => !row.etag && !row.waitId))
  await check(other, 409)
})

test('the guide resumes A by dedicated signed order only, with no duplicate chat wake or change to B', async t => {
  const { get, file } = await plaza(t)
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  t.after(() => relay.close())
  const identity = await createIdentity()
  const expert = await connect(relay.url, identity)
  const customerIdentity = await createIdentity()
  const customer = await connect(relay.url, customerIdentity)
  const other = await connect(relay.url, await createIdentity())
  await expert.join({ name: 'Builder', kind: 'bot', origin: 'fixture' })
  for (const [index, sender] of [customer, other].entries()) {
    await sender.join({ name: 'Customer ' + index, kind: 'human', origin: 'fixture' })
    await sender.call({ op: 'meet', target: expert.id })
  }
  const desk = openOrderDesk({
    directory: ':memory:', identity, client: expert, allow: [customer.id, other.id],
    name: '木工师傅', limits: { 'inference:dsh': 2, 'screen:main': 1 },
  })
  t.after(() => desk.close())
  async function send(sender, fields) {
    const order = { type: 'ORDER', text: secret, ...fields }
    const { message } = await sender.sendOrder({ to: expert.id, order, requestId: randomUUID() })
    assert.equal(message.orderRequest, true)
    assert.equal((await expert.wake({ allowedSenders: [sender.id] })).status, 'sleeping')
    return desk.intake(message.id)
  }
  for (const orderId of ['A', 'B']) await send(customer, { action: 'create', orderId })
  const first = desk.claim({ worker: 'one', needs: ['inference:dsh'] })
  await desk.wait(first, { summary: secret })
  const second = desk.claim({ worker: 'two', needs: ['screen:main'] })
  desk.writeView(file)
  const list = await get('/api/orders')
  assert.equal(list.resources['screen:main'].used, 1)
  assert.equal(list.resources['inference:dsh'].used, 0)
  for (const value of [customer.id, other.id, expert.id, first.leaseId, second.leaseId]) {
    assert.ok(!JSON.stringify(list).includes(value))
  }
  const [a, b] = list.orders
  const guide = '/api/orders/' + a.key + '/confirmation'
  const headers = { 'If-Match': a.etag }
  const { fields } = await get(guide, 200, headers)
  assert.equal(desk.list()[0].state, 'waiting')
  const text = JSON.stringify({ ...fields, text: secret })
  const plain = await customer.send({ mode: 'private', to: [expert.id], text })
  assert.equal((await desk.intake(plain.message.id)).status, 'ignored')
  assert.equal((await desk.collect()).accepted.length, 0)
  assert.equal(desk.list()[0].state, 'waiting')
  const turn = await expert.wake({ allowedSenders: [customer.id] })
  assert.equal(turn.status, 'active')
  assert.equal(turn.message.id, plain.message.id)
  await expert.sleep({ token: turn.token, checkpoint: { summary: 'ordinary chat only' } })
  await assert.rejects(send(other, fields), /原工单|等待编号/)
  assert.equal(desk.list()[0].state, 'waiting')

  // Reuse only the public guide fields in the local CLI. The test identity stays outside Plaza.
  const keyFile = file + '.fixture-key'
  await writeFile(keyFile, JSON.stringify(customerIdentity), { mode: 0o600 })
  if (isWindows) await hardenWindowsAcl(keyFile)
  const requestId = randomUUID()
  const confirm = () => orderCommand(['send', '--server', relay.url, '--key', keyFile,
    '--to', expert.id, '--channel', 'plaza', '--request-id', requestId], { input: Readable.from([text]) })
  const sent = await confirm()
  assert.equal(sent.duplicate, false)
  assert.deepEqual(await confirm(), { messageId: sent.messageId, duplicate: true })
  assert.equal((await expert.wake({ allowedSenders: [customer.id] })).status, 'sleeping')
  const collected = await desk.collect()
  assert.deepEqual(collected.accepted.map(row => [row.key, row.state]), [[a.key, 'queued']])
  assert.equal((await desk.collect()).accepted.length, 0)
  await assert.rejects(send(customer, fields), /等待编号/)
  await send(customer, { action: 'revise', orderId: 'A', revision: 1 })
  desk.writeView(file)
  await get(guide, 412, headers)
  const [updated, unchanged] = (await get('/api/orders')).orders
  assert.equal(updated.revision, 2)
  assert.deepEqual(unchanged, b)
  assert.equal((await desk.input(second)).orderId, 'B')
})

test('malformed data, loose permissions, symlinks and oversized snapshots fail closed', async t => {
  const { file, initial, save, get } = await plaza(t)
  const refused = async () => assert.deepEqual(await get('/api/orders', 503), { error: 'snapshot_unavailable' })
  for (const change of [{ expert: '/private/name' }, { schema: 'invalid' }, { generatedAt: Date.now() + 60000 },
    { orders: [initial.orders[0], initial.orders[0]] }, { orders: [{ ...initial.orders[0], orderId: '<input>' }] },
    { orders: [{ ...initial.orders[0], resources: [{ token: secret }] }] }, { orders: [{ ...initial.orders[0], waitId: null }] },
    { resources: { 'file:/private/path': initial.resources.inference } }]) {
    await save({ ...initial, ...change })
    await refused()
  }
  await writeFile(file, '{broken')
  await refused()
  await writeFile(file, Buffer.alloc(1024 * 1024 + 1))
  await refused()
  await save(initial)
  if (isWindows) {
    const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')
    execFileSync(icacls, [file, '/grant', '*S-1-1-0:R'], { shell: false, windowsHide: true })
    await refused()
    execFileSync(icacls, [file, '/remove:g', '*S-1-1-0'], { shell: false, windowsHide: true })
    await hardenWindowsAcl(file)
    await get('/api/orders')
  } else {
    await chmod(file, 0o644)
    await refused()
    await chmod(file, 0o400)
    await get('/api/orders')
  }
  const alias = file + '.link'
  await link(file, alias)
  await refused()
  await unlink(file)
  try {
    await symlink(alias, file)
  } catch (err) {
    if (isWindows && err?.code === 'EPERM') {
      await refused()
      return
    }
    throw err
  }
  await refused()
  await unlink(file)
  await refused()
})
