import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { budgetGate, readPool } from '../lib/pool.mjs'
import { hardenWindowsAclSync } from '../lib/fs-security.mjs'

const run = promisify(execFile)
const start = 1_800_000_000_000
const sample = (remaining, measuredAt = start, resetsAt = null) => ({
  status: 'known', measuredAt, windows: [{ minutes: 10080, remaining, resetsAt }],
})

function temp(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bot-pool-'))
  hardenWindowsAclSync(directory, { isDir: true })
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('all Codex workers read one shared revision, including refreshes after another worker spends', async t => {
  const directory = temp(t)
  let now = start
  let remaining = 72
  let calls = 0
  const options = { directory, clock: () => now, reader: async () => {
    calls++
    return { ...sample(remaining, now), extra: 'PRIVATE_SYNTHETIC_FIELD' }
  } }
  const first = await Promise.all(Array.from({ length: 10 }, () => readPool(options)))
  assert.equal(calls, 1)
  assert.equal(first[0].scope, 'codex-bots-shared')
  assert.ok(first.every(s => s.poolId === first[0].poolId && s.revision === 1 && s.windows[0].remaining === 72))
  assert.equal(budgetGate(first[0], now).allowed, true)
  now++
  remaining = 48
  const updated = await readPool({ ...options, force: true })
  assert.equal(updated.revision, 2)
  assert.equal(updated.poolId, first[0].poolId)
  assert.equal(updated.windows[0].remaining, 48)
  assert.deepEqual(await readPool(options), updated)
  assert.equal(calls, 2)
  const file = join(directory, 'usage.sqlite')
  assert.ok(!readFileSync(file).includes('PRIVATE_SYNTHETIC_FIELD'))
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
})

test('four processes join the same forced refresh, with no lock held across I/O', async t => {
  const directory = temp(t)
  const moduleURL = new URL('../lib/pool.mjs', import.meta.url).href
  const script = `
    import { writeFileSync, readdirSync, appendFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { setTimeout as delay } from 'node:timers/promises'
    const { readPool } = await import(process.argv[1])
    const directory = process.argv[2]
    const pending = readPool({ directory, force: true, reader: async () => {
      appendFileSync(join(directory, 'calls'), 'x')
      while (readdirSync(directory).filter(f => f.startsWith('entered-')).length < 4) await delay(10)
      return {status:'known', measuredAt:Date.now(), windows:[{minutes:300,remaining:31,resetsAt:null}]}
    } })
    writeFileSync(join(directory, 'entered-' + process.pid), '')
    console.log(JSON.stringify(await pending))
  `
  const peers = await Promise.all(Array.from({ length: 4 }, async () => {
    const result = await run(process.execPath, ['--input-type=module', '-e', script, moduleURL, directory],
      { timeout: 8000, env: { PATH: process.env.PATH } })
    return JSON.parse(result.stdout)
  }))
  assert.equal(readFileSync(join(directory, 'calls'), 'utf8'), 'x')
  assert.equal(peers[0].status, 'known')
  assert.equal(peers[0].revision, 1)
  for (const peer of peers) assert.deepEqual(peer, peers[0])
})

test('the CLI and MCP can observe the same revision while an unrelated host remains unbound', async t => {
  const directory = temp(t)
  const shared = await readPool({ directory, reader: () => sample(44, Date.now()) })
  const runtime = new URL('../lib/runtime.mjs', import.meta.url).href
  const program = `
    const { observeRuntime } = await import(process.argv[1])
    const { quota } = await observeRuntime({ transport: process.argv[2] })
    console.log(JSON.stringify(quota))
  `
  const env = { PATH: process.env.PATH, PEER_NODE_POOL_DIR: directory, PEER_NODE_QUOTA: 'codex',
    PEER_NODE_CODEX_BINARY: join(directory, 'no-live-provider') }
  const [cli, mcp, dsh] = await Promise.all(['CLI', 'MCP', 'DSH'].map(async transport => {
    const result = await run(process.execPath, ['--input-type=module', '-e', program, runtime, transport], { env })
    return JSON.parse(result.stdout)
  }))
  assert.deepEqual(cli, shared)
  assert.deepEqual(mcp, shared)
  assert.equal(dsh.status, 'unknown')
  assert.equal(dsh.poolId, undefined)
})

test('expiration, a reset, failure and a hung reader cannot authorize a wake', async t => {
  const directory = temp(t)
  let now = start
  const options = { directory, clock: () => now, ttlMs: 1000 }
  const original = await readPool({ ...options, reader: () => sample(75, now, now + 20) })
  assert.equal(original.expiresAt, now + 20)
  assert.equal(budgetGate(original, now + 20).allowed, false)
  now += 20
  const exhausted = await readPool({ ...options, reader: () => sample(0, now) })
  assert.equal(exhausted.status, 'known')
  assert.equal(budgetGate(exhausted, now).allowed, false)
  const failure = await readPool({ ...options, force: true, reader: () => { throw Error('DO_NOT_EXPOSE') } })
  assert.equal(failure.status, 'unknown')
  assert.equal(failure.windows, undefined)
  assert.equal(budgetGate(failure, now).allowed, false)
  assert.ok(!JSON.stringify(failure).includes('DO_NOT_EXPOSE'))
  let calls = 0
  assert.deepEqual(await readPool({ ...options, reader: () => { calls++ } }), failure)
  assert.equal(calls, 0)
  now += 1001
  const hung = await readPool({ ...options, reader: () => new Promise(() => {}), timeoutMs: 20 })
  assert.equal(hung.status, 'unknown')
  assert.equal(hung.revision, 4)
  const resumed = await readPool({ ...options, reader: () => sample(100, now), force: true })
  assert.equal(budgetGate(resumed, now).allowed, true)
  assert.equal(budgetGate(resumed, now + 1000).allowed, false)
})

test('a single empty or invalid window blocks all workers and stale samples are not republished', async t => {
  const directory = temp(t)
  const options = { directory, clock: () => start, force: true }
  const snapshot = await readPool({ ...options, reader: () => sample(75) })
  for (const remaining of [0, -1, null, NaN, Infinity, 101, '50']) {
    const windows = snapshot.windows.concat({ minutes: 300, remaining, resetsAt: null })
    assert.equal(budgetGate({ ...snapshot, windows }, start).allowed, false)
  }
  assert.equal(budgetGate({ ...snapshot, windows: [] }, start).allowed, false)
  assert.equal(budgetGate({ ...snapshot, revision: 0 }, start).allowed, false)
  assert.equal(budgetGate({ ...snapshot, poolId: null }, start).allowed, false)
  assert.equal(budgetGate(snapshot, start - 1).allowed, false)
  for (const value of [sample(75, start - 60001), sample(75, start + 1000), sample(90, start, start)]) {
    assert.equal((await readPool({ ...options, reader: () => value })).status, 'unknown')
  }
})

test('a dead process loses its lease and insecure file permissions disable the pool', async t => {
  const directory = temp(t)
  const options = { directory, clock: () => start, reader: () => sample(53) }
  const initial = await readPool(options)
  const file = join(directory, 'usage.sqlite')
  const db = new DatabaseSync(file)
  db.exec("UPDATE pool SET holder='terminated', leaseUntil=1")
  db.close()
  const recovered = await readPool(options)
  assert.equal(recovered.revision, initial.revision + 1)
  assert.equal(recovered.poolId, initial.poolId)
  if (process.platform !== 'win32') {
    chmodSync(file, 0o644)
    assert.equal((await readPool(options)).status, 'unknown')
  }
})
