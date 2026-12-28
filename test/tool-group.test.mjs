import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToolGroup } from '../web/tool-view.js';
const entry = (sequence, status) => ({ sequence, kind: 'activity', tool: { kind: 'execute', program: 'node', status } });
test('single tool is grouped and collapsed', () => {
  const html = renderToolGroup([entry(1, 'completed')], { status: 'running' });
  assert.match(html, /^<details class="tool-group" data-group="1" data-state="completed">/);
  assert.match(html, /运行 1 条命令/);
  assert.match(html, /class="tool-entry" data-seq="1"/);
});
test('pending and failures remain visible among completed entries', () => {
  const html = renderToolGroup([entry(1, 'pending'), entry(2, 'failed'), entry(3, 'completed')], { status: 'running' });
  assert.match(html, /data-state="pending"/);
  assert.match(html, /1 项待授权 · 1 项失败/);
  assert.equal((html.match(/class="tool-entry"/g) || []).length, 3);
});
test('invalid entries cannot inject group identifiers', () => {
  assert.equal(renderToolGroup([{ kind: 'activity', sequence: '1"', tool: { kind: 'execute' } }], {}), '');
});
