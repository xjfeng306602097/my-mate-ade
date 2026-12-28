import { serveMultiTenantRelay, serveRelay, validRelayToken } from "../dist/phone/relay.js";

const argv = process.argv.slice(2);
const hostedMode =
  argv.includes("--hosted") ||
  argv.includes("--multi-tenant") ||
  String(process.env.MY_MATE_ADE_RELAY_MODE || "").trim().toLowerCase() === "hosted";
const port = Number(process.env.MY_MATE_ADE_RELAY_PORT ?? "6387");
const bindHost = String(process.env.MY_MATE_ADE_RELAY_HOST ?? "127.0.0.1").trim() || "127.0.0.1";

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("Choose a valid MY_MATE_ADE_RELAY_PORT between 1 and 65535.");
  process.exitCode = 1;
} else if (hostedMode) {
  const publicRegistration = process.env.ADE_PUBLIC_REGISTRATION === "true";
  const allowedHosts = String(process.env.ADE_ALLOWED_HOSTS || "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => /^[a-f0-9]{64}$/.test(entry));
  const allowedOrigins = String(process.env.ADE_ALLOWED_ORIGINS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const rateLimitPerMinute = Number(process.env.MY_MATE_ADE_RELAY_RATE_LIMIT ?? "60");
  const maxHosts = Number(process.env.MY_MATE_ADE_RELAY_MAX_HOSTS ?? "256");
  const trustProxy = process.env.MY_MATE_ADE_RELAY_TRUST_PROXY === "true";

  if (!publicRegistration && !allowedHosts.length) {
    console.error(
      "Multi-tenant hosted relay requires ADE_PUBLIC_REGISTRATION=true or ADE_ALLOWED_HOSTS=<64-hex sha256 hostId,...>."
    );
    process.exitCode = 1;
  } else {
    const control = new AbortController();
    const server = serveMultiTenantRelay(port, control.signal, {
      host: bindHost,
      publicRegistration,
      allowedHosts,
      allowedOrigins: allowedOrigins.length ? allowedOrigins : undefined,
      rateLimitPerMinute: Number.isInteger(rateLimitPerMinute) && rateLimitPerMinute > 0 ? rateLimitPerMinute : 60,
      maxHosts: Number.isInteger(maxHosts) && maxHosts > 0 ? maxHosts : 256,
      trustProxy,
    });
    server.once("error", () => {
      console.error("Cannot run the multi-tenant ADE relay. Check the local host/port.");
      control.abort();
      process.exitCode = 1;
    });
    server.once("listening", () => {
      console.log(
        `ADE multi-tenant WSS relay listening on ${bindHost}:${port} ` +
        `(${publicRegistration ? `public registration, rate=${rateLimitPerMinute}/min` : `allowlist=${allowedHosts.length} host(s)`}, ` +
        `maxHosts=${maxHosts}, trustProxy=${trustProxy}). ` +
        `Proxy /ade/ WebSocket upgrades and /healthz via HTTPS (Nginx/Caddy).`
      );
    });
    process.once("SIGTERM", () => control.abort());
    process.once("SIGINT", () => control.abort());
  }
} else {
  const token = process.env.MY_MATE_ADE_RELAY_TOKEN;
  if (!validRelayToken(token)) {
    console.error(
      "Set MY_MATE_ADE_RELAY_TOKEN to a random base64url key (32–256 characters), " +
      "or run with --hosted (or MY_MATE_ADE_RELAY_MODE=hosted) for multi-tenant WSS mode."
    );
    process.exitCode = 1;
  } else {
    const control = new AbortController();
    const server = serveRelay(token, port, control.signal);
    server.once("error", () => {
      console.error("Cannot run the ADE relay. Check the local port.");
      control.abort();
      process.exitCode = 1;
    });
    server.once("listening", () => {
      console.log(
        "ADE relay listening on 127.0.0.1:" + port + ". Forward WebSocket upgrades under /ade/ via HTTPS."
      );
    });
    process.once("SIGTERM", () => control.abort());
    process.once("SIGINT", () => control.abort());
  }
}
