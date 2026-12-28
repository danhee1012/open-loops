import crypto from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import fs from 'node:fs/promises';
import { writeFileSync, renameSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { APP_NAME } from './constants.js';
import { readServerInfo } from './daemon.js';

/**
 * Phone access. The page server itself keeps answering on this computer only.
 * A separate gateway process checks a secret key and passes requests on to it,
 * and a tunnel program gives that gateway an address the phone can reach.
 */

const HOST = '127.0.0.1';
const COOKIE = 'phone_key';
const KEY_BYTES = 16;
const STATUS_PATH = '/__gateway';
const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const DEFAULT_TUNNEL = 'cloudflared';
const START_TIMEOUT_MS = 30 * 1000;
const STOP_TIMEOUT_MS = 3000;
const STATUS_TIMEOUT_MS = 1000;
const POLL_INTERVAL_MS = 100;
const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_HOURS = 12;
export const MAX_HOURS = 72;

const NO_KEY = `This link needs its key. On your computer, run: ${APP_NAME} phone`;
const NO_PAGE = 'The tracker page is not running on the computer.';
const NO_TUNNEL = 'Phone access needs the cloudflared program, which is not installed. Install it with: brew install cloudflared';
const NOT_STARTED = `The tunnel did not start. See phone.log in the tracker folder, then try again: ${APP_NAME} phone`;

const SAFE_HEADERS = Object.freeze({
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
});

export class PhoneError extends Error {}

const phoneFile = (root) => path.join(root, 'phone.json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isSafePid = (value) => Number.isInteger(value) && value > 1;
const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();

/** Compares in constant time, so a guess learns nothing from how long the answer took. */
function sameKey(offered, key) {
  return typeof offered === 'string' && crypto.timingSafeEqual(digest(offered), digest(key));
}

function cookieValue(header) {
  const pair = String(header ?? '').split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`));
  return pair ? pair.slice(COOKIE.length + 1) : undefined;
}

function plain(res, status, text) {
  res.writeHead(status, SAFE_HEADERS);
  res.end(text);
}

/** Swaps the key in the link for a cookie, so the key does not stay in the address bar. */
function keepKey(res, url, key, hours) {
  url.searchParams.delete('key');
  res.writeHead(302, {
    ...SAFE_HEADERS,
    Location: `${url.pathname}${url.search}`,
    'Set-Cookie': `${COOKIE}=${key}; Path=/; Max-Age=${Math.round(hours * 3600)}; HttpOnly; Secure; SameSite=Lax`,
  });
  res.end();
}

/** Passes a request on so the page server sees it as coming from its own page, or as a stranger's. */
function forward(req, res, port) {
  const local = `localhost:${port}`;
  const { cookie, origin, ...rest } = req.headers;
  const headers = { ...rest, host: local };
  if (origin !== undefined) headers.origin = origin === `https://${req.headers.host}` ? `http://${local}` : 'null';
  const upstream = http.request({ host: HOST, port, path: req.url, method: req.method, headers, agent: false }, (reply) => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else plain(res, 502, NO_PAGE);
  });
  req.pipe(upstream);
}

async function handle(req, res, { key, targetPort, hours }) {
  const url = new URL(req.url, 'http://gateway');
  const offered = url.searchParams.get('key');
  if (offered !== null) {
    if (!sameKey(offered, key)) return plain(res, 403, NO_KEY);
    return keepKey(res, url, key, hours);
  }
  if (!sameKey(cookieValue(req.headers.cookie), key)) return plain(res, 403, NO_KEY);
  if (url.pathname === STATUS_PATH) {
    res.writeHead(200, { ...SAFE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ app: APP_NAME, pid: process.pid }));
  }
  const port = await targetPort();
  if (!port) return plain(res, 502, NO_PAGE);
  return forward(req, res, port);
}

/**
 * @param {{ key: string, targetPort: () => Promise<number|null>, hours?: number }} options
 * @returns {http.Server} listen on 127.0.0.1 only; every request must carry the key
 */
export function createGateway({ key, targetPort, hours = DEFAULT_HOURS }) {
  return http.createServer((req, res) => {
    handle(req, res, { key, targetPort, hours }).catch(() => {
      if (res.headersSent) res.destroy();
      else plain(res, 502, NO_PAGE);
    });
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The record of phone access while its gateway process is alive, otherwise null. */
export async function readPhone(root) {
  try {
    const info = JSON.parse(await fs.readFile(phoneFile(root), 'utf8'));
    const isValid = info && isSafePid(info.pid) && Number.isInteger(info.port)
      && typeof info.key === 'string' && TUNNEL_URL.test(info.url);
    return isValid && isAlive(info.pid) ? info : null;
  } catch {
    return null;
  }
}

// Asked directly, so a "no such address" answer cached by this computer does not hide a fresh one.
const PUBLIC_RESOLVERS = Object.freeze(['1.1.1.1', '8.8.8.8']);
const LOOKUP_TIMEOUT_MS = 3000;
export const DEFAULT_PUBLISH_WAIT_MS = 60 * 1000;
const PUBLISH_POLL_MS = 3000;

/** True when the public name servers know the host. */
export async function isPublished(host) {
  const resolver = new Resolver({ timeout: LOOKUP_TIMEOUT_MS, tries: 1 });
  resolver.setServers(PUBLIC_RESOLVERS);
  try {
    return (await resolver.resolve4(host)).length > 0;
  } catch {
    return false;
  }
}

/**
 * The tunnel program names an address before the tunnel service has published it, and sometimes it never does.
 * @returns {Promise<boolean>} whether the address appeared within the time allowed
 */
export async function waitUntilPublished(info, { lookup = isPublished, timeoutMs = DEFAULT_PUBLISH_WAIT_MS, intervalMs = PUBLISH_POLL_MS } = {}) {
  const host = new URL(info.url).host;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await lookup(host)) return true;
    if (Date.now() + intervalMs > deadline) return false;
    await sleep(intervalMs);
  }
}

export const phoneLink = (info) => `${info.url}/?key=${info.key}`;

/** Asks the recorded gateway who it is, so only a real gateway is ever signalled. */
function gatewayStatus(info) {
  return new Promise((resolve) => {
    const options = {
      host: HOST, port: info.port, path: STATUS_PATH, agent: false, timeout: STATUS_TIMEOUT_MS,
      headers: { cookie: `${COOKIE}=${info.key}` },
    };
    const req = http.get(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

export function tunnelProgram(env) {
  return env.OPEN_LOOPS_TUNNEL || DEFAULT_TUNNEL;
}

/** Throws a plain explanation when the tunnel program is not installed. */
export function requireTunnel(env) {
  const check = spawnSync(tunnelProgram(env), ['--version'], { stdio: 'ignore', env });
  if (check.error) throw new PhoneError(NO_TUNNEL);
}

/** Runs the gateway and its tunnel in this process until stopped, the tunnel ends, or the time is up. */
export async function runGateway(root, { hours = DEFAULT_HOURS, env = process.env } = {}) {
  await fs.mkdir(root, { recursive: true });
  const key = crypto.randomBytes(KEY_BYTES).toString('base64url');
  const targetPort = async () => (await readServerInfo(root))?.port ?? null;
  const server = createGateway({ key, targetPort, hours });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  const { port } = server.address();
  const tunnel = spawn(tunnelProgram(env), ['tunnel', '--url', `http://${HOST}:${port}`], { stdio: ['ignore', 'pipe', 'pipe'], env });
  const file = phoneFile(root);
  let isRecorded = false;
  const stop = (code) => {
    try {
      tunnel.kill();
    } catch {
      // Already gone.
    }
    if (isRecorded) {
      try {
        unlinkSync(file);
      } catch {
        // Already gone.
      }
    }
    process.exit(code);
  };
  let seen = '';
  const onOutput = (chunk) => {
    // Kept in phone.log, so a tunnel that fails to start can be diagnosed. The key is never in it.
    process.stderr.write(chunk);
    if (isRecorded) return;
    seen = `${seen}${chunk}`.slice(-4096);
    const match = TUNNEL_URL.exec(seen);
    if (!match) return;
    const now = Date.now();
    const info = {
      pid: process.pid, port, url: match[0], key,
      startedAt: new Date(now).toISOString(), expiresAt: new Date(now + hours * HOUR_MS).toISOString(),
    };
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(info, null, 2), { mode: 0o600 });
    renameSync(temp, file);
    isRecorded = true;
  };
  tunnel.stdout.on('data', onOutput);
  tunnel.stderr.on('data', onOutput);
  tunnel.on('error', () => stop(1));
  tunnel.on('exit', () => stop(1));
  process.on('SIGTERM', () => stop(0));
  process.on('SIGINT', () => stop(0));
  setTimeout(() => stop(0), hours * HOUR_MS);
  return new Promise(() => {});
}

/** Starts the gateway in the background and waits for the tunnel to give it an address. */
export async function startPhone(root, { binPath, env, hours = DEFAULT_HOURS }) {
  requireTunnel(env);
  await fs.mkdir(root, { recursive: true });
  const log = await fs.open(path.join(root, 'phone.log'), 'a');
  let hasExited = false;
  const child = spawn(process.execPath, [binPath, 'phone-gateway', '--hours', String(hours)], {
    detached: true,
    stdio: ['ignore', log.fd, log.fd],
    env: { ...env, OPEN_LOOPS_HOME: root },
  });
  child.on('error', () => { hasExited = true; });
  child.on('exit', () => { hasExited = true; });
  child.unref();
  await log.close();
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline && !hasExited) {
    const info = await readPhone(root);
    if (info && info.pid === child.pid) return info;
    await sleep(POLL_INTERVAL_MS);
  }
  if (!hasExited) child.kill();
  throw new PhoneError(NOT_STARTED);
}

/** Closes phone access. Only signals a process that proves it is the gateway. */
export async function stopPhone(root) {
  const info = await readPhone(root);
  if (!info) {
    await fs.rm(phoneFile(root), { force: true });
    return false;
  }
  const status = await gatewayStatus(info);
  const isGateway = status?.app === APP_NAME && status.pid === info.pid;
  if (isGateway) {
    process.kill(info.pid, 'SIGTERM');
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (isAlive(info.pid) && Date.now() < deadline) await sleep(POLL_INTERVAL_MS);
  }
  await fs.rm(phoneFile(root), { force: true });
  return isGateway;
}
