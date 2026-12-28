// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { validateHost } from "./remote.js";

const DB_NAME = "my-mate-ade-e2ee-v1";
const DB_VERSION = 1;
const STORE_KEYS = "keys";
const STORE_HOSTS = "hosts";
const KEY_ID = "master";
const LAST_HOST_KEY = "ade.e2ee.lastHost";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** @param {Uint8Array} bytes */
function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** @param {string} b64 */
function fromBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isBrowserVaultAvailable() {
  return Boolean(globalThis.indexedDB && globalThis.crypto?.subtle);
}

function openVaultDb() {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KEYS)) db.createObjectStore(STORE_KEYS);
      if (!db.objectStoreNames.contains(STORE_HOSTS)) db.createObjectStore(STORE_HOSTS, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || Error("无法打开浏览器加密存储。"));
  });
}

function idbBackend() {
  let dbPromise;
  const db = () => (dbPromise ??= openVaultDb());
  const run = async (storeName, mode, fn) => {
    const conn = await db();
    return new Promise((resolve, reject) => {
      const tx = conn.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || Error("浏览器存储读写失败。"));
    });
  };
  return {
    getKey: () => run(STORE_KEYS, "readonly", (s) => s.get(KEY_ID)),
    putKey: (k) => run(STORE_KEYS, "readwrite", (s) => s.put(k, KEY_ID)),
    getHost: (id) => run(STORE_HOSTS, "readonly", (s) => s.get(id)),
    getAllHosts: () => run(STORE_HOSTS, "readonly", (s) => s.getAll()),
    putHost: (row) => run(STORE_HOSTS, "readwrite", (s) => s.put(row)),
    deleteHost: (id) => run(STORE_HOSTS, "readwrite", (s) => s.delete(id)),
    getLastId: () => {
      try { return globalThis.localStorage?.getItem(LAST_HOST_KEY) || ""; } catch { return ""; }
    },
    setLastId: (id) => {
      try {
        if (id) globalThis.localStorage?.setItem(LAST_HOST_KEY, id);
        else globalThis.localStorage?.removeItem(LAST_HOST_KEY);
      } catch { /* ignore private mode quota */ }
    },
  };
}

/**
 * In-memory backend for tests or environments without IndexedDB.
 */
export function memoryVaultBackend() {
  let key = null;
  let lastId = "";
  const hosts = new Map();
  return {
    getKey: async () => key,
    putKey: async (k) => { key = k; },
    getHost: async (id) => hosts.get(id),
    getAllHosts: async () => [...hosts.values()],
    putHost: async (row) => { hosts.set(row.id, row); },
    deleteHost: async (id) => { hosts.delete(id); },
    getLastId: () => lastId,
    setLastId: (id) => { lastId = id || ""; },
  };
}

/**
 * Browser-native E2EE host vault protected by a non-extractable Web Crypto AES-GCM-256 key in IndexedDB.
 * Host secrets are never written to localStorage or exposed as plaintext.
 * @param {{ backend?: ReturnType<typeof memoryVaultBackend>, subtle?: SubtleCrypto }} [options]
 */
export function createBrowserVault(options = {}) {
  const backend = options.backend || idbBackend();
  const subtle = options.subtle || globalThis.crypto.subtle;

  async function masterKey() {
    let key = await backend.getKey();
    if (!key) {
      key = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      await backend.putKey(key);
    }
    return key;
  }

  async function seal(host) {
    const key = await masterKey();
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const plaintext = encoder.encode(JSON.stringify(host));
    const ct = await subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
    return {
      id: host.id,
      name: host.name,
      iv: toBase64(iv),
      ciphertext: toBase64(new Uint8Array(ct)),
      updatedAt: Date.now(),
    };
  }

  async function open(row) {
    if (!row?.iv || !row?.ciphertext) return null;
    try {
      const key = await masterKey();
      const plain = await subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(row.iv) },
        key,
        fromBase64(row.ciphertext)
      );
      return validateHost(JSON.parse(decoder.decode(plain)));
    } catch {
      return null;
    }
  }

  return {
    async saveHost(rawHost) {
      const host = validateHost(rawHost);
      const sealed = await seal(host);
      await backend.putHost(sealed);
      backend.setLastId(host.id);
      return host;
    },
    async getHost(id) {
      if (!id) return null;
      const row = await backend.getHost(id);
      return open(row);
    },
    async listHosts() {
      const rows = (await backend.getAllHosts()) || [];
      const hosts = [];
      for (const row of rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
        const host = await open(row);
        if (host) hosts.push(host);
      }
      return hosts;
    },
    async forgetHost(id) {
      if (!id) return;
      await backend.deleteHost(id);
      if (backend.getLastId() === id) backend.setLastId("");
    },
    lastHostId() {
      return backend.getLastId();
    },
    setLastHostId(id) {
      backend.setLastId(id);
    },
  };
}

/**
 * Extract a `mymate://pair#...` invitation link from pasted text or a URL hash.
 * @param {string} raw
 */
export function extractPairInvite(raw) {
  const text = String(raw || "").trim();
  const idx = text.indexOf("mymate://pair#");
  if (idx >= 0) {
    const match = /^mymate:\/\/pair#[A-Za-z0-9_-]+/.exec(text.slice(idx));
    if (match) return match[0];
  }
  return "";
}

/**
 * Create a PageBridge-compatible adapter backed by the browser E2EE vault.
 * @param {ReturnType<typeof createBrowserVault>} vault
 * @param {{ invite?: string, host?: any }} openingPayload
 * @param {() => void} onHome
 */
export function createBrowserBridge(vault, openingPayload, onHome) {
  return {
    opening() {
      return JSON.stringify(openingPayload);
    },
    async save(hostJson) {
      try {
        await vault.saveHost(JSON.parse(hostJson));
        return true;
      } catch {
        return false;
      }
    },
    forget(hostId) {
      void vault.forgetHost(hostId).catch(() => {});
    },
    home() {
      onHome?.();
    },
    linkState() {},
  };
}
