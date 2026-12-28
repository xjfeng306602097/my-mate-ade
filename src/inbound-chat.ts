// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AdeError, clean } from "./agents/index.js";

export type InboundChatChannel = "feishu" | "dingtalk" | "wecom" | "generic";

export type InboundChannelVerification = {
  level: "local_simulated" | "live_verified";
  label: string;
};

export const INBOUND_CHANNEL_VERIFICATION: Record<InboundChatChannel, InboundChannelVerification> = {
  feishu: { level: "local_simulated", label: "已完成本地回调模拟（Token 校验、URL 验证、状态、通过、带意见驳回、去重）；接入真实飞书应用前建议保留应用内审批" },
  dingtalk: { level: "local_simulated", label: "已完成本地回调模拟（HMAC-SHA256 验签、状态、通过、带意见驳回、去重）；接入真实钉钉机器人前建议保留应用内审批" },
  wecom: { level: "local_simulated", label: "已支持企微官方 XML + SHA1 验签 + AES-256-CBC 解密与 echostr 校验（本地模拟实测通过）；接入真实企微应用前建议保留应用内审批" },
  generic: { level: "local_simulated", label: "已完成本地 Webhook 模拟（强制密钥校验、状态、通过、带意见驳回、去重）" },
};

export type InboundDirective =
  | { kind: "approve"; note?: string; text: string }
  | { kind: "reject"; reason: string; text: string }
  | { kind: "status"; text: string }
  | { kind: "task"; prompt: string; text: string };

export type InboundMessage = {
  channel: InboundChatChannel;
  delivery_id: string;
  sender: string;
  raw_text: string;
  directive: InboundDirective;
  challenge?: string;
};

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function fallbackDeliveryId(channel: InboundChatChannel, parts: ReadonlyArray<string | undefined>): string {
  const digest = createHash("sha256")
    .update(channel + "\0" + parts.map(p => p ?? "").join("\0"), "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${channel}-sha256-${digest}`;
}

/**
 * Verify DingTalk outgoing robot HMAC-SHA256 signature.
 * Spec: Base64(HMAC-SHA256(secret, `${timestamp}\n${secret}`)), timestamp within 1 hour.
 */
export function verifyDingtalkSignature(
  timestamp: string,
  sign: string,
  secret: string,
  nowMs = Date.now()
): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > 3600_000) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
  return safeEqual(sign.trim(), expected);
}

/**
 * Verify WeCom (企业微信) callback SHA1 msg_signature:
 * SHA1(sort([token, timestamp, nonce, encrypt]).join(""))
 */
export function verifyWecomSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string,
  msgSignature: string
): boolean {
  if (!token || !timestamp || !nonce || !encrypt || !msgSignature) return false;
  const sorted = [token, timestamp, nonce, encrypt].sort().join("");
  const expected = createHash("sha1").update(sorted, "utf8").digest("hex");
  return safeEqual(msgSignature.trim().toLowerCase(), expected.toLowerCase());
}

function decodeWecomAesKey(encodingAesKey: string): Buffer {
  const cleaned = encodingAesKey.trim();
  if (!/^[A-Za-z0-9+/=_-]{43,44}$/.test(cleaned)) {
    throw new AdeError(400, "企业微信 EncodingAESKey 格式无效（须为 43 位 Base64 字符）。");
  }
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const key = Buffer.from(normalized.endsWith("=") ? normalized : normalized + "=", "base64");
  if (key.length !== 32) {
    throw new AdeError(400, "企业微信 EncodingAESKey 解码长度无效。");
  }
  return key;
}

/**
 * Encrypt plaintext using WeCom official AES-256-CBC + PKCS#7 (32-byte block) framing.
 */
export function encryptWecomCiphertext(
  encodingAesKey: string,
  plaintext: string,
  corpId = ""
): string {
  const aesKey = decodeWecomAesKey(encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  const random16 = randomBytes(16);
  const msgBuf = Buffer.from(plaintext, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(corpId, "utf8");
  const raw = Buffer.concat([random16, lenBuf, msgBuf, corpBuf]);
  const blockSize = 32;
  const padLen = blockSize - (raw.length % blockSize);
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv("aes-256-cbc", aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

/**
 * Decrypt WeCom official AES-256-CBC callback ciphertext and verify PKCS#7 padding & optional CorpID.
 */
export function decryptWecomCiphertext(
  encodingAesKey: string,
  encryptBase64: string,
  expectedCorpId?: string
): { message: string; corpId: string } {
  const aesKey = decodeWecomAesKey(encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  let decrypted: Buffer;
  try {
    const encrypted = Buffer.from(encryptBase64.trim(), "base64");
    if (!encrypted.length || encrypted.length % 16 !== 0) {
      throw new Error("Invalid ciphertext block length");
    }
    const decipher = createDecipheriv("aes-256-cbc", aesKey, iv);
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch {
    throw new AdeError(403, "企业微信回调密文解密失败。");
  }
  const pad = decrypted[decrypted.length - 1];
  if (!pad || pad < 1 || pad > 32 || pad > decrypted.length) {
    throw new AdeError(403, "企业微信回调密文填充校验失败。");
  }
  for (let i = decrypted.length - pad; i < decrypted.length; i++) {
    if (decrypted[i] !== pad) {
      throw new AdeError(403, "企业微信回调密文填充字节损坏。");
    }
  }
  const content = decrypted.subarray(0, decrypted.length - pad);
  if (content.length < 20) {
    throw new AdeError(403, "企业微信回调明文结构无效。");
  }
  const msgLen = content.readUInt32BE(16);
  if (20 + msgLen > content.length) {
    throw new AdeError(403, "企业微信回调明文长度字段越界。");
  }
  const message = content.subarray(20, 20 + msgLen).toString("utf8");
  const corpId = content.subarray(20 + msgLen).toString("utf8");
  if (expectedCorpId && expectedCorpId.trim() && corpId !== expectedCorpId.trim()) {
    throw new AdeError(403, "企业微信回调 CorpID 校验不匹配。");
  }
  return { message, corpId };
}

/**
 * Extract a simple scalar XML tag value (CDATA or plain text) safely without external XML parsers / XXE.
 */
export function extractXmlTag(xml: string, tagName: string): string {
  if (!xml || !/^[A-Za-z0-9_]+$/.test(tagName)) return "";
  const cdataRe = new RegExp(`<${tagName}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/${tagName}>`, "i");
  const cdataMatch = cdataRe.exec(xml);
  if (cdataMatch) return cdataMatch[1];
  const plainRe = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const plainMatch = plainRe.exec(xml);
  if (!plainMatch) return "";
  return plainMatch[1]
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
    .trim();
}

export function verifyWecomUrlChallenge(input: {
  token: string;
  encodingAesKey: string;
  corpId?: string;
  msgSignature: string;
  timestamp: string;
  nonce: string;
  echostr: string;
}): string {
  if (!verifyWecomSignature(input.token, input.timestamp, input.nonce, input.echostr, input.msgSignature)) {
    throw new AdeError(403, "企业微信回调 URL 签名校验失败。");
  }
  return decryptWecomCiphertext(input.encodingAesKey, input.echostr, input.corpId).message;
}

/**
 * Strip platform @mention tokens (e.g. `@_user_1`, `@ADE`) and parse natural Chinese/English commands.
 */
export function parseInboundCommand(rawText: string): InboundDirective {
  const cleaned = clean(
    rawText
      .replace(/@_user_\d+/gi, " ")
      .replace(/^@[^\s]+\s*/g, "")
      .trim()
  ).slice(0, 4000);

  const approveMatch = /^(?:\/approve|批准|通过|同意|确认通过)(?:[\s:：,，]+([\s\S]+))?$/i.exec(cleaned);
  if (approveMatch) {
    const note = approveMatch[1]?.trim().slice(0, 1000);
    return { kind: "approve", ...(note ? { note } : {}), text: cleaned };
  }
  const rejectMatch = /^(?:\/reject|驳回|打回|退回)(?:[\s:：,，]+([\s\S]+))?$/i.exec(cleaned);
  if (rejectMatch) {
    return {
      kind: "reject",
      reason: (rejectMatch[1] || "群聊审核驳回，请按要求修改后重新提交。").trim().slice(0, 1000),
      text: cleaned,
    };
  }
  if (/^(?:\/status|状态|进度|查看进度)$/i.test(cleaned)) {
    return { kind: "status", text: cleaned };
  }
  const prompt = cleaned.replace(/^\/task\s+/i, "").trim();
  return { kind: "task", prompt, text: cleaned };
}

/**
 * Parse and authenticate inbound webhook payloads from Feishu, DingTalk, WeCom, or generic JSON.
 */
export function parseInboundWebhook(
  channel: InboundChatChannel,
  payload: Record<string, unknown>,
  headers: Record<string, string | string[] | undefined> = {},
  options: {
    secret?: string;
    requireSecret?: boolean;
    wecomAesKey?: string;
    wecomCorpId?: string;
    query?: Record<string, string | undefined>;
    rawXml?: string;
    nowMs?: number;
  } = {}
): InboundMessage {
  const headerVal = (name: string) => {
    const v = headers[name.toLowerCase()];
    return Array.isArray(v) ? String(v[0] || "") : typeof v === "string" ? v : "";
  };
  const secret = options.secret?.trim() || "";
  if (options.requireSecret && !secret) {
    throw new AdeError(403, "入站 Webhook 必须配置校验密钥（MY_MATE_ADE_WEBHOOK_SECRET 或 --webhook-secret）。");
  }

  if (channel === "feishu") {
    const header = (payload.header && typeof payload.header === "object" ? payload.header : {}) as Record<string, unknown>;
    const token = typeof payload.token === "string"
      ? payload.token
      : typeof header.token === "string"
        ? header.token
        : headerVal("x-ade-token");
    if (secret && !safeEqual(token, secret)) {
      throw new AdeError(403, "飞书入站回调 Token 校验失败。");
    }
    if (payload.type === "url_verification" && typeof payload.challenge === "string") {
      return {
        channel,
        delivery_id: "challenge-" + payload.challenge.slice(0, 32),
        sender: "feishu",
        raw_text: "",
        directive: { kind: "status", text: "" },
        challenge: payload.challenge,
      };
    }
    const ev = (payload.event && typeof payload.event === "object" ? payload.event : {}) as Record<string, unknown>;
    const msg = (ev.message && typeof ev.message === "object" ? ev.message : {}) as Record<string, unknown>;
    let text = "";
    if (typeof msg.content === "string") {
      try {
        const parsed = JSON.parse(msg.content) as { text?: unknown };
        text = typeof parsed?.text === "string" ? parsed.text : msg.content;
      } catch {
        text = msg.content;
      }
    } else if (typeof payload.text === "string") {
      text = payload.text;
    }
    const senderObj = (ev.sender && typeof ev.sender === "object" ? ev.sender : {}) as Record<string, unknown>;
    const senderId = (senderObj.sender_id && typeof senderObj.sender_id === "object" ? senderObj.sender_id : {}) as Record<string, unknown>;
    const sender = clean(String(senderId.open_id || senderId.user_id || payload.sender || "feishu-user")).slice(0, 64);
    const deliveryId =
      clean(String(header.event_id || msg.message_id || payload.event_id || "")).slice(0, 96) ||
      fallbackDeliveryId("feishu", [sender, text, String(header.create_time || payload.ts || "")]);
    const directive = parseInboundCommand(text);
    if (directive.kind === "task" && !directive.prompt) {
      throw new AdeError(400, "飞书消息内容为空，未解析到可执行任务或指令。");
    }
    return { channel, delivery_id: deliveryId, sender, raw_text: text, directive };
  }

  if (channel === "dingtalk") {
    if (secret) {
      const ts = headerVal("timestamp") || String(payload.timestamp || "");
      const sign = headerVal("sign") || String(payload.sign || "");
      const fallbackToken = headerVal("x-ade-token") || String(payload.token || "");
      const sigOk = ts && sign ? verifyDingtalkSignature(ts, sign, secret, options.nowMs) : false;
      const tokOk = fallbackToken ? safeEqual(fallbackToken, secret) : false;
      if (!sigOk && !tokOk) {
        throw new AdeError(403, "钉钉入站回调签名或 Token 校验失败。");
      }
    }
    const textObj = (payload.text && typeof payload.text === "object" ? payload.text : {}) as Record<string, unknown>;
    const text = typeof textObj.content === "string"
      ? textObj.content
      : typeof payload.content === "string"
        ? payload.content
        : "";
    const sender = clean(String(payload.senderNick || payload.senderStaffId || "dingtalk-user")).slice(0, 64);
    const deliveryId =
      clean(String(payload.msgId || payload.eventId || "")).slice(0, 96) ||
      fallbackDeliveryId("dingtalk", [sender, text, headerVal("timestamp") || String(payload.timestamp || ""), headerVal("sign") || ""]);
    const directive = parseInboundCommand(text);
    if (directive.kind === "task" && !directive.prompt) {
      throw new AdeError(400, "钉钉消息内容为空，未解析到可执行任务或指令。");
    }
    return { channel, delivery_id: deliveryId, sender, raw_text: text, directive };
  }

  if (channel === "wecom") {
    const query = options.query ?? {};
    const rawXml = typeof options.rawXml === "string" ? options.rawXml : "";
    const msgSignature = query.msg_signature || headerVal("x-wecom-signature") || String(payload.msg_signature || "");
    const timestamp = query.timestamp || headerVal("x-wecom-timestamp") || String(payload.timestamp || "");
    const nonce = query.nonce || headerVal("x-wecom-nonce") || String(payload.nonce || "");
    const echostr = query.echostr || String(payload.echostr || "");

    // 1. Official WeCom GET URL verification handshake (`echostr` + `msg_signature` + AES-256-CBC)
    if (echostr && msgSignature && timestamp && nonce) {
      if (!secret) throw new AdeError(403, "企业微信 URL 校验需要配置 Token（MY_MATE_ADE_WEBHOOK_SECRET）。");
      if (!options.wecomAesKey) throw new AdeError(400, "企业微信 URL 校验需要配置 EncodingAESKey（MY_MATE_ADE_WECOM_AES_KEY）。");
      const challenge = verifyWecomUrlChallenge({
        token: secret,
        encodingAesKey: options.wecomAesKey,
        corpId: options.wecomCorpId,
        msgSignature,
        timestamp,
        nonce,
        echostr,
      });
      return {
        channel,
        delivery_id: "wecom-challenge-" + createHash("sha256").update(echostr).digest("hex").slice(0, 24),
        sender: "wecom",
        raw_text: "",
        directive: { kind: "status", text: "" },
        challenge,
      };
    }

    // 2. Official WeCom encrypted XML callback (`<xml><Encrypt>...</Encrypt></xml>`)
    const encryptedField = (rawXml ? extractXmlTag(rawXml, "Encrypt") : "") || (typeof payload.Encrypt === "string" ? payload.Encrypt : "");
    if (encryptedField) {
      if (!secret) throw new AdeError(403, "企业微信加密回调需要配置 Token（MY_MATE_ADE_WEBHOOK_SECRET）。");
      if (!options.wecomAesKey) throw new AdeError(400, "企业微信加密回调需要配置 EncodingAESKey（MY_MATE_ADE_WECOM_AES_KEY）。");
      if (!verifyWecomSignature(secret, timestamp, nonce, encryptedField, msgSignature)) {
        throw new AdeError(403, "企业微信入站回调 SHA1 签名校验失败。");
      }
      const { message: innerXml } = decryptWecomCiphertext(options.wecomAesKey, encryptedField, options.wecomCorpId);
      const text = extractXmlTag(innerXml, "Content");
      const sender = clean(extractXmlTag(innerXml, "FromUserName") || "wecom-user").slice(0, 64);
      const deliveryId =
        clean(extractXmlTag(innerXml, "MsgId") || "").slice(0, 96) ||
        fallbackDeliveryId("wecom", [encryptedField]);
      const directive = parseInboundCommand(text);
      if (directive.kind === "task" && !directive.prompt) {
        throw new AdeError(400, "企业微信加密 XML 消息内容为空，未解析到可执行任务或指令。");
      }
      return { channel, delivery_id: deliveryId, sender, raw_text: text, directive };
    }

    // 3. Plaintext XML or JSON callback (only permitted when WeCom encryption is NOT configured)
    if ((options.wecomAesKey && options.wecomAesKey.trim()) || (options.wecomCorpId && options.wecomCorpId.trim())) {
      throw new AdeError(403, "当前已配置企业微信回调加密校验（EncodingAESKey / CorpID），拒绝未加密明文请求。");
    }
    const token = headerVal("x-ade-token") || String(payload.token || "");
    if (secret && !safeEqual(token, secret)) {
      throw new AdeError(403, "企业微信入站回调 Token 校验失败。");
    }
    const textObj = (payload.text && typeof payload.text === "object" ? payload.text : {}) as Record<string, unknown>;
    const text = rawXml
      ? extractXmlTag(rawXml, "Content")
      : typeof textObj.content === "string"
        ? textObj.content
        : typeof payload.Content === "string"
          ? payload.Content
          : typeof payload.content === "string"
            ? payload.content
            : "";
    const sender = clean(
      (rawXml ? extractXmlTag(rawXml, "FromUserName") : "") || String(payload.FromUserName || payload.sender || "wecom-user")
    ).slice(0, 64);
    const deliveryId =
      clean((rawXml ? extractXmlTag(rawXml, "MsgId") : "") || String(payload.MsgId || payload.msg_id || "")).slice(0, 96) ||
      fallbackDeliveryId("wecom", [sender, text, rawXml ? extractXmlTag(rawXml, "CreateTime") : String(payload.CreateTime || timestamp || "")]);
    const directive = parseInboundCommand(text);
    if (directive.kind === "task" && !directive.prompt) {
      throw new AdeError(400, "企业微信消息内容为空，未解析到可执行任务或指令。");
    }
    return { channel, delivery_id: deliveryId, sender, raw_text: text, directive };
  }

  // Generic JSON webhook
  const token = headerVal("x-ade-token") || String(payload.token || "");
  if (secret && !safeEqual(token, secret)) {
    throw new AdeError(403, "Webhook 入站 Token 校验失败。");
  }
  const text = typeof payload.text === "string"
    ? payload.text
    : typeof payload.prompt === "string"
      ? payload.prompt
      : typeof payload.summary === "string"
        ? payload.summary
        : "";
  const sender = clean(String(payload.sender || "webhook")).slice(0, 64);
  const deliveryId =
    clean(String(payload.delivery_id || payload.id || "")).slice(0, 96) ||
    fallbackDeliveryId("generic", [sender, text, String(payload.timestamp || "")]);
  const directive = parseInboundCommand(text);
  if (directive.kind === "task" && !directive.prompt) {
    throw new AdeError(400, "Webhook 消息内容为空。");
  }
  return { channel: "generic", delivery_id: deliveryId, sender, raw_text: text, directive };
}
