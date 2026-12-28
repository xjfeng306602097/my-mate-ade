// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const MAX_BYTES = 1024 * 1024;
const MAX_PREVIEWS = 8;
const LIFETIME_MS = 10 * 60 * 1000;
const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";

// Keep the scriptable document out of the top frame. Its own sandbox
// forbids top navigation, and the parent's frame-src confines self navigation.
function documentFor(source: string) {
  const escaped = source.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return '<!doctype html><html lang="zh"><meta charset="utf-8"><title>HTML 预览 · My Mate ADE</title>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{margin:0}iframe{display:block;width:100%;height:100dvh;border:0}</style>' +
    '<iframe title="HTML 交互预览" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="' + escaped + '"></iframe></html>';
}

type Preview = { server: Server; timer?: NodeJS.Timeout };

export function browserLink(value: unknown) {
  if (typeof value !== "string" || value.length > 4096 || !/^https?:\/\//i.test(value) ||
      /[\u0000-\u0020\u007f\\\u202a-\u202e\u2066-\u2069]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password && url.href.length <= 4096) return url;
  } catch { /* malformed link */ }
}

export class HtmlViewer {
  private previews = new Set<Preview>();

  async open(source: unknown, launch: (url: string) => Promise<void>): Promise<void> {
    if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > MAX_BYTES)
      throw new Error('HTML 内容无效或超过 1 MiB。');
    if (this.previews.size >= MAX_PREVIEWS) throw new Error('预览数量已达上限。');
    const path = '/' + randomBytes(32).toString('hex');
    let host = '';
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', CSP);
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=()');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      if (req.method !== 'GET' || req.url !== path || req.headers.host !== host) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(documentFor(source));
    });
    const preview: Preview = { server };
    this.previews.add(preview);
    const dispose = () => {
      if (!this.previews.delete(preview)) return;
      if (preview.timer) clearTimeout(preview.timer);
      server.close();
      server.closeAllConnections();
    };
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      if (!this.previews.has(preview)) { server.close(); throw new Error('预览已关闭。'); }
      const port = (server.address() as AddressInfo).port;
      host = '127.0.0.1:' + port;
      preview.timer = setTimeout(dispose, LIFETIME_MS);
      preview.timer.unref();
      await launch('http://' + host + path);
    } catch (error) {
      dispose();
      throw error;
    }
  }

  close(): void {
    for (const preview of this.previews) {
      this.previews.delete(preview);
      if (preview.timer) clearTimeout(preview.timer);
      preview.server.close();
      preview.server.closeAllConnections();
    }
  }
}
