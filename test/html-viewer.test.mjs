import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HtmlViewer, browserLink } from '../dist/html-viewer.js';

test('browser actions accept only explicit web links without credentials', () => {
  assert.equal(browserLink("https://example.org/page.html")?.host, "example.org");
  assert.equal(browserLink("http://localhost:4200/")?.host, "localhost:4200");
  for (const input of ["javascript:void(0)", "file:///C:/private.html", "data:text/html,x", "https://name@host/",
    "https://host/\n", "http://bad\\host", "//example.org", "https://", 42, undefined])
    assert.equal(browserLink(input), undefined);
});

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      let body = ''; res.setEncoding('utf8'); res.on('data', (chunk) => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject); req.end();
  });
}
test('serves only its random path and host with sandbox policy', async (t) => {
  const viewer = new HtmlViewer(); t.after(() => viewer.close());
  let url; await viewer.open('<h1>fixture</h1>', async (value) => { url = value; });
  const result = await request(url);
  assert.equal(result.status, 200);
  assert.match(result.body, /sandbox="allow-scripts".*srcdoc="&lt;h1&gt;fixture&lt;\/h1&gt;"/);
  assert.doesNotMatch(result.body, /allow-same-origin|allow-top-navigation/);
  assert.match(result.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.match(result.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal((await request(url, { headers: { host: 'localhost' } })).status, 404);
  assert.equal((await request(new URL('/wrong', url))).status, 404);
  assert.equal((await request(url, { method: 'POST' })).status, 404);
});
test('rejects invalid content and releases failed launches', async () => {
  const viewer = new HtmlViewer();
  await assert.rejects(viewer.open({}, async () => {}));
  await assert.rejects(viewer.open('x'.repeat(1048577), async () => {}));
  let url; await assert.rejects(viewer.open('x', async (value) => { url = value; throw Error('failed'); }));
  await assert.rejects(request(url)); viewer.close();
});
test('enforces concurrent limit and close releases ports', async () => {
  const viewer = new HtmlViewer(); const urls = [];
  for (let i = 0; i < 8; i++) await viewer.open('x', async (url) => urls.push(url));
  await assert.rejects(viewer.open('x', async () => {}));
  viewer.close(); await assert.rejects(request(urls[0]));
});
