import fs from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME, LIMITS, STATUS } from './constants.js';
import { listItems, markDelivered } from './store.js';
import { matchesSession } from './match.js';

const TAG = `[${APP_NAME}]`;
// Includes NEL (U+0085) and the separators some readers treat as line breaks.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export const STANDING_INSTRUCTION = [
  `${TAG} Active. When you need a confirmation, a decision, or`,
  `feedback from the user, add each one with \`${APP_NAME} add\` (see the`,
  `${APP_NAME} skill) instead of asking in chat, and keep the reply short.`,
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

function describeAnswer(item) {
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

export function formatSession(items) {
  const open = items.filter((item) => item.status === STATUS.OPEN);
  const delivered = items.filter((item) => item.status === STATUS.DELIVERED);
  const total = open.length + delivered.length;
  if (total === 0) return STANDING_INSTRUCTION;
  const lines = [`${TAG} ${total} ${total === 1 ? 'item' : 'items'} outstanding for this folder:`];
  if (open.length > 0) lines.push(`- ${open.length} waiting on the user (run: ${APP_NAME} open)`);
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

async function matchingItems(root, session) {
  const { items, unreadable } = await listItems(root);
  if (unreadable.length > 0) {
    await logError(root, new Error(`Could not read item files: ${unreadable.join(', ')}`));
  }
  return items.filter((item) => matchesSession(item, session));
}

/** Hands this session its pending answers and records that it has them. Returns whether there were any. */
export async function deliver(root, session, write, { ownOnly = false } = {}) {
  const matching = await matchingItems(root, session);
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

async function runSession(root, session, write) {
  let items = [];
  try {
    items = await matchingItems(root, session);
  } catch (error) {
    await logError(root, error);
  }
  await write(formatSession(items));
}

/** Entry point for both hooks. Never rejects: a hook must not block the user's prompt. */
export async function runHook(kind, { root, stdinText, env, cwd, write }) {
  try {
    const session = parseHookInput(stdinText, env, cwd);
    if (kind === 'session') await runSession(root, session, write);
    else await deliver(root, session, write);
  } catch (error) {
    await logError(root, error);
  }
}
