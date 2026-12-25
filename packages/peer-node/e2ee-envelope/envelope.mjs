import {
  createCipheriv,
  createDecipheriv,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign as edSign,
  verify as edVerify,
} from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { base64url } from 'jose'
import { publicIdentity, seal, unseal } from '../web/identity.js'
import {
  E2EE_VERSION,
  deriveE2EEKeys,
  exportPublicBundle,
  exportRawPublicKey,
  isCanonicalBase64url,
  isValidNodeId,
  verifyPublicBundle,
  x25519PublicKeyFromRaw,
} from './keys.mjs'

export const ENVELOPE_TYPE = 'peernode-e2ee-envelope/1'
export const ENVELOPE_ALG = 'X25519-HKDF-SHA256-A256GCM+Ed25519'
export const DEFAULT_TTL_MS = 5 * 60 * 1000
export const DEFAULT_CLOCK_SKEW_MS = 60 * 1000

const UUID_V4_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const ENVELOPE_FIELDS = [
  'type',
  'v',
  'alg',
  'from',
  'to',
  'nonce',
  'issuedAt',
  'expiresAt',
  'ephPub',
  'recipientX25519',
  'senderBundle',
  'iv',
  'ciphertext',
  'tag',
  'sig',
]

function exactFields(obj, fields) {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    Object.keys(obj).length === fields.length &&
    fields.every(field => Object.hasOwn(obj, field))
  )
}

function buildAad(header) {
  return Buffer.from(
    JSON.stringify({
      type: header.type,
      v: header.v,
      alg: header.alg,
      from: header.from,
      to: header.to,
      nonce: header.nonce,
      issuedAt: header.issuedAt,
      expiresAt: header.expiresAt,
      ephPub: header.ephPub,
      recipientX25519: header.recipientX25519,
      senderEd25519: header.senderEd25519,
    }),
    'utf8',
  )
}

function buildSigningTranscript(aad, iv, ciphertext, tag) {
  return Buffer.concat([
    Buffer.from('peernode-e2ee-v1-sig\0', 'utf8'),
    aad,
    Buffer.from([0]),
    iv,
    ciphertext,
    tag,
  ])
}

function deriveContentKey({ sharedSecret, ephPubRaw, recipientX25519Raw, from, to, nonce }) {
  const salt = Buffer.concat([Buffer.from(ephPubRaw), Buffer.from(recipientX25519Raw)])
  const info = Buffer.from(`peernode-e2ee-v1/a256gcm|${from}|${to}|${nonce}`, 'utf8')
  return Buffer.from(hkdfSync('sha256', sharedSecret, salt, info, 32))
}

export class ReplayGuard {
  constructor({ maxEntries = 10_000 } = {}) {
    this.maxEntries = maxEntries
    this.seen = new Map()
  }

  sweep(now = Date.now()) {
    for (const [key, exp] of this.seen) {
      if (exp <= now) this.seen.delete(key)
    }
  }

  has(from, nonce, now = Date.now()) {
    this.sweep(now)
    return this.seen.has(`${from}:${nonce}`)
  }

  remember(from, nonce, expiresAt, now = Date.now()) {
    this.sweep(now)
    const key = `${from}:${nonce}`
    if (this.seen.has(key)) return false
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value
      if (oldest !== undefined) this.seen.delete(oldest)
    }
    this.seen.set(key, Math.max(expiresAt, now + 60_000))
    return true
  }
}

export class FileReplayStore {
  constructor(filePath) {
    this.filePath = filePath
  }

  async _load(now) {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const data = JSON.parse(raw)
      const entries = new Map()
      for (const [k, exp] of Object.entries(data)) {
        if (typeof exp === 'number' && exp > now) entries.set(k, exp)
      }
      return entries
    } catch (err) {
      if (err.code === 'ENOENT') return new Map()
      throw err
    }
  }

  async has(from, nonce, now = Date.now()) {
    const entries = await this._load(now)
    return entries.has(`${from}:${nonce}`)
  }

  async remember(from, nonce, expiresAt, now = Date.now()) {
    const entries = await this._load(now)
    const key = `${from}:${nonce}`
    if (entries.has(key)) return false
    entries.set(key, Math.max(expiresAt, now + 60_000))
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    await writeFile(this.filePath, JSON.stringify(Object.fromEntries(entries), null, 2) + '\n', {
      mode: 0o600,
    })
    return true
  }
}

export async function sealEnvelope(plaintext, senderIdentity, recipientBundle, options = {}) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('Plaintext must be a non-empty string')
  }
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error('Invalid timestamp or TTL')
  }

  const senderKeys = await deriveE2EEKeys(senderIdentity)
  const senderBundle = options.senderBundle ?? (await exportPublicBundle(senderIdentity))
  const recipient = await verifyPublicBundle(recipientBundle, options.trustedRecipientIdentity ?? null)

  if (senderKeys.id === recipient.id && !options.allowSelf) {
    throw new Error('Recipient cannot be the same as sender unless allowSelf is true')
  }

  const nonce = options.nonce ?? randomUUID()
  if (typeof nonce !== 'string' || !UUID_V4_RE.test(nonce)) {
    throw new Error('Nonce must be a valid UUIDv4')
  }

  const ephemeral = generateKeyPairSync('x25519')
  const ephPubRaw = exportRawPublicKey(ephemeral.publicKey)
  const ephPubB64 = base64url.encode(ephPubRaw)

  const sharedSecret = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: recipient.x25519PublicKey,
  })
  if (sharedSecret.every(b => b === 0)) {
    throw new Error('Invalid X25519 shared secret')
  }

  const cek = deriveContentKey({
    sharedSecret,
    ephPubRaw,
    recipientX25519Raw: recipient.x25519PublicRaw,
    from: senderKeys.id,
    to: recipient.id,
    nonce,
  })

  const issuedAt = now
  const expiresAt = now + ttlMs
  const iv = randomBytes(12)

  const aad = buildAad({
    type: ENVELOPE_TYPE,
    v: E2EE_VERSION,
    alg: ENVELOPE_ALG,
    from: senderKeys.id,
    to: recipient.id,
    nonce,
    issuedAt,
    expiresAt,
    ephPub: ephPubB64,
    recipientX25519: recipient.x25519B64,
    senderEd25519: senderKeys.ed25519.publicB64,
  })

  const cipher = createCipheriv('aes-256-gcm', cek, iv)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()

  const transcript = buildSigningTranscript(aad, iv, ciphertext, tag)
  const sig = edSign(null, transcript, senderKeys.ed25519.privateKey)

  return {
    type: ENVELOPE_TYPE,
    v: E2EE_VERSION,
    alg: ENVELOPE_ALG,
    from: senderKeys.id,
    to: recipient.id,
    nonce,
    issuedAt,
    expiresAt,
    ephPub: ephPubB64,
    recipientX25519: recipient.x25519B64,
    senderBundle,
    iv: base64url.encode(iv),
    ciphertext: base64url.encode(ciphertext),
    tag: base64url.encode(tag),
    sig: base64url.encode(sig),
  }
}

export async function openEnvelope(envelope, recipientIdentity, options = {}) {
  if (!exactFields(envelope, ENVELOPE_FIELDS)) {
    throw new Error('Malformed envelope: missing or unexpected fields')
  }
  if (envelope.type !== ENVELOPE_TYPE || envelope.v !== E2EE_VERSION || envelope.alg !== ENVELOPE_ALG) {
    throw new Error('Unsupported envelope type, version, or algorithm')
  }
  if (!isValidNodeId(envelope.from) || !isValidNodeId(envelope.to)) {
    throw new Error('Invalid sender or recipient node ID')
  }
  if (typeof envelope.nonce !== 'string' || !UUID_V4_RE.test(envelope.nonce)) {
    throw new Error('Invalid envelope nonce')
  }
  if (
    !Number.isSafeInteger(envelope.issuedAt) ||
    !Number.isSafeInteger(envelope.expiresAt) ||
    envelope.expiresAt <= envelope.issuedAt
  ) {
    throw new Error('Invalid envelope timestamps')
  }
  if (
    !isCanonicalBase64url(envelope.ephPub, 32) ||
    !isCanonicalBase64url(envelope.recipientX25519, 32) ||
    !isCanonicalBase64url(envelope.iv, 12) ||
    !isCanonicalBase64url(envelope.tag, 16) ||
    !isCanonicalBase64url(envelope.ciphertext) ||
    !isCanonicalBase64url(envelope.sig, 64)
  ) {
    throw new Error('Invalid cryptographic field encoding or length')
  }

  const now = options.now ?? Date.now()
  const maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_CLOCK_SKEW_MS
  if (now > envelope.expiresAt + maxClockSkewMs) {
    throw new Error('Envelope expired')
  }
  if (envelope.issuedAt > now + maxClockSkewMs) {
    throw new Error('Envelope issued in the future')
  }

  const recipientKeys = await deriveE2EEKeys(recipientIdentity)
  if (envelope.to !== recipientKeys.id || envelope.recipientX25519 !== recipientKeys.x25519.publicB64) {
    throw new Error('Envelope is not addressed to this recipient')
  }

  if (options.expectedFrom && envelope.from !== options.expectedFrom) {
    throw new Error('Envelope sender does not match expected sender')
  }

  const verifiedSender = await verifyPublicBundle(
    envelope.senderBundle,
    options.trustedSenderIdentity ?? null,
  )
  if (verifiedSender.id !== envelope.from) {
    throw new Error('Envelope sender ID does not match signed sender key bundle')
  }

  const iv = Buffer.from(base64url.decode(envelope.iv))
  const ciphertext = Buffer.from(base64url.decode(envelope.ciphertext))
  const tag = Buffer.from(base64url.decode(envelope.tag))
  const sig = Buffer.from(base64url.decode(envelope.sig))

  const aad = buildAad({
    type: envelope.type,
    v: envelope.v,
    alg: envelope.alg,
    from: envelope.from,
    to: envelope.to,
    nonce: envelope.nonce,
    issuedAt: envelope.issuedAt,
    expiresAt: envelope.expiresAt,
    ephPub: envelope.ephPub,
    recipientX25519: envelope.recipientX25519,
    senderEd25519: verifiedSender.ed25519B64,
  })
  const transcript = buildSigningTranscript(aad, iv, ciphertext, tag)

  const sigValid = edVerify(null, transcript, verifiedSender.ed25519PublicKey, sig)
  if (!sigValid) {
    throw new Error('Invalid Ed25519 envelope signature')
  }

  const replayStore = options.replayStore
  if (replayStore) {
    const alreadySeen = await replayStore.has(envelope.from, envelope.nonce, now)
    if (alreadySeen) {
      throw new Error('Replay detected: envelope nonce already consumed')
    }
  }

  const ephPubRaw = base64url.decode(envelope.ephPub)
  const ephPubKey = x25519PublicKeyFromRaw(ephPubRaw)
  const sharedSecret = diffieHellman({
    privateKey: recipientKeys.x25519.privateKey,
    publicKey: ephPubKey,
  })
  if (sharedSecret.every(b => b === 0)) {
    throw new Error('Invalid X25519 shared secret')
  }

  const cek = deriveContentKey({
    sharedSecret,
    ephPubRaw,
    recipientX25519Raw: recipientKeys.x25519.publicRaw,
    from: envelope.from,
    to: envelope.to,
    nonce: envelope.nonce,
  })

  let plaintext
  try {
    const decipher = createDecipheriv('aes-256-gcm', cek, iv)
    decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    const plainBytes = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    plaintext = new TextDecoder('utf-8', { fatal: true }).decode(plainBytes)
  } catch {
    throw new Error('Envelope decryption or authentication failed')
  }

  if (replayStore) {
    const recorded = await replayStore.remember(envelope.from, envelope.nonce, envelope.expiresAt, now)
    if (!recorded) {
      throw new Error('Replay detected: envelope nonce already consumed')
    }
  }

  return {
    plaintext,
    from: envelope.from,
    to: envelope.to,
    nonce: envelope.nonce,
    issuedAt: envelope.issuedAt,
    expiresAt: envelope.expiresAt,
    senderEd25519: verifiedSender.ed25519B64,
    senderIdentity: verifiedSender.identity,
  }
}

export async function sealFor3889(plaintext, senderIdentity, recipientBundle, options = {}) {
  const envelope = await sealEnvelope(plaintext, senderIdentity, recipientBundle, options)
  const recipientPub = publicIdentity(recipientBundle.identity)
  const jwe = await seal(JSON.stringify(envelope), [publicIdentity(senderIdentity), recipientPub])
  return { envelope, jwe }
}

export async function openFrom3889(jwe, recipientIdentity, options = {}) {
  const innerText = await unseal(jwe, recipientIdentity)
  let envelope
  try {
    envelope = JSON.parse(innerText)
  } catch {
    throw new Error('Outer 3889 JWE does not contain a JSON E2EE envelope')
  }
  return openEnvelope(envelope, recipientIdentity, options)
}
