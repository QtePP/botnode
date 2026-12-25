import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { assertLedger } from './errors.mjs'

export const GENESIS_HASH = '0'.repeat(64)

const ID_PATTERN = /^[\p{L}\p{N}_.:/@-]{1,128}$/u

export function validateIdentifier(value, label) {
  assertLedger(
    typeof value === 'string' && value.length > 0 && value.length <= 128 && ID_PATTERN.test(value),
    'INVALID_INPUT',
    `Invalid ${label}: must be 1..128 safe identifier characters`,
    400,
    { field: label }
  )
  return value
}

export function sessionKeyFor(issueId, senderPeerId) {
  const cleanIssue = validateIdentifier(issueId, 'issueId')
  const cleanSender = validateIdentifier(senderPeerId, 'senderPeerId')
  return `${cleanIssue}::${cleanSender}`
}

function normalizeValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    assertLedger(Number.isFinite(value), 'INVALID_INPUT', 'Non-finite numbers are not allowed in canonical JSON', 400)
    return Object.is(value, -0) ? 0 : value
  }
  if (Array.isArray(value)) {
    return value.map(item => (item === undefined ? null : normalizeValue(item)))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      const v = value[key]
      if (v !== undefined) out[key] = normalizeValue(v)
    }
    return out
  }
  assertLedger(false, 'INVALID_INPUT', `Unsupported canonical JSON type: ${typeof value}`, 400)
}

export function canonicalJson(value) {
  return JSON.stringify(normalizeValue(value))
}

export function sha256Hex(input) {
  const data = typeof input === 'string' ? input : canonicalJson(input)
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

export function createSigningKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

export function signDigest(digestHex, privateKeyPem) {
  const sig = sign(null, Buffer.from(digestHex, 'utf8'), privateKeyPem)
  return sig.toString('base64')
}

export function verifyDigestSignature(digestHex, signatureB64, publicKeyPem) {
  if (typeof signatureB64 !== 'string' || typeof publicKeyPem !== 'string') return false
  try {
    return verify(null, Buffer.from(digestHex, 'utf8'), publicKeyPem, Buffer.from(signatureB64, 'base64'))
  } catch {
    return false
  }
}
