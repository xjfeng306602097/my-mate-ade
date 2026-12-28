// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Measured in UTF-16 code units throughout the composer, host and CLI.
export const taskLimit = 24000;
export async function withPromptProof(body) {
  const text = body?.prompt ?? body?.goal;
  if (typeof text !== "string" || text.length <= 8000 || !globalThis.crypto?.subtle) return body;
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return {...body, prompt_sha256:Array.from(digest,b => b.toString(16).padStart(2,"0")).join("")};
}
