import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { createRelay } from '../lib/http.mjs'
import { createIdentity } from '../web/identity.js'
import { createE2EEDMClient, sealEnvelope } from './index.mjs'

const execFileAsync = promisify(execFile)
const CLI_PATH = new URL('./cli.mjs', import.meta.url).pathname

async function runCli(args, input = undefined) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    input,
    timeout: 15_000,
  })
  return { stdout, stderr }
}

test('E2E 3889 ephemeral relay: key-bundle exchange, sealed private DM, ack, and observer isolation', async t => {
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  t.after(() => relay.close())

  const [aliceId, bobId, charlieId] = await Promise.all([
    createIdentity(),
    createIdentity(),
    createIdentity(),
  ])

  const [alice, bob, charlie] = await Promise.all([
    createE2EEDMClient({ serverUrl: relay.url, identity: aliceId }),
    createE2EEDMClient({ serverUrl: relay.url, identity: bobId }),
    createE2EEDMClient({ serverUrl: relay.url, identity: charlieId }),
  ])

  await Promise.all([
    alice.join({ name: 'Alice' }),
    bob.join({ name: 'Bob' }),
    charlie.join({ name: 'Charlie' }),
  ])

  // Meet on relay so private DM is allowed
  await alice.meet(bob.id)
  await bob.meet(alice.id)

  // Step 1: Bob sends his signed E2EE key bundle to Alice via 3889 private DM
  const bundleSend = await bob.sendKeyBundle(alice.id)
  assert.equal(bundleSend.message.mode, 'private')
  assert.ok(bundleSend.message.sealed)

  const aliceInbox = await alice.readInbox()
  assert.equal(aliceInbox.items.length, 1)
  assert.equal(aliceInbox.items[0].kind, 'key-bundle')
  assert.equal(aliceInbox.items[0].verified.id, bob.id)
  await alice.ack(aliceInbox.items[0].id)

  // Step 2: Alice sends an E2EE-sealed private DM to Bob using the verified bundle
  const secret = 'ephemeral-3889-e2ee-secret: 双方端到端加密私信'
  const sent = await alice.sendPrivateDM({ to: bob.id, text: secret })
  assert.equal(sent.message.mode, 'private')
  assert.equal(sent.message.subject, '')
  assert.ok(sent.message.sealed)
  assert.ok(!JSON.stringify(sent.message).includes(secret))

  // Step 3: Bob reads, verifies Ed25519 + ES256 directory binding + X25519 decrypt, and acks
  const bobInbox = await bob.readInbox()
  assert.equal(bobInbox.items.length, 1)
  const item = bobInbox.items[0]
  assert.equal(item.kind, 'envelope')
  assert.equal(item.from, alice.id)
  assert.equal(item.to[0], bob.id)
  assert.equal(item.plaintext, secret)
  assert.equal(item.envelopeVerified, true)

  const ackRes = await bob.ack(item.id)
  assert.ok(ackRes.ackedAt > 0)
  const bobInboxAfterAck = await bob.readInbox()
  assert.equal(bobInboxAfterAck.items.length, 0)

  // Step 4: Observer Charlie sees zero private DMs
  const charlieFeed = await charlie.client.call({ op: 'feed', view: 'all' })
  assert.equal(charlieFeed.messages.length, 0)
})

test('E2E 3889 FALSIFICATION: replay under new requestId and forged inner sender are rejected', async t => {
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  t.after(() => relay.close())

  const [aliceId, bobId, eveId] = await Promise.all([
    createIdentity(),
    createIdentity(),
    createIdentity(),
  ])
  const [alice, bob, eve] = await Promise.all([
    createE2EEDMClient({ serverUrl: relay.url, identity: aliceId }),
    createE2EEDMClient({ serverUrl: relay.url, identity: bobId }),
    createE2EEDMClient({ serverUrl: relay.url, identity: eveId }),
  ])
  await Promise.all([
    alice.join({ name: 'Alice' }),
    bob.join({ name: 'Bob' }),
    eve.join({ name: 'Eve' }),
  ])
  await Promise.all([alice.meet(bob.id), eve.meet(bob.id)])

  // 1. Alice sends a genuine E2EE DM to Bob
  const sent = await alice.sendPrivateDM({
    to: bob.id,
    text: 'unique-command-1',
    recipientBundle: bob.myBundle,
  })
  const firstRead = await bob.readInbox()
  assert.equal(firstRead.items.length, 1)
  assert.equal(firstRead.items[0].plaintext, 'unique-command-1')
  await bob.ack(firstRead.items[0].id)

  // 2. Replay attack: exact same inner E2EE envelope re-sent with a brand-new 3889 requestId
  const replayedTransport = await alice.client.send({
    mode: 'private',
    channel: 'plaza',
    to: [bob.id],
    text: JSON.stringify(sent.envelope),
    requestId: 'replay-attempt-new-req-id',
  })
  await assert.rejects(bob.readInbox(), /Replay detected/)
  await bob.ack(replayedTransport.message.id)

  // 3. Forged inner sender: Eve wraps Alice's signed envelope inside a 3889 DM sent by Eve
  const forgedTransport = await eve.client.send({
    mode: 'private',
    channel: 'plaza',
    to: [bob.id],
    text: JSON.stringify(sent.envelope),
    requestId: 'forged-sender-attempt',
  })
  await assert.rejects(bob.readInbox(), /does not match expected sender/)
  await bob.ack(forgedTransport.message.id)

  // 4. Plain un-enveloped 3889 private DM rejected when requireEnvelope: true, allowed when false
  const plainTransport = await eve.client.send({
    mode: 'private',
    channel: 'plaza',
    to: [bob.id],
    text: 'unwrapped 3889 private text',
    requestId: 'plain-3889-dm',
  })
  await assert.rejects(bob.readInbox({ requireEnvelope: true }), /not a valid E2EE envelope/)
  const relaxed = await bob.readInbox({ requireEnvelope: false })
  assert.equal(relaxed.items.length, 1)
  assert.equal(relaxed.items[0].kind, 'plain-3889-private')
  assert.equal(relaxed.items[0].envelopeVerified, false)
  assert.equal(relaxed.items[0].plaintext, 'unwrapped 3889 private text')
  await bob.ack(plainTransport.message.id)
})

test('E2E CLI: keygen, pubkey, seal/open with file replay guard, and live 3889 dm-send/dm-inbox', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'e2ee-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const relay = await createRelay({ directory: ':memory:', port: 0 })
  t.after(() => relay.close())

  const aliceKey = join(dir, 'alice.json')
  const bobKey = join(dir, 'bob.json')
  const bobBundleFile = join(dir, 'bob.bundle.json')
  const envFile = join(dir, 'msg.env.json')
  const replayFile = join(dir, 'replay.json')

  // 1. CLI keygen + pubkey + verify-bundle
  const kAlice = JSON.parse((await runCli(['keygen', '--out', aliceKey])).stdout)
  const kBob = JSON.parse((await runCli(['keygen', '--out', bobKey])).stdout)
  assert.match(kAlice.id, /^n_/)
  assert.match(kBob.id, /^n_/)

  const bobBundleRaw = (await runCli(['pubkey', '--key', bobKey])).stdout
  await writeFile(bobBundleFile, bobBundleRaw, 'utf8')
  const verified = JSON.parse((await runCli(['verify-bundle', '--bundle', bobBundleFile])).stdout)
  assert.equal(verified.ok, true)
  assert.equal(verified.id, kBob.id)

  // 2. CLI offline seal + open + replay rejection
  const sealedInfo = JSON.parse(
    (
      await runCli([
        'seal',
        '--key',
        aliceKey,
        '--to-bundle',
        bobBundleFile,
        '--text',
        'cli-offline-secret',
        '--out',
        envFile,
      ])
    ).stdout,
  )
  assert.equal(sealedInfo.ok, true)

  const opened = JSON.parse(
    (
      await runCli([
        'open',
        '--key',
        bobKey,
        '--in',
        envFile,
        '--replay-store',
        replayFile,
        '--expected-from',
        kAlice.id,
      ])
    ).stdout,
  )
  assert.equal(opened.plaintext, 'cli-offline-secret')
  assert.equal(opened.from, kAlice.id)

  // Replay via CLI fails with non-zero exit code
  await assert.rejects(
    runCli(['open', '--key', bobKey, '--in', envFile, '--replay-store', replayFile]),
    /Replay detected/,
  )

  // 3. CLI online 3889 DM against ephemeral relay
  await runCli(['dm-join', '--server', relay.url, '--key', aliceKey, '--name', 'CLI-Alice'])
  await runCli(['dm-join', '--server', relay.url, '--key', bobKey, '--name', 'CLI-Bob'])
  await runCli(['dm-meet', '--server', relay.url, '--key', aliceKey, '--target', kBob.id])

  const dmSent = JSON.parse(
    (
      await runCli([
        'dm-send',
        '--server',
        relay.url,
        '--key',
        aliceKey,
        '--to',
        kBob.id,
        '--to-bundle',
        bobBundleFile,
        '--text',
        'cli-3889-ephemeral-dm',
      ])
    ).stdout,
  )
  assert.equal(dmSent.ok, true)
  assert.equal(dmSent.mode, 'private')

  const dmInbox = JSON.parse(
    (
      await runCli([
        'dm-inbox',
        '--server',
        relay.url,
        '--key',
        bobKey,
        '--replay-store',
        join(dir, 'dm-replay.json'),
      ])
    ).stdout,
  )
  assert.equal(dmInbox.items.length, 1)
  assert.equal(dmInbox.items[0].plaintext, 'cli-3889-ephemeral-dm')
  assert.equal(dmInbox.items[0].envelopeVerified, true)

  const dmAck = JSON.parse(
    (
      await runCli([
        'dm-ack',
        '--server',
        relay.url,
        '--key',
        bobKey,
        '--id',
        dmInbox.items[0].id,
      ])
    ).stdout,
  )
  assert.equal(dmAck.ok, true)
})
