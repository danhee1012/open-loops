import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { APP_ROOT, readVersion } from '../skills/open-loops/scripts/src/paths.js';
import {
  readServerInfo, fetchStatus, isHealthy, ensureServer, stopServer, runServer, openBrowser,
} from '../skills/open-loops/scripts/src/daemon.js';

async function setup(t) {
  const root = await tmpDir();
  t.after(() => stopServer(root));
  return { root, options: { version: await readVersion(), pluginRoot: APP_ROOT, port: 0 } };
}

function listenOn(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const serverFile = (root) => path.join(root, 'server.json');

test('ensureServer starts a server, records it, and reuses it on the second call', async (t) => {
  const { root, options } = await setup(t);
  const first = await ensureServer(root, options);
  const second = await ensureServer(root, options);
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(second.port, first.port);
  assert.equal(first.url, `http://localhost:${first.port}`);
  const info = await readServerInfo(root);
  assert.equal(info.port, first.port);
  assert.equal(info.version, options.version);
  assert.equal((await fetchStatus(first.port)).app, 'open-loops');
});

test('a server record pointing at a dead process is replaced', async (t) => {
  const { root, options } = await setup(t);
  const closed = net.createServer();
  const deadPort = await listenOn(closed);
  await new Promise((resolve) => closed.close(resolve));
  await fs.writeFile(serverFile(root), JSON.stringify({ pid: 999999, port: deadPort, version: options.version, pluginRoot: APP_ROOT }));
  const result = await ensureServer(root, options);
  assert.equal(result.started, true);
  assert.equal((await fetchStatus(result.port)).app, 'open-loops');
});

test('a record whose port is held by another program is replaced', async (t) => {
  const { root, options } = await setup(t);
  const other = http.createServer((req, res) => { res.writeHead(404); res.end('nope'); });
  const port = await listenOn(other);
  t.after(() => other.close());
  await fs.writeFile(serverFile(root), JSON.stringify({ pid: process.pid, port, version: options.version, pluginRoot: APP_ROOT }));
  assert.equal(await isHealthy({ pid: process.pid, port }), false);
  const result = await ensureServer(root, options);
  assert.equal(result.started, true);
  assert.notEqual(result.port, port);
});

test('a busy default port falls through to the next one', async (t) => {
  const { root, options } = await setup(t);
  const blocker = net.createServer();
  const busyPort = await listenOn(blocker);
  t.after(() => blocker.close());
  const result = await ensureServer(root, { ...options, port: busyPort });
  assert.notEqual(result.port, busyPort);
  assert.ok(result.port > busyPort && result.port <= busyPort + 20);
});

test('a version mismatch restarts the server', async (t) => {
  const { root, options } = await setup(t);
  const first = await ensureServer(root, options);
  const second = await ensureServer(root, { ...options, version: '0.0.0-other' });
  assert.equal(second.started, true);
  assert.notEqual((await readServerInfo(root)).pid, first.pid);
});

test('a newer server already running is kept, not replaced by an older command', async (t) => {
  const { root, options } = await setup(t);
  const first = await ensureServer(root, options);
  const second = await ensureServer(root, { ...options, version: '0.0.1' });
  assert.equal(second.started, false);
  assert.equal((await readServerInfo(root)).pid, first.pid);
});

test('an older server is replaced by a newer command', async (t) => {
  const { root, options } = await setup(t);
  const first = await ensureServer(root, options);
  const second = await ensureServer(root, { ...options, version: '999.0.0' });
  assert.equal(second.started, true);
  assert.notEqual((await readServerInfo(root)).pid, first.pid);
});

test('a server started from a folder that no longer exists is restarted', async (t) => {
  const { root, options } = await setup(t);
  await ensureServer(root, options);
  const info = await readServerInfo(root);
  await fs.writeFile(serverFile(root), JSON.stringify({ ...info, pluginRoot: path.join(root, 'gone') }));
  assert.equal((await ensureServer(root, options)).started, true);
});

test('stopServer stops it and removes server.json', async (t) => {
  const { root, options } = await setup(t);
  const { port } = await ensureServer(root, options);
  assert.equal(await stopServer(root), true);
  assert.equal(await readServerInfo(root), null);
  assert.equal(await fetchStatus(port), null);
  assert.equal(await stopServer(root), false);
});

test('runServer listens on localhost and records itself', async (t) => {
  const root = await tmpDir();
  const { server, info } = await runServer(root, { port: 0, version: '1.2.3', pluginRoot: APP_ROOT });
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal(info.pid, process.pid);
  assert.deepEqual(await readServerInfo(root), info);
  assert.equal(await isHealthy(info), true);
  assert.equal(await isHealthy({ ...info, pid: info.pid + 1 }), false);
});

test('readServerInfo returns null for a missing or corrupt record', async () => {
  const root = await tmpDir();
  assert.equal(await readServerInfo(root), null);
  await fs.writeFile(serverFile(root), '{oops');
  assert.equal(await readServerInfo(root), null);
});

test('openBrowser does nothing when opening is switched off', () => {
  assert.equal(openBrowser('http://localhost:1', { OPEN_LOOPS_NO_OPEN: '1' }), false);
});

test('a server record with a pid that could signal other processes is ignored', async () => {
  const root = await tmpDir();
  for (const pid of [-1, 0, 1]) {
    await fs.writeFile(serverFile(root), JSON.stringify({ pid, port: 4517 }));
    assert.equal(await readServerInfo(root), null, `pid ${pid}`);
  }
  await fs.writeFile(serverFile(root), JSON.stringify({ pid: 4321, port: 70000 }));
  assert.equal(await readServerInfo(root), null);
});

test('several callers at once end up sharing one server', async (t) => {
  const { root, options } = await setup(t);
  const results = await Promise.all([1, 2, 3, 4].map(() => ensureServer(root, options)));
  assert.equal(new Set(results.map((result) => result.port)).size, 1);
  assert.equal(new Set(results.map((result) => result.pid)).size, 1);
  assert.equal(results.filter((result) => result.started).length, 1);
  await assert.rejects(fs.stat(path.join(root, 'server.lock')));
});

test('a lock left behind by a crashed command does not block forever', async (t) => {
  const { root, options } = await setup(t);
  const lock = path.join(root, 'server.lock');
  await fs.writeFile(lock, '');
  const old = new Date(Date.now() - 60 * 1000);
  await fs.utimes(lock, old, old);
  assert.equal((await ensureServer(root, options)).started, true);
});

test('runServer refuses to start a second server for the same store', async (t) => {
  const { root, options } = await setup(t);
  await ensureServer(root, options);
  await assert.rejects(runServer(root, { ...options, port: 0 }), /already running/);
});
