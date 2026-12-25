import {
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
} from 'node:crypto'
import { CompactSign, base64url, compactVerify } from 'jose'
import { publicIdentity, verifyIdentity } from '../web/identity.js'

export const E2EE_VERSION = 1
export const KEY_BINDING_TYPE = 'peernode-e2ee-key-binding/1'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

// RFC 8410 PKCS#8 DER prefixes for raw 32-byte Ed25519 / X25519 seeds
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
// RFC 8410 SubjectPublicKeyInfo DER prefixes for raw 32-byte Ed25519 / X25519 public keys
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

const NODE_ID_RE = /^n_[A-Za-z0-9_-]{43}$/

export function isValidNodeId(id) {
  return typeof id === 'string' && NODE_ID_RE.test(id)
}

export function isCanonicalBase64url(value, byteLength) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false
  const bytes = base64url.decode(value)
  if (byteLength !== undefined && bytes.length !== byteLength) return false
  return base64url.encode(bytes) === value
}

export function ed25519PublicKeyFromRaw(raw) {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) {
    throw new Error('Ed25519 public key must be 32 bytes')
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]),
    format: 'der',
    type: 'spki',
  })
}

export function x25519PublicKeyFromRaw(raw) {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) {
    throw new Error('X25519 public key must be 32 bytes')
  }
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(raw)]),
    format: 'der',
    type: 'spki',
  })
}

export function exportRawPublicKey(keyObject) {
  const spki = keyObject.export({ format: 'der', type: 'spki' })
  return new Uint8Array(spki.subarray(spki.length - 32))
}

/**
 * Deterministic key derivation from an existing PeerNode identity (ES256 + RSA-OAEP-256)
 * without modifying web/identity.js.
 *
 * Derivation specification:
 *   salt        = UTF-8("peernode-e2ee-v1:" || identity.id)
 *   ed25519Seed = HKDF-SHA256(
 *                   ikm  = base64url_decode(identity.signPrivate.d),
 *                   salt = salt,
 *                   info = UTF-8("peernode-e2ee-v1/ed25519-sign"),
 *                   L    = 32
 *                 )
 *   x25519Seed  = HKDF-SHA256(
 *                   ikm  = SHA-256(base64url_decode(identity.boxPrivate.d)),
 *                   salt = salt,
 *                   info = UTF-8("peernode-e2ee-v1/x25519-box"),
 *                   L    = 32
 *                 )
 */
export async function deriveE2EEKeys(identity) {
  if (!identity || typeof identity !== 'object') {
    throw new Error('PeerNode identity is required')
  }
  const pub = publicIdentity(identity)
  await verifyIdentity(pub)

  if (!identity.signPrivate?.d || !isCanonicalBase64url(identity.signPrivate.d, 32)) {
    throw new Error('PeerNode identity is missing valid ES256 signPrivate.d')
  }
  if (!identity.boxPrivate?.d || !isCanonicalBase64url(identity.boxPrivate.d)) {
    throw new Error('PeerNode identity is missing valid RSA boxPrivate.d')
  }
  if (
    identity.signPrivate.x !== identity.signKey.x ||
    identity.signPrivate.y !== identity.signKey.y ||
    identity.boxPrivate.n !== identity.boxKey.n
  ) {
    throw new Error('PeerNode private keys do not match public identity')
  }

  const salt = Buffer.from(`peernode-e2ee-v1:${identity.id}`, 'utf8')
  const signIkm = Buffer.from(base64url.decode(identity.signPrivate.d))
  const boxIkm = createHash('sha256')
    .update(Buffer.from(base64url.decode(identity.boxPrivate.d)))
    .digest()

  const ed25519Seed = Buffer.from(
    hkdfSync('sha256', signIkm, salt, Buffer.from('peernode-e2ee-v1/ed25519-sign', 'utf8'), 32),
  )
  const x25519Seed = Buffer.from(
    hkdfSync('sha256', boxIkm, salt, Buffer.from('peernode-e2ee-v1/x25519-box', 'utf8'), 32),
  )

  const ed25519PrivateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, ed25519Seed]),
    format: 'der',
    type: 'pkcs8',
  })
  const ed25519PublicKey = createPublicKey(ed25519PrivateKey)
  const ed25519PublicRaw = exportRawPublicKey(ed25519PublicKey)

  const x25519PrivateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, x25519Seed]),
    format: 'der',
    type: 'pkcs8',
  })
  const x25519PublicKey = createPublicKey(x25519PrivateKey)
  const x25519PublicRaw = exportRawPublicKey(x25519PublicKey)

  return {
    id: identity.id,
    publicIdentity: pub,
    ed25519: {
      privateKey: ed25519PrivateKey,
      publicKey: ed25519PublicKey,
      publicRaw: ed25519PublicRaw,
      publicB64: base64url.encode(ed25519PublicRaw),
    },
    x25519: {
      privateKey: x25519PrivateKey,
      publicKey: x25519PublicKey,
      publicRaw: x25519PublicRaw,
      publicB64: base64url.encode(x25519PublicRaw),
    },
  }
}

/**
 * Exports a verifiable public bundle tying the PeerNode identity (`n_...`) to its
 * derived Ed25519 + X25519 public keys via an ES256 JWS binding proof signed by
 * the identity's native `signPrivate`.
 */
export async function exportPublicBundle(identity) {
  const derived = await deriveE2EEKeys(identity)
  const bindingPayload = {
    type: KEY_BINDING_TYPE,
    v: E2EE_VERSION,
    id: derived.id,
    ed25519: derived.ed25519.publicB64,
    x25519: derived.x25519.publicB64,
  }
  const binding = await new CompactSign(encoder.encode(JSON.stringify(bindingPayload)))
    .setProtectedHeader({ alg: 'ES256', kid: derived.id, typ: KEY_BINDING_TYPE })
    .sign(identity.signPrivate)

  return {
    v: E2EE_VERSION,
    id: derived.id,
    ed25519: derived.ed25519.publicB64,
    x25519: derived.x25519.publicB64,
    identity: derived.publicIdentity,
    binding,
  }
}

/**
 * Verifies a public bundle against its embedded PeerNode public identity and,
 * if provided, an independently trusted `expectedPublicIdentity` (e.g. from the 3889 directory).
 */
export async function verifyPublicBundle(bundle, expectedPublicIdentity = null) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw new Error('Invalid public key bundle')
  }
  const expectedKeys = ['v', 'id', 'ed25519', 'x25519', 'identity', 'binding']
  if (
    Object.keys(bundle).length !== expectedKeys.length ||
    !expectedKeys.every(k => Object.hasOwn(bundle, k))
  ) {
    throw new Error('Public key bundle has unexpected or missing fields')
  }
  if (bundle.v !== E2EE_VERSION) throw new Error('Unsupported public key bundle version')
  if (!isValidNodeId(bundle.id)) throw new Error('Invalid node ID in public key bundle')
  if (!isCanonicalBase64url(bundle.ed25519, 32)) throw new Error('Invalid Ed25519 public key')
  if (!isCanonicalBase64url(bundle.x25519, 32)) throw new Error('Invalid X25519 public key')
  if (typeof bundle.binding !== 'string' || !bundle.binding) {
    throw new Error('Missing key-binding proof')
  }

  const pub = publicIdentity(bundle.identity)
  await verifyIdentity(pub)
  if (pub.id !== bundle.id) {
    throw new Error('Bundle ID does not match PeerNode public identity')
  }

  if (expectedPublicIdentity) {
    const trusted = publicIdentity(expectedPublicIdentity)
    await verifyIdentity(trusted)
    if (
      trusted.id !== pub.id ||
      trusted.signKey.x !== pub.signKey.x ||
      trusted.signKey.y !== pub.signKey.y ||
      trusted.boxKey.n !== pub.boxKey.n
    ) {
      throw new Error('Bundle identity does not match trusted PeerNode directory identity')
    }
  }

  const { payload, protectedHeader } = await compactVerify(bundle.binding, pub.signKey, {
    algorithms: ['ES256'],
  })
  if (
    protectedHeader.alg !== 'ES256' ||
    protectedHeader.kid !== bundle.id ||
    protectedHeader.typ !== KEY_BINDING_TYPE
  ) {
    throw new Error('Invalid key-binding protected header')
  }
  const claim = JSON.parse(decoder.decode(payload))
  if (
    claim.type !== KEY_BINDING_TYPE ||
    claim.v !== E2EE_VERSION ||
    claim.id !== bundle.id ||
    claim.ed25519 !== bundle.ed25519 ||
    claim.x25519 !== bundle.x25519
  ) {
    throw new Error('Key-binding claim mismatch')
  }

  const ed25519Raw = base64url.decode(bundle.ed25519)
  const x25519Raw = base64url.decode(bundle.x25519)
  return {
    id: bundle.id,
    identity: pub,
    ed25519PublicKey: ed25519PublicKeyFromRaw(ed25519Raw),
    ed25519PublicRaw: ed25519Raw,
    ed25519B64: bundle.ed25519,
    x25519PublicKey: x25519PublicKeyFromRaw(x25519Raw),
    x25519PublicRaw: x25519Raw,
    x25519B64: bundle.x25519,
  }
}
