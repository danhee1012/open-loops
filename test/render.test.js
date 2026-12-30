import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml, renderMarkdown, renderDiff, groupItems, timeAgo, answerSummary, displayName,
  sessionKey, groupSessions, itemsForSession, resolveTheme,
  notifyState, notifyMessage, needsReload, freshQuestions, alertText, sessionState, draftFromAnswer, blockingFirst,
} from '../skills/open-loops/scripts/web/render.js';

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
  assert.equal(displayName('open-loops'), 'Open Loops');
  assert.equal(displayName(''), 'Tracker');
});

test('sessionKey uses the session id, or the project when an item has none', () => {
  assert.equal(sessionKey(item({ sessionId: 's-1' })), 's-1');
  assert.equal(sessionKey(item({ project: 'demo' })), 'project:demo');
});

test('groupSessions counts what each session still has open and waiting', () => {
  const sessions = groupSessions([
    item({ id: 'a1', sessionId: 's-a', project: 'storefront', cwd: '/w/storefront' }),
    item({ id: 'a2', sessionId: 's-a', project: 'storefront', status: 'answered' }),
    item({ id: 'a3', sessionId: 's-a', project: 'storefront', status: 'done' }),
    item({ id: 'b1', sessionId: 's-b', project: 'docs-site', status: 'delivered' }),
  ]);
  const a = sessions.find((session) => session.key === 's-a');
  assert.deepEqual(
    { open: a.open, waiting: a.waiting, total: a.total, projects: a.projects, cwd: a.cwd, active: a.active },
    { open: 1, waiting: 1, total: 3, projects: ['storefront'], cwd: '/w/storefront', active: true },
  );
  const b = sessions.find((session) => session.key === 's-b');
  assert.deepEqual({ open: b.open, waiting: b.waiting, active: b.active }, { open: 0, waiting: 1, active: true });
});

test('groupSessions lists sessions with open items first, then the most recent, finished ones last', () => {
  const sessions = groupSessions([
    item({ id: 'f1', sessionId: 's-finished', status: 'done', updatedAt: '2026-01-09T00:00:00.000Z' }),
    item({ id: 'w1', sessionId: 's-waiting', status: 'answered', updatedAt: '2026-01-08T00:00:00.000Z' }),
    item({ id: 'o1', sessionId: 's-old-open', updatedAt: '2026-01-02T00:00:00.000Z' }),
    item({ id: 'o2', sessionId: 's-new-open', updatedAt: '2026-01-05T00:00:00.000Z' }),
  ]);
  assert.deepEqual(sessions.map((session) => session.key), ['s-new-open', 's-old-open', 's-waiting', 's-finished']);
  assert.equal(sessions.at(-1).active, false);
});

test('groupSessions takes the start time from the earliest item and names every project', () => {
  const [session] = groupSessions([
    item({ id: 'x1', sessionId: 's', project: 'api', createdAt: '2026-01-03T00:00:00.000Z' }),
    item({ id: 'x2', sessionId: 's', project: 'web', createdAt: '2026-01-01T00:00:00.000Z' }),
  ]);
  assert.equal(session.startedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(session.projects, ['api', 'web']);
});

test('itemsForSession keeps one session, or everything when none is chosen', () => {
  const items = [item({ id: 'a', sessionId: 's-a' }), item({ id: 'b', sessionId: 's-b' })];
  assert.deepEqual(itemsForSession(items, 's-a').map((entry) => entry.id), ['a']);
  assert.deepEqual(itemsForSession(items, null).map((entry) => entry.id), ['a', 'b']);
});

test('resolveTheme follows the system unless light or dark was chosen', () => {
  assert.equal(resolveTheme('auto', true), 'dark');
  assert.equal(resolveTheme('auto', false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('nonsense', false), 'light');
});

const pick = ({ ready, visible, label }) => ({ ready, visible, label });

test('notifyState counts answers that have not reached Claude and words the button', () => {
  const items = [
    { status: 'open' }, { status: 'answered' }, { status: 'answered' },
    { status: 'dismissed' }, { status: 'dismissed', deliveredAt: 'x' }, { status: 'delivered' }, { status: 'done' },
  ];
  assert.deepEqual(pick(notifyState(items)), { ready: 3, visible: true, label: 'Notify Claude (3 answers)' });
  assert.deepEqual(pick(notifyState([{ status: 'answered' }])), { ready: 1, visible: true, label: 'Notify Claude (1 answer)' });
  assert.deepEqual(pick(notifyState([{ status: 'open' }])), { ready: 0, visible: true, label: 'Notify Claude' });
  assert.deepEqual(pick(notifyState([{ status: 'done' }])), { ready: 0, visible: false, label: 'Notify Claude' });
});

test('notifyMessage only claims Claude was notified for answers whose session is waiting', () => {
  assert.match(notifyMessage({ ready: 2, covered: 2 }), /^Claude has been notified/);
  assert.match(notifyMessage({ ready: 3, covered: 1 }), /^Claude has been notified about 1 of 3 answers\. The other 2 /);
  assert.match(notifyMessage({ ready: 2, covered: 0 }), /^No Claude session is waiting for these/);
});

test('notifyState says whether the sessions that asked are waiting', () => {
  const items = [{ status: 'answered', sessionId: 's1' }, { status: 'answered', sessionId: 's2' }];
  assert.equal(notifyState(items, ['s1', 's2']).hint, 'Claude is waiting for these.');
  assert.equal(notifyState(items, ['s1']).hint, 'Claude is waiting for 1 of these.');
  assert.match(notifyState(items, []).hint, /^Claude is not waiting/);
  assert.equal(notifyState([{ status: 'open' }], []).hint, 'Answer above first.');
});

test('needsReload is true only when the server reports a different version than the page loaded', () => {
  assert.equal(needsReload('0.6.0', '0.7.0'), true);
  assert.equal(needsReload('0.6.0', '0.6.0'), false);
  assert.equal(needsReload(null, '0.7.0'), false);
  assert.equal(needsReload('0.6.0', undefined), false);
  assert.equal(needsReload('0.6.0', ''), false);
});

test('freshQuestions lists open items that were not there on the last look', () => {
  const items = [item({ id: 'aaaaaa' }), item({ id: 'bbbbbb' }), item({ id: 'cccccc', status: 'answered' })];
  assert.deepEqual(freshQuestions(new Set(['aaaaaa']), items).map((entry) => entry.id), ['bbbbbb']);
});

test('freshQuestions reports nothing on the first look, so opening the page does not alert', () => {
  assert.deepEqual(freshQuestions(null, [item({ id: 'aaaaaa' })]), []);
});

test('alertText names one new question, or counts several and names the first', () => {
  const one = [item({ title: 'Ship it?', project: 'storefront' })];
  assert.deepEqual(alertText(one), { title: 'Claude has a question (storefront)', body: 'Ship it?' });
  const three = [item({ title: 'Ship it?', project: 'storefront' }), item({ title: 'B?' }), item({ title: 'C?' })];
  assert.deepEqual(alertText(three), { title: 'Claude has 3 questions', body: 'Ship it? and 2 more' });
});

test('sessionState tells apart waiting on you, waiting on Claude, and finished', () => {
  assert.equal(sessionState({ open: 2, waiting: 1 }), 'needs-you');
  assert.equal(sessionState({ open: 0, waiting: 1 }), 'with-claude');
  assert.equal(sessionState({ open: 0, waiting: 0 }), 'finished');
});

test('draftFromAnswer brings back the comment and the choice of an answer being undone', () => {
  assert.deepEqual(
    draftFromAnswer(item({ status: 'answered', answer: { verdict: 'approve', text: 'make tabs wider' } })),
    { text: 'make tabs wider', choice: '' },
  );
  assert.deepEqual(
    draftFromAnswer(item({ status: 'answered', answer: { choice: 'Clerk', text: '' } })),
    { text: '', choice: 'Clerk' },
  );
  assert.deepEqual(draftFromAnswer(item({ status: 'dismissed', answer: null })), { text: '', choice: '' });
});

test('blockingFirst moves blocking items to the front and keeps the order otherwise', () => {
  const list = [item({ id: 'a' }), item({ id: 'b', blocking: true }), item({ id: 'c' }), item({ id: 'd', blocking: true })];
  assert.deepEqual(blockingFirst(list).map((entry) => entry.id), ['b', 'd', 'a', 'c']);
});
