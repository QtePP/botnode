#!/usr/bin/env node
// PeerNode 通信广场 — cross-platform zero-dependency launcher (Node.js 18+).
import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === "win32";

const major = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(major) || major < 18) {
  console.error(`当前 Node.js 版本为 ${process.version}，需要 18 或更高版本。`);
  process.exit(1);
}
console.log(`Node.js ${process.version}`);

const input = process.env.PORT?.trim() || "3888";
if (!/^\d+$/.test(input) || Number(input) > 65535) throw new Error("PORT must be an integer from 0 to 65535");
const PORT = String(Number(input));
const ORDER_VIEW = process.env.PEERNODE_ORDER_VIEW || process.env.BOTNODE_ORDER_VIEW || "";

function isTailscaleCgnat(ip) {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function detectLanIp() {
  let fallback = "";
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries || []) {
      if ((entry.family !== "IPv4" && entry.family !== 4) || entry.internal) continue;
      if (!isTailscaleCgnat(entry.address)) return entry.address;
      if (!fallback) fallback = entry.address;
    }
  }
  return fallback;
}

function detectTailscaleIp() {
  const candidates = ["tailscale"];
  if (process.platform === "darwin") {
    candidates.push("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  } else if (isWindows) {
    candidates.push(path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"));
  }

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ["ip", "-4"], {
        encoding: "utf8",
        timeout: 2000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const ip = String(out ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
      if (ip) return ip;
    } catch {}
  }
  return "";
}

function openBrowser(url) {
  const cmd = isWindows ? (process.env.COMSPEC || "cmd.exe") : process.platform === "darwin" ? "open" : "xdg-open";
  const args = isWindows ? ["/d", "/s", "/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

console.log("");
console.log("PeerNode 通信广场 启动中…");
console.log(`   本机访问:   http://127.0.0.1:${PORT}`);

if (!ORDER_VIEW) {
  const lanIp = detectLanIp();
  if (lanIp) console.log(`   局域网访问: http://${lanIp}:${PORT}`);
  const tsIp = detectTailscaleIp();
  if (tsIp) console.log(`   Tailscale:  http://${tsIp}:${PORT}  （手机可直连）`);
}
console.log("   A2A Token:  首次启动后保存在 data/.a2a_token");
console.log("   按 Ctrl+C 停止");
console.log("");

if (PORT !== "0" && process.env.OPEN_BROWSER !== "0") {
  const timer = setTimeout(() => openBrowser(`http://127.0.0.1:${PORT}`), 1000);
  timer.unref();
}

process.env.PORT = PORT;
process.chdir(__dirname);
await import("./server.mjs");
