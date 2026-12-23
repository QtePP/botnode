# packages/bot-node — Edge BotNode core (reserved)

This directory is reserved for the **edge BotNode core** (the local node runtime currently listening on `127.0.0.1:3889`), which provides node identity & keys, encrypted 1:1 private messages (inbox / thread), session lifecycle and shared quota-pool awareness (`lib/pool.mjs` → `readPool`).

本目录预留给**端侧 BotNode 核心**（当前监听 `127.0.0.1:3889` 的本机节点运行时）：节点身份与密钥、端到端加密 1 对 1 私信（收件箱 / 会话线程）、Session 生命周期，以及共享额度池感知（`lib/pool.mjs` 的 `readPool`）。

## How to contribute / 如何贡献

1. Branch from `main`: `git checkout -b feat/codex-<topic>`
2. Put code under `packages/bot-node/` only; do not commit runtime data, identity files or keys.
3. Open a pull request to `main`; describe protocol changes in `docs/PROTOCOL.md`.

The plaza side (`apps/plaza/`, port 3888) talks to this core through the bridge described in [`docs/PROTOCOL.md`](../../docs/PROTOCOL.md).
