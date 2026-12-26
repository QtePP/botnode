import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { CompactSign, decodeProtectedHeader } from 'jose'
import {
  createIdentity, publicIdentity, seal, signRequest, unseal,
  validateSealed, verifyIdentity, verifyRequest,
} from '../web/identity.js'

const server = 'synthetic-relay'
const at = 1_800_000_000_000
let sender, recipient, peer, observer
let directory
const lookup = id => directory.get(id)

before(async () => {
  [sender, recipient, peer, observer] = await Promise.all(Array.from({ length: 4 }, createIdentity))
  directory = new Map([sender, recipient, peer].map(identity => [identity.id, publicIdentity(identity)]))
})

test('node IDs survive serialization, bind both keys and reject private registration fields', async () => {
  const restored = JSON.parse(JSON.stringify(sender))
  const published = publicIdentity(restored)
  assert.equal(await verifyIdentity(published), true)
  assert.deepEqual(published, lookup(sender.id))
  assert.ok(!('signPrivate' in published || 'boxPrivate' in published))
  await assert.rejects(verifyIdentity(restored))
  await assert.rejects(verifyIdentity({ ...published, signKey: restored.signPrivate }))
  await assert.rejects(verifyIdentity({ ...published, boxKey: restored.boxPrivate }))
  await assert.rejects(verifyIdentity({ ...published, signKey: peer.signKey }))
  await assert.rejects(verifyIdentity({ ...published, boxKey: peer.boxKey }))
})

test('only a signed self-registration can introduce a previously unknown participant', async () => {
  const body = { op: 'join', identity: publicIdentity(observer), label: '旁观者' }
  const token = await signRequest(observer, server, body, at)
  assert.deepEqual(decodeProtectedHeader(token), { alg: 'ES256', kid: observer.id })
  assert.deepEqual((await verifyRequest(token, server, lookup, at)).body, body)
  const foreignJoin = await signRequest(sender, server, body, at)
  await assert.rejects(verifyRequest(foreignJoin, server, lookup, at))
  const privateJoin = await signRequest(observer, server, { ...body, identity: observer }, at)
  await assert.rejects(verifyRequest(privateJoin, server, lookup, at))
  const unknown = await signRequest(observer, server, { op: 'list' }, at)
  await assert.rejects(verifyRequest(unknown, server, lookup, at))
})

test('request verification ties each operation to server, signer, fresh nonce and time', async () => {
  const body = { op: 'send', to: [recipient.id], text: '跨工作区' }
  const request = await signRequest(sender, server, body, at)
  const signedAgain = await signRequest(sender, server, body, at)
  const valid = await verifyRequest(request, server, lookup, at + 120_000)
  assert.equal(valid.from, sender.id)
  assert.deepEqual(valid.body, body)
  assert.notEqual(valid.nonce, (await verifyRequest(signedAgain, server, lookup, at)).nonce)
  await assert.rejects(verifyRequest(request, 'different-relay', lookup, at))
  await assert.rejects(verifyRequest(request, server, lookup, at + 120_001))
  await assert.rejects(verifyRequest(request, server, lookup, at - 120_001))
  await assert.rejects(verifyRequest(request, server, () => lookup(recipient.id), at))
  const incorrect = { ...lookup(sender.id), boxKey: peer.boxKey }
  await assert.rejects(verifyRequest(request, server, () => incorrect, at))
  const wrongSigner = await signRequest({ ...sender, signPrivate: recipient.signPrivate }, server, body, at)
  await assert.rejects(verifyRequest(wrongSigner, server, lookup, at))
  const altered = JSON.stringify({ ...valid, from: recipient.id })
  const wrongFrom = await new CompactSign(new TextEncoder().encode(altered))
    .setProtectedHeader({ alg: 'ES256', kid: sender.id })
    .sign(sender.signPrivate)
  await assert.rejects(verifyRequest(wrongFrom, server, lookup, at))
})

test('sender and all intended recipients can reopen a sealed letter after serialization', async () => {
  const people = [sender, recipient, peer]
  const ids = people.map(person => person.id)
  const message = '合成密信 • 只有三位参与者可以查看正文'
  const wire = JSON.stringify(await seal(message, people.map(publicIdentity)))
  assert.ok(!wire.includes(message))
  const letter = JSON.parse(wire)
  assert.equal(validateSealed(letter, [...ids].reverse()), true)
  for (const person of people) assert.equal(await unseal(letter, person), message)
  assert.equal(await unseal(letter, recipient, [...ids].reverse()), message)
  await assert.rejects(unseal(letter, recipient, [recipient.id]))
  await assert.rejects(unseal(letter, recipient, [...ids, observer.id]))
  await assert.rejects(unseal(letter, observer))
  await assert.rejects(unseal(letter, { ...sender, boxPrivate: observer.boxPrivate }))
  const altered = letter.ciphertext[0] === 'A' ? 'B' : 'A'
  await assert.rejects(unseal({ ...letter, ciphertext: altered + letter.ciphertext.slice(1) }, sender))
})

test('relay checks the exact audience and excludes unexpected envelope fields', async () => {
  const ids = [sender.id, recipient.id]
  const letter = await seal('密封', [sender, recipient])
  assert.throws(() => validateSealed(letter, [sender.id]))
  assert.throws(() => validateSealed(letter, [...ids, peer.id]))
  assert.throws(() => validateSealed(letter, [sender.id, sender.id]))
  assert.throws(() => validateSealed({ ...letter, text: '不应存档的正文' }, ids))
  assert.throws(() => validateSealed({ ...letter, iv: 'invalid' }, ids))
  const relabeled = structuredClone(letter)
  relabeled.recipients[1].header.kid = peer.id
  assert.throws(() => validateSealed(relabeled, ids))
  assert.throws(() => validateSealed(relabeled, [sender.id, peer.id]))
  const duplicate = { ...letter, recipients: [letter.recipients[0], letter.recipients[0]] }
  assert.throws(() => validateSealed(duplicate, ids))
  const extra = structuredClone(letter)
  extra.recipients[0].header.text = '多余的明文'
  assert.throws(() => validateSealed(extra, ids))
  await assert.rejects(seal('密封', []))
  await assert.rejects(seal('密封', [sender, { id: recipient.id, boxKey: recipient.boxKey }]))
  await assert.rejects(seal('密封', [sender, sender]))
  await assert.rejects(seal('密封', [sender, { ...recipient, boxKey: peer.boxKey }]))
})
