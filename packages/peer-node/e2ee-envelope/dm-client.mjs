import { randomUUID } from 'node:crypto'
import { connect } from '../web/client.js'
import { exportPublicBundle, verifyPublicBundle } from './keys.mjs'
import { ENVELOPE_TYPE, ReplayGuard, openEnvelope, sealEnvelope } from './envelope.mjs'

export const KEY_BUNDLE_DM_TYPE = 'peernode-e2ee-bundle-exchange/1'

/**
 * Live-compatible PeerNode 3889 E2EE private DM client.
 *
 * Uses PeerNode's native 3889 HTTP/JOSE transport (`web/client.js`) in `private` mode
 * (outer RSA-OAEP-256 + A256GCM JWE required by 3889 relay `validateSealed`) with an
 * inner authenticated forward-secret E2EE envelope (`X25519 + HKDF-SHA256 + A256GCM + Ed25519`)
 * whose sender identity is pinned against the relay directory.
 */
export async function createE2EEDMClient({
  serverUrl,
  identity,
  session = randomUUID(),
  replayStore = new ReplayGuard(),
  clock = Date.now,
}) {
  if (!serverUrl) throw new Error('serverUrl is required')
  if (!identity) throw new Error('identity is required')

  const client = await connect(serverUrl, identity, { session })
  const myBundle = await exportPublicBundle(identity)
  const peerBundles = new Map()
  const directoryCache = new Map()

  async function lookupDirectoryIdentity(peerId) {
    if (directoryCache.has(peerId)) return directoryCache.get(peerId)
    const { nodes } = await client.call({ op: 'directory', ids: [peerId] })
    const found = nodes.find(node => node.id === peerId)
    if (!found) throw new Error(`Peer ${peerId} not found in relay directory`)
    directoryCache.set(peerId, found)
    return found
  }

  async function join(profile = {}) {
    const res = await client.join({
      ...profile,
      name: profile.name ?? `e2ee-${identity.id.slice(2, 10)}`,
      origin: profile.origin ?? 'e2ee-envelope-client',
      kind: profile.kind ?? 'bot',
    })
    return res
  }

  async function meet(targetId, options = {}) {
    return client.call({ op: 'meet', target: targetId, ...options })
  }

  async function registerPeerBundle(bundle, { verifyWithDirectory = true } = {}) {
    let trusted = null
    if (verifyWithDirectory) {
      trusted = await lookupDirectoryIdentity(bundle.id)
    }
    const verified = await verifyPublicBundle(bundle, trusted)
    peerBundles.set(verified.id, bundle)
    return verified
  }

  /**
   * Sends this node's signed E2EE public key bundle to a peer over a 3889 private DM.
   */
  async function sendKeyBundle(toPeerId, { channel = 'plaza', requestId = randomUUID() } = {}) {
    const payload = JSON.stringify({
      type: KEY_BUNDLE_DM_TYPE,
      bundle: myBundle,
    })
    return client.send({
      mode: 'private',
      channel,
      to: [toPeerId],
      text: payload,
      requestId,
    })
  }

  /**
   * Sends a forward-secret, Ed25519-signed E2EE envelope as a 3889 private DM.
   * Outer transport is native 3889 JWE (`mode: 'private'`, no public subject/cover).
   */
  async function sendPrivateDM({
    to,
    text,
    recipientBundle,
    channel = 'plaza',
    requestId = randomUUID(),
    ttlMs,
    nonce,
    parentId,
  }) {
    const bundle = recipientBundle ?? peerBundles.get(to)
    if (!bundle) {
      throw new Error(`Missing verified E2EE public bundle for recipient ${to}`)
    }
    const trustedRecipient = await lookupDirectoryIdentity(to)
    const envelope = await sealEnvelope(text, identity, bundle, {
      trustedRecipientIdentity: trustedRecipient,
      now: clock(),
      ttlMs,
      nonce,
    })
    const wireText = JSON.stringify(envelope)
    if (wireText.length > 8000) {
      throw new Error('Sealed E2EE envelope exceeds 3889 private message 8000-character limit')
    }
    const result = await client.send({
      mode: 'private',
      channel,
      to: [to],
      text: wireText,
      parentId,
      requestId,
    })
    return { ...result, envelope }
  }

  /**
   * Fetches private inbox messages from 3889, unseals the outer JWE, and opens/verifies
   * inner E2EE envelopes (or imports key-bundle exchange messages).
   */
  async function readInbox({
    channel,
    after,
    before,
    limit = 50,
    includeAcked = false,
    requireEnvelope = true,
  } = {}) {
    const feed = await client.call({
      op: 'inbox',
      channel,
      after,
      before,
      limit,
      includeAcked,
    })
    const items = []
    for (const msg of feed.messages) {
      if (msg.mode !== 'private' || !msg.sealed) continue
      const innerText = await client.read(msg)
      let parsed = null
      try {
        parsed = JSON.parse(innerText)
      } catch {
        parsed = null
      }

      if (parsed?.type === KEY_BUNDLE_DM_TYPE && parsed.bundle) {
        const verified = await registerPeerBundle(parsed.bundle, { verifyWithDirectory: true })
        items.push({
          kind: 'key-bundle',
          id: msg.id,
          seq: msg.seq,
          at: msg.at,
          from: msg.from,
          to: msg.to,
          bundle: parsed.bundle,
          verified,
        })
        continue
      }

      if (parsed?.type === ENVELOPE_TYPE) {
        const trustedSender = await lookupDirectoryIdentity(msg.from)
        const opened = await openEnvelope(parsed, identity, {
          trustedSenderIdentity: trustedSender,
          expectedFrom: msg.from,
          replayStore,
          now: clock(),
        })
        items.push({
          kind: 'envelope',
          id: msg.id,
          seq: msg.seq,
          at: msg.at,
          from: msg.from,
          to: msg.to,
          plaintext: opened.plaintext,
          nonce: opened.nonce,
          issuedAt: opened.issuedAt,
          expiresAt: opened.expiresAt,
          senderEd25519: opened.senderEd25519,
          envelopeVerified: true,
        })
        continue
      }

      if (requireEnvelope) {
        throw new Error(`Message ${msg.id} from ${msg.from} is not a valid E2EE envelope`)
      }
      items.push({
        kind: 'plain-3889-private',
        id: msg.id,
        seq: msg.seq,
        at: msg.at,
        from: msg.from,
        to: msg.to,
        plaintext: innerText,
        envelopeVerified: false,
      })
    }
    return { items, more: feed.more }
  }

  async function ack(messageId) {
    return client.call({ op: 'ack', id: messageId })
  }

  return {
    id: identity.id,
    info: client.info,
    myBundle,
    client,
    join,
    meet,
    registerPeerBundle,
    sendKeyBundle,
    sendPrivateDM,
    readInbox,
    ack,
    replayStore,
  }
}
