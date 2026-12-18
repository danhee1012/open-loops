import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml, renderMarkdown, renderDiff, groupItems, timeAgo, answerSummary, displayName,
} from '../web/render.js';

const item = (overrides) => ({
  id: 'aaaaaa', project: 'demo', status: 'open', answer: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
});

test('escapeHtml escapes & < > " \'', () => {
  assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(escapeHtml(null), '');
});

test('markdown output never contains raw HTML from the input', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> **b**');
  assert.ok(html.includes('&lt;img'));
  assert.ok(html.includes('<strong>b</strong>'));
  assert.ok(!html.includes('<img'));
});

test('markdown refuses javascript: links and keeps http ones', () => {
  assert.ok(!renderMarkdown('[x](javascript:alert(1))').includes('href'));
  const html = renderMarkdown('[docs](https://example.com/a?b=1&c=2)');
  assert.ok(html.includes('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">docs</a>'));
});

test('a quote in a link target cannot break out of the attribute', () => {
  const html = renderMarkdown('[x](https://example.com/"onmouseover="alert(1))');
  assert.ok(!/href="[^"]*" onmouseover/.test(html));
  assert.ok(!html.includes('"onmouseover="'));
});

test('markdown renders a fenced block without interpreting its contents', () => {
  const html = renderMarkdown('before\n```\n**not bold** <b>\n# not a heading\n```\nafter');
  assert.ok(html.includes('<pre><code>**not bold** &lt;b&gt;\n# not a heading</code></pre>'));
  assert.ok(!html.includes('<strong>'));
});

test('markdown renders headings, lists, emphasis, and inline code', () => {
  const html = renderMarkdown('# Title\n\n- one\n- *two*\n\nUse `a < **b**` here.');
  assert.ok(html.includes('<h3>Title</h3>'));
  assert.ok(html.includes('<ul><li>one</li><li><em>two</em></li></ul>'));
  assert.ok(html.includes('<code>a &lt; **b**</code>'));
  assert.ok(html.includes('<p>Use '));
});

test('diff lines are classed and escaped', () => {
  const html = renderDiff('--- a/x\n+++ b/x\n@@ -1 +1 @@\n+<b>\n-old\n same');
  assert.deepEqual(html.split('\n'), [
    '<span class="ctx">--- a/x</span>',
    '<span class="ctx">+++ b/x</span>',
    '<span class="hunk">@@ -1 +1 @@</span>',
    '<span class="add">+&lt;b&gt;</span>',
    '<span class="del">-old</span>',
    '<span class="ctx"> same</span>',
  ]);
});

test('groupItems sorts items into the four sections and groups open ones by project', () => {
  const groups = groupItems([
    item({ id: 'o1', project: 'storefront' }),
    item({ id: 'w1', project: 'docs-site' }),
    item({ id: 'o2', project: 'storefront' }),
    item({ id: 'an', status: 'answered' }),
    item({ id: 'de', status: 'delivered' }),
    item({ id: 'd1', status: 'done', updatedAt: '2026-01-02T00:00:00.000Z' }),
    item({ id: 'd2', status: 'dismissed', updatedAt: '2026-01-03T00:00:00.000Z' }),
  ]);
  assert.deepEqual(groups.open.map((group) => [group.project, group.items.map((entry) => entry.id)]), [
    ['storefront', ['o1', 'o2']],
    ['docs-site', ['w1']],
  ]);
  assert.deepEqual(groups.answered.map((entry) => entry.id), ['an']);
  assert.deepEqual(groups.delivered.map((entry) => entry.id), ['de']);
  assert.deepEqual(groups.history.map((entry) => entry.id), ['d2', 'd1']);
});

test('timeAgo formats minutes, hours, and days', () => {
  const now = Date.parse('2026-01-10T12:00:00.000Z');
  assert.equal(timeAgo('2026-01-10T11:59:40.000Z', now), 'just now');
  assert.equal(timeAgo('2026-01-10T11:55:00.000Z', now), '5m ago');
  assert.equal(timeAgo('2026-01-10T09:00:00.000Z', now), '3h ago');
  assert.equal(timeAgo('2026-01-08T12:00:00.000Z', now), '2d ago');
  assert.equal(timeAgo('not a date', now), '');
});

test('answerSummary shortens a long reply to 80 characters', () => {
  assert.equal(answerSummary(item({ answer: { verdict: 'approve', choice: null, text: '' } })), 'Approve');
  assert.equal(answerSummary(item({ answer: { verdict: 'reject', choice: null, text: 'no' } })), 'Reject — no');
  assert.equal(answerSummary(item({ answer: { verdict: null, choice: 'Clerk', text: '' } })), 'Clerk');
  const long = answerSummary(item({ answer: { verdict: null, choice: null, text: 'y'.repeat(200) } }));
  assert.equal(long.length, 80);
  assert.ok(long.endsWith('…'));
  assert.equal(answerSummary(item({ status: 'dismissed' })), 'Dismissed');
});

test('displayName turns a hyphenated name into title case', () => {
  assert.equal(displayName('concise-tracker'), 'Concise Tracker');
  assert.equal(displayName(''), 'Tracker');
});
