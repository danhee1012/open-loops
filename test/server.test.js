import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { tmpDir, baseItem } from './helpers.js';
import { createItem, readItem, answerItem, markDelivered, markDone } from '../skills/open-loops/scripts/src/store.js';
import { snapshotArtifacts } from '../skills/open-loops/scripts/src/artifacts.js';
import { createServer } from '../skills/open-loops/scripts/src/server.js';

async function start(t, options = {}) {
  const root = await tmpDir();
  const webDir = await tmpDir('ct-web-');
  await fs.writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>page</title>');
  await fs.writeFile(path.join(webDir, 'app.js'), 'export {};');
  await fs.writeFile(path.join(webDir, 'render.js'), 'export {};');
  await fs.writeFile(path.join(webDir, 'patch.js'), 'export {};');
  await fs.writeFile(path.join(webDir, 'style.css'), 'body{}');
  await fs.writeFile(path.join(webDir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const server = createServer({ root, webDir, version: '9.9.9', ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }));
  return { root, port: server.address().port };
}

function call(port, method, urlPath, { headers = {}, body } = {}) {
  const defaults = method === 'POST'
    ? { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' }
    : {};
  const merged = Object.fromEntries(
    Object.entries({ ...defaults, ...headers }).filter(([, value]) => value !== null),
  );
  const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: merged, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test('lists items and reports unreadable files', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  await fs.writeFile(path.join(root, 'items', 'bad.json'), '{oops');
  const res = await call(port, 'GET', '/api/items');
  const data = res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(data.items.map((entry) => entry.id), [item.id]);
  assert.deepEqual(data.unreadable, ['bad.json']);
  assert.equal(data.version, '9.9.9');
  assert.equal(data.app, 'open-loops');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});

test('answer stores the answer and returns the item', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  const res = await call(port, 'POST', `/api/items/${item.id}/answer`, { body: { verdict: 'approve', text: 'go' } });
  assert.equal(res.status, 200);
  assert.equal(res.json().item.status, 'answered');
  assert.equal((await readItem(root, item.id)).answer.text, 'go');
});

test('answering twice returns 409 and keeps the first answer', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  await call(port, 'POST', `/api/items/${item.id}/answer`, { body: { verdict: 'approve', text: 'first' } });
  const second = await call(port, 'POST', `/api/items/${item.id}/answer`, { body: { verdict: 'reject', text: 'second' } });
  assert.equal(second.status, 409);
  assert.ok(second.json().error);
  assert.equal((await readItem(root, item.id)).answer.text, 'first');
});

test('answering a delivered item returns 409', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  await answerItem(root, item.id, { verdict: 'approve' });
  await markDelivered(root, [item.id]);
  const res = await call(port, 'POST', `/api/items/${item.id}/answer`, { body: { verdict: 'reject' } });
  assert.equal(res.status, 409);
});

test('unknown item returns 404', async (t) => {
  const { port } = await start(t);
  assert.equal((await call(port, 'POST', '/api/items/zzzzzz/answer', { body: { verdict: 'approve' } })).status, 404);
});

test('reply over 2000 characters returns 400', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem({ kind: 'feedback' }));
  const res = await call(port, 'POST', `/api/items/${item.id}/answer`, { body: { text: 'x'.repeat(2001) } });
  assert.equal(res.status, 400);
  assert.match(res.json().error, /2000/);
});

test('malformed JSON and a non-object body return 400', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  assert.equal((await call(port, 'POST', `/api/items/${item.id}/answer`, { body: '{nope' })).status, 400);
  assert.equal((await call(port, 'POST', `/api/items/${item.id}/answer`, { body: '[1]' })).status, 400);
});

test('a body over 64 KB returns 413', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  const res = await call(port, 'POST', `/api/items/${item.id}/answer`, { body: { text: 'x'.repeat(70 * 1024) } });
  assert.equal(res.status, 413);
  assert.equal((await readItem(root, item.id)).status, 'open');
});

test('dismiss, then reopen, returns the item to open', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  const dismissed = await call(port, 'POST', `/api/items/${item.id}/dismiss`);
  assert.equal(dismissed.json().item.status, 'dismissed');
  const reopened = await call(port, 'POST', `/api/items/${item.id}/reopen`);
  assert.equal(reopened.json().item.status, 'open');
});

test('clear history removes done and dismissed items', async (t) => {
  const { root, port } = await start(t);
  const done = await createItem(root, baseItem());
  const open = await createItem(root, baseItem());
  await markDone(root, [done.id]);
  const res = await call(port, 'POST', '/api/history/clear');
  assert.deepEqual(res.json(), { removed: 1 });
  assert.equal(await readItem(root, done.id), null);
  assert.ok(await readItem(root, open.id));
});

test('a request with a foreign Host header is refused', async (t) => {
  const { port } = await start(t);
  const res = await call(port, 'GET', '/api/items', { headers: { Host: 'evil.example' } });
  assert.equal(res.status, 403);
  assert.equal((await call(port, 'GET', '/api/items', { headers: { Host: `localhost:${port}` } })).status, 200);
});

test('a POST from another origin is refused', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  const url = `/api/items/${item.id}/answer`;
  const foreign = await call(port, 'POST', url, { headers: { Origin: 'http://evil.example' }, body: { verdict: 'approve' } });
  const missing = await call(port, 'POST', url, { headers: { Origin: null }, body: { verdict: 'approve' } });
  const sandboxed = await call(port, 'POST', url, { headers: { Origin: 'null' }, body: { verdict: 'approve' } });
  assert.deepEqual([foreign.status, missing.status, sandboxed.status], [403, 403, 403]);
  assert.equal((await readItem(root, item.id)).status, 'open');
});

test('a POST that is not JSON is refused', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  const res = await call(port, 'POST', `/api/items/${item.id}/answer`, {
    headers: { 'Content-Type': 'text/plain' }, body: '{"verdict":"approve"}',
  });
  assert.equal(res.status, 415);
  assert.equal((await readItem(root, item.id)).status, 'open');
});

test('serves a stored artifact as plain text', async (t) => {
  const { root, port } = await start(t);
  const [artifact] = await snapshotArtifacts(root, 'abc123', [{ kind: 'text', name: 'note.md', value: '# hi <script>' }], root);
  const res = await call(port, 'GET', `/artifacts/abc123/${artifact.file}`);
  assert.equal(res.status, 200);
  assert.equal(res.text, '# hi <script>');
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});

test('an html artifact carries the sandbox policy', async (t) => {
  const { root, port } = await start(t);
  const specs = [
    { kind: 'text', name: 'mock.html', value: '<h1>mock</h1>' },
    { kind: 'text', name: 'logo.svg', value: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    { kind: 'text', name: 'shot.png', value: 'png' },
    { kind: 'text', name: 'data.zip', value: 'zip' },
  ];
  const [html, svg, png, zip] = await snapshotArtifacts(root, 'abc123', specs, root);
  const get = (artifact) => call(port, 'GET', `/artifacts/abc123/${artifact.file}`);
  const htmlRes = await get(html);
  assert.equal(htmlRes.headers['content-security-policy'], "sandbox allow-scripts; frame-ancestors 'self'");
  assert.equal(htmlRes.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(htmlRes.headers['content-type'], 'text/html; charset=utf-8');
  const svgRes = await get(svg);
  assert.equal(svgRes.headers['content-type'], 'image/svg+xml');
  assert.equal(svgRes.headers['content-security-policy'], "sandbox allow-scripts; frame-ancestors 'self'");
  assert.equal((await get(png)).headers['content-type'], 'image/png');
  const zipRes = await get(zip);
  assert.equal(zipRes.headers['content-type'], 'application/octet-stream');
  assert.match(zipRes.headers['content-disposition'], /^attachment/);
});

test('artifact path traversal returns 404', async (t) => {
  const { root, port } = await start(t);
  const item = await createItem(root, baseItem());
  const paths = [
    `/artifacts/${item.id}/..%2F..%2Fitems%2F${item.id}.json`,
    `/artifacts/../items/${item.id}.json`,
    `/artifacts/${item.id}/%E0%A4%A`,
    `/artifacts/${item.id}/0-missing.txt`,
  ];
  for (const urlPath of paths) {
    assert.equal((await call(port, 'GET', urlPath)).status, 404, urlPath);
  }
});

test('serves the page files and nothing else from the web folder', async (t) => {
  const { port } = await start(t);
  const page = await call(port, 'GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal((await call(port, 'GET', '/api/items')).headers['x-frame-options'], 'DENY');
  assert.match((await call(port, 'GET', '/app.js')).headers['content-type'], /javascript/);
  assert.equal((await call(port, 'GET', '/render.js')).status, 200);
  assert.equal((await call(port, 'GET', '/patch.js')).status, 200);
  assert.match((await call(port, 'GET', '/style.css')).headers['content-type'], /^text\/css/);
  assert.match((await call(port, 'GET', '/logo.svg')).headers['content-type'], /^image\/svg\+xml/);
  assert.equal((await call(port, 'GET', '/..%2Fsrc%2Fstore.js')).status, 404);
  assert.equal((await call(port, 'GET', '/../src/store.js')).status, 404);
  assert.equal((await call(port, 'GET', '/nope')).status, 404);
});

test('a wrong method on a known path returns 405', async (t) => {
  const { port } = await start(t);
  assert.equal((await call(port, 'POST', '/api/items', { body: {} })).status, 405);
  assert.equal((await call(port, 'GET', '/api/history/clear')).status, 405);
});

test('status reports whether a page polled recently', async (t) => {
  const { port } = await start(t);
  const before = (await call(port, 'GET', '/api/status')).json();
  assert.deepEqual(before, { app: 'open-loops', version: '9.9.9', pageConnected: false, pid: process.pid });
  await call(port, 'GET', '/api/items');
  assert.equal((await call(port, 'GET', '/api/status')).json().pageConnected, true);
});

test('an unexpected failure returns 500 without details and is logged', async (t) => {
  const { root, port } = await start(t);
  await fs.writeFile(path.join(root, 'items'), 'a file where the folder should be');
  const res = await call(port, 'GET', '/api/items');
  assert.equal(res.status, 500);
  assert.deepEqual(res.json(), { error: 'Something went wrong. See server.log in the tracker folder.' });
  assert.match(await fs.readFile(path.join(root, 'server.log'), 'utf8'), /ENOTDIR/);
});

test('slow requests are cut off after 15 seconds', async () => {
  const server = createServer({ root: await tmpDir(), webDir: await tmpDir(), version: '1' });
  assert.equal(server.requestTimeout, 15000);
});

test('a page that says it is closing is no longer counted as open', async (t) => {
  const { port } = await start(t);
  await call(port, 'GET', '/api/items');
  assert.equal((await call(port, 'GET', '/api/status')).json().pageConnected, true);
  assert.equal((await call(port, 'POST', '/api/page/closed', { body: {} })).status, 200);
  assert.equal((await call(port, 'GET', '/api/status')).json().pageConnected, false);
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a wait is held until the page notifies, and the page is told someone was listening', async (t) => {
  const { port } = await start(t);
  const waiting = call(port, 'GET', '/api/wait?id=aaa');
  await pause(60);
  assert.equal((await call(port, 'GET', '/api/items')).json().listening, true);
  const sent = await call(port, 'POST', '/api/notify', { body: {} });
  assert.deepEqual(sent.json(), { listening: 1, ready: 0, covered: 0, seq: 1 });
  assert.deepEqual((await waiting).json(), { seq: 1, notified: true });
});

test('a wait that missed a notification is answered at once', async (t) => {
  const { port } = await start(t);
  await call(port, 'POST', '/api/notify', { body: {} });
  assert.deepEqual((await call(port, 'GET', '/api/wait?id=aaa&since=0')).json(), { seq: 1, notified: true });
});

test('a wait with a since that is not a number is held like one without it', async (t) => {
  const { port } = await start(t);
  const waiting = call(port, 'GET', '/api/wait?id=aaa&since=abc');
  await pause(60);
  assert.equal((await call(port, 'GET', '/api/items')).json().listening, true);
  await call(port, 'POST', '/api/notify', { body: {} });
  assert.deepEqual((await waiting).json(), { seq: 1, notified: true });
});

test('notifying with nobody waiting reports no listeners', async (t) => {
  const { port } = await start(t);
  assert.equal((await call(port, 'GET', '/api/items')).json().listening, false);
  assert.equal((await call(port, 'POST', '/api/notify', { body: {} })).json().listening, 0);
});

test('a held wait is let go after the hold time without a notification', async (t) => {
  const { port } = await start(t, { waitHoldMs: 40 });
  assert.deepEqual((await call(port, 'GET', '/api/wait?id=aaa')).json(), { seq: 0, notified: false });
});

test('notify is refused from another origin', async (t) => {
  const { port } = await start(t);
  const res = await call(port, 'POST', '/api/notify', { headers: { Origin: 'http://evil.example' }, body: {} });
  assert.equal(res.status, 403);
});

test('the waiting sessions are listed in one order, whichever asked first', async (t) => {
  const { port } = await start(t);
  const held = [call(port, 'GET', '/api/wait?id=bbb&session=s2')];
  await pause(40);
  held.push(call(port, 'GET', '/api/wait?id=aaa&session=s1'));
  await pause(40);
  assert.deepEqual((await call(port, 'GET', '/api/items')).json().waitingSessions, ['s1', 's2']);
  await call(port, 'POST', '/api/notify', { body: {} });
  await Promise.all(held);
});

test('notify says how many of the ready answers have their own session waiting', async (t) => {
  const { root, port } = await start(t);
  const mine = await createItem(root, baseItem({ sessionId: 's1' }));
  const theirs = await createItem(root, baseItem({ sessionId: 's2' }));
  await answerItem(root, mine.id, { verdict: 'approve' });
  await answerItem(root, theirs.id, { verdict: 'reject' });
  const waiting = call(port, 'GET', '/api/wait?id=aaa&session=s1');
  await pause(60);
  assert.deepEqual((await call(port, 'GET', '/api/items')).json().waitingSessions, ['s1']);
  assert.deepEqual((await call(port, 'POST', '/api/notify', { body: {} })).json(), { listening: 1, ready: 2, covered: 1, seq: 1 });
  await waiting;
});
