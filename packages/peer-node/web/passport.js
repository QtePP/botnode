import { CompactEncrypt, compactDecrypt, decodeProtectedHeader } from 'jose'
import { publicIdentity, seal, signRequest, unseal, verifyRequest } from './identity.js'

const header = { alg: 'PBES2-HS512+A256KW', enc: 'A256GCM', typ: 'peer-node-identity+jwe', v: 1 }
const iterations = 220_000
const maxFileSize = 16 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function password(value) {
  if (typeof value !== 'string' || value.length > 2048 ||
      Array.from(value.trim()).length < 12 || Array.from(value).length > 1024) {
    throw new Error('备份口令需要 12 至 1024 个字符，首尾空白不计入最短长度')
  }
  return encoder.encode(value)
}

function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) {
    throw new Error('字段不匹配')
  }
}

function keyFields(key, names) {
  exact(key, names)
  return Object.fromEntries(names.map(name => {
    const value = key[name]
    if (typeof value !== 'string' || value.length > 350 || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new Error('密钥格式无效')
    }
    return [name, value]
  }))
}

async function checkedIdentity(value) {
  // Rebuild every nested object before serialization. The backup carries only
  // the sign/decrypt identity, independent of the app and any server profile.
  exact(value, ['id', 'signKey', 'boxKey', 'signPrivate', 'boxPrivate'])
  if (typeof value.id !== 'string' || value.id.length !== 45) throw new Error('节点地址无效')
  const signFields = ['kty', 'crv', 'x', 'y']
  const boxFields = ['kty', 'n', 'e']
  const identity = {
    id: value.id,
    signKey: keyFields(value.signKey, signFields),
    boxKey: keyFields(value.boxKey, boxFields),
    signPrivate: keyFields(value.signPrivate, [...signFields, 'd']),
    boxPrivate: keyFields(value.boxPrivate, [...boxFields, 'd', 'p', 'q', 'dp', 'dq', 'qi']),
  }
  if (signFields.some(k => identity.signKey[k] !== identity.signPrivate[k]) ||
      boxFields.some(k => identity.boxKey[k] !== identity.boxPrivate[k])) throw new Error('密钥对不匹配')

  // verifyRequest validates the ID against both public keys. Exercise both
  // private keys locally before returning any identity for real use.
  const pub = publicIdentity(identity)
  const challenge = crypto.randomUUID()
  const signed = await signRequest(identity, challenge, { op: 'identity-check' })
  await verifyRequest(signed, challenge, () => pub)
  const sealed = await seal(challenge, [pub])
  if (await unseal(sealed, identity) !== challenge) throw new Error('身份自检失败')
  return identity
}

export async function lockIdentity(identity, passphrase) {
  const secret = password(passphrase)
  try {
    const data = await checkedIdentity(identity)
    return await new CompactEncrypt(encoder.encode(JSON.stringify(data)))
      .setProtectedHeader(header)
      .setKeyManagementParameters({ p2c: iterations })
      .encrypt(secret)
  } catch {
    throw new Error('无法备份，请检查身份文件是否完整且只含节点密钥')
  } finally {
    secret.fill(0)
  }
}

export async function unlockIdentity(compact, passphrase) {
  const secret = password(passphrase)
  try {
    if (typeof compact !== 'string' || compact.length > maxFileSize) throw new Error('备份大小无效')
    const token = compact.trim()
    const meta = decodeProtectedHeader(token)
    exact(meta, [...Object.keys(header), 'p2c', 'p2s'])
    const expected = meta.typ === 'bot-node-identity+jwe' ? { ...header, typ: meta.typ } : header
    if (meta.p2c !== iterations || Object.keys(expected).some(name => meta[name] !== expected[name])) {
      throw new Error('备份版本无效')
    }
    const { plaintext } = await compactDecrypt(token, secret, {
      keyManagementAlgorithms: [header.alg], contentEncryptionAlgorithms: [header.enc],
      maxPBES2Count: iterations,
    })
    return await checkedIdentity(JSON.parse(decoder.decode(plaintext)))
  } catch {
    throw new Error('无法恢复，请检查口令、备份文件或版本')
  } finally {
    secret.fill(0)
  }
}
