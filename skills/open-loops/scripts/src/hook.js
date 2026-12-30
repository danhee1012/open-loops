import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME, LIMITS, STATUS } from './constants.js';
import { listItems, markDelivered } from './store.js';
import { mayReceive } from './match.js';
import { touchSession, endSession, readSession, isSessionGone } from './sessions.js';

const TAG = `[${APP_NAME}]`;
// Includes NEL (U+0085) and the separators some readers treat as line breaks.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export const STANDING_INSTRUCTION = [
  `${TAG} Active. When you need a confirmation, a decision, or`,
  `feedback from the user, add each one with \`${APP_NAME} add\` (see the`,
  `${APP_NAME} skill) instead of asking in chat, and keep the reply short.`,
  `After adding items, start \`${APP_NAME} wait\` as a background command and end`,
  'your turn: it wakes you when the user presses Notify Claude on the page.',
  'A single trivial question may stay in chat. The user can turn this off for',
  'the session by saying so.',
].join('\n');

function parseJsonObject(text) {
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

const isFolder = (value) => typeof value === 'string' && value !== '';

export function parseHookInput(stdinText, env, fallbackCwd) {
  const data = parseJsonObject(stdinText);
  const known = [env.CLAUDE_PROJECT_DIR, data.cwd].filter(isFolder);
  const dirs = known.length > 0 ? [...new Set(known)] : [fallbackCwd];
  const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
  return { sessionId, dirs };
}

/** Keeps user text on one line and stops it from closing the surrounding quotes. */
function clean(text) {
  return String(text ?? '')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .replace(/"/g, "'")
    .trim();
}

export function describeAnswer(item) {
  if (item.status === STATUS.DISMISSED) return 'DISMISSED (the user chose not to answer)';
  const answer = item.answer ?? {};
  const head = answer.verdict ? answer.verdict.toUpperCase() : clean(answer.choice);
  const note = clean(answer.text);
  if (head && note) return `${head} — note: "${note}"`;
  if (head) return head;
  return note ? `"${note}"` : '(no answer text)';
}

const summaryLine = (item) => `${item.id} "${clean(item.title)}" → ${describeAnswer(item)}`;
const responseLine = (item) => `- ${item.id} [${clean(item.project)}] "${clean(item.title)}" → ${describeAnswer(item)}`;

const isPending = (item) => item.status === STATUS.ANSWERED
  || (item.status === STATUS.DISMISSED && !item.deliveredAt);

function promptBlock(included, remaining) {
  const noun = included.length === 1 ? 'response' : 'responses';
  const lines = [`${TAG} ${included.length} ${noun} from the user:`, ...included.map(responseLine)];
  if (remaining > 0) lines.push(`(${remaining} more will arrive on your next turn)`);
  lines.push(`Act on these, then run: ${APP_NAME} done ${included.map((item) => item.id).join(' ')}`);
  return lines.join('\n');
}

/** Builds the block the AI sees. Items that do not fit are left for the next turn. */
export function formatPrompt(items) {
  const pending = items.filter(isPending);
  let included = [];
  for (const item of pending) {
    const candidate = [...included, item];
    if (promptBlock(candidate, pending.length - candidate.length).length > LIMITS.hookChars) break;
    included = candidate;
  }
  if (included.length === 0) return { text: '', ids: [] };
  return {
    text: promptBlock(included, pending.length - included.length),
    ids: included.map((item) => item.id),
  };
}

const STALE_HOURS = 4;
const HOUR_MS = 60 * 60 * 1000;

/** Words for open questions that have waited long enough that the user may have forgotten them. */
function staleNote(open, now) {
  const hours = Math.floor((now - Math.min(...open.map((item) => Date.parse(item.createdAt)))) / HOUR_MS);
  return hours >= STALE_HOURS ? `, the oldest for ${hours} hours: remind the user` : '';
}

export function formatSession(items, now = Date.now()) {
  const open = items.filter((item) => item.status === STATUS.OPEN);
  const delivered = items.filter((item) => item.status === STATUS.DELIVERED);
  const total = open.length + delivered.length;
  if (total === 0) return STANDING_INSTRUCTION;
  const lines = [`${TAG} ${total} ${total === 1 ? 'item' : 'items'} outstanding for this folder:`];
  if (open.length > 0) lines.push(`- ${open.length} waiting on the user${staleNote(open, now)} (run: ${APP_NAME} open)`);
  lines.push(...delivered.map((item) => `- delivered, not yet marked done: ${summaryLine(item)}`));
  return `${STANDING_INSTRUCTION}\n\n${lines.join('\n')}`;
}

async function logError(root, error) {
  try {
    await fs.mkdir(root, { recursive: true });
    await fs.appendFile(path.join(root, 'hook.log'), `${new Date().toISOString()} ${error.stack ?? error}\n`);
  } catch {
    // The log itself is unavailable; a hook must still never fail the prompt.
  }
}

/** Finds out, once per owning session, whether it can still collect its own answers. */
async function goneOwners(root, items, session, now) {
  const lastSigns = new Map();
  for (const item of items) {
    if (item.sessionId && item.sessionId !== session.sessionId) lastSigns.set(item.sessionId, item.createdAt);
  }
  const checks = [...lastSigns].map(async ([sessionId, lastSign]) => (
    isSessionGone(await readSession(root, sessionId), lastSign, now) ? sessionId : null
  ));
  return new Set((await Promise.all(checks)).filter(Boolean));
}

/** The items this session may be handed: its own, and those of sessions in its folders that are gone. */
async function matchingItems(root, session, now = Date.now()) {
  const { items, unreadable } = await listItems(root);
  if (unreadable.length > 0) {
    await logError(root, new Error(`Could not read item files: ${unreadable.join(', ')}`));
  }
  const gone = await goneOwners(root, items, session, now);
  return items.filter((item) => mayReceive(item, session, gone.has(item.sessionId)));
}

/** Hands this session its pending answers and records that it has them. Returns whether there were any. */
export async function deliver(root, session, write, { ownOnly = false, now } = {}) {
  const matching = await matchingItems(root, session, now);
  // A session that is waiting must not take answers meant for another session working nearby.
  const isOwn = (item) => !item.sessionId || !session.sessionId || item.sessionId === session.sessionId;
  const items = ownOnly ? matching.filter(isOwn) : matching;
  const { text, ids } = formatPrompt(items);
  if (!text) return false;
  await write(text);
  const refs = items
    .filter((item) => ids.includes(item.id))
    .map((item) => ({ id: item.id, answeredAt: item.answer?.at ?? null }));
  await markDelivered(root, refs);
  return true;
}

async function runSession(root, session, write, now) {
  let items = [];
  try {
    items = await matchingItems(root, session, now);
  } catch (error) {
    await logError(root, error);
  }
  await write(formatSession(items, now));
}

/** Keeps the record of which sessions are alive. A failure here must not stop the hook's real work. */
async function noteSession(root, kind, sessionId, now) {
  try {
    await (kind === 'end' ? endSession : touchSession)(root, sessionId, now);
  } catch (error) {
    await logError(root, error);
  }
}

/** Entry point for all three hooks. Never rejects: a hook must not block the user's prompt. */
export async function runHook(kind, { root, stdinText, env, cwd, write, now = Date.now() }) {
  try {
    const session = parseHookInput(stdinText, env, cwd);
    await noteSession(root, kind, session.sessionId, now);
    if (kind === 'session') await runSession(root, session, write, now);
    else if (kind === 'prompt') await deliver(root, session, write, { now });
  } catch (error) {
    await logError(root, error);
  }
}
