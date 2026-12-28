// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Both ends relay the original ADE WebSocket messages. The MQTT envelope is
// version, kind, packet sequence (u32), bytes remaining including this chunk
// (u32), then up to 64 KiB. A close is ordered behind all prior ciphertext.
const header = 10, chunk = 64 * 1024, timeout = 15000;
const text = 1, binary = 2, close = 3, denied = 4;
const requestLimit = 768 * 1024, responseLimit = 32 * 1024 * 1024;
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function read(packet, limit) {
  if (!(packet instanceof Uint8Array) || packet.length < header || packet[0] !== 1) return;
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const kind = packet[1], sequence = view.getUint32(2), remaining = view.getUint32(6);
  if (kind < text || kind > denied || remaining > limit || (kind >= close && remaining)) return;
  if (packet.length !== header + Math.min(remaining, chunk)) return;
  return { kind, sequence, remaining, bytes: packet.subarray(header) };
}

export function isEmqxHello(packet) {
  const first = read(packet, 800);
  return first?.kind === text && first.sequence === 0 && first.remaining > 0;
}

export function emqxFrames(role, handlers) {
  const incoming = role === "host" ? requestLimit : responseLimit;
  const outgoing = role === "host" ? responseLimit : requestLimit;
  const pending = new Map(), queue = [], inFlight = new Set();
  let next = 0, serial = 0, buffered = 0, closing = 0, stopped = false;
  let partial, gapTimer;

  function destroy() {
    stopped = true;
    clearTimeout(gapTimer);
    for (const timer of inFlight) clearTimeout(timer);
    inFlight.clear();
    queue.length = buffered = 0;
    pending.clear();
    partial = undefined;
  }
  function finish(code) {
    if (stopped) return;
    destroy();
    handlers.close(code);
  }
  const fail = () => finish(1006);

  // Do not give MQTT.js a whole preview to buffer as unacknowledged QoS 1
  // publications. Each packet also has a deadline if the broker goes silent.
  function pump() {
    while (queue.length && inFlight.size < 8) {
      const packet = queue.shift();
      const timer = setTimeout(fail, timeout);
      inFlight.add(timer);
      try {
        handlers.publish(packet, (error) => {
          if (!inFlight.delete(timer)) return;
          clearTimeout(timer);
          if (error) return fail();
          buffered -= packet.length - header;
          if (closing && !queue.length && !inFlight.size) return finish(closing);
          pump();
        });
      } catch {
        return fail();
      }
    }
  }
  function write(kind, bytes) {
    // One large response may cross the backlog threshold. Its ordered close
    // still has to follow it, even if no other messages can be queued.
    if (bytes.length > outgoing || (kind < close && (buffered > 8 * 1024 * 1024 || queue.length > 512)))
      return fail();
    for (let offset = 0; offset < Math.max(1, bytes.length); offset += chunk) {
      if (serial > 0xffffffff) return fail();
      const part = bytes.subarray(offset, offset + chunk);
      const packet = new Uint8Array(header + part.length);
      const view = new DataView(packet.buffer);
      packet[0] = 1;
      packet[1] = kind;
      view.setUint32(2, serial++);
      view.setUint32(6, bytes.length - offset);
      packet.set(part, header);
      queue.push(packet);
    }
    buffered += bytes.length;
    pump();
  }

  function consume({ kind, remaining, bytes }) {
    if (partial && (kind !== partial.kind || remaining !== partial.data.length - partial.offset))
      return fail();
    if (kind >= close) return finish(kind === denied ? 4003 : 1000);
    partial ??= { kind, data: new Uint8Array(remaining), offset: 0 };
    partial.data.set(bytes, partial.offset);
    partial.offset += bytes.length;
    if (partial.offset === partial.data.length) {
      const { data } = partial;
      partial = undefined;
      handlers.message(kind === text ? decoder.decode(data) : data.buffer);
    }
  }
  return {
    get bufferedAmount() {
      return buffered;
    },
    send(data) {
      if (stopped || closing) return;
      if (typeof data === "string") {
        if (data.length > outgoing) return fail();
        write(text, encoder.encode(data));
      } else {
        write(binary, data instanceof Uint8Array ? data : new Uint8Array(data));
      }
    },
    receive(packet) {
      if (stopped) return;
      const part = read(packet, incoming);
      if (!part || part.sequence > next + 32) return fail();
      if (part.sequence < next || pending.has(part.sequence)) return;
      // Duplicates and later packets cannot keep a missing chunk alive.
      if (part.sequence > next) {
        part.bytes = Uint8Array.from(part.bytes);
        pending.set(part.sequence, part);
        gapTimer ??= setTimeout(fail, timeout);
        return;
      }
      clearTimeout(gapTimer);
      gapTimer = undefined;
      try {
        let current = part;
        while (current && !stopped) {
          pending.delete(next++);
          consume(current);
          current = pending.get(next);
        }
      } catch {
        return fail();
      }
      if (partial || pending.size) gapTimer = setTimeout(fail, timeout);
    },
    close(code = 1000) {
      if (stopped || closing) return;
      closing = code === 4003 ? 4003 : 1000;
      write(closing === 4003 ? denied : close, new Uint8Array());
    },
    destroy,
  };
}
