#!/usr/bin/env node
import { chmod, mkdir, open, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { createIdentity } from '../web/identity.js'
import { loadIdentity } from '../lib/key-file.mjs'
import { exportPublicBundle, verifyPublicBundle } from './keys.mjs'
import { FileReplayStore, openEnvelope, sealEnvelope } from './envelope.mjs'
import { createE2EEDMClient } from './dm-client.mjs'

const HELP = `PeerNode 3889 E2EE Envelope CLI

Usage:
  node e2ee-envelope/cli.mjs <command> [options]

Commands:
  keygen    --out <key.json>
            Create a new PeerNode identity (mode 0600) and print its derived E2EE public bundle.
  pubkey    --key <key.json>
            Export the signed E2EE public bundle (Ed25519 + X25519 + ES256 binding) as JSON.
  verify-bundle --bundle <bundle.json>
            Verify a public key bundle's PeerNode ID and ES256 binding signature.
  seal      --key <sender.json> --to-bundle <recipient-bundle.json> (--text <msg> | --in <file>) [--ttl-ms <ms>] [--out <env.json>]
            Seal plaintext into a signed, forward-secret E2EE envelope (X25519 + AES-256-GCM + Ed25519).
  open      --key <recipient.json> (--in <env.json> | stdin) [--replay-store <file>] [--expected-from <n_...>]
            Verify and decrypt an E2EE envelope.
  dm-join   --server <url> --key <key.json> [--name <name>] [--origin <origin>] [--invite <code>]
            Register identity on a 3889 relay.
  dm-meet   --server <url> --key <key.json> --target <n_...>
            Establish acquaintance with a peer on a 3889 relay.
  dm-bundle --server <url> --key <key.json> --to <n_...> [--channel plaza]
            Send your signed E2EE public bundle to a peer over a 3889 private DM.
  dm-send   --server <url> --key <key.json> --to <n_...> --to-bundle <bundle.json> --text <msg> [--channel plaza] [--request-id <id>] [--ttl-ms <ms>]
            Send an E2EE-sealed private DM over a 3889 relay.
  dm-inbox  --server <url> --key <key.json> [--replay-store <file>] [--include-acked] [--allow-plain]
            Read and verify private E2EE DMs from a 3889 relay inbox.
  dm-ack    --server <url> --key <key.json> --id <messageId>
            Acknowledge a received DM on a 3889 relay.
`

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function writeExclusive(path, content, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const handle = await open(path, 'wx', mode)
  try {
    await handle.writeFile(content, 'utf8')
  } finally {
    await handle.close()
  }
  await chmod(path, mode)
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(HELP)
    return
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      key: { type: 'string' },
      out: { type: 'string' },
      in: { type: 'string' },
      bundle: { type: 'string' },
      'to-bundle': { type: 'string' },
      text: { type: 'string' },
      'ttl-ms': { type: 'string' },
      'replay-store': { type: 'string' },
      'expected-from': { type: 'string' },
      server: { type: 'string' },
      to: { type: 'string' },
      target: { type: 'string' },
      channel: { type: 'string' },
      'request-id': { type: 'string' },
      name: { type: 'string' },
      origin: { type: 'string' },
      invite: { type: 'string' },
      id: { type: 'string' },
      'include-acked': { type: 'boolean', default: false },
      'allow-plain': { type: 'boolean', default: false },
    },
    strict: true,
  })

  if (cmd === 'keygen') {
    if (!values.out) throw new Error('--out is required')
    const identity = await createIdentity()
    await writeExclusive(values.out, JSON.stringify(identity, null, 2) + '\n', 0o600)
    const bundle = await exportPublicBundle(identity)
    process.stdout.write(JSON.stringify({ file: values.out, id: identity.id, bundle }, null, 2) + '\n')
    return
  }

  if (cmd === 'pubkey') {
    if (!values.key) throw new Error('--key is required')
    const identity = await loadIdentity(values.key)
    const bundle = await exportPublicBundle(identity)
    process.stdout.write(JSON.stringify(bundle, null, 2) + '\n')
    return
  }

  if (cmd === 'verify-bundle') {
    if (!values.bundle) throw new Error('--bundle is required')
    const bundle = JSON.parse(await readFile(values.bundle, 'utf8'))
    const verified = await verifyPublicBundle(bundle)
    process.stdout.write(
      JSON.stringify(
        { ok: true, id: verified.id, ed25519: verified.ed25519B64, x25519: verified.x25519B64 },
        null,
        2,
      ) + '\n',
    )
    return
  }

  if (cmd === 'seal') {
    if (!values.key) throw new Error('--key is required')
    if (!values['to-bundle']) throw new Error('--to-bundle is required')
    const sender = await loadIdentity(values.key)
    const recipientBundle = JSON.parse(await readFile(values['to-bundle'], 'utf8'))
    const plaintext =
      values.text !== undefined
        ? values.text
        : values.in
          ? await readFile(values.in, 'utf8')
          : await readStdin()
    const ttlMs = values['ttl-ms'] ? Number(values['ttl-ms']) : undefined
    const envelope = await sealEnvelope(plaintext, sender, recipientBundle, { ttlMs })
    const outJson = JSON.stringify(envelope, null, 2) + '\n'
    if (values.out) {
      await writeExclusive(values.out, outJson, 0o600)
      process.stdout.write(JSON.stringify({ ok: true, out: values.out, nonce: envelope.nonce }) + '\n')
    } else {
      process.stdout.write(outJson)
    }
    return
  }

  if (cmd === 'open') {
    if (!values.key) throw new Error('--key is required')
    const recipient = await loadIdentity(values.key)
    const raw = values.in ? await readFile(values.in, 'utf8') : await readStdin()
    const envelope = JSON.parse(raw)
    const replayStore = values['replay-store'] ? new FileReplayStore(values['replay-store']) : undefined
    const opened = await openEnvelope(envelope, recipient, {
      replayStore,
      expectedFrom: values['expected-from'],
    })
    process.stdout.write(JSON.stringify(opened, null, 2) + '\n')
    return
  }

  if (cmd.startsWith('dm-')) {
    if (!values.server) throw new Error('--server is required')
    if (!values.key) throw new Error('--key is required')
    const identity = await loadIdentity(values.key)
    const replayStore = values['replay-store'] ? new FileReplayStore(values['replay-store']) : undefined
    const dm = await createE2EEDMClient({
      serverUrl: values.server,
      identity,
      ...(replayStore ? { replayStore } : {}),
    })

    if (cmd === 'dm-join') {
      const res = await dm.join({
        name: values.name,
        origin: values.origin,
        ...(values.invite ? { invite: values.invite } : {}),
      })
      process.stdout.write(JSON.stringify({ ok: true, id: dm.id, created: res.created, node: res.node }, null, 2) + '\n')
      return
    }
    if (cmd === 'dm-meet') {
      if (!values.target) throw new Error('--target is required')
      const res = await dm.meet(values.target)
      process.stdout.write(JSON.stringify({ ok: true, id: dm.id, met: res.node?.id ?? values.target }, null, 2) + '\n')
      return
    }
    if (cmd === 'dm-bundle') {
      if (!values.to) throw new Error('--to is required')
      const res = await dm.sendKeyBundle(values.to, { channel: values.channel ?? 'plaza' })
      process.stdout.write(JSON.stringify({ ok: true, id: res.message.id, seq: res.message.seq }, null, 2) + '\n')
      return
    }
    if (cmd === 'dm-send') {
      if (!values.to) throw new Error('--to is required')
      if (!values['to-bundle']) throw new Error('--to-bundle is required')
      const recipientBundle = JSON.parse(await readFile(values['to-bundle'], 'utf8'))
      const text = values.text !== undefined ? values.text : await readStdin()
      const ttlMs = values['ttl-ms'] ? Number(values['ttl-ms']) : undefined
      const res = await dm.sendPrivateDM({
        to: values.to,
        text,
        recipientBundle,
        channel: values.channel ?? 'plaza',
        requestId: values['request-id'],
        ttlMs,
      })
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            duplicate: res.duplicate,
            id: res.message.id,
            seq: res.message.seq,
            mode: res.message.mode,
            from: res.message.from,
            to: res.message.to,
            nonce: res.envelope.nonce,
          },
          null,
          2,
        ) + '\n',
      )
      return
    }
    if (cmd === 'dm-inbox') {
      const res = await dm.readInbox({
        channel: values.channel,
        includeAcked: values['include-acked'],
        requireEnvelope: !values['allow-plain'],
      })
      process.stdout.write(JSON.stringify(res, null, 2) + '\n')
      return
    }
    if (cmd === 'dm-ack') {
      if (!values.id) throw new Error('--id is required')
      const res = await dm.ack(values.id)
      process.stdout.write(JSON.stringify({ ok: true, ...res }, null, 2) + '\n')
      return
    }
  }

  throw new Error(`Unknown command: ${cmd}`)
}

main().catch(err => {
  process.stderr.write(`Error: ${err.message}\n`)
  process.exit(1)
})
