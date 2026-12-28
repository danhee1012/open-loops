import fs from 'node:fs/promises';
import { existsSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { APP_NAME, DEFAULT_PORT } from './constants.js';
import { createServer } from './server.js';

const HOST = '127.0.0.1';
const PORT_ATTEMPTS = 21;
const STATUS_TIMEOUT_MS = 500;
// Longer than the server holds a wait, so a quiet hold is not mistaken for a dead server.
const WAIT_TIMEOUT_MS = 40 * 1000;
const START_TIMEOUT_MS = 5000;
const STOP_TIMEOUT_MS = 3000;
const POLL_INTERVAL_MS = 50;
const LOCK_WAIT_MS = 10000;
const LOCK_STALE_MS = 15000;

const MAX_PORT = 65535;

const serverFile = (root) => path.join(root, 'server.json');
const isPort = (value) => Number.isInteger(value) && value > 0 && value <= MAX_PORT;
// Pids 0, 1 and negatives would signal a process group, init, or every process the user owns.
const isSafePid = (value) => Number.isInteger(value) && value > 1;
const pageUrl = (port) => `http://localhost:${port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function readServerInfo(root) {
  try {
    const info = JSON.parse(await fs.readFile(serverFile(root), 'utf8'));
    return info && isPort(info.port) && isSafePid(info.pid) ? info : null;
  } catch {
    return null;
  }
}

/** Fetches JSON from the local server. Resolves null on any failure, including a timeout. */
function getJson(port, urlPath, timeoutMs) {
  return new Promise((resolve) => {
    const options = { host: HOST, port, path: urlPath, agent: false, timeout: timeoutMs };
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

export const fetchStatus = (port) => getJson(port, '/api/status', STATUS_TIMEOUT_MS);

/** The sessions that have a wait running right now. Empty when the server cannot be reached. */
export async function fetchWaitingSessions(port) {
  const reply = await getJson(port, '/api/items', STATUS_TIMEOUT_MS);
  return Array.isArray(reply?.waitingSessions) ? reply.waitingSessions : [];
}

/** Asks to be told when the person presses Notify. Resolves null when the server cannot be reached in time. */
export function fetchWait(port, { id, session = '', since }, limitMs = WAIT_TIMEOUT_MS) {
  const query = new URLSearchParams({ id, session, ...(since === undefined ? {} : { since: String(since) }) });
  return getJson(port, `/api/wait?${query}`, Math.max(1, Math.min(limitMs, WAIT_TIMEOUT_MS)));
}

/** True only when the recorded process is really the one answering on the recorded port. */
export async function isHealthy(info) {
  const status = await fetchStatus(info.port);
  return Boolean(status) && status.app === APP_NAME && status.pid === info.pid;
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function listenOnFreePort(makeServer, firstPort) {
  const candidates = firstPort === 0
    ? [0]
    : Array.from({ length: PORT_ATTEMPTS }, (_, offset) => firstPort + offset);
  for (const port of candidates) {
    const server = makeServer();
    try {
      await listen(server, port);
      return server;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error(`No free port between ${firstPort} and ${firstPort + PORT_ATTEMPTS - 1}.`);
}

/** Runs the page server in this process and records where it is. */
export async function runServer(root, { port = DEFAULT_PORT, version, pluginRoot }) {
  await fs.mkdir(root, { recursive: true });
  const existing = await healthyInfo(root);
  if (existing) throw new Error(`The tracker page is already running at ${pageUrl(existing.port)}.`);
  const webDir = path.join(pluginRoot, 'web');
  const server = await listenOnFreePort(() => createServer({ root, webDir, version }), port);
  const info = {
    pid: process.pid,
    port: server.address().port,
    version,
    pluginRoot,
    startedAt: new Date().toISOString(),
  };
  const temp = `${serverFile(root)}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(info, null, 2));
  await fs.rename(temp, serverFile(root));
  return { server, info };
}

/** For the long-running `serve` command: forget the record when asked to stop. */
export function removeRecordOnExit(root) {
  const stop = () => {
    try {
      unlinkSync(serverFile(root));
    } catch {
      // Already gone.
    }
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function spawnServer(root, pluginRoot, port) {
  const args = [path.join(pluginRoot, 'bin', APP_NAME), 'serve'];
  if (port !== undefined) args.push('--port', String(port));
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, OPEN_LOOPS_HOME: root },
  });
  child.on('error', () => {});
  child.unref();
}

async function healthyInfo(root) {
  const info = await readServerInfo(root);
  return info && (await isHealthy(info)) ? info : null;
}

const describe = (info, started) => ({ pid: info.pid, port: info.port, url: pageUrl(info.port), started });

/** Where the page is being served and by which version, or null when it is not running. */
export async function runningPage(root) {
  const info = await healthyInfo(root);
  if (!info) return null;
  const status = await fetchStatus(info.port);
  return { url: pageUrl(info.port), version: status?.version ?? info.version };
}

/** One command at a time may start the server, so parallel `add` calls share one. */
async function acquireLock(root) {
  const file = path.join(root, 'server.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await fs.open(file, 'wx');
      await handle.close();
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stats = await fs.stat(file).catch(() => null);
    const isStale = stats && Date.now() - stats.mtimeMs > LOCK_STALE_MS;
    if (isStale) await fs.rm(file, { force: true });
    else if (Date.now() > deadline) throw new Error('Another tracker command is still starting the page.');
    else await sleep(POLL_INTERVAL_MS);
  }
}

const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** True when `running` is a later release than `wanted`. Anything that is not x.y.z is never newer. */
export function isNewerVersion(running, wanted) {
  const a = RELEASE_VERSION.exec(running ?? '');
  const b = RELEASE_VERSION.exec(wanted ?? '');
  if (!a || !b) return false;
  for (let part = 1; part <= 3; part += 1) {
    const difference = Number(a[part]) - Number(b[part]);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** A running server is good enough when it is this version or a newer one: an older command must not downgrade it. */
async function currentServer(root, version) {
  const running = await healthyInfo(root);
  if (!running || !existsSync(running.pluginRoot)) return null;
  return running.version === version || isNewerVersion(running.version, version) ? running : null;
}

/** Makes sure a current page server is running, replacing a stale or older one. */
export async function ensureServer(root, { version, pluginRoot, port }) {
  const running = await currentServer(root, version);
  if (running) return describe(running, false);
  await fs.mkdir(root, { recursive: true });
  const lock = await acquireLock(root);
  try {
    const startedMeanwhile = await currentServer(root, version);
    if (startedMeanwhile) return describe(startedMeanwhile, false);
    await stopServer(root);
    spawnServer(root, pluginRoot, port);
    const fresh = await waitFor(() => healthyInfo(root), START_TIMEOUT_MS);
    if (!fresh) throw new Error(`The tracker page did not start. Try: ${APP_NAME} serve`);
    return describe(fresh, true);
  } finally {
    await fs.rm(lock, { force: true });
  }
}

/** Stops the recorded server. Only signals a process that proves it is a tracker server. */
export async function stopServer(root) {
  const info = await readServerInfo(root);
  if (!info) return false;
  const wasRunning = await isHealthy(info);
  if (wasRunning) {
    try {
      process.kill(info.pid, 'SIGTERM');
    } catch {
      // It exited between the check and the signal.
    }
    await waitFor(async () => !(await fetchStatus(info.port)), STOP_TIMEOUT_MS);
  }
  await fs.rm(serverFile(root), { force: true });
  return wasRunning;
}

export function openBrowser(url, env = process.env) {
  if (env.OPEN_LOOPS_NO_OPEN) return false;
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return true;
}
