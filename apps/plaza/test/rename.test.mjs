import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { plazaConfig } from "../config.mjs";

async function sandbox(t, stop) {
  const dir = await mkdtemp(join(tmpdir(), "peernode-plaza-"));
  t.after(async () => {
    await stop?.();
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("Plaza resolves the sibling relay and preserves an existing bridge identity", async t => {
  const home = await sandbox(t);
  const current = join(home, ".peernode", "bridge-identity.json");
  const legacy = join(home, ".botnode", "bridge-identity.json");
  assert.equal(plazaConfig({}, home).bridge.dir, fileURLToPath(new URL("../../../packages/peer-node", import.meta.url)));
  assert.equal(plazaConfig({}, home).bridge.identityFile, current);
  for (const file of [legacy, current]) {
    await mkdir(dirname(file));
    await writeFile(file, "{}");
    assert.equal(plazaConfig({}, home).bridge.identityFile, file);
  }
  for (const [field, key] of Object.entries({
    base: "URL", dir: "DIR", identityFile: "IDENTITY", codexId: "CODEX_ID", defaultParent: "PARENT_ID",
  })) {
    const old = { ["BOTNODE_3889_" + key]: "legacy" };
    const updated = { ["PEERNODE_3889_" + key]: "current" };
    assert.equal(plazaConfig(old, home).bridge[field], "legacy");
    assert.equal(plazaConfig(updated, home).bridge[field], "current");
    assert.equal(plazaConfig({ ...updated, ...old }, home).bridge[field], "current");
    assert.equal(plazaConfig({ ...old, ["PEERNODE_3889_" + key]: "" }, home).bridge[field], "legacy");
  }
});

for (const legacy of [false, true]) {
  const schema = legacy ? "botnode.orders/1" : "peernode.orders/1";
  test(`Plaza serves ${schema} on loopback only`, { skip: process.platform === "win32" }, async t => {
    let child, exited;
    const home = await sandbox(t, async () => {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exited;
    });
    const file = join(home, "snapshot.json");
    const env = {
      HOME: home, PATH: dirname(process.execPath) + ":/usr/bin:/bin", DATA_DIR: join(home, "data"),
      PORT: "0", HOST: "127.0.0.2", OPEN_BROWSER: "0",
      PEERNODE_ORDER_VIEW: legacy ? "" : file,
      BOTNODE_ORDER_VIEW: legacy ? file : join(home, "missing.json"),
    };
    assert.equal(plazaConfig(env, home).host, "127.0.0.1");
    assert.equal(plazaConfig(env, home).orderView, file);
    const snapshot = { schema, expert: "Fixture", generatedAt: Date.now(), orders: [], resources: {} };
    await writeFile(file, JSON.stringify(snapshot), { mode: 0o600 });
    child = spawn("/bin/bash", [fileURLToPath(new URL("../start.sh", import.meta.url))], {
      cwd: home, env, stdio: ["ignore", "pipe", "pipe"],
    });
    exited = once(child, "close");
    let error = "";
    child.stderr.on("data", chunk => { error += chunk; });
    const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(5000) });
    let base;
    for await (const line of lines) {
      assert.doesNotMatch(line, /局域网|Tailscale/);
      if (!line.includes("监听")) continue;
      assert.match(line, /监听 127\.0\.0\.1:\d+/);
      base = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
      break;
    }
    assert.ok(base, "isolated Plaza failed to start. " + error);
    const get = async path => {
      const response = await fetch(base + path, { redirect: "error", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await get("/api/health")).edition, "PeerNode V3");
    assert.equal((await get("/api/orders")).schema, schema);
  });
}
