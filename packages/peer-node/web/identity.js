import {
  CompactSign, GeneralEncrypt, base64url, calculateJwkThumbprint, compactVerify,
  decodeJwt, decodeProtectedHeader, exportJWK, generalDecrypt, generateKeyPair, importJWK,
} from 'jose'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const signature = 'ES256'
const keyWrap = 'RSA-OAEP-256'
const contentEncryption = 'A256GCM'
const nodeId = /^n_[A-Za-z0-9_-]{43}$/
const nonceId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

function isEncoded(value, byteLength) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false
  const bytes = base64url.decode(value)
  return (byteLength === undefined || bytes.length === byteLength) && base64url.encode(bytes) === value
}

async function identityId(signKey, boxKey) {
  const fingerprints = await Promise.all([
    calculateJwkThumbprint(signKey), calculateJwkThumbprint(boxKey),
  ])
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(fingerprints)))
  return 'n_' + base64url.encode(new Uint8Array(digest))
}

export async function createIdentity() {
  const [signing, encryption] = await Promise.all([
    generateKeyPair(signature, { extractable: true }),
    generateKeyPair(keyWrap, { extractable: true, modulusLength: 2048 }),
  ])
  const [signPrivate, boxPrivate, signKey, boxKey] = await Promise.all([
    exportJWK(signing.privateKey), exportJWK(encryption.privateKey),
    exportJWK(signing.publicKey), exportJWK(encryption.publicKey),
  ])
  return { id: await identityId(signKey, boxKey), signPrivate, boxPrivate, signKey, boxKey }
}

export function publicIdentity({ id, signKey, boxKey }) {
  const { kty, crv, x, y } = signKey
  return { id, signKey: { kty, crv, x, y }, boxKey: { kty: boxKey.kty, n: boxKey.n, e: boxKey.e } }
}

async function importBoxKey(key) {
  if (!exactFields(key, ['kty', 'n', 'e']) || key.kty !== 'RSA' || key.e !== 'AQAB'
      || !isEncoded(key.n, 256)) throw new Error('加密公钥格式错误')
  const publicKey = await importJWK(key, keyWrap)
  if (publicKey.algorithm.modulusLength !== 2048) throw new Error('加密公钥长度错误')
  return publicKey
}

export async function verifyIdentity(identity) {
  if (!exactFields(identity, ['id', 'signKey', 'boxKey'])) throw new Error('只能登记节点 ID 和两把公钥')
  const { id, signKey, boxKey } = identity
  if (!exactFields(signKey, ['kty', 'crv', 'x', 'y']) || signKey.kty !== 'EC' || signKey.crv !== 'P-256'
      || !isEncoded(signKey.x, 32) || !isEncoded(signKey.y, 32)) throw new Error('签名公钥格式错误')
  await Promise.all([importJWK(signKey, signature), importBoxKey(boxKey)])
  if (id !== await identityId(signKey, boxKey)) throw new Error('节点 ID 与公钥不匹配')
  return true
}

export async function signRequest(identity, serverId, body, now = Date.now()) {
  const request = { serverId, from: identity.id, at: now, nonce: crypto.randomUUID(), body }
  return new CompactSign(encoder.encode(JSON.stringify(request)))
    .setProtectedHeader({ alg: signature, kid: identity.id })
    .sign(identity.signPrivate)
}

export async function verifyRequest(compact, serverId, lookup, now = Date.now()) {
  const header = decodeProtectedHeader(compact)
  if (!exactFields(header, ['alg', 'kid']) || header.alg !== signature
      || typeof header.kid !== 'string' || !nodeId.test(header.kid)) throw new Error('请求签名头无效')

  const known = lookup(header.kid)
  let identity
  if (known) {
    identity = publicIdentity(known)
  } else {
    // An unregistered node can supply a verification key only for its own signed join.
    const { body } = decodeJwt(compact)
    if (body?.op !== 'join') throw new Error('此节点尚未加入')
    identity = body.identity
  }
  await verifyIdentity(identity)
  if (identity.id !== header.kid) throw new Error('签名节点不匹配')
  const { payload } = await compactVerify(compact, identity.signKey, { algorithms: [signature] })
  const request = JSON.parse(decoder.decode(payload))
  if (!exactFields(request, ['serverId', 'from', 'at', 'nonce', 'body'])
      || !serverId || request.serverId !== serverId || request.from !== header.kid
      || typeof request.nonce !== 'string' || !nonceId.test(request.nonce)
      || typeof request.body?.op !== 'string') throw new Error('请求身份或目标服务器无效')
  if (!Number.isSafeInteger(request.at) || Math.abs(now - request.at) > 120_000) {
    throw new Error('请求超时，请同步设备时间后重试')
  }
  if (request.body.op === 'join') {
    if (known) await verifyIdentity(request.body.identity)
    if (request.body.identity.id !== request.from) throw new Error('只能登记本人身份')
  }
  return request
}

// The protected audience authenticates the entire set, including the sender's own copy.
function sealedHeader(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length !== new Set(ids).size
      || ids.some(id => typeof id !== 'string' || !nodeId.test(id))) throw new Error('密信参与者无效或重复')
  return { alg: keyWrap, enc: contentEncryption, aud: [...ids].sort() }
}

export async function seal(text, participants) {
  if (typeof text !== 'string' || !text) throw new Error('请填写密信正文')
  const header = sealedHeader(participants.map(person => person.id))
  const message = new GeneralEncrypt(encoder.encode(text)).setProtectedHeader(header)
  for (const participant of participants) {
    if (!participant.signKey || participant.id !== await identityId(participant.signKey, participant.boxKey)) {
      throw new Error('收件人 ID 与公钥不匹配')
    }
    const key = await importBoxKey(participant.boxKey)
    message.addRecipient(key).setUnprotectedHeader({ kid: participant.id })
  }
  return message.encrypt()
}

export function validateSealed(jwe, participantIds) {
  const expected = sealedHeader(participantIds)
  if (!exactFields(jwe, ['protected', 'iv', 'ciphertext', 'tag', 'recipients'])
      || jwe.protected !== base64url.encode(encoder.encode(JSON.stringify(expected)))
      || !isEncoded(jwe.iv, 12) || !isEncoded(jwe.tag, 16) || !isEncoded(jwe.ciphertext)
      || !Array.isArray(jwe.recipients) || jwe.recipients.length !== participantIds.length) {
    throw new Error('密信格式或授权名单错误')
  }
  const remaining = new Set(participantIds)
  for (const recipient of jwe.recipients) {
    if (!exactFields(recipient, ['header', 'encrypted_key']) || !exactFields(recipient.header, ['kid'])
        || !remaining.delete(recipient.header.kid) || !isEncoded(recipient.encrypted_key, 256)) {
      throw new Error('密信收件人或密钥格式错误')
    }
  }
  return true
}

export async function unseal(jwe, identity, expectedIds = jwe.recipients.map(recipient => recipient.header.kid)) {
  validateSealed(jwe, expectedIds)
  const own = jwe.recipients.find(recipient => recipient.header.kid === identity.id)
  if (!own) throw new Error('当前节点不在密信名单内')
  const { plaintext } = await generalDecrypt({ ...jwe, recipients: [own] }, identity.boxPrivate, {
    keyManagementAlgorithms: [keyWrap], contentEncryptionAlgorithms: [contentEncryption],
  })
  return decoder.decode(plaintext)
}
