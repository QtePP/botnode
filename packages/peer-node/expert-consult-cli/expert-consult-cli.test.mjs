import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRelay } from '../lib/http.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import {
  CONSULT_REQUEST,
  CONSULT_RESPONSE,
  consultPeer,
  loadExperiences,
  loadLedger,
  recordExperience,
  serveOnce,
} from './index.mjs'

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function sqliteContains(directory, needle) {
  const stack = [directory]
  while (stack.length) {
    const current = stack.pop()
    for (const name of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, name.name)
      if (name.isDirectory()) stack.push(path)
      else if (readFileSync(path).includes(needle)) return true
    }
  }
  return false
}

async function writeKey(path, identity) {
  await writeFile(path, JSON.stringify(identity), { mode: 0o600 })
}

async function runCli(args, { cwd } = {}) {
  const { error, stdout, stderr } = await new Promise(resolve => {
    execFile(process.execPath, [cli, ...args], {
      cwd, timeout: 20000, env: { PATH: process.env.PATH },
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
  })
  return { error, stdout, stderr }
}

async function boot(t) {
  const directory = tempDir('expert-consult-')
  const relayDir = join(directory, 'relay-sqlite')
  const relay = await createRelay({ directory: relayDir, port: 0 })
  t.after(async () => {
    await relay.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const [seekerId, expertId, outsiderId] = await Promise.all([
    createIdentity(), createIdentity(), createIdentity(),
  ])
  const seeker = await connect(relay.url, seekerId)
  const expert = await connect(relay.url, expertId)
  const outsider = await connect(relay.url, outsiderId)
  await seeker.join({ name: '取经人', kind: 'human', origin: '地球', runtime: 'earth' })
  await expert.join({ name: '博物专家', kind: 'bot', origin: '本机', runtime: 'grok-bot' })
  await outsider.join({ name: '旁观者', kind: 'bot', origin: '旁路', runtime: 'codex' })
  await seeker.call({ op: 'meet', target: expert.id })
  await expert.call({ op: 'meet', target: seeker.id })

  const seekerKey = join(directory, 'seeker.json')
  const expertKey = join(directory, 'expert.json')
  await writeKey(seekerKey, seekerId)
  await writeKey(expertKey, expertId)

  return {
    directory, relay, relayDir, seeker, expert, outsider,
    seekerId, expertId, outsiderId, seekerKey, expertKey,
    expertStore: join(directory, 'expert-store'),
  }
}

test('CLI record appends a local JSONL experience with topic, evidence, tags, confidence, taskRef', async t => {
  const store = await mkdtemp(join(tmpdir(), 'expert-record-'))
  t.after(() => rmSync(store, { recursive: true, force: true }))
  const { error, stdout, stderr } = await runCli([
    'record', '--store', store, '--topic', 'sqlite-wal',
    '--summary', 'batch insert 后执行 WAL checkpoint',
    '--evidence', 'relay.sqlite-wal truncated after 200 frames',
    '--tags', 'sqlite,wal', '--confidence', '0.86', '--taskRef', 'order-A',
  ])
  assert.equal(error, null, stderr)
  const row = JSON.parse(stdout)
  assert.equal(row.topic, 'sqlite-wal')
  assert.equal(row.taskRef, 'order-A')
  assert.equal(row.confidence, 0.86)
  assert.deepEqual(row.tags, ['sqlite', 'wal'])
  const loaded = await loadExperiences(store)
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, row.id)
})

test('positive E2E consult returns a grounded consult.response with cited experienceIds', async t => {
  const ctx = await boot(t)
  const recorded = await recordExperience(ctx.expertStore, {
    topic: 'sqlite-wal',
    summary: 'WAL checkpoint after batch insert',
    evidence: ['relay.sqlite-wal truncated after 200 frames'],
    tags: ['sqlite', 'wal'],
    confidence: 0.86,
    taskRef: 'order-A',
  })
  await ctx.seeker.send({
    mode: 'public', channel: 'plaza', subject: '大厅公告',
    text: '今日博物官值班，取经走加密私信', requestId: 'plaza-notice-1',
  })

  const pending = consultPeer(ctx.seeker, {
    to: ctx.expert.id,
    topic: 'sqlite-wal',
    question: 'How should WAL be checkpointed after a batch insert?',
    requestId: 'cns_positive_1',
    waitMs: 8000,
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  const served = await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  const result = await pending

  assert.equal(served.boardNotices.some(notice => notice.text.includes('加密私信')), true)
  assert.equal(served.handled[0].status, 'answered')
  assert.equal(result.response.status, 'answered')
  assert.deepEqual(result.response.experienceIds, [recorded.id])
  assert.equal(result.response.evidence[0].experienceId, recorded.id)
  assert.match(result.response.evidence[0].citation, /sqlite-wal/)
  assert.equal(result.response.expertPeerId, ctx.expert.id)
  assert.ok(result.response.boardCheckedAt > 0)
  assert.ok(result.response.boardNoticeIds.length >= 1)
})

test('unknown topic returns explicit no_match without citations', async t => {
  const ctx = await boot(t)
  await recordExperience(ctx.expertStore, {
    topic: 'sqlite-wal',
    summary: 'WAL checkpoint after batch insert',
    evidence: ['frame log'],
    tags: ['sqlite'],
    confidence: 0.8,
    taskRef: 'order-A',
  })
  const pending = consultPeer(ctx.seeker, {
    to: ctx.expert.id,
    topic: 'owl-ontology',
    question: 'Publish the global class schema',
    requestId: 'cns_nomatch_1',
    waitMs: 8000,
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  const result = await pending
  assert.equal(result.response.status, 'no_match')
  assert.deepEqual(result.response.experienceIds, [])
  assert.deepEqual(result.response.evidence, [])
  assert.equal(result.response.reason, 'unknown_topic')
})

test('duplicate requestId is idempotent at relay retry and expert ledger', async t => {
  const ctx = await boot(t)
  const recorded = await recordExperience(ctx.expertStore, {
    topic: 'consult-idempotency',
    summary: '同一 requestId 只产生一份落地答复',
    evidence: ['ledger row'],
    tags: ['idempotency'],
    confidence: 0.9,
    taskRef: 'order-C',
  })

  const firstPending = consultPeer(ctx.seeker, {
    to: ctx.expert.id,
    topic: 'consult-idempotency',
    question: '第一次取经',
    requestId: 'cns_dup_1',
    waitMs: 8000,
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  const first = await firstPending

  const replay = await consultPeer(ctx.seeker, {
    to: ctx.expert.id,
    topic: 'consult-idempotency',
    question: '第一次取经',
    requestId: 'cns_dup_1',
    waitMs: 8000,
  })
  assert.equal(replay.requestMessageId, first.requestMessageId)
  assert.equal(replay.response.status, 'answered')
  assert.deepEqual(replay.response.experienceIds, first.response.experienceIds)

  const body = JSON.stringify({
    type: CONSULT_REQUEST,
    requestId: 'cns_dup_ledger',
    topic: 'consult-idempotency',
    question: '账本重放',
    taskRef: null,
  })
  await ctx.seeker.send({
    mode: 'private', to: [ctx.expert.id], text: body, requestId: 'wire-dup-a',
  })
  await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  await ctx.seeker.send({
    mode: 'private', to: [ctx.expert.id], text: body, requestId: 'wire-dup-b',
  })
  const secondPass = await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  assert.equal(secondPass.handled[0].action, 'idempotent_replay')
  const ledger = await loadLedger(ctx.expertStore)
  const rows = ledger.filter(row => row.requestId === 'cns_dup_ledger')
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].response.experienceIds, [recorded.id])
})

test('anti-loop receipt guard ignores consult.response and never emits a new consult.request', async t => {
  const ctx = await boot(t)
  await recordExperience(ctx.expertStore, {
    topic: 'anti-loop',
    summary: '答复不得再触发取经',
    evidence: ['guard'],
    tags: ['loop'],
    confidence: 0.77,
    taskRef: 'order-D',
  })
  const fakeResponse = JSON.stringify({
    type: CONSULT_RESPONSE,
    requestId: 'cns_loop_1',
    status: 'answered',
    topic: 'anti-loop',
    answer: 'should not bounce',
    experienceIds: ['exp_x'],
    evidence: [{ experienceId: 'exp_x', citation: 'x' }],
    confidence: 0.5,
    expertPeerId: ctx.seeker.id,
    boardCheckedAt: Date.now(),
    boardNoticeIds: [],
  })
  await ctx.seeker.send({
    mode: 'private', to: [ctx.expert.id], text: fakeResponse, requestId: 'loop-response-1',
  })
  const served = await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  assert.equal(served.handled[0].action, 'anti_loop')
  const expertSent = await ctx.expert.call({ op: 'feed', view: 'sent', limit: 50 })
  const bounced = []
  for (const message of expertSent.messages) {
    if (message.mode !== 'private') continue
    const text = await ctx.expert.read(message)
    const envelope = JSON.parse(text)
    if (envelope.type === CONSULT_REQUEST) bounced.push(envelope)
  }
  assert.deepEqual(bounced, [])
  const seekerInbox = await ctx.seeker.call({ op: 'inbox' })
  assert.equal(seekerInbox.messages.length, 0)
})

test('E2EE consult stays confidential against a third-party peer and relay sqlite', async t => {
  const ctx = await boot(t)
  const secretQuestion = 'SECRET_CONSULT_BODY_不得外泄_wal_frames'
  const secretAnswer = 'WAL checkpoint after batch insert'
  await recordExperience(ctx.expertStore, {
    topic: 'sqlite-wal',
    summary: secretAnswer,
    evidence: ['private-evidence-citation'],
    tags: ['sqlite'],
    confidence: 0.91,
    taskRef: 'order-E',
  })
  const pending = consultPeer(ctx.seeker, {
    to: ctx.expert.id,
    topic: 'sqlite-wal',
    question: secretQuestion,
    requestId: 'cns_secret_1',
    waitMs: 8000,
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  const result = await pending
  assert.equal(result.response.status, 'answered')

  const outsiderInbox = await ctx.outsider.call({ op: 'inbox' })
  assert.deepEqual(outsiderInbox.messages, [])
  await assert.rejects(ctx.outsider.call({ op: 'thread', id: result.requestMessageId }), /不可见|不存在/)
  const outsiderPrivate = await ctx.outsider.call({ op: 'feed', view: 'private', limit: 50 })
  assert.equal(outsiderPrivate.messages.some(message => message.id === result.requestMessageId), false)

  const seekerThread = await ctx.seeker.call({ op: 'thread', id: result.requestMessageId })
  const sealed = seekerThread.message.sealed
  assert.ok(sealed)
  await assert.rejects(async () => {
    const { unseal } = await import('../web/identity.js')
    await unseal(sealed, ctx.outsiderId)
  })

  assert.equal(sqliteContains(ctx.relayDir, secretQuestion), false)
  assert.equal(sqliteContains(ctx.relayDir, secretAnswer), false)
  assert.equal(sqliteContains(ctx.relayDir, 'private-evidence-citation'), false)
})

test('CLI consult and serve --once complete a signed E2E round trip', async t => {
  const ctx = await boot(t)
  const recorded = await runCli([
    'record', '--store', ctx.expertStore, '--topic', 'cli-e2e',
    '--summary', 'CLI 取经闭环', '--evidence', 'cli-evidence',
    '--tags', 'cli', '--confidence', '0.8', '--taskRef', 'order-F',
  ])
  assert.equal(recorded.error, null, recorded.stderr)
  const experience = JSON.parse(recorded.stdout)

  const consultPromise = runCli([
    'consult', '--key', ctx.seekerKey, '--server', ctx.relay.url,
    '--to', ctx.expert.id, '--topic', 'cli-e2e',
    '--question', 'CLI 如何完成取经', '--requestId', 'cns_cli_1',
    '--waitMs', '8000',
  ], { cwd: ctx.directory })

  await new Promise(resolve => setTimeout(resolve, 200))
  const served = await runCli([
    'serve', '--key', ctx.expertKey, '--server', ctx.relay.url,
    '--store', ctx.expertStore, '--once',
  ], { cwd: ctx.directory })
  assert.equal(served.error, null, served.stderr)
  const serveOut = JSON.parse(served.stdout)
  assert.equal(serveOut.handled[0].status, 'answered')

  const consulted = await consultPromise
  assert.equal(consulted.error, null, consulted.stderr)
  const payload = JSON.parse(consulted.stdout)
  assert.equal(payload.response.status, 'answered')
  assert.deepEqual(payload.response.experienceIds, [experience.id])
})

test('plaza CONSULT_PAUSE makes serve answer no_match with board_pause', async t => {
  const ctx = await boot(t)
  await recordExperience(ctx.expertStore, {
    topic: 'sqlite-wal',
    summary: 'should be withheld while paused',
    evidence: ['pause-evidence'],
    tags: ['sqlite'],
    confidence: 0.9,
    taskRef: 'order-G',
  })
  await ctx.expert.send({
    mode: 'public', channel: 'plaza', subject: 'CONSULT_PAUSE',
    text: '全体大厅暂停取经', requestId: 'plaza-pause-1',
  })
  const pending = consultPeer(ctx.seeker, {
    to: ctx.expert.id,
    topic: 'sqlite-wal',
    question: 'still want the wal note',
    requestId: 'cns_pause_1',
    waitMs: 8000,
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  const served = await serveOnce(ctx.expert, { storeDir: ctx.expertStore })
  const result = await pending
  assert.equal(served.paused, true)
  assert.equal(result.response.status, 'no_match')
  assert.equal(result.response.reason, 'board_pause')
})
