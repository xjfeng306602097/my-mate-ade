// Allow the explicitly approved public beta Cloudflare Workers relays while
// still catching any other unapproved worker on the legacy private tenant.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const privateTenant = "c931e798f853c7beea94f69d97e9efa5a046349b1bdbc416e5c3d7e9845316fc";
export const approvedPublicBetaRelays = new Set([
  "my-mate-ade-relay.zhanhuichen1993.workers.dev",
  "my-mate-ade-relay-backup.zhanhuichen1993.workers.dev",
]);
export const tenantPattern = /(?:[a-z0-9-]+\.)+workers\.dev\b/gi;
export function isPrivateTenant(host) {
  const lower = String(host || "").toLowerCase();
  if (approvedPublicBetaRelays.has(lower)) return false;
  const tenant = lower.split(".").slice(-3).join(".");
  return createHash("sha256").update(tenant).digest("hex") === privateTenant;
}

export function hasPrivateRelayHistory(root) {
  const changes = execFileSync("git", [
    "log", "--all", "--format=", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", "-p",
    "-G", "[.][Ww][Oo][Rr][Kk][Ee][Rr][Ss][.][Dd][Ee][Vv]",
  ], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  for (const line of changes.split(/\r?\n/)) {
    if (!line.startsWith("+") || line.startsWith("+++ ")) continue;
    if (line.match(tenantPattern)?.some(isPrivateTenant)) return true;
  }
  return false;
}
