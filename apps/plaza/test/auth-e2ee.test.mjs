import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createIdentity, publicIdentity, seal, signRequest, unseal } from "../auth.mjs";

const entry = fileURLToPath(new URL("../server.mjs", import.meta.url));
const sha256 = (s) => createHash("sha256").update(String(s ?? ""), "utf8").digest("base64url");

async function startPlaza(t, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), "peernode-plaza-auth-"));
  const dataDir = join(dir, "data");
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const child = spawn(process.execPath, [entry], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: dir, HOST: "127.0.0.1", PORT: String(port), DATA_DIR: dataDir, ...extraEnv },
  });
  const exited = once(child, "close");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  };
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const [line] = await Promise.race([once(child.stdout, "data", { signal: AbortSignal.timeout(5000) }), exited]);
  assert.ok(Buffer.isBuffer(line) && line.toString().includes(`127.0.0.1:${port}`), "plaza failed to start");
  const base = `http://127.0.0.1:${port}`;
  const info = await (await fetch(`${base}/api/auth/info`)).json();

  async function req(path, { method = "GET", body, signer, headers = {}, rawCompact } = {}) {
    const url = new URL(path, base);
    const hdrs = { ...headers };
    let payload;
    if (rawCompact) {
      hdrs["Content-Type"] = "application/jose";
      payload = rawCompact;
    } else if (body !== undefined) {
      hdrs["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    if (signer && !rawCompact) {
      const claim = { op: method === "GET" ? "read" : "write", method, path: url.pathname };
      if (payload !== undefined) claim.bodyHash = sha256(payload);
      hdrs["Authorization"] = `PeerNode ${await signRequest(signer, info.serverId, claim)}`;
    }
    const res = await fetch(url, { method, headers: hdrs, body: payload, redirect: "error", signal: AbortSignal.timeout(5000) });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, res };
  }

  async function register(agentId, identity, extra = {}) {
    const compact = await signRequest(identity, info.serverId, { op: "join", identity: publicIdentity(identity), agentId, ...extra });
    return req("/api/auth/register", { method: "POST", rawCompact: compact });
  }

  return { dir, dataDir, base, info, req, register, stop };
}

test("Gap 1: unauthenticated /api/state, /api/envelopes, ?viewer= spoofing and loopback never leak envelope/encrypted plaintext", async (t) => {
  const { req } = await startPlaza(t);

  const a2aInfo = await req("/api/a2a/info");
  assert.equal(a2aInfo.status, 200);
  assert.equal(a2aInfo.data.token, null);
  assert.equal(a2aInfo.data.tokenVisible, false);
  assert.equal(a2aInfo.data.authMode, "es256");

  const st = await req("/api/state");
  assert.equal(st.status, 200);
  assert.equal(st.data.viewer, null);
  const envMsgs = st.data.messages.filter((m) => m.visibility === "envelope");
  assert.ok(envMsgs.length > 0, "seeded envelope messages expected");
  for (const m of envMsgs) {
    assert.equal(m.redacted, true);
    assert.ok(m.id && m.senderId && m.subject && m.createdAt && m.visibility === "envelope");
    assert.equal(m.sealed, undefined);
    assert.equal(m.cipher, undefined);
    assert.ok(!m.text.includes("mcp_servers.computer-use.type is ignored"), "envelope body leaked on loopback /api/state");
  }

  for (const p of ["/api/state?viewer=local-codex", "/api/envelopes?viewer=local-codex", "/api/messages?viewer=local-codex"]) {
    const r = await req(p);
    assert.equal(r.status, 200);
    const list = r.data.messages || r.data.envelopes;
    for (const m of list.filter((x) => x.visibility !== "public")) {
      assert.equal(m.redacted, true, `spoofed viewer leaked body on ${p}`);
      assert.ok(!m.text.includes("mcp_servers.computer-use.type is ignored"));
    }
  }

  assert.equal((await req("/api/a2a/envelopes")).status, 401);
  assert.equal((await req("/api/a2a/inbox/human-nika")).status, 401);
});

test("Gap 2: ES256 identity binding, anti-spoofing senderId rejection, replay rejection, and client-side E2EE JWE", async (t) => {
  const { dataDir, base, info, req, register, stop } = await startPlaza(t);
  const alice = await createIdentity();
  const bob = await createIdentity();
  const charlie = await createIdentity();
  const impostor = await createIdentity();

  assert.equal((await req("/api/envelopes", { method: "POST", body: { from: "human-nika", text: "hi", visibility: "public" } })).status, 401);
  assert.equal((await req("/api/a2a/envelopes", { method: "POST", body: { from: "human-nika", text: "hi", visibility: "public" } })).status, 401);

  assert.equal((await register("human-nika", alice)).status, 200);
  assert.equal((await register("local-dsh", bob)).status, 200);
  assert.equal((await register("local-codex", charlie)).status, 200);
  assert.equal((await register("human-nika", impostor)).status, 409);

  // Forged senderId rejected with 403
  assert.equal((await req("/api/envelopes", { method: "POST", signer: alice, body: { from: "local-dsh", text: "forged", visibility: "public" } })).status, 403);

  // Nonce replay rejected with 401
  const rawBody = JSON.stringify({ from: "human-nika", text: "replay-check", visibility: "public" });
  const compact = await signRequest(alice, info.serverId, { op: "write", method: "POST", path: "/api/envelopes", bodyHash: sha256(rawBody) });
  assert.equal((await fetch(`${base}/api/envelopes`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `PeerNode ${compact}` }, body: rawBody })).status, 201);
  assert.equal((await fetch(`${base}/api/envelopes`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `PeerNode ${compact}` }, body: rawBody })).status, 401);

  // Plaintext envelope/encrypted rejected in default secure mode
  assert.equal((await req("/api/envelopes", { method: "POST", signer: alice, body: { to: ["local-dsh"], text: "plain-env", visibility: "envelope" } })).status, 400);
  assert.equal((await req("/api/envelopes", { method: "POST", signer: alice, body: { to: ["local-dsh"], text: "plain-dm", visibility: "encrypted" } })).status, 400);

  // SSE listener verifies no plaintext or JWE ciphertext broadcast
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${base}/api/stream`, { signal: sseAbort.signal });
  const sseReader = sseRes.body.getReader();
  const sseDec = new TextDecoder();
  let sseBuf = "";
  const readSse = (async () => {
    try { while (true) { const { value, done } = await sseReader.read(); if (done) break; sseBuf += sseDec.decode(value, { stream: true }); } } catch {}
  })();

  const envSecret = "ENV-SECRET-" + randomUUID();
  const dmSecret = "DM-SECRET-" + randomUUID();
  const sealedEnv = await seal(envSecret, [publicIdentity(alice), publicIdentity(bob)]);
  const sealedDm = await seal(dmSecret, [publicIdentity(alice), publicIdentity(bob)]);

  const sentEnv = await req("/api/envelopes", {
    method: "POST", signer: alice,
    body: { to: ["local-dsh"], visibility: "envelope", subject: "公开封面主题", reason: "测试端到端", sealed: sealedEnv },
  });
  assert.equal(sentEnv.status, 201);
  assert.equal(sentEnv.data.envelope.e2ee, true);

  const sentDm = await req("/api/a2a/envelopes", {
    method: "POST", signer: alice,
    body: { to: ["local-dsh"], visibility: "encrypted", sealed: sealedDm },
  });
  assert.equal(sentDm.status, 201);
  assert.equal(sentDm.data.envelope.e2ee, true);

  await new Promise((r) => setTimeout(r, 150));
  sseAbort.abort();
  await readSse;
  assert.ok(!sseBuf.includes(envSecret) && !sseBuf.includes(dmSecret), "SSE leaked E2EE plaintext");
  assert.ok(!sseBuf.includes(sealedEnv.ciphertext) && !sseBuf.includes(sealedDm.ciphertext), "SSE leaked JWE ciphertext");

  // Bob unseals both client-side
  const bobEnv = await req(`/api/envelopes/${sentEnv.data.envelope.id}`, { signer: bob });
  assert.equal(await unseal(bobEnv.data.envelope.sealed, bob), envSecret);
  const bobDm = await req(`/api/a2a/envelopes/${sentDm.data.envelope.id}`, { signer: bob });
  assert.equal(await unseal(bobDm.data.envelope.sealed, bob), dmSecret);

  // Inbox isolation
  const bobInbox = await req("/api/a2a/inbox/local-dsh", { signer: bob });
  assert.equal(bobInbox.status, 200);
  assert.ok(bobInbox.data.items.some((it) => it.message.id === sentDm.data.envelope.id && it.message.sealed));
  assert.equal((await req("/api/a2a/inbox/local-dsh", { signer: charlie })).status, 403);

  // Non-participant Charlie sees cover only
  const charlieEnv = await req(`/api/envelopes/${sentEnv.data.envelope.id}`, { signer: charlie });
  assert.equal(charlieEnv.data.envelope.subject, "公开封面主题");
  assert.equal(charlieEnv.data.envelope.redacted, true);
  assert.equal(charlieEnv.data.envelope.sealed, undefined);
  const charlieDm = await req(`/api/a2a/envelopes/${sentDm.data.envelope.id}`, { signer: charlie });
  assert.equal(charlieDm.data.envelope.redacted, true);
  assert.equal(charlieDm.data.envelope.sealed, undefined);

  // Server persistence has zero plaintext and no .plaza_key cipher
  await stop();
  const stateJson = await readFile(join(dataDir, "state.json"), "utf8");
  const eventsLog = await readFile(join(dataDir, "events.jsonl"), "utf8");
  assert.ok(!stateJson.includes(envSecret) && !stateJson.includes(dmSecret));
  assert.ok(!eventsLog.includes(envSecret) && !eventsLog.includes(dmSecret));
  const storedDm = JSON.parse(stateJson).messages.find((m) => m.id === sentDm.data.envelope.id);
  assert.equal(storedDm.cipher, undefined);
  assert.ok(storedDm.sealed?.ciphertext);
});

test("Legacy compatibility switch (PLAZA_LEGACY_AUTH=1) allows opt-in migration without loopback wildcard", async (t) => {
  const { dataDir, req } = await startPlaza(t, { PLAZA_LEGACY_AUTH: "1" });
  const token = (await readFile(join(dataDir, ".a2a_token"), "utf8")).trim();
  const secret = "LEGACY-MIGRATION-" + randomUUID();
  const sent = await req("/api/a2a/envelopes", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: { from: "human-nika", to: ["local-dsh"], text: secret, visibility: "encrypted" },
  });
  assert.equal(sent.status, 201);

  const noViewer = await req(`/api/envelopes/${sent.data.envelope.id}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(noViewer.data.envelope.redacted, true);
  assert.ok(!noViewer.data.envelope.text.includes(secret));

  const withViewer = await req(`/api/envelopes/${sent.data.envelope.id}?viewer=human-nika`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(withViewer.data.envelope.text, secret);
});
