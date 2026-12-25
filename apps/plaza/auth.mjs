import crypto from "node:crypto";
import {
  createIdentity,
  publicIdentity,
  seal,
  signRequest,
  unseal,
  validateSealed,
  verifyIdentity,
  verifyRequest,
} from "../../packages/peer-node/web/identity.js";
import { legacyProtocol, protocol } from "../../packages/peer-node/web/protocol.js";

export {
  createIdentity,
  legacyProtocol,
  protocol,
  publicIdentity,
  seal,
  signRequest,
  unseal,
  validateSealed,
  verifyIdentity,
  verifyRequest,
};

export function sha256Base64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ""), "utf8");
  return crypto.createHash("sha256").update(buf).digest("base64url");
}

export class NonceStore {
  constructor(maxSize = 50000) {
    this.seen = new Map();
    this.maxSize = maxSize;
  }
  sweep(now = Date.now()) {
    for (const [nonce, expires] of this.seen) {
      if (expires <= now) this.seen.delete(nonce);
    }
  }
  consume(nonce, expiresAt, now = Date.now()) {
    if (this.seen.size > this.maxSize) this.sweep(now);
    const existing = this.seen.get(nonce);
    if (existing && existing > now) return false;
    this.seen.set(nonce, expiresAt);
    return true;
  }
}

export function extractSignedHeader(req) {
  const auth = req.headers["authorization"];
  if (typeof auth === "string") {
    const m = auth.match(/^PeerNode\s+(\S+)$/i);
    if (m) return m[1].trim();
  }
  const sig = req.headers["x-peernode-signature"];
  if (typeof sig === "string" && sig.trim()) return sig.trim();
  return null;
}

export async function verifyPlazaSignedCompact({
  compact,
  serverId,
  lookupByNodeId,
  nonceStore,
  method,
  pathname,
  rawBody,
  now = Date.now(),
}) {
  let request;
  try {
    request = await verifyRequest(compact, serverId, lookupByNodeId, now);
  } catch (e) {
    const err = new Error(e?.message || "ES256 请求签名校验失败");
    err.status = 401;
    throw err;
  }
  if (!nonceStore.consume(request.nonce, request.at + 120_000, now)) {
    const err = new Error("请求重放：nonce 已被使用");
    err.status = 401;
    throw err;
  }
  const body = request.body || {};
  if (body.method !== undefined && method && String(body.method).toUpperCase() !== String(method).toUpperCase()) {
    const err = new Error("签名方法与请求不匹配");
    err.status = 401;
    throw err;
  }
  if (body.path !== undefined && pathname && body.path !== pathname) {
    const err = new Error("签名路径与请求不匹配");
    err.status = 401;
    throw err;
  }
  if (body.bodyHash !== undefined && rawBody !== undefined) {
    const actual = sha256Base64Url(rawBody);
    if (body.bodyHash !== actual) {
      const err = new Error("请求体摘要与签名不匹配");
      err.status = 401;
      throw err;
    }
  }
  return request;
}
