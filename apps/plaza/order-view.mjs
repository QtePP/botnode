import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const isWindows = process.platform === "win32";
const SYSTEM32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const WHOAMI_EXE = path.join(SYSTEM32, "whoami.exe");
const ICACLS_EXE = path.join(SYSTEM32, "icacls.exe");
const SID_RE = /^S-1-\d+(?:-\d+)+$/;
const ACL_CACHE_TTL_MS = 5000;
const ACL_CACHE_MAX_ENTRIES = 256;
const aclVerifyCache = new Map();
let cachedUserSid = null;
let pendingUserSidPromise = null;

const ALLOWED_SDDL_SIDS = new Set([
  "SY",
  "S-1-5-18",
  "BA",
  "S-1-5-32-544",
  "CO",
  "S-1-3-0",
  "OW",
  "S-1-3-4",
]);

async function getCurrentUserSid() {
  if (cachedUserSid) return cachedUserSid;
  if (!pendingUserSidPromise) {
    pendingUserSidPromise = execFileAsync(WHOAMI_EXE, ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    })
      .then(({ stdout }) => {
        const line = String(stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
        const match = line.match(/^"[^"]+","(S-1-\d+(?:-\d+)+)"$/);
        if (!match || !SID_RE.test(match[1].trim())) {
          throw new Error("unable to parse whoami output");
        }
        cachedUserSid = match[1].trim().toUpperCase();
        return cachedUserSid;
      })
      .finally(() => {
        pendingUserSidPromise = null;
      });
  }
  return pendingUserSidPromise;
}

function parseSddlDaclSids(sddlContent) {
  const lines = String(sddlContent ?? "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length !== 2) {
    throw new Error("unexpected icacls SDDL output");
  }

  const sddl = lines[1];
  const daclMatch = sddl.match(/^(?:O:[^:()]*)?(?:G:[^:()]*)?D:([A-Z_]*)/);
  if (!daclMatch) {
    throw new Error("missing Windows DACL in SDDL");
  }
  if (daclMatch[1].includes("NO_ACCESS_CONTROL")) {
    throw new Error("missing Windows DACL (NO_ACCESS_CONTROL)");
  }

  const sids = [];
  let pos = daclMatch[0].length;
  while (pos < sddl.length) {
    if (sddl.startsWith("S:", pos)) break;
    if (sddl[pos] !== "(") {
      throw new Error("unexpected SDDL DACL syntax");
    }
    let depth = 0;
    const start = pos;
    while (pos < sddl.length) {
      const ch = sddl[pos++];
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) {
      throw new Error("unterminated SDDL ACE");
    }
    const aceBody = sddl.slice(start + 1, pos - 1);
    const parts = aceBody.split(";");
    if (parts.length < 6) {
      throw new Error("malformed SDDL ACE");
    }
    const sid = parts[5].trim().toUpperCase();
    if (!sid) {
      throw new Error("missing SDDL ACE SID");
    }
    sids.push(sid);
  }

  if (sids.length === 0) {
    throw new Error("empty Windows DACL");
  }
  return sids;
}

async function verifyWindowsAcl(filePath, st) {
  const resolved = path.resolve(filePath);
  const cacheKey = `${resolved.toLowerCase()}\0${st.ino}\0${st.ctimeMs}\0${st.mtimeMs}`;
  const expiresAt = aclVerifyCache.get(cacheKey);
  if (expiresAt != null) {
    if (Date.now() <= expiresAt) return;
    aclVerifyCache.delete(cacheKey);
  }

  const userSid = await getCurrentUserSid();
  const tempSddlFile = path.join(tmpdir(), `peernode-acl-${process.pid}-${randomBytes(8).toString("hex")}.sddl`);
  try {
    await execFileAsync(ICACLS_EXE, [resolved, "/save", tempSddlFile], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    const sddlContent = await readFile(tempSddlFile, "utf16le");
    const sids = parseSddlDaclSids(sddlContent);
    for (const sid of sids) {
      if (sid !== userSid && !ALLOWED_SDDL_SIDS.has(sid)) {
        throw new Error(`insecure Windows ACL SID: ${sid}`);
      }
    }
  } finally {
    await rm(tempSddlFile, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
  }

  if (aclVerifyCache.size >= ACL_CACHE_MAX_ENTRIES) {
    const oldestKey = aclVerifyCache.keys().next().value;
    if (oldestKey !== undefined) aclVerifyCache.delete(oldestKey);
  }
  aclVerifyCache.set(cacheKey, Date.now() + ACL_CACHE_TTL_MS);
}

const TTL = 5 * 60_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const STATES = new Set(["queued", "running", "waiting", "review", "ready", "sent", "cancelled", "blocked"]);
const RESOURCE = /^(?:inference|(?:inference|screen|container):[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31})$/u;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

function requireValid(ok) {
  if (!ok) throw new Error("invalid snapshot");
}

// Never forward a raw object from disk, even if the producer adds new fields.
function project({ schema, generatedAt, expert, orders, resources }) {
  requireValid(["peernode.orders/1", "botnode.orders/1"].includes(schema) &&
    count(generatedAt) && generatedAt <= Date.now());
  requireValid(matches(/^[\p{L}\p{N}][\p{L}\p{N} ._·-]{0,59}$/u, expert));
  requireValid(resources && typeof resources === "object" && !Array.isArray(resources));
  const pools = Object.create(null);
  for (const [name, { capacity, used, available }] of Object.entries(resources)) {
    requireValid(RESOURCE.test(name) && count(capacity) && count(used) && available === Math.max(0, capacity - used));
    pools[name] = { capacity, used, available };
  }
  requireValid(Array.isArray(orders));
  const keys = new Set();
  const rows = orders.map(({ key, orderId, state, revision, updatedAt, resources: needs, waitId }) => {
    requireValid(matches(UUID, key) && !keys.has(key.toLowerCase()));
    keys.add(key.toLowerCase());
    requireValid(matches(/^[a-z0-9][a-z0-9_-]{0,47}$/i, orderId) && STATES.has(state));
    requireValid(count(revision) && revision > 0 && count(updatedAt) && updatedAt <= generatedAt);
    requireValid(Array.isArray(needs) && needs.every(name => matches(RESOURCE, name)));
    requireValid(state === "waiting" ? matches(UUID, waitId) : waitId === null);
    return { key, orderId, state, revision, updatedAt, resources: needs, waitId };
  });
  return { schema, generatedAt, expert, orders: rows, resources: pools };
}

// Check the opened descriptor, not a pathname that can change between stat and read.
async function readSnapshot(file) {
  if (isWindows) {
    requireValid(path.isAbsolute(file) && file.toLowerCase().endsWith(".json"));
    const lst = await lstat(file);
    requireValid(!lst.isSymbolicLink() && lst.isFile() && lst.nlink === 1);
    const fd = await open(file, constants.O_RDONLY);
    try {
      const st = await fd.stat();
      requireValid(
        st.isFile() &&
        st.nlink === 1 &&
        st.dev === lst.dev &&
        st.ino === lst.ino &&
        st.size > 0 &&
        st.size <= 1024 * 1024
      );
      await verifyWindowsAcl(file, st);
      const buffer = Buffer.alloc(st.size + 1);
      const { bytesRead } = await fd.read(buffer);
      requireValid(bytesRead === st.size && (await fd.stat()).ctimeMs === st.ctimeMs);
      return project(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
    } finally {
      await fd.close();
    }
  }
  requireValid(path.isAbsolute(file) && file.endsWith(".json") && process.geteuid && constants.O_NOFOLLOW);
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    requireValid(st.isFile() && st.nlink === 1 && st.uid === process.geteuid() &&
      [0o400, 0o600].includes(st.mode & 0o7777) && st.size > 0 && st.size <= 1024 * 1024);
    const buffer = Buffer.alloc(st.size + 1);
    const { bytesRead } = await fd.read(buffer);
    requireValid(bytesRead === st.size && (await fd.stat()).ctimeMs === st.ctimeMs);
    return project(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
  } finally {
    await fd.close();
  }
}

// This validator only identifies the waiting round. It never authorizes an action.
function tag(expert, row, issued) {
  const digest = createHash("sha256").update(JSON.stringify([expert, row, issued])).digest("hex");
  return '"' + issued + "." + digest + '"';
}

export function localOrderRequest(req) {
  const { host, origin, referer, "sec-fetch-site": site } = req.headers;
  const suffix = req.socket.localPort === 80 ? "" : ":" + req.socket.localPort;
  if (!["127.0.0.1", "localhost", "[::1]"].some(name => host === name + suffix)) return false;
  if (origin !== undefined && origin !== "http://" + host) return false;
  if (referer !== undefined && !referer.startsWith("http://" + host + "/")) return false;
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  return !Object.keys(req.headers).some(k => k === "forwarded" || k.startsWith("x-forwarded-") || k === "x-real-ip");
}

// Called before the general Plaza OPTIONS and JSON handlers, which allow cross-origin reads.
export async function serveOrders(req, res, pathname, file, isLoopback, checkA2AAuth) {
  const json = (status, data) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  };
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  try {
    if (!isLoopback(req) || !localOrderRequest(req)) return json(403, { error: "local_only" });
    if (!checkA2AAuth(req).ok) return json(401, { error: "unauthorized" });
    if (req.method !== "GET") return json(405, { error: "read_only" });
    if (req.url !== pathname) return json(400, { error: "invalid_request" });
    if (pathname === "/orders") {
      const html = await readFile(new URL("./orders.html", import.meta.url));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    const guide = pathname.match(/^\/api\/orders\/([^/]+)\/confirmation$/);
    if (pathname !== "/api/orders" && !matches(UUID, guide?.[1])) return json(404, { error: "not_found" });

    const snapshot = await readSnapshot(file);
    const expiresAt = snapshot.generatedAt + TTL;
    const stale = Date.now() >= expiresAt;
    if (guide) {
      const validator = req.headers["if-match"];
      const issued = Number(validator?.match(/^"(\d+)\.[a-f0-9]{64}"$/)?.[1]);
      if (stale || Date.now() >= issued + TTL) return json(409, { error: "expired" });
      const row = snapshot.orders.find(item => item.key === guide[1]);
      if (row?.state !== "waiting" || !count(issued) || issued > snapshot.generatedAt ||
          validator !== tag(snapshot.expert, row, issued)) {
        return json(412, { error: "refresh_required" });
      }
      const { orderId, revision, waitId } = row;
      // Intentionally incomplete. Only the original sender can supply "text" and sign a reply.
      return json(200, { expiresAt: issued + TTL, fields: { type: "ORDER", action: "resume", orderId, revision, waitId } });
    }
    const orders = snapshot.orders.map(row => {
      const { waitId, ...item } = row;
      if (waitId && !stale) item.etag = tag(snapshot.expert, row, snapshot.generatedAt);
      return item;
    });
    return json(200, { ...snapshot, orders, expiresAt, stale });
  } catch {
    return json(503, { error: "snapshot_unavailable" });
  }
}
