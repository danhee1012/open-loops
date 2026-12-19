import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpDir, baseItem } from './helpers.js';
import { storeRoot, STATUS } from '../skills/open-loops/scripts/src/constants.js';
import {
  ValidationError, ConflictError, NotFoundError,
  createItem, readItem, listItems, answerItem, dismissItem, reopenItem,
  markDelivered, markDone, clearHistory, newId,
} from '../skills/open-loops/scripts/src/store.js';

test('creates an open item and reads it back', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  assert.equal(item.status, 'open');
  assert.match(item.id, /^[a-z0-9]{6}$/);
  assert.equal(item.answer, null);
  assert.equal(item.deliveredAt, null);
  assert.equal(new Date(item.createdAt).toISOString(), item.createdAt);
  assert.deepEqual(await readItem(root, item.id), item);
});

test('newId returns six lowercase base36 characters', () => {
  assert.match(newId(), /^[a-z0-9]{6}$/);
});

test('rejects a title over 120 characters', async () => {
  const root = await tmpDir();
  await assert.rejects(
    createItem(root, baseItem({ title: 'x'.repeat(121) })),
    (err) => err instanceof ValidationError && err.message.includes('120'),
  );
});

test('rejects detail over 600, more than 6 options, an unknown kind, an empty title', async () => {
  const root = await tmpDir();
  await assert.rejects(createItem(root, baseItem({ detail: 'd'.repeat(601) })), ValidationError);
  await assert.rejects(createItem(root, baseItem({ options: ['1', '2', '3', '4', '5', '6', '7'] })), ValidationError);
  await assert.rejects(createItem(root, baseItem({ kind: 'poll' })), ValidationError);
  await assert.rejects(createItem(root, baseItem({ title: '   ' })), ValidationError);
});

test('answer moves open to answered and stores the answer', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  const answered = await answerItem(root, item.id, { verdict: 'approve', text: 'ok' });
  assert.equal(answered.status, 'answered');
  assert.equal(answered.answer.verdict, 'approve');
  assert.equal(answered.answer.text, 'ok');
  assert.equal(new Date(answered.answer.at).toISOString(), answered.answer.at);
});

test('answer does not mutate the item it was given', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  const snapshot = structuredClone(item);
  await answerItem(root, item.id, { verdict: 'reject' });
  assert.deepEqual(item, snapshot);
});

test('rejects a reply over 2000 characters', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem({ kind: 'feedback' }));
  await assert.rejects(answerItem(root, item.id, { text: 'x'.repeat(2001) }), ValidationError);
});

test('rejects a verdict other than approve or reject', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  await assert.rejects(answerItem(root, item.id, { verdict: 'maybe' }), ValidationError);
});

test('rejects an empty answer and a choice that is not one of the options', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem({ kind: 'question', options: ['A', 'B'] }));
  await assert.rejects(answerItem(root, item.id, {}), ValidationError);
  await assert.rejects(answerItem(root, item.id, { choice: 'C' }), ValidationError);
  assert.equal((await answerItem(root, item.id, { choice: 'B' })).answer.choice, 'B');
});

test('answering an item that is not open is a conflict', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  await answerItem(root, item.id, { verdict: 'approve', text: 'first' });
  await assert.rejects(answerItem(root, item.id, { verdict: 'reject', text: 'second' }), ConflictError);
  assert.equal((await readItem(root, item.id)).answer.text, 'first');
});

test('unknown id is not found', async () => {
  const root = await tmpDir();
  await assert.rejects(answerItem(root, 'zzzzzz', {}), NotFoundError);
  await assert.rejects(answerItem(root, '../../etc', {}), NotFoundError);
  assert.equal(await readItem(root, 'zzzzzz'), null);
});

test('reopen returns an answered item to open and clears the answer', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  await answerItem(root, item.id, { verdict: 'approve' });
  const reopened = await reopenItem(root, item.id);
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.answer, null);
});

test('reopen returns an undelivered dismissal to open', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  await dismissItem(root, item.id);
  assert.equal((await reopenItem(root, item.id)).status, 'open');
});

test('reopen is refused once delivered', async () => {
  const root = await tmpDir();
  const answered = await createItem(root, baseItem());
  const dismissed = await createItem(root, baseItem());
  await answerItem(root, answered.id, { verdict: 'approve' });
  await dismissItem(root, dismissed.id);
  await markDelivered(root, [answered.id, dismissed.id]);
  await assert.rejects(reopenItem(root, answered.id), ConflictError);
  await assert.rejects(reopenItem(root, dismissed.id), ConflictError);
});

test('markDelivered sets delivered on answered items and deliveredAt on dismissed ones', async () => {
  const root = await tmpDir();
  const answered = await createItem(root, baseItem());
  const dismissed = await createItem(root, baseItem());
  const open = await createItem(root, baseItem());
  await answerItem(root, answered.id, { verdict: 'approve' });
  await dismissItem(root, dismissed.id);
  const updated = await markDelivered(root, [answered.id, dismissed.id, open.id, 'nope00']);
  assert.equal(updated.length, 2);
  const a = await readItem(root, answered.id);
  const d = await readItem(root, dismissed.id);
  assert.equal(a.status, STATUS.DELIVERED);
  assert.ok(a.deliveredAt);
  assert.equal(d.status, STATUS.DISMISSED);
  assert.ok(d.deliveredAt);
  assert.equal((await readItem(root, open.id)).status, 'open');
});

test('markDone reports missing ids', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  const result = await markDone(root, [item.id, 'nope00']);
  assert.deepEqual(result, { done: [item.id], missing: ['nope00'], pending: [] });
  assert.equal((await readItem(root, item.id)).status, 'done');
});

test('listItems skips a corrupt file and reports it', async () => {
  const root = await tmpDir();
  await createItem(root, baseItem());
  await createItem(root, baseItem());
  await fs.writeFile(path.join(root, 'items', 'bad.json'), '{oops');
  const { items, unreadable } = await listItems(root);
  assert.equal(items.length, 2);
  assert.deepEqual(unreadable, ['bad.json']);
});

test('listItems on an empty store returns nothing', async () => {
  const root = await tmpDir();
  assert.deepEqual(await listItems(root), { items: [], unreadable: [] });
});

test('twenty concurrent creates all survive', async () => {
  const root = await tmpDir();
  await Promise.all(Array.from({ length: 20 }, (_, i) => createItem(root, baseItem({ title: `Item ${i}` }))));
  const { items } = await listItems(root);
  assert.equal(new Set(items.map((item) => item.id)).size, 20);
});

test('clearHistory deletes done and dismissed items and their artifact folders, keeps the rest', async () => {
  const root = await tmpDir();
  const done = await createItem(root, baseItem());
  const dismissed = await createItem(root, baseItem());
  const open = await createItem(root, baseItem());
  await fs.mkdir(path.join(root, 'artifacts', done.id), { recursive: true });
  await fs.writeFile(path.join(root, 'artifacts', done.id, '0-a.txt'), 'a');
  await markDone(root, [done.id]);
  await dismissItem(root, dismissed.id);
  await markDelivered(root, [dismissed.id]);
  assert.equal(await clearHistory(root), 2);
  const { items } = await listItems(root);
  assert.deepEqual(items.map((item) => item.id), [open.id]);
  await assert.rejects(fs.stat(path.join(root, 'artifacts', done.id)));
});

test('storeRoot honours OPEN_LOOPS_HOME', () => {
  assert.equal(storeRoot({ OPEN_LOOPS_HOME: '/x/y' }), '/x/y');
  assert.ok(storeRoot({}).endsWith(path.join('.claude', 'open-loops')));
});

test('listItems reports a file whose id is not a valid item id', async () => {
  const root = await tmpDir();
  await createItem(root, baseItem());
  const forged = { id: '"]<x>', status: 'open', createdAt: '2026-01-01T00:00:00.000Z' };
  await fs.writeFile(path.join(root, 'items', 'forged.json'), JSON.stringify(forged));
  const { items, unreadable } = await listItems(root);
  assert.equal(items.length, 1);
  assert.deepEqual(unreadable, ['forged.json']);
});

test('clearHistory keeps a dismissal the AI has not been told about yet', async () => {
  const root = await tmpDir();
  const dismissed = await createItem(root, baseItem());
  await dismissItem(root, dismissed.id);
  assert.equal(await clearHistory(root), 0);
  assert.equal((await readItem(root, dismissed.id)).status, 'dismissed');
});

test('markDelivered skips an item whose answer changed after it was read', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  const first = await answerItem(root, item.id, { text: 'first' });
  await reopenItem(root, item.id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await answerItem(root, item.id, { text: 'second' });
  const updated = await markDelivered(root, [{ id: item.id, answeredAt: first.answer.at }]);
  assert.equal(updated.length, 0);
  const current = await readItem(root, item.id);
  assert.equal(current.status, 'answered');
  assert.equal(current.answer.text, 'second');
});

test('markDone leaves an answer that has not been delivered yet', async () => {
  const root = await tmpDir();
  const item = await createItem(root, baseItem());
  await answerItem(root, item.id, { text: 'important' });
  assert.deepEqual(await markDone(root, [item.id]), { done: [], missing: [], pending: [item.id] });
  assert.equal((await readItem(root, item.id)).status, 'answered');
});
