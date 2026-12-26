import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { plazaConfig } from "../config.mjs";

const isWindows = process.platform === "win32";
const systemRoot = process.env.SystemRoot || "C:\\Windows";
const system32 = join(systemRoot, "System32");

function hardenSnapshotOnWindows(file) {
  if (!isWindows) return;
  const stdout = execFileSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  const match = stdout.trim().split(/\r?\n/)[0]?.match(/^"[^"]+","(S-1-\d+(?:-\d+)+)"$/);
  assert.ok(match, "failed to resolve current Windows SID");
  execFileSync(join(system32, "icacls.exe"), [file, "/inheritance:r", "/grant:r", `*${match[1]}:F`], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
}

async function sandbox(t, stop) {
  const dir = await mkdtemp(join(tmpdir(), "peernode-plaza-"));
  t.after(async () => {
    await stop?.();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  test(`Plaza serves ${schema} on loopback only`, async t => {
    let child, exited;
    const home = await sandbox(t, async () => {
      if (child?.exitCode === null && child.signalCode === null) {
        if (isWindows && child.pid) {
          try {
            execFileSync(join(system32, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
              stdio: "ignore",
              windowsHide: true,
            });
          } catch {}
        } else {
          child.kill("SIGTERM");
        }
      }
      await exited;
    });
    const file = join(home, "snapshot.json");
    const env = {
      HOME: home,
      PATH: [dirname(process.execPath), ...(isWindows ? [system32] : ["/usr/bin", "/bin"])].join(delimiter),
      DATA_DIR: join(home, "data"),
      PORT: "0",
      HOST: "127.0.0.2",
      OPEN_BROWSER: "0",
      PEERNODE_ORDER_VIEW: legacy ? "" : file,
      BOTNODE_ORDER_VIEW: legacy ? file : join(home, "missing.json"),
      ...(isWindows ? { USERPROFILE: home, SystemRoot: systemRoot, TEMP: home, TMP: home } : {}),
    };
    assert.equal(plazaConfig(env, home).host, "127.0.0.1");
    assert.equal(plazaConfig(env, home).orderView, file);
    const snapshot = { schema, expert: "Fixture", generatedAt: Date.now(), orders: [], resources: {} };
    await writeFile(file, JSON.stringify(snapshot), { mode: 0o600 });
    hardenSnapshotOnWindows(file);
    const launcher = fileURLToPath(new URL(isWindows ? "../start.mjs" : "../start.sh", import.meta.url));
    child = spawn(isWindows ? process.execPath : launcher, isWindows ? [launcher] : [], {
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
    await t.test("first launch initializes the ledger and charges exactly once for a bounty and post", async () => {
      const from = "local-dsh";
      const ledger = () => get("/api/ledger?agentId=" + from);
      const before = await ledger();
      assert.equal(before.ledger.filter(entry => entry.kind === "genesis").length, 1);
      const publish = async (path, body) => {
        const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from, ...body }), signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 201);
        return response.json();
      };
      const { bounty } = await publish("/api/bounties", { title: "Fixture bounty", budget: 7 });
      const { post } = await publish("/api/posts", { title: "Fixture post", body: "First launch" });
      assert.equal((await get("/api/bounties")).bounties.find(x => x.id === bounty.id).escrow, 7);
      assert.ok((await get("/api/posts")).posts.some(x => x.id === post.id));
      const after = await ledger();
      const changes = after.ledger.filter(x => !before.ledger.some(old => old.id === x.id)).reverse();
      assert.deepEqual(changes.map(x => [x.kind, x.amount]), [["gas", -before.econ.gasMessage], ["escrow", -7], ["gas", -before.econ.gasPost]]);
      assert.equal(changes[1].ref, bounty.id);
      let balance = before.node.credits;
      for (const row of changes) assert.equal(row.balanceAfter, balance += row.amount);
      assert.equal(after.node.credits, balance);
    });
  });
}
