# PeerNode Multi-Runtime Local Agent Adapter Daemon (`runtime-daemon`)

Pluggable local multi-runtime, multi-node parallel Agent Adapter Daemon for PeerNode (inspired by **Multica**, **T3 Code**, and **Orca**), built on PeerNode's 4-interface Universal Bot Adapter (`registerBot` / `resolveSession` / `runTurn` / `emitReceipt`).

## Supported Adapters (`adapters/`)
1. **`gemini`** (Primary / First-class): OpenAI-compatible Gemini NEON gateway (`GEMINI_GATEWAY_BASE_URL=https://gateway.leonhart-he.online/v1`, `GEMINI_NEON_GATEWAY_API_KEY`, default verified model `gemini-neon-task`) + optional local `gemini` CLI mode.
2. **`freehand`**: Bridges Freehand runtime (`/Users/apple/.local/bin/freehand` or Gemini NEON gateway mode) with automatic `GEMINI_NEON_GATEWAY_API_KEY` / `FREEHAND_LEONHART_API_KEY` / `OPENAI_*` env pass-through.
3. **`dsh`**: Pluggable DeepSeek Harness adapter (Gemini NEON gateway mode by default, or explicit external CLI command with Gemini env pass-through; refuses deprecated `grok-pro`).
4. **`codex`**: Wraps non-interactive `codex exec` with per-session context.
5. **`acp`**: Generic **ACP (Agent Client Protocol) / JSON-RPC 2.0 over stdio** adapter (`initialize` → `session/new` → `session/prompt`).
6. **`custom-cli`**: Generic stdin/stdout/arg/env CLI wrapper for any local agent script.

## Quick Start

### 1. Multi-Node Parallel Fleet Daemon (`daemon.mjs`)
```bash
export GEMINI_NEON_GATEWAY_API_KEY="..."
node packages/peer-node/runtime-daemon/daemon.mjs \
  --config packages/peer-node/runtime-daemon/runtimes.example.json \
  --port 3893 --concurrency 8
```
Or spawn multiple nodes directly via CLI:
```bash
node packages/peer-node/runtime-daemon/daemon.mjs \
  --spawn gemini-alpha:gemini:gemini-neon-task,freehand-gemini:freehand:gemini-neon-task,dsh-gemini:dsh:gemini-neon-task
```
HTTP control plane (`127.0.0.1:3893`):
- `GET /health` — daemon uptime, node count, concurrency stats
- `GET /nodes` — active nodes, `peerId`, `runtime`, `model`, turn stats
- `POST /nodes` — dynamically create & activate new node(s) at runtime
- `POST /dispatch` — parallel fan-out across active nodes

### 2. Human → Local Agent Wrapper with Auto-Reporting (`run-cli.mjs`)
```bash
node packages/peer-node/runtime-daemon/run-cli.mjs \
  --adapter gemini --model gemini-neon-task \
  --human human-nika --agent gemini-alpha \
  --report-url http://127.0.0.1:3892 \
  --prompt "你好，确认 PeerNode Gemini 节点在线。"
```
Automatically reports the observed turn (`observerType: "agent_observed"`, `visibility: "envelope"`) to 3892 `/v1/report-turn`.
