import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { canonical, isInside, matchesSession } from '../skills/open-loops/scripts/src/match.js';

const item = (cwd, sessionId = 'item-session') => ({ cwd, sessionId });

test('same session id matches even when folders are unrelated', () => {
  assert.equal(matchesSession(item('/a/one', 's1'), { sessionId: 's1', dirs: ['/b/two'] }), true);
});

test('item folder inside the session folder matches', async () => {
  const base = await tmpDir();
  const project = path.join(base, 'home', 'proj');
  await fs.mkdir(project, { recursive: true });
  assert.equal(matchesSession(item(project), { sessionId: 'x', dirs: [path.join(base, 'home')] }), true);
});

test('session folder inside the item folder matches', async () => {
  const base = await tmpDir();
  const project = path.join(base, 'home', 'proj');
  await fs.mkdir(project, { recursive: true });
  assert.equal(matchesSession(item(path.join(base, 'home')), { sessionId: 'x', dirs: [project] }), true);
});

test('sibling folders do not match', async () => {
  const base = await tmpDir();
  assert.equal(matchesSession(item(path.join(base, 'a')), { sessionId: 'x', dirs: [path.join(base, 'b')] }), false);
});

test('a folder that only shares a name prefix does not match', async () => {
  const base = await tmpDir();
  assert.equal(isInside(path.join(base, 'ab'), path.join(base, 'a')), false);
  assert.equal(matchesSession(item(path.join(base, 'ab')), { sessionId: 'x', dirs: [path.join(base, 'a')] }), false);
});

test('a symlinked spelling of the same folder matches', async () => {
  const base = await tmpDir();
  const real = path.join(base, 'real');
  const link = path.join(base, 'link');
  await fs.mkdir(real);
  await fs.symlink(real, link);
  assert.equal(canonical(link), real);
  assert.equal(matchesSession(item(real), { sessionId: 'x', dirs: [link] }), true);
  assert.equal(matchesSession(item(link), { sessionId: 'x', dirs: [real] }), true);
});

test('a trailing slash does not matter', async () => {
  const base = await tmpDir();
  assert.equal(matchesSession(item(`${base}/`), { sessionId: 'x', dirs: [base] }), true);
});

test('any of several session folders can match', async () => {
  const base = await tmpDir();
  const session = { sessionId: 'x', dirs: [path.join(base, 'other'), base] };
  assert.equal(matchesSession(item(path.join(base, 'proj')), session), true);
});

test('an empty session id never matches an item with an empty session id', () => {
  assert.equal(matchesSession(item('/a/one', ''), { sessionId: '', dirs: ['/b/two'] }), false);
});

test('an item with no folder matches only by session id', () => {
  assert.equal(matchesSession(item('', 's9'), { sessionId: 'other', dirs: ['/'] }), false);
});

test('everything is inside the filesystem root', () => {
  assert.equal(isInside('/a/b', '/'), true);
});
