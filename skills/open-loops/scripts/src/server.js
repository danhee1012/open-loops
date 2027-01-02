import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME } from './constants.js';
import {
  listItems, answerItem, dismissItem, reopenItem, clearHistory,
  ValidationError, NotFoundError, ConflictError,
} from './store.js';
import { resolveArtifact, detectType } from './artifacts.js';

const MAX_BODY_BYTES = 64 * 1024;
const HARD_BODY_BYTES = 1024 * 1024;
// Browsers slow a hidden tab's timers to about once a minute, so allow for that.
const PAGE_SEEN_WINDOW_MS = 90 * 1000;
const REQUEST_TIMEOUT_MS = 15000;
// A waiting command asks again after each hold, so it counts as listening across the short gap between asks.
const WAIT_HOLD_MS = 25 * 1000;
const WAITER_SEEN_WINDOW_MS = 5 * 1000;
// Artifacts may only be framed by the tracker page; the page itself may not be framed at all,
// so another website cannot overlay it and trick the user into clicking Approve.
const SANDBOX_POLICY = "sandbox allow-scripts; frame-ancestors 'self'";
const PAGE_POLICY = "default-src 'self'; img-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const ARTIFACT_FRAMING = Object.freeze({ 'X-Frame-Options': 'SAMEORIGIN' });
const GENERIC_ERROR = 'Something went wrong. See server.log in the tracker folder.';

const STATIC_FILES = Object.freeze({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/render.js': ['render.js', 'text/javascript; charset=utf-8'],
  '/patch.js': ['patch.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/logo.svg': ['logo.svg', 'image/svg+xml'],
});

const IMAGE_TYPES = Object.freeze({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
});

const ITEM_ACTIONS = Object.freeze({
  answer: (root, id, body) => answerItem(root, id, body),
  dismiss: (root, id) => dismissItem(root, id),
  reopen: (root, id) => reopenItem(root, id),
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const COMMON_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
});

function send(res, status, headers, body) {
  res.writeHead(status, { ...COMMON_HEADERS, ...headers });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify(data));
}

function allowedHosts(req) {
  const port = req.socket.localPort;
  return [`localhost:${port}`, `127.0.0.1:${port}`];
}

/** Keeps other websites out: they cannot fake the Host of a rebinding attack or our Origin. */
function checkHost(req) {
  if (!allowedHosts(req).includes(req.headers.host)) {
    throw new HttpError(403, 'This page only answers on localhost.');
  }
}

function checkWrite(req) {
  const origins = allowedHosts(req).map((host) => `http://${host}`);
  if (!origins.includes(req.headers.origin)) {
    throw new HttpError(403, 'Changes are only accepted from the tracker page.');
  }
  if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Send JSON.');
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > HARD_BODY_BYTES) req.destroy();
      else if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('close', () => reject(new HttpError(400, 'The request was cut off.')));
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) reject(new HttpError(413, 'That is too much text to send.'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

async function readJsonBody(req) {
  const text = await readBody(req);
  if (text.trim() === '') return {};
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'The request was not valid JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, 'The request must be a JSON object.');
  }
  return data;
}

function artifactHeaders(file) {
  const type = detectType(file);
  const extension = path.extname(file).slice(1).toLowerCase();
  if (type === 'html') {
    return { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': SANDBOX_POLICY };
  }
  if (type === 'image') {
    const headers = { 'Content-Type': IMAGE_TYPES[extension] };
    return extension === 'svg' ? { ...headers, 'Content-Security-Policy': SANDBOX_POLICY } : headers;
  }
  if (type === 'file') {
    return { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${file}"` };
  }
  return { 'Content-Type': 'text/plain; charset=utf-8' };
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

const awaitsDelivery = (item) => item.status === 'answered' || (item.status === 'dismissed' && !item.deliveredAt);

/** Tracks commands waiting for the person to press Notify on the page. */
function createWaitRoom(holdMs) {
  const room = { seq: 0, held: new Set(), seen: new Map() };

  /** Everyone waiting now: a map from waiter id to the session it waits for. */
  const waiters = () => {
    const now = Date.now();
    const found = new Map([...room.held].map((waiter) => [waiter.id, waiter.session]));
    for (const [id, { at, session }] of room.seen) {
      if (now - at < WAITER_SEEN_WINDOW_MS) found.set(id, session);
      else room.seen.delete(id);
    }
    return found;
  };
  const listening = () => waiters().size;
  // Sorted, so a wait that asks again does not look like a change to the page.
  const sessions = () => [...new Set([...waiters().values()].filter(Boolean))].sort();

  /** Resolves true when a notification arrives, false when the hold time passes or the caller leaves. */
  const hold = (id, session, res) => new Promise((resolve) => {
    const waiter = { id, session };
    waiter.release = (notified) => {
      clearTimeout(timer);
      room.held.delete(waiter);
      room.seen.set(id, { at: Date.now(), session });
      resolve(notified);
    };
    const timer = setTimeout(() => waiter.release(false), holdMs);
    room.held.add(waiter);
    res.on('close', () => waiter.release(false));
  });

  const notify = () => {
    room.seq += 1;
    const result = { listening: listening(), sessions: sessions(), seq: room.seq };
    for (const waiter of [...room.held]) waiter.release(true);
    return result;
  };

  const touch = (id, session) => room.seen.set(id, { at: Date.now(), session });
  return { listening, sessions, hold, notify, touch, seq: () => room.seq };
}

function buildRoutes({ root, webDir, version, waitHoldMs = WAIT_HOLD_MS }) {
  const state = { pageSeenAt: 0 };
  const waitRoom = createWaitRoom(waitHoldMs);

  const staticRoutes = Object.entries(STATIC_FILES).map(([urlPath, [fileName, contentType]]) => ({
    method: 'GET',
    matches: (pathname) => (pathname === urlPath ? [] : null),
    handle: async (req, res) => {
      const headers = { 'Content-Type': contentType, 'Content-Security-Policy': PAGE_POLICY };
      send(res, 200, headers, await fs.readFile(path.join(webDir, fileName)));
    },
  }));

  const pattern = (regex) => (pathname) => {
    const match = regex.exec(pathname);
    return match ? match.slice(1) : null;
  };

  return [
    ...staticRoutes,
    {
      method: 'GET',
      matches: pattern(/^\/api\/items$/),
      handle: async (req, res) => {
        const { items, unreadable } = await listItems(root);
        state.pageSeenAt = Date.now();
        sendJson(res, 200, { app: APP_NAME, version, items, unreadable, listening: waitRoom.listening() > 0, waitingSessions: waitRoom.sessions() });
      },
    },
    {
      method: 'GET',
      matches: pattern(/^\/api\/status$/),
      handle: async (req, res) => {
        const pageConnected = Date.now() - state.pageSeenAt < PAGE_SEEN_WINDOW_MS;
        sendJson(res, 200, { app: APP_NAME, version, pageConnected, pid: process.pid });
      },
    },
    {
      method: 'POST',
      matches: pattern(/^\/api\/items\/([^/]+)\/(answer|dismiss|reopen)$/),
      handle: async (req, res, [id, action]) => {
        const body = await readJsonBody(req);
        sendJson(res, 200, { item: await ITEM_ACTIONS[action](root, id, body) });
      },
    },
    {
      method: 'GET',
      matches: pattern(/^\/api\/wait$/),
      handle: async (req, res) => {
        const query = new URL(req.url, 'http://localhost').searchParams;
        const id = query.get('id') || 'unnamed';
        const asked = query.has('since') ? Number(query.get('since')) : NaN;
        const since = Number.isFinite(asked) ? asked : waitRoom.seq();
        const session = query.get('session') || '';
        waitRoom.touch(id, session);
        const notified = since !== waitRoom.seq() || await waitRoom.hold(id, session, res);
        if (!res.destroyed) sendJson(res, 200, { seq: waitRoom.seq(), notified });
      },
    },
    {
      method: 'POST',
      matches: pattern(/^\/api\/notify$/),
      handle: async (req, res) => {
        await readJsonBody(req);
        const { items } = await listItems(root);
        const ready = items.filter(awaitsDelivery);
        const { listening, sessions, seq } = waitRoom.notify();
        const covered = ready.filter((item) => sessions.includes(item.sessionId)).length;
        sendJson(res, 200, { listening, ready: ready.length, covered, seq });
      },
    },
    {
      method: 'POST',
      matches: pattern(/^\/api\/page\/closed$/),
      handle: async (req, res) => {
        await readJsonBody(req);
        state.pageSeenAt = 0;
        sendJson(res, 200, { ok: true });
      },
    },
    {
      method: 'POST',
      matches: pattern(/^\/api\/history\/clear$/),
      handle: async (req, res) => {
        await readJsonBody(req);
        sendJson(res, 200, { removed: await clearHistory(root) });
      },
    },
    {
      method: 'GET',
      matches: pattern(/^\/artifacts\/([^/]+)\/([^/]+)$/),
      handle: async (req, res, [id, rawFile]) => {
        const file = decodeSegment(rawFile);
        const resolved = file === null ? null : resolveArtifact(root, id, file);
        if (!resolved) throw new NotFoundError('No such artifact.');
        send(res, 200, { ...artifactHeaders(file), ...ARTIFACT_FRAMING }, await fs.readFile(resolved));
      },
    },
  ];
}

function findRoute(routes, method, pathname) {
  const candidates = routes
    .map((route) => ({ route, params: route.matches(pathname) }))
    .filter((candidate) => candidate.params !== null);
  if (candidates.length === 0) throw new HttpError(404, 'Not found.');
  const match = candidates.find((candidate) => candidate.route.method === method);
  if (!match) throw new HttpError(405, 'Method not allowed.');
  return match;
}

function statusFor(error) {
  if (error instanceof HttpError) return error.status;
  if (error instanceof ValidationError) return 400;
  if (error instanceof NotFoundError) return 404;
  if (error instanceof ConflictError) return 409;
  return 500;
}

async function logError(root, error) {
  try {
    await fs.appendFile(path.join(root, 'server.log'), `${new Date().toISOString()} ${error.stack ?? error}\n`);
  } catch {
    // Nothing more can be done if the log itself cannot be written.
  }
}

/** The caller listens on 127.0.0.1 only: createServer(...).listen(port, '127.0.0.1'). */
export function createServer({ root, webDir, version, waitHoldMs }) {
  const routes = buildRoutes({ root, webDir, version, waitHoldMs });

  const server = http.createServer(async (req, res) => {
    try {
      checkHost(req);
      const pathname = String(req.url).split('?')[0];
      const { route, params } = findRoute(routes, req.method, pathname);
      if (req.method === 'POST') checkWrite(req);
      await route.handle(req, res, params);
    } catch (error) {
      const status = statusFor(error);
      if (status === 500) await logError(root, error);
      if (res.headersSent) res.end();
      else sendJson(res, status, { error: status === 500 ? GENERIC_ERROR : error.message });
    }
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  return server;
}
