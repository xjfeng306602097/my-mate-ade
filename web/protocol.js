// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Shared by Electron's main process and the packaged Android app.
// Each connection has fresh ephemeral ECDH keys. The 256-bit out-of-band
// pairing secret authenticates both ends. No invitation or device key is
// transmitted in an unencrypted WebSocket frame.
const encoder = new TextEncoder(),
  decoder = new TextDecoder("utf-8", { fatal: true });
export function encode64(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function decode64(text) {
  if (typeof text !== "string" || !/^[a-zA-Z0-9_-]{1,5000}$/.test(text)) throw Error("编码格式错误");
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}
export async function ephemeral() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { key: encode64(await crypto.subtle.exportKey("raw", pair.publicKey)), privateKey: pair.privateKey };
}
function counter() {
  let seq = 0n;
  return () => {
    if (seq >= 2n ** 32n) throw Error("需要重新连接");
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, seq++);
    return iv;
  };
}
export async function channel(role, local, peer, id, secret) {
  const salt = decode64(secret);
  if (salt.length !== 32 || typeof peer !== "string" || peer.length !== 87) throw Error("无效的连接凭据");
  const remote = await crypto.subtle.importKey(
    "raw",
    decode64(peer),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: remote }, local.privateKey, 256);
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const [app, host] = role === "app" ? [local.key, peer] : [peer, local.key];
  const derive = (direction) =>
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: encoder.encode(JSON.stringify(["MyMate-ADE/1", id, app, host, direction])),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  const [write, read] = await Promise.all([derive(role), derive(role === "app" ? "host" : "app")]);
  const send = counter(),
    receive = counter();
  return {
    seal: (value) =>
      crypto.subtle.encrypt({ name: "AES-GCM", iv: send() }, write, encoder.encode(JSON.stringify(value))),
    async open(data) {
      const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: receive() }, read, data);
      return JSON.parse(decoder.decode(bytes));
    },
  };
}
