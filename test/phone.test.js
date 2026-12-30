import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { createGateway, readPhone, waitUntilPublished } from '../skills/open-loops/scripts/src/phone.js';
import { main } from '../skills/open-loops/scripts/src/cli.js';

const KEY = 'k'.repeat(22);
const PUBLIC_HOST = 'quiet-stub-demo.trycloudflare.com';

const STUB_TUNNEL = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('stub'); process.exit(0); }
console.error('INF |  https://${PUBLIC_HOST}  |');
setInterval(() => {}, 1000);
`;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function request(port, { urlPath = '/', method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A stand-in for the page server that reports what reached it. */
async function gatewayWithUpstream(t) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-From': 'page' });
      res.end('{"ok":true}');
    });
  });
  const upstreamPort = await listen(upstream);
  const target = { port: upstreamPort };
  const gateway = createGateway({ key: KEY, targetPort: async () => target.port });
  const port = await listen(gateway);
  t.after(() => { gateway.close(); upstream.close(); });
  return { port, upstreamPort, seen, target };
}

const withKey = { cookie: `phone_key=${KEY}`, host: PUBLIC_HOST };

test('the gateway turns away a visitor with no key and never reaches the page', async (t) => {
  const { port, seen } = await gatewayWithUpstream(t);
  const res = await request(port, { urlPath: '/api/items', headers: { host: PUBLIC_HOST } });
  assert.equal(res.status, 403);
  assert.equal(seen.length, 0);
});

test('the gateway turns away a wrong key, in the link or in the cookie', async (t) => {
  const { port, seen } = await gatewayWithUpstream(t);
  assert.equal((await request(port, { urlPath: `/?key=${'x'.repeat(22)}` })).status, 403);
  assert.equal((await request(port, { headers: { cookie: 'phone_key=nope' } })).status, 403);
  assert.equal((await request(port, { headers: { cookie: `phone_key=${KEY}x` } })).status, 403);
  assert.equal(seen.length, 0);
});

test('the right key in the link is kept as a cookie and taken out of the address', async (t) => {
  const { port, seen } = await gatewayWithUpstream(t);
  const res = await request(port, { urlPath: `/?key=${KEY}&x=1`, headers: { host: PUBLIC_HOST } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/?x=1');
  const [cookie] = res.headers['set-cookie'];
  assert.ok(cookie.startsWith(`phone_key=${KEY};`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(seen.length, 0);
});

test('a visitor with the cookie reaches the page, which sees a local request and no cookie', async (t) => {
  const { port, upstreamPort, seen } = await gatewayWithUpstream(t);
  const res = await request(port, { urlPath: '/api/items?a=1', headers: withKey });
  assert.equal(res.status, 200);
  assert.equal(res.body, '{"ok":true}');
  assert.equal(res.headers['x-from'], 'page');
  assert.equal(seen[0].url, '/api/items?a=1');
  assert.equal(seen[0].headers.host, `localhost:${upstreamPort}`);
  assert.equal(seen[0].headers.cookie, undefined);
});

test('a change sent from the phone page is passed on as a change from the page', async (t) => {
  const { port, upstreamPort, seen } = await gatewayWithUpstream(t);
  const headers = { ...withKey, origin: `https://${PUBLIC_HOST}`, 'content-type': 'application/json' };
  const res = await request(port, { urlPath: '/api/items/abc123/answer', method: 'POST', headers, body: '{"verdict":"approve"}' });
  assert.equal(res.status, 200);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers.origin, `http://localhost:${upstreamPort}`);
  assert.equal(seen[0].body, '{"verdict":"approve"}');
});

test('a change sent from any other website is not passed on as a change from the page', async (t) => {
  const { port, upstreamPort, seen } = await gatewayWithUpstream(t);
  for (const origin of ['https://evil.example', `http://localhost:${upstreamPort}`]) {
    await request(port, { method: 'POST', headers: { ...withKey, origin }, body: '{}' });
  }
  assert.deepEqual(seen.map((entry) => entry.headers.origin), ['null', 'null']);
});

test('the gateway says so when the page is not running on the computer', async (t) => {
  const { port, target } = await gatewayWithUpstream(t);
  target.port = null;
  const res = await request(port, { headers: withKey });
  assert.equal(res.status, 502);
  assert.match(res.body, /not running/);
});

async function cliSetup(t, env = {}) {
  const root = await tmpDir();
  const tunnel = path.join(await tmpDir('ct-tunnel-'), 'tunnel');
  await fs.writeFile(tunnel, STUB_TUNNEL, { mode: 0o755 });
  const out = [];
  const err = [];
  const io = {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    readStdin: async () => '',
    lookup: async () => true,
    env: {
      ...process.env, OPEN_LOOPS_HOME: root, CLAUDE_CONFIG_DIR: root, OPEN_LOOPS_NO_OPEN: '1',
      OPEN_LOOPS_PORT: '0', OPEN_LOOPS_TUNNEL: tunnel, ...env,
    },
    cwd: root,
  };
  t.after(async () => {
    await main(['phone', '--off'], io);
    await main(['stop'], io);
  });
  return { root, io, out, err };
}

test('phone turns access on, prints the secret link and a code to scan, and the link opens the page', async (t) => {
  const { root, io, out } = await cliSetup(t);
  assert.equal(await main(['phone'], io), 0);
  const text = out.join('\n');
  const link = /^https:\/\/quiet-stub-demo\.trycloudflare\.com\/\?key=([A-Za-z0-9_-]{22,})$/m.exec(text);
  assert.ok(link, text);
  assert.match(text, /phone --off/);
  assert.match(text, /\u2588/);
  const info = await readPhone(root);
  assert.equal(info.url, `https://${PUBLIC_HOST}`);
  assert.equal(info.key, link[1]);
  const mode = (await fs.stat(path.join(root, 'phone.json'))).mode % 0o1000;
  assert.equal(mode, 0o600);
  const page = await request(info.port, { headers: { cookie: `phone_key=${info.key}`, host: PUBLIC_HOST } });
  assert.equal(page.status, 200);
  assert.match(page.body, /<html/i);
  assert.equal((await request(info.port)).status, 403);
});

test('phone run a second time shows the same link instead of starting another tunnel', async (t) => {
  const { root, io, out } = await cliSetup(t);
  await main(['phone'], io);
  const first = await readPhone(root);
  out.length = 0;
  assert.equal(await main(['phone'], io), 0);
  const second = await readPhone(root);
  assert.equal(second.pid, first.pid);
  assert.ok(out.join('\n').includes(`https://${PUBLIC_HOST}/?key=${first.key}`));
});

test('phone --off closes the link', async (t) => {
  const { root, io, out } = await cliSetup(t);
  await main(['phone'], io);
  const info = await readPhone(root);
  out.length = 0;
  assert.equal(await main(['phone', '--off'], io), 0);
  assert.deepEqual(out, ['Phone access is off.']);
  assert.equal(await readPhone(root), null);
  await assert.rejects(request(info.port));
  out.length = 0;
  await main(['phone', '--off'], io);
  assert.deepEqual(out, ['Phone access was not on.']);
});

test('phone explains how to get the tunnel program when it is missing', async (t) => {
  const { root, io, err } = await cliSetup(t, { OPEN_LOOPS_TUNNEL: '/nonexistent/tunnel-program' });
  assert.equal(await main(['phone'], io), 1);
  assert.match(err.join('\n'), /brew install cloudflared/);
  assert.equal(await readPhone(root), null);
});

test('status says whether phone access is on, without showing the key', async (t) => {
  const { root, io, out } = await cliSetup(t);
  await main(['status'], io);
  assert.doesNotMatch(out.join('\n'), /^Phone:/m);
  await main(['phone'], io);
  const { key } = await readPhone(root);
  out.length = 0;
  await main(['status'], io);
  const text = out.join('\n');
  assert.match(text, /^Phone: on until .+ \(show the link with: open-loops phone\)$/m);
  assert.ok(!text.includes(key));
});

test('waitUntilPublished keeps asking until the address exists, and gives up after the time allowed', async () => {
  const info = { url: `https://${PUBLIC_HOST}` };
  const asked = [];
  const lookup = async (host) => { asked.push(host); return asked.length >= 3; };
  assert.equal(await waitUntilPublished(info, { lookup, timeoutMs: 1000, intervalMs: 5 }), true);
  assert.deepEqual(asked, [PUBLIC_HOST, PUBLIC_HOST, PUBLIC_HOST]);
  assert.equal(await waitUntilPublished(info, { lookup: async () => false, timeoutMs: 30, intervalMs: 5 }), false);
});

test('phone warns instead of promising a working link when the address was never published', async (t) => {
  const { io, out } = await cliSetup(t, { OPEN_LOOPS_PHONE_WAIT: '0.05' });
  const unpublished = { ...io, lookup: async () => false };
  assert.equal(await main(['phone'], unpublished), 0);
  const text = out.join('\n');
  assert.match(text, /has not published this address/);
  assert.match(text, /phone --off/);
  out.length = 0;
  await main(['status'], unpublished);
  assert.match(out.join('\n'), /^Phone: on until .+, but its address is not published/m);
});

test('phone says nothing about publishing when the address is there', async (t) => {
  const { io, out } = await cliSetup(t);
  await main(['phone'], io);
  assert.ok(!out.join('\n').includes('not published'));
});

test('the help text does not offer phone access while it is held back from the public version', async (t) => {
  const { io, out } = await cliSetup(t);
  await main(['--help'], io);
  assert.doesNotMatch(out.join('\n'), /phone/i);
});
