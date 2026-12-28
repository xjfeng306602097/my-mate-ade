// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "../web/limits.js";
// Only the trusted Electron renderer may seal a pending send. Never expose
// general-purpose safeStorage encryption/decryption to a caller.
type DraftCodec = {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(text: string): Buffer;
  decryptString(bytes: Buffer): string;
};
const scope = "ade-pending-send-v1";
const lifetime = 24 * 60 * 60 * 1000;
export function sendDraft(codec: DraftCodec, body: Record<string,unknown>) {
  const { request_id, draft, sealed, slot } = body;
  if (typeof slot !== "string" || !slot.startsWith("ade.send.v1/") || slot.length>500) return null;
  if (typeof request_id !== "string" || !/^[a-f0-9-]{36}$/.test(request_id)) return null;
  try {
    if (!codec.isEncryptionAvailable() ||
        process.platform === "linux" && codec.getSelectedStorageBackend?.() === "basic_text") return null;
    if (typeof draft === "string" && draft.length > 0 && draft.length <= taskLimit)
      return codec.encryptString(JSON.stringify({scope,slot,request_id,at:Date.now(),draft})).toString("base64");
    if (typeof sealed !== "string" || !sealed || sealed.length > 256000) return null;
    const item = JSON.parse(codec.decryptString(Buffer.from(sealed,"base64")));
    if (item?.scope !== scope || item.slot !== slot || item.request_id !== request_id || !Number.isSafeInteger(item.at) ||
        item.at > Date.now() || Date.now() - item.at > lifetime ||
        typeof item.draft !== "string" || item.draft.length > taskLimit) return null;
    return item.draft;
  } catch { return null; }
}
