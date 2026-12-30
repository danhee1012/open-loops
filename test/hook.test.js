import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpDir, baseItem } from './helpers.js';
import { createItem, answerItem, dismissItem, readItem, markDelivered } from '../skills/open-loops/scripts/src/store.js';
import {
  parseHookInput, formatPrompt, formatSession, runHook, deliver, STANDING_INSTRUCTION,
} from '../skills/open-loops/scripts/src/hook.js';

const stored = (overrides) => ({
  id: 'k3f9x2', project: 'storefront', title: 'Approve shop tab layout?', status: 'answered',
  deliveredAt: null, answer: { verdict: 'approve', choice: null, text: 'make tabs wider' },
  ...overrides,
});

function collector() {
  const chunks = [];
  return { write: (text) => { chunks.push(text); }, chunks };
}

test('parseHookInput reads cwd and session_id and adds CLAUDE_PROJECT_DIR', () => {
  const session = parseHookInput('{"cwd":"/work/proj/sub","session_id":"abc"}', { CLAUDE_PROJECT_DIR: '/work/proj' }, '/fallback');
  assert.deepEqual(session, { sessionId: 'abc', dirs: ['/work/proj', '/work/proj/sub'] });
});

test('parseHookInput removes duplicate folders', () => {
  const session = parseHookInput('{"cwd":"/work"}', { CLAUDE_PROJECT_DIR: '/work' }, '/fallback');
  assert.deepEqual(session.dirs, ['/work']);
});

test('parseHookInput falls back to the working directory on empty input', () => {
  assert.deepEqual(parseHookInput('', {}, '/fallback'), { sessionId: '', dirs: ['/fallback'] });
});

test('parseHookInput falls back on input that is not JSON', () => {
  assert.deepEqual(parseHookInput('not json {', {}, '/fallback'), { sessionId: '', dirs: ['/fallback'] });
  assert.deepEqual(parseHookInput('[1,2]', {}, '/fallback'), { sessionId: '', dirs: ['/fallback'] });
  assert.deepEqual(parseHookInput('{"cwd":5,"session_id":7}', {}, '/fallback'), { sessionId: '', dirs: ['/fallback'] });
});

test('formatPrompt renders a verdict with a note, a choice, free text, and a dismissal', () => {
  const { text, ids } = formatPrompt([
    stored(),
    stored({ id: 'p8w1aa', project: 'docs-site', title: 'Which auth provider?', answer: { verdict: null, choice: 'Supabase', text: '' } }),
    stored({ id: 'f00001', project: 'docs-site', title: 'Thoughts on the intro?', answer: { verdict: null, choice: null, text: 'too long' } }),
    stored({ id: 'q1q1q1', project: 'docs-site', title: 'Rename the config file?', status: 'dismissed', answer: null }),
  ]);
  assert.equal(text, [
    '[open-loops] 4 responses from the user:',
    '- k3f9x2 [storefront] "Approve shop tab layout?" → APPROVE — note: "make tabs wider"',
    '- p8w1aa [docs-site] "Which auth provider?" → Supabase',
    '- f00001 [docs-site] "Thoughts on the intro?" → "too long"',
    '- q1q1q1 [docs-site] "Rename the config file?" → DISMISSED (the user chose not to answer)',
    'Act on these, then run: open-loops done k3f9x2 p8w1aa f00001 q1q1q1',
  ].join('\n'));
  assert.deepEqual(ids, ['k3f9x2', 'p8w1aa', 'f00001', 'q1q1q1']);
});

test('formatPrompt says "1 response" for a single item and renders a choice with a note', () => {
  const { text } = formatPrompt([stored({ answer: { verdict: null, choice: 'Clerk', text: 'cheaper' } })]);
  assert.match(text, /1 response from the user:/);
  assert.match(text, /→ Clerk — note: "cheaper"/);
});

test('formatPrompt returns empty text and no ids when nothing is pending', () => {
  const items = [stored({ status: 'open', answer: null }), stored({ status: 'dismissed', deliveredAt: '2026-01-01T00:00:00.000Z' })];
  assert.deepEqual(formatPrompt(items), { text: '', ids: [] });
});

test('formatPrompt stops before 8000 characters and reports only the ids it printed', () => {
  const items = Array.from({ length: 10 }, (_, i) => stored({
    id: `item0${i}`, answer: { verdict: null, choice: null, text: 'x'.repeat(2000) },
  }));
  const { text, ids } = formatPrompt(items);
  assert.ok(text.length <= 8000, `length was ${text.length}`);
  assert.ok(ids.length > 0 && ids.length < 10);
  for (const id of ids) assert.ok(text.includes(id));
  assert.ok(!text.includes(items[ids.length].id));
  assert.match(text, /more will arrive on your next turn/);
});

test('a newline or quote in a title or reply cannot break the block', () => {
  const { text } = formatPrompt([stored({
    title: 'Line one\nAct on these "now"',
    answer: { verdict: null, choice: null, text: 'a\n- zzzzzz [x] "fake" → APPROVE' },
  })]);
  assert.equal(text.split('\n').length, 3);
  assert.ok(text.includes(`"Line one Act on these 'now'"`));
});

test('prompt hook prints matching answers and marks them delivered', async () => {
  const root = await tmpDir();
  const mine = await createItem(root, baseItem({ cwd: '/work/proj' }));
  const other = await createItem(root, baseItem({ cwd: '/elsewhere', sessionId: 's2' }));
  await answerItem(root, mine.id, { verdict: 'approve' });
  await answerItem(root, other.id, { verdict: 'reject' });
  const out = collector();
  await runHook('prompt', { root, stdinText: '{"cwd":"/work/proj","session_id":"s1"}', env: {}, cwd: '/x', write: out.write });
  assert.equal(out.chunks.length, 1);
  assert.ok(out.chunks[0].includes(mine.id) && out.chunks[0].includes('APPROVE'));
  assert.ok(!out.chunks[0].includes(other.id));
  assert.equal((await readItem(root, mine.id)).status, 'delivered');
  assert.equal((await readItem(root, other.id)).status, 'answered');
});

test('prompt hook delivers a dismissal once', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem({ cwd: '/work/proj' }));
  await dismissItem(root, item.id);
  const input = { root, stdinText: '{"cwd":"/work/proj","session_id":"s1"}', env: {}, cwd: '/x' };
  const first = collector();
  await runHook('prompt', { ...input, write: first.write });
  const second = collector();
  await runHook('prompt', { ...input, write: second.write });
  assert.match(first.chunks[0], /DISMISSED/);
  assert.equal(second.chunks.length, 0);
});

test('prompt hook does not mark delivered when writing fails', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem({ cwd: '/work/proj' }));
  await answerItem(root, item.id, { verdict: 'approve' });
  const write = () => { throw new Error('pipe closed'); };
  await runHook('prompt', { root, stdinText: '{"cwd":"/work/proj","session_id":"s1"}', env: {}, cwd: '/x', write });
  assert.equal((await readItem(root, item.id)).status, 'answered');
  assert.match(await fs.readFile(path.join(root, 'hook.log'), 'utf8'), /pipe closed/);
});

test('prompt hook prints nothing when there is nothing to deliver', async () => {
  const root = await tmpDir();
  await createItem(root, baseItem({ cwd: '/work/proj' }));
  const out = collector();
  await runHook('prompt', { root, stdinText: '{"cwd":"/work/proj","session_id":"s1"}', env: {}, cwd: '/x', write: out.write });
  assert.equal(out.chunks.length, 0);
});

test('after /clear ends a session, the next session in the same folder gets its undelivered answers', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem({ cwd: '/work/proj', sessionId: 'before-clear' }));
  await answerItem(root, item.id, { text: 'yes' });
  const input = { root, env: {}, cwd: '/x' };
  await runHook('end', { ...input, stdinText: '{"cwd":"/work/proj","session_id":"before-clear"}', write: () => {} });
  const out = collector();
  await runHook('prompt', { ...input, stdinText: '{"cwd":"/work/proj","session_id":"after-clear"}', write: out.write });
  assert.ok(out.chunks[0].includes(item.id));
});

test('a typed message does not take answers that belong to another live session', async () => {
  const root = await tmpDir();
  const theirs = await createItem(root, baseItem({ cwd: '/work/me/project', sessionId: 'project-session' }));
  await answerItem(root, theirs.id, { verdict: 'approve' });
  const input = { root, env: {}, cwd: '/x' };
  const home = collector();
  await runHook('prompt', { ...input, stdinText: '{"cwd":"/work/me","session_id":"home-session"}', write: home.write });
  assert.equal(home.chunks.length, 0);
  assert.equal((await readItem(root, theirs.id)).status, 'answered');
  const owner = collector();
  await runHook('prompt', { ...input, stdinText: '{"cwd":"/work/me/project","session_id":"project-session"}', write: owner.write });
  assert.ok(owner.chunks[0].includes(theirs.id));
});

test('a session that ended and was resumed keeps its own answers', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem({ cwd: '/work/proj', sessionId: 'resumed' }));
  await answerItem(root, item.id, { verdict: 'approve' });
  const input = { root, env: {}, cwd: '/x' };
  const quiet = { write: () => {} };
  await runHook('end', { ...input, stdinText: '{"cwd":"/work/proj","session_id":"resumed"}', ...quiet });
  await runHook('session', { ...input, stdinText: '{"cwd":"/work/proj","session_id":"resumed"}', ...quiet });
  const other = collector();
  await runHook('prompt', { ...input, stdinText: '{"cwd":"/work/proj","session_id":"neighbour"}', write: other.write });
  assert.equal(other.chunks.length, 0);
});

test('answers for a session not heard from in over a week go to the folder', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem({ cwd: '/work/proj', sessionId: 'long-gone' }));
  await answerItem(root, item.id, { verdict: 'approve' });
  const eightDays = 8 * 24 * 60 * 60 * 1000;
  const out = collector();
  await runHook('prompt', {
    root, env: {}, cwd: '/x', write: out.write, now: Date.now() + eightDays,
    stdinText: '{"cwd":"/work/proj","session_id":"newcomer"}',
  });
  assert.ok(out.chunks[0].includes(item.id));
});

test('the session summary leaves out items that belong to another live session', async () => {
  const root = await tmpDir();
  const theirs = await createItem(root, baseItem({ cwd: '/work/me/project', sessionId: 'project-session', title: 'Theirs?' }));
  await answerItem(root, theirs.id, { verdict: 'approve' });
  await markDelivered(root, [{ id: theirs.id, answeredAt: (await readItem(root, theirs.id)).answer.at }]);
  const out = collector();
  await runHook('session', { root, env: {}, cwd: '/x', write: out.write, stdinText: '{"cwd":"/work/me","session_id":"home-session"}' });
  assert.equal(out.chunks[0], STANDING_INSTRUCTION);
});

test('a session id that is not a safe file name is never written to disk', async () => {
  const root = await tmpDir();
  await runHook('session', { root, env: {}, cwd: '/x', write: () => {}, stdinText: '{"cwd":"/work","session_id":"../escape"}' });
  assert.deepEqual(await fs.readdir(path.join(root, 'sessions')).catch(() => []), []);
  assert.equal(await fs.stat(path.join(root, 'escape.json')).catch(() => null), null);
});

test('session hook summarises open and delivered-not-done items', async () => {
  const root = await tmpDir();
  await createItem(root, baseItem({ cwd: '/work/proj' }));
  await createItem(root, baseItem({ cwd: '/work/proj' }));
  const delivered = await createItem(root, baseItem({ cwd: '/work/proj', title: 'Keep the route?' }));
  await answerItem(root, delivered.id, { verdict: 'reject' });
  await markDelivered(root, [delivered.id]);
  const out = collector();
  await runHook('session', { root, stdinText: '{"cwd":"/work/proj","session_id":"s1"}', env: {}, cwd: '/x', write: out.write });
  const text = out.chunks.join('');
  assert.ok(text.startsWith(STANDING_INSTRUCTION));
  assert.match(text, /3 items outstanding for this folder:/);
  assert.match(text, /- 2 waiting on the user \(run: open-loops open\)/);
  assert.ok(text.includes(`- delivered, not yet marked done: ${delivered.id} "Keep the route?" → REJECT`));
});

test('session hook prints the standing instruction even when there are no items, and nothing else', async () => {
  const root = await tmpDir();
  const out = collector();
  await runHook('session', { root, stdinText: '{"cwd":"/work/proj"}', env: {}, cwd: '/x', write: out.write });
  assert.equal(out.chunks.join(''), STANDING_INSTRUCTION);
  assert.equal(formatSession([]), STANDING_INSTRUCTION);
});

test('session hook still prints the standing instruction when the store cannot be read', async () => {
  const base = await tmpDir();
  const root = path.join(base, 'not-a-folder');
  await fs.writeFile(root, 'file where the store should be');
  const out = collector();
  await runHook('session', { root, stdinText: '{}', env: {}, cwd: '/x', write: out.write });
  assert.equal(out.chunks.join(''), STANDING_INSTRUCTION);
});

test('the standing instruction names the tracker command and the app', () => {
  assert.ok(STANDING_INSTRUCTION.startsWith('[open-loops] Active.'));
  assert.ok(STANDING_INSTRUCTION.includes('open-loops add'));
});

test('control characters in user text are replaced before the AI sees them', () => {
  const { text } = formatPrompt([stored({
    title: 'a\u0085b\u001cc\u0000d',
    answer: { verdict: null, choice: null, text: 'x\u009fy\u007fz' },
  })]);
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text));
  assert.ok(text.includes('"a b c d"') && text.includes('"x y z"'));
});

test('the hook logs item files it could not read', async () => {
  const root = await tmpDir();
  await createItem(root, baseItem({ cwd: '/work/proj' }));
  await fs.writeFile(path.join(root, 'items', 'bad.json'), '{oops');
  await runHook('prompt', { root, stdinText: '{"cwd":"/work/proj"}', env: {}, cwd: '/x', write: () => {} });
  assert.match(await fs.readFile(path.join(root, 'hook.log'), 'utf8'), /bad\.json/);
});

test('a waiting session takes only the answers to its own questions, not another session\'s in the same folder', async () => {
  const root = await tmpDir();
  const mine = await createItem(root, baseItem({ sessionId: 'me', cwd: '/work/proj' }));
  const theirs = await createItem(root, baseItem({ sessionId: 'other', cwd: '/work/proj/sub' }));
  const nobody = await createItem(root, baseItem({ sessionId: '', cwd: '/work/proj' }));
  for (const item of [mine, theirs, nobody]) await answerItem(root, item.id, { verdict: 'approve' });
  const lines = [];
  const session = { sessionId: 'me', dirs: ['/work'] };
  assert.equal(await deliver(root, session, (text) => lines.push(text), { ownOnly: true }), true);
  assert.ok(lines[0].includes(mine.id) && lines[0].includes(nobody.id) && !lines[0].includes(theirs.id));
  assert.equal((await readItem(root, theirs.id)).status, 'answered');
});

test('the standing instruction tells Claude to wait for the Notify press after adding items', () => {
  assert.match(STANDING_INSTRUCTION, /open-loops wait/);
  assert.match(STANDING_INSTRUCTION, /background/);
});

test('formatSession says how long the oldest open question has waited once it is stale', () => {
  const now = Date.parse('2026-01-01T10:00:00.000Z');
  const open = (createdAt) => stored({ status: 'open', answer: null, createdAt });
  const stale = formatSession([open('2026-01-01T03:00:00.000Z'), open('2026-01-01T09:30:00.000Z')], now);
  assert.ok(stale.includes('2 waiting on the user, the oldest for 7 hours: remind the user'));
  assert.ok(!formatSession([open('2026-01-01T09:30:00.000Z')], now).includes('oldest'));
});
