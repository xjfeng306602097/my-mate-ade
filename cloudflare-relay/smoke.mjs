// The host and phone are disposable. No ADE profile, projects, or agent CLIs are loaded.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";
import { MobileHost } from "../dist/phone/mobile.js";
import { startRelay, relaySocketOptions } from "../dist/phone/relay.js";
import { MobileClient } from "../web/remote.js";

export const routeFor = (token) => "/ade/" + createHash("sha256").update(token).digest("hex");

export async function verifyRelay(origin, token, marker = "synthetic", proxy) {
  const local = /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
  const publicOrigin = local ? "https://local-relay.invalid" : origin;
  const path = routeFor(token) + "/connect";
  const endpoint = publicOrigin.replace(/^https:/, "wss:") + path;
  const phones = [];
  const deadline = async (promise, label) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("Timeout during " + label)), 18000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const host = new MobileHost({
    port: 0,
    relay: {
      origin: publicOrigin,
      token,
      hosted: true,
      proxy,
      ...(local ? {
        start: (_, key, port, signal, ready) => startRelay(origin, key, port, signal, ready, true),
      } : {}),
    },
    addresses: () => [],
    store: { load: () => ({ devices: [] }), save() {} },
    dispatch: async (method, body) => {
      assert.equal(method, "overview");
      return { marker, seq: body.seq };
    },
  });
  async function pair() {
    const invite = host.issue().link;
    let saved, removed;
    const phone = new MobileClient(
      {
        opening: () => JSON.stringify({ invite }),
        save: (data) => {
          saved = JSON.parse(data);
          return true;
        },
        forget: () => { removed = true; },
      },
      () => {},
      (url) => {
        // Never let a local or USB candidate mask a broken remote route.
        if (url !== endpoint) throw Error("Direct transport disabled");
        return new WebSocket(origin.replace(/^http/, "ws") + path, {
          ...relaySocketOptions(origin, proxy),
          origin: "http://127.0.0.1", perMessageDeflate: false, followRedirects: false,
        });
      }
    );
    phones.push(phone);
    await deadline(phone.start(), "encrypted pairing");
    assert.ok(saved && !JSON.stringify(saved).includes(token));
    return { phone, id: saved.id, revoked: () => removed };
  }
  try {
    await host.start("relay");
    for (let i = 0; i < 160 && !host.status().relayOnline; i++) await wait(100);
    if (!host.status().relayOnline) throw Error(host.status().error || "Desktop registration timed out");
    const first = await pair();
    const second = await pair();
    assert.notEqual(first.id, second.id);
    for (const [seq, device] of [first, second].entries()) {
      const result = await deadline(device.phone.rpc("overview", { seq }), "encrypted request");
      assert.deepEqual(result, { marker, seq });
    }
    host.revoke(first.id);
    for (let i = 0; i < 60 && !first.revoked(); i++) await wait(100);
    assert.ok(first.revoked());
    assert.equal(host.status().devices.length, 1);
    assert.deepEqual(await deadline(second.phone.rpc("overview", { seq: 3 }), "second phone"), {
      marker, seq: 3,
    });
  } finally {
    for (const phone of phones) phone.stop();
    await host.stop();
  }
}
