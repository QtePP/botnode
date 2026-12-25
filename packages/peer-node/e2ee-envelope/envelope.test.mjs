import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { base64url } from 'jose'
import { createIdentity, publicIdentity } from '../web/identity.js'
import {
  ENVELOPE_ALG,
  ENVELOPE_TYPE,
  FileReplayStore,
  ReplayGuard,
  deriveE2EEKeys,
  exportPublicBundle,
  openEnvelope,
  openFrom3889,
  sealEnvelope,
  sealFor3889,
  verifyPublicBundle,
} from './index.mjs'

let alice, bob, eve
let aliceBundle, bobBundle, eveBundle

function flipBase64urlByte(b64, index = 0) {
  const bytes = Buffer.from(base64url.decode(b64))
  bytes[index] ^= 0x01
  return base64url.encode(bytes)
}

before(async () => {
  ;[alice, bob, eve] = await Promise.all([createIdentity(), createIdentity(), createIdentity()])
  ;[aliceBundle, bobBundle, eveBundle] = await Promise.all([
    exportPublicBundle(alice),
    exportPublicBundle(bob),
    exportPublicBundle(eve),
  ])
})

test('key derivation is deterministic, domain-separated, and bound to PeerNode identity', async () => {
  const k1 = await deriveE2EEKeys(alice)
  const k2 = await deriveE2EEKeys(alice)
  const kb = await deriveE2EEKeys(bob)

  assert.equal(k1.ed25519.publicB64, k2.ed25519.publicB64)
  assert.equal(k1.x25519.publicB64, k2.x25519.publicB64)
  assert.notEqual(k1.ed25519.publicB64, k1.x25519.publicB64)
  assert.notEqual(k1.ed25519.publicB64, kb.ed25519.publicB64)
  assert.notEqual(k1.x25519.publicB64, kb.x25519.publicB64)

  const verified = await verifyPublicBundle(aliceBundle, publicIdentity(alice))
  assert.equal(verified.id, alice.id)
  assert.equal(verified.ed25519B64, k1.ed25519.publicB64)
  assert.equal(verified.x25519B64, k1.x25519.publicB64)

  // Tampered bundle fails ES256 binding verification
  await assert.rejects(
    verifyPublicBundle({ ...aliceBundle, x25519: bobBundle.x25519 }),
    /Key-binding claim mismatch/,
  )
  await assert.rejects(
    verifyPublicBundle({ ...aliceBundle, ed25519: eveBundle.ed25519 }),
    /Key-binding claim mismatch/,
  )
  await assert.rejects(
    verifyPublicBundle(aliceBundle, publicIdentity(bob)),
    /trusted PeerNode directory identity/,
  )
})

test('sealEnvelope / openEnvelope roundtrip with forward secrecy and 3889 JWE compatibility', async () => {
  const plaintext = '机密消息: PeerNode 3889 E2EE envelope payload 🚀'
  const now = 1_800_000_000_000

  const env1 = await sealEnvelope(plaintext, alice, bobBundle, { now })
  const env2 = await sealEnvelope(plaintext, alice, bobBundle, { now })

  assert.equal(env1.type, ENVELOPE_TYPE)
  assert.equal(env1.alg, ENVELOPE_ALG)
  assert.equal(env1.from, alice.id)
  assert.equal(env1.to, bob.id)
  assert.ok(!JSON.stringify(env1).includes(plaintext))

  // Ephemeral forward secrecy: distinct ephemeral keys, IVs, ciphertexts, signatures
  assert.notEqual(env1.ephPub, env2.ephPub)
  assert.notEqual(env1.iv, env2.iv)
  assert.notEqual(env1.ciphertext, env2.ciphertext)
  assert.notEqual(env1.sig, env2.sig)
  assert.notEqual(env1.nonce, env2.nonce)

  const guard = new ReplayGuard()
  const opened = await openEnvelope(env1, bob, {
    now: now + 1000,
    trustedSenderIdentity: publicIdentity(alice),
    expectedFrom: alice.id,
    replayStore: guard,
  })
  assert.equal(opened.plaintext, plaintext)
  assert.equal(opened.from, alice.id)
  assert.equal(opened.to, bob.id)
  assert.equal(opened.nonce, env1.nonce)

  // Outer 3889 JWE wrapping roundtrip
  const { jwe } = await sealFor3889(plaintext, alice, bobBundle, { now })
  assert.ok(!JSON.stringify(jwe).includes(plaintext))
  const opened3889 = await openFrom3889(jwe, bob, {
    now: now + 1000,
    trustedSenderIdentity: publicIdentity(alice),
    replayStore: guard,
  })
  assert.equal(opened3889.plaintext, plaintext)
  assert.equal(opened3889.from, alice.id)
})

test('FALSIFICATION: replay attack rejected by ReplayGuard and FileReplayStore', async t => {
  const now = 1_800_000_000_000
  const env = await sealEnvelope('one-time transfer order #42', alice, bobBundle, { now })

  // In-memory ReplayGuard
  const memGuard = new ReplayGuard()
  const first = await openEnvelope(env, bob, { now: now + 500, replayStore: memGuard })
  assert.equal(first.plaintext, 'one-time transfer order #42')
  await assert.rejects(
    openEnvelope(env, bob, { now: now + 600, replayStore: memGuard }),
    /Replay detected/,
  )

  // File-backed ReplayStore (persists across process/instance restarts)
  const dir = await mkdtemp(join(tmpdir(), 'e2ee-replay-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storePath = join(dir, 'replay.json')
  const storeA = new FileReplayStore(storePath)
  const storeB = new FileReplayStore(storePath)

  const firstFile = await openEnvelope(env, bob, { now: now + 500, replayStore: storeA })
  assert.equal(firstFile.plaintext, 'one-time transfer order #42')
  await assert.rejects(
    openEnvelope(env, bob, { now: now + 600, replayStore: storeB }),
    /Replay detected/,
  )
})

test('FALSIFICATION: tampering with ciphertext, tag, iv, ephPub, recipient, or metadata is rejected', async () => {
  const now = 1_800_000_000_000
  const env = await sealEnvelope('tamper-proof payload', alice, bobBundle, { now })

  // 1. Flip ciphertext byte
  await assert.rejects(
    openEnvelope({ ...env, ciphertext: flipBase64urlByte(env.ciphertext, 0) }, bob, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 2. Flip auth tag byte
  await assert.rejects(
    openEnvelope({ ...env, tag: flipBase64urlByte(env.tag, 0) }, bob, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 3. Flip IV byte
  await assert.rejects(
    openEnvelope({ ...env, iv: flipBase64urlByte(env.iv, 0) }, bob, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 4. Flip ephemeral public key byte
  await assert.rejects(
    openEnvelope({ ...env, ephPub: flipBase64urlByte(env.ephPub, 0) }, bob, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 5. Flip recipient (`to`) to Eve
  await assert.rejects(
    openEnvelope({ ...env, to: eve.id }, bob, { now }),
    /not addressed to this recipient/,
  )
  await assert.rejects(
    openEnvelope({ ...env, to: eve.id, recipientX25519: eveBundle.x25519 }, eve, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 6. Alter expiry / issuedAt
  await assert.rejects(
    openEnvelope({ ...env, expiresAt: env.expiresAt + 1000 }, bob, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 7. Inject unexpected field
  await assert.rejects(
    openEnvelope({ ...env, injected: 'evil' }, bob, { now }),
    /Malformed envelope/,
  )
})

test('FALSIFICATION: wrong recipient cannot open envelope or outer 3889 JWE', async () => {
  const now = 1_800_000_000_000
  const env = await sealEnvelope('for bob only', alice, bobBundle, { now })

  // Eve cannot open envelope addressed to Bob
  await assert.rejects(openEnvelope(env, eve, { now }), /not addressed to this recipient/)

  // Even if Eve tries to spoof Bob's public ID with Eve's private keys
  await assert.rejects(
    openEnvelope(env, { ...bob, boxPrivate: eve.boxPrivate }, { now }),
    /do not match public identity|not addressed to this recipient/,
  )

  // Outer 3889 JWE also rejects Eve
  const { jwe } = await sealFor3889('for bob only', alice, bobBundle, { now })
  await assert.rejects(openFrom3889(jwe, eve, { now }), /不在密信名单内/)
})

test('FALSIFICATION: unsigned or forged sender envelopes are rejected', async () => {
  const now = 1_800_000_000_000
  const env = await sealEnvelope('authentic alice message', alice, bobBundle, { now })

  // 1. Unsigned (empty or missing sig)
  await assert.rejects(openEnvelope({ ...env, sig: '' }, bob, { now }), /Invalid cryptographic field/)
  const withoutSig = { ...env }
  delete withoutSig.sig
  await assert.rejects(openEnvelope(withoutSig, bob, { now }), /Malformed envelope/)

  // 2. Corrupted signature
  await assert.rejects(
    openEnvelope({ ...env, sig: flipBase64urlByte(env.sig, 10) }, bob, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 3. Eve seals a valid envelope to Bob, then tries to claim `from: alice.id`
  const eveEnv = await sealEnvelope('forged as alice', eve, bobBundle, { now })
  await assert.rejects(
    openEnvelope({ ...eveEnv, from: alice.id }, bob, { now }),
    /sender ID does not match signed sender key bundle/,
  )

  // 4. Eve tries to swap `senderBundle` to Alice's bundle while keeping Eve's signature
  await assert.rejects(
    openEnvelope({ ...eveEnv, from: alice.id, senderBundle: aliceBundle }, bob, { now }),
    /Invalid Ed25519 envelope signature/,
  )

  // 5. Eve crafts a bundle claiming Alice's ID with Eve's Ed25519 key (binding fails)
  const forgedBundle = { ...aliceBundle, ed25519: eveBundle.ed25519 }
  await assert.rejects(
    openEnvelope({ ...eveEnv, from: alice.id, senderBundle: forgedBundle }, bob, { now }),
    /Key-binding claim mismatch/,
  )

  // 6. Eve sends validly signed envelope as Eve, but Bob expects Alice
  await assert.rejects(
    openEnvelope(eveEnv, bob, { now, expectedFrom: alice.id }),
    /does not match expected sender/,
  )
  await assert.rejects(
    openEnvelope(eveEnv, bob, { now, trustedSenderIdentity: publicIdentity(alice) }),
    /trusted PeerNode directory identity/,
  )
})

test('FALSIFICATION: expired and future-dated envelopes are rejected', async () => {
  const now = 1_800_000_000_000
  const env = await sealEnvelope('short-lived secret', alice, bobBundle, { now, ttlMs: 10_000 })

  // Expired past expiresAt + clock skew (60s default)
  await assert.rejects(
    openEnvelope(env, bob, { now: now + 10_000 + 60_001 }),
    /Envelope expired/,
  )

  // Issued too far in the future
  await assert.rejects(
    openEnvelope(env, bob, { now: now - 60_001 }),
    /issued in the future/,
  )
})
