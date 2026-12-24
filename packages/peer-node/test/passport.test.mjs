import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { CompactEncrypt, decodeProtectedHeader } from 'jose'
import { createIdentity, publicIdentity, seal, signRequest, unseal, verifyRequest } from '../web/identity.js'
import { lockIdentity, unlockIdentity } from '../web/passport.js'

const passphrase = '模拟身份的跨应用备份口令-2026'
const policy = { alg: 'PBES2-HS512+A256KW', enc: 'A256GCM', typ: 'peer-node-identity+jwe', v: 1 }
let identity, other, backup
before(async () => {
  [identity, other] = await Promise.all([createIdentity(), createIdentity()])
  backup = await lockIdentity(identity, passphrase)
})

function fixture(payload, version = 1, typ = policy.typ) {
  return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ ...policy, v: version, typ })
    .setKeyManagementParameters({ p2c: 220_000 })
    .encrypt(new TextEncoder().encode(passphrase))
}

test('a pre-rename backup restores the same identity without accepting unrecognized types', async () => {
  const original = await fixture(identity, 1, 'bot-node-identity+jwe')
  assert.deepEqual(await unlockIdentity(original, passphrase), identity)
  const unknown = await fixture(identity, 1, 'other-identity+jwe')
  await assert.rejects(unlockIdentity(unknown, passphrase), /无法恢复/)
})

test('backup restores the same address, prior encrypted mail and signing ability without a relay', async () => {
  const pub = publicIdentity(identity)
  const letter = await seal('跨入口收件测试', [pub])
  const restored = await unlockIdentity(backup + '\n', passphrase)
  assert.deepEqual(restored, identity)
  assert.equal(await unseal(letter, restored), '跨入口收件测试')
  const signed = await signRequest(restored, 'second-relay', { op: 'self' })
  assert.equal((await verifyRequest(signed, 'second-relay', () => pub)).from, pub.id)
  assert.notEqual(await lockIdentity(identity, passphrase), backup)
  assert.ok(backup.length < 16 * 1024)
  for (const value of [identity.id, identity.boxPrivate.d, identity.signPrivate.d, passphrase]) {
    assert.equal(backup.includes(value), false)
  }
  const { p2s, ...meta } = decodeProtectedHeader(backup)
  assert.ok(p2s)
  assert.deepEqual(meta, { ...policy, p2c: 220_000 })
})

test('malformed and oversized inputs, unknown versions and incorrect passwords return only a generic error', async () => {
  const alternate = await fixture(identity, 2)
  for (const value of [null, 'PRIVATE_CONTENT', backup + ' '.repeat(16384), alternate]) {
    await assert.rejects(unlockIdentity(value, passphrase), { message: '无法恢复，请检查口令、备份文件或版本' })
  }
  await assert.rejects(unlockIdentity(backup, passphrase + 'x'), { message: '无法恢复，请检查口令、备份文件或版本' })
  for (const value of ['', 'a'.repeat(11), ' '.repeat(20), '🌍'.repeat(11), 'a'.repeat(1025), null]) {
    await assert.rejects(lockIdentity(identity, value), /备份口令/)
  }
})

test('only an exact identity is accepted, including when reading an otherwise valid JWE', async () => {
  const mixed = { ...identity, history: ['PRIVATE_SAMPLE'] }
  for (const data of [
    mixed, publicIdentity(identity), { ...identity, id: other.id },
    { ...identity, signPrivate: other.signPrivate }, { ...identity, boxPrivate: other.boxPrivate },
    { ...identity, signPrivate: { ...identity.signPrivate, d: other.signPrivate.d } },
    { ...identity, boxPrivate: { ...identity.boxPrivate, note: 'PRIVATE_SAMPLE' } },
  ]) {
    await assert.rejects(lockIdentity(data, passphrase), { message: '无法备份，请检查身份文件是否完整且只含节点密钥' })
  }
  const wrapped = await fixture(mixed)
  await assert.rejects(unlockIdentity(wrapped, passphrase), { message: '无法恢复，请检查口令、备份文件或版本' })
})
