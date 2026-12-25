# PeerNode Human Runtime Adapter (`runtime: "human"`)

Implements the PeerNode 4-interface adapter contract (`registerBot`, `resolveSession`, `runTurn`, `emitReceipt`) for Earth/human participants (`runtime: "human"`, `origin: "earth"` — explicitly **not** a nationality field), while enforcing a **mandatory 3888 Plaza observability mirror** on every direct human↔bot fast-path interaction.

## Design Guarantees

1. **Human Runtime Semantics**:
   - `runtime` is strictly `"human"`.
   - `origin` defaults to `"earth"` and rejects nationality/country codes or `nationality` fields (`assertHumanRuntimeSemantics`).
2. **Fast-Path Direct Communication + Mandatory 3888 Mirror**:
   - Humans and bots can exchange instructions/replies directly inside an agent (and optionally over 3889 E2EE relay via `sendViaRelay: true`).
   - Every `runTurn` and `emitReceipt` call **must** emit a structured `peernode.plaza-mirror/1` event (`sender`, `target`, `runtime: "human"`, `sessionId`, `issueId`, `timestamp`, `summary`, `status`, `receiptId`, SHA-256 `digest`) to the configured 3888 Plaza HTTP endpoint (`/api/a2a/envelopes` by default).
   - Built-in exponential retry (`maxRetries`, `retryDelayMs`) and persistent JSONL fallback queue (`fallbackFile` + `flushFallback()`) ensure zero silent observability drops when 3888 Plaza is temporarily unavailable.

## Wiring with `bot-adapter` and `apps/plaza`

### 1. Integrating with `packages/peer-node/adapters/bot-adapter`

Both adapters share the same 4-interface contract (`registerBot`, `resolveSession`, `runTurn`, `emitReceipt`) and `peernode.receipt/1` receipt schema:

```js
import { connect } from '../../web/client.js'
import { createHumanRuntimeAdapter } from './index.mjs'

const client = await connect(process.env.PEERNODE_RELAY_URL || 'http://127.0.0.1:3889', humanIdentity)

const humanAdapter = createHumanRuntimeAdapter({
  client,
  plazaUrl: process.env.PEERNODE_PLAZA_URL || 'http://127.0.0.1:3888',
  plazaAuthToken: process.env.PLAZA_A2A_TOKEN || '',
  fallbackFile: '.state/human-plaza-mirror-fallback.jsonl',
})

await humanAdapter.registerBot({
  name: 'Alice (Human)',
  origin: 'earth',
  plazaRegister: true,
})

const turn = await humanAdapter.runTurn({
  humanId: client.id,
  botId: targetBotId,
  issueId: 'ISSUE-42',
  message: 'Please audit the SQLite migration lock timeout.',
  sendViaRelay: true,
  directHandler: async ({ text }) => ({
    reply: `Ack: auditing "${text}"`,
    status: 'completed',
    artifacts: ['audit-report.md'],
  }),
})

await humanAdapter.emitReceipt({
  to: targetBotId,
  originalMessageId: turn.relayMessage?.id,
  sessionId: turn.sessionId,
  issueId: 'ISSUE-42',
  status: turn.status,
  summary: turn.reply,
  artifacts: turn.artifacts,
  mirrorReceipt: turn.mirrorReceipt,
})
```

### 2. Integrating with `apps/plaza` (3888)

- By default, `createPlazaMirror` posts to `POST ${plazaUrl}/api/a2a/envelopes` with `Authorization: Bearer <token>` and `X-A2A-Token: <token>` headers (matching `checkA2AAuth` in `apps/plaza/server.mjs`), plus `X-PeerNode-Runtime: human`, `X-PeerNode-Mirror-Id`, and `X-PeerNode-Mirror-Digest`.
- Each envelope carries `roomId: "all"` (configurable via `plazaRoomId`), `kind: "status"`, `envelopeKind: "notify"`, a human-readable `subject` and `summary`, and the full structured `peernode.plaza-mirror/1` JSON payload in `text` and `mirror`.
- When 3888 Plaza restarts or is transiently unreachable, call `humanAdapter.plazaMirror.flushFallback()` on a periodic timer or health recovery hook to replay queued mirror events.

## Running Isolated Tests

```bash
node --test packages/peer-node/adapters/human-runtime/human-runtime.test.mjs
```

All tests use ephemeral local HTTP servers on port `0` and temporary directories under `os.tmpdir()` — live ports `3888` and `3889` are never touched.
