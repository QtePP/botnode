# PeerNode 3889 E2EE Envelope (`e2ee-envelope`)

Standalone authenticated, forward-secret End-to-End Encrypted (E2EE) envelope helper, live-compatible 3889 private DM client, and CLI built on top of `packages/peer-node/web/identity.js` without modifying any existing PeerNode files.

## Cryptographic Primitives & Key Derivation

PeerNode's native identity (`web/identity.js`) consists of:
- `signPrivate` / `signKey`: ECDSA P-256 (`ES256`)
- `boxPrivate` / `boxKey`: RSA-2048 (`RSA-OAEP-256`)
- `id`: `'n_' + base64url(SHA-256(JSON.stringify([thumbprint(signKey), thumbprint(boxKey)])))`

To provide **Ed25519 signing + ephemeral X25519 box encryption** without altering `web/identity.js` or breaking 3889 node IDs, `deriveE2EEKeys(identity)` deterministically derives Ed25519 and X25519 subkeys using **HKDF-SHA256** (RFC 5869):

```text
salt        = UTF-8("peernode-e2ee-v1:" || identity.id)
ed25519Seed = HKDF-SHA256(
                ikm  = base64url_decode(identity.signPrivate.d),
                salt = salt,
                info = UTF-8("peernode-e2ee-v1/ed25519-sign"),
                L    = 32
              )
x25519Seed  = HKDF-SHA256(
                ikm  = SHA-256(base64url_decode(identity.boxPrivate.d)),
                salt = salt,
                info = UTF-8("peernode-e2ee-v1/x25519-box"),
                L    = 32
              )
```

- **Key-Binding Proof (`exportPublicBundle` / `verifyPublicBundle`)**: Each node signs `{ type: "peernode-e2ee-key-binding/1", v: 1, id, ed25519, x25519 }` with its native `ES256` `signPrivate` key. Recipients verify this JWS against the sender's PeerNode public identity (pinned to the 3889 relay `directory` when using `dm-client.mjs`).
- **Envelope Sealing (`sealEnvelope`)**:
  1. Generate fresh ephemeral X25519 keypair (`ephPriv`, `ephPub`) per message (forward secrecy).
  2. Compute `sharedSecret = X25519(ephPriv, recipientX25519)` and reject all-zero low-order outputs (RFC 7748 §6.1).
  3. Derive 32-byte content encryption key:
     `cek = HKDF-SHA256(ikm = sharedSecret, salt = ephPub || recipientX25519, info = "peernode-e2ee-v1/a256gcm|" || from || "|" || to || "|" || nonce, L = 32)`.
  4. Encrypt plaintext with **AES-256-GCM** using random 12-byte IV and canonical JSON header AAD (`type, v, alg, from, to, nonce, issuedAt, expiresAt, ephPub, recipientX25519, senderEd25519`).
  5. Sign canonical transcript `"peernode-e2ee-v1-sig\0" || aad || 0x00 || iv || ciphertext || tag` with sender's derived **Ed25519** private key (Encrypt-then-Sign).
- **Envelope Opening (`openEnvelope`)** (Verify-Before-Decrypt, fail-closed):
  1. Strict field & base64url canonicalization checks.
  2. Timestamp (`issuedAt`, `expiresAt`) and clock-skew validation.
  3. Recipient ID and X25519 key binding check.
  4. ES256 key-binding proof verification (optionally pinned to `trustedSenderIdentity` and `expectedFrom`).
  5. Ed25519 signature verification over the full transcript.
  6. Replay check via `ReplayGuard` (in-memory) or `FileReplayStore` (cross-process CLI).
  7. X25519 ECDH + HKDF-SHA256 + AES-256-GCM decryption with AAD verification.
- **3889 Wire Compatibility (`sealFor3889` / `openFrom3889` / `dm-client.mjs`)**:
  The serialized E2EE envelope JSON is carried inside PeerNode 3889's native `mode: 'private'` JWE (`web/identity.js` `seal()`/`unseal()`), passing `validateSealed` on any unmodified 3889 relay without public cover/subject.

## CLI Usage

```sh
node e2ee-envelope/cli.mjs keygen --out /tmp/alice.json
node e2ee-envelope/cli.mjs pubkey --key /tmp/bob.json > /tmp/bob.bundle.json
node e2ee-envelope/cli.mjs seal --key /tmp/alice.json --to-bundle /tmp/bob.bundle.json --text "hello" --out /tmp/msg.env.json
node e2ee-envelope/cli.mjs open --key /tmp/bob.json --in /tmp/msg.env.json --replay-store /tmp/replay.json
```

## Tests

```sh
cd packages/peer-node && node --test e2ee-envelope/
```
