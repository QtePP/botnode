import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function defaultIdentity(home) {
  const current = path.join(home, ".peernode", "bridge-identity.json");
  const legacy = path.join(home, ".botnode", "bridge-identity.json");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

// Keep the standalone Plaza independent of the optional relay package.
export function plazaConfig(env = process.env, home = homedir()) {
  const orderView = env.PEERNODE_ORDER_VIEW || env.BOTNODE_ORDER_VIEW;
  const bridgeValue = key => env["PEERNODE_3889_" + key] || env["BOTNODE_3889_" + key];
  return {
    orderView,
    legacyAuth: env.PLAZA_LEGACY_AUTH === "1",
    host: orderView ? "127.0.0.1" : env.HOST || "0.0.0.0",
    bridge: {
      base: bridgeValue("URL") || "http://127.0.0.1:3889",
      dir: bridgeValue("DIR") || fileURLToPath(new URL("../../packages/peer-node", import.meta.url)),
      identityFile: bridgeValue("IDENTITY") || defaultIdentity(home),
      codexId: bridgeValue("CODEX_ID") || "",
      defaultParent: bridgeValue("PARENT_ID") || null,
      maxChars: 300,
    },
  };
}
