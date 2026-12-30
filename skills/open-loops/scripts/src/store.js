import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { LIMITS, KINDS, VERDICTS, STATUS, ID_PATTERN } from './constants.js';

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
  }
}

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const CAN_BE_DONE = [STATUS.OPEN, STATUS.DELIVERED];

const itemsDir = (root) => path.join(root, 'items');
const itemPath = (root, id) => path.join(itemsDir(root), `${id}.json`);
const now = () => new Date().toISOString();

export function newId() {
  return Array.from(crypto.randomBytes(6), (byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join('');
}

function requireText(value, label, max) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${label} is required.`);
  }
  if (value.length > max) {
    throw new ValidationError(`${label} is ${value.length} characters; shorten it to ${max} or fewer.`);
  }
  return value.trim();
}

function optionalText(value, label, max) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new ValidationError(`${label} must be text.`);
  if (value.length > max) {
    throw new ValidationError(`${label} is ${value.length} characters; shorten it to ${max} or fewer.`);
  }
  return value;
}

function validateOptions(options = []) {
  if (!Array.isArray(options)) throw new ValidationError('Options must be a list.');
  if (options.length > LIMITS.options) {
    throw new ValidationError(`${options.length} options given; use ${LIMITS.options} or fewer.`);
  }
  return options.map((option) => requireText(option, 'Option', LIMITS.title));
}

/** Checks everything about a new item that does not need the disk. Returns the cleaned fields. */
export function validateNewItem({ kind, title, detail, options, artifacts = [] }) {
  if (!KINDS.includes(kind)) {
    throw new ValidationError(`Kind must be one of: ${KINDS.join(', ')}.`);
  }
  if (!Array.isArray(artifacts) || artifacts.length > LIMITS.artifacts) {
    throw new ValidationError(`Too many artifacts; attach ${LIMITS.artifacts} or fewer.`);
  }
  return {
    kind,
    title: requireText(title, 'Title', LIMITS.title),
    detail: optionalText(detail, 'Detail', LIMITS.detail),
    options: validateOptions(options),
  };
}

async function writeItem(root, item) {
  await fs.mkdir(itemsDir(root), { recursive: true });
  const target = itemPath(root, item.id);
  const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(item, null, 2)}\n`);
  await fs.rename(temp, target);
  return item;
}

export async function createItem(root, input) {
  const fields = validateNewItem(input);
  const id = input.id ?? newId();
  if (!ID_PATTERN.test(id)) throw new ValidationError('Item id must be six lowercase letters or digits.');
  const createdAt = now();
  return writeItem(root, {
    id,
    project: requireText(input.project, 'Project', LIMITS.title),
    cwd: input.cwd ?? '',
    sessionId: input.sessionId ?? '',
    ...fields,
    blocking: input.blocking === true,
    artifacts: input.artifacts ?? [],
    status: STATUS.OPEN,
    answer: null,
    deliveredAt: null,
    createdAt,
    updatedAt: createdAt,
  });
}

export async function readItem(root, id) {
  if (!ID_PATTERN.test(String(id))) return null;
  try {
    return JSON.parse(await fs.readFile(itemPath(root, id), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readItemFile(root, fileName) {
  try {
    const item = JSON.parse(await fs.readFile(path.join(itemsDir(root), fileName), 'utf8'));
    return item && ID_PATTERN.test(String(item.id)) && typeof item.status === 'string' ? item : null;
  } catch {
    return null;
  }
}

export async function listItems(root) {
  let names;
  try {
    names = await fs.readdir(itemsDir(root));
  } catch (error) {
    if (error.code === 'ENOENT') return { items: [], unreadable: [] };
    throw error;
  }
  const jsonNames = names.filter((name) => name.endsWith('.json')).sort();
  const loaded = await Promise.all(jsonNames.map((name) => readItemFile(root, name)));
  const items = loaded
    .filter(Boolean)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const unreadable = jsonNames.filter((_, index) => loaded[index] === null);
  return { items, unreadable };
}

async function requireItem(root, id) {
  const item = await readItem(root, id);
  if (!item) throw new NotFoundError(`No item with id ${id}.`);
  return item;
}

async function transition(root, id, allowedFrom, buildNext) {
  const item = await requireItem(root, id);
  if (!allowedFrom.includes(item.status)) {
    throw new ConflictError(`Item ${id} is ${item.status}; this needs it to be ${allowedFrom.join(' or ')}.`);
  }
  return writeItem(root, { ...buildNext(item), updatedAt: now() });
}

function buildAnswer(item, { verdict, choice, text }) {
  if (verdict !== undefined && verdict !== null && !VERDICTS.includes(verdict)) {
    throw new ValidationError(`Verdict must be one of: ${VERDICTS.join(', ')}.`);
  }
  const cleanChoice = optionalText(choice, 'Choice', LIMITS.title);
  if (cleanChoice && item.options.length > 0 && !item.options.includes(cleanChoice)) {
    throw new ValidationError('Choice must be one of the listed options.');
  }
  const cleanText = optionalText(text, 'Reply', LIMITS.reply).trim();
  if (!verdict && !cleanChoice && !cleanText) {
    throw new ValidationError('An answer needs a verdict, a choice, or a reply.');
  }
  return { verdict: verdict ?? null, choice: cleanChoice || null, text: cleanText, at: now() };
}

export function answerItem(root, id, answer = {}) {
  return transition(root, id, [STATUS.OPEN], (item) => ({
    ...item,
    status: STATUS.ANSWERED,
    answer: buildAnswer(item, answer),
  }));
}

export function dismissItem(root, id) {
  return transition(root, id, [STATUS.OPEN], (item) => ({ ...item, status: STATUS.DISMISSED }));
}

export function reopenItem(root, id) {
  return transition(root, id, [STATUS.ANSWERED, STATUS.DISMISSED], (item) => {
    if (item.deliveredAt) {
      throw new ConflictError(`Item ${id} has already been delivered to Claude.`);
    }
    return { ...item, status: STATUS.OPEN, answer: null };
  });
}

function deliveredVersion(item) {
  if (item.status === STATUS.ANSWERED) {
    return { ...item, status: STATUS.DELIVERED, deliveredAt: now(), updatedAt: now() };
  }
  if (item.status === STATUS.DISMISSED && !item.deliveredAt) {
    return { ...item, deliveredAt: now(), updatedAt: now() };
  }
  return null;
}

/**
 * Marks answers as handed to the AI. A ref may be an id, or { id, answeredAt }:
 * with answeredAt, an item whose answer changed since it was read is left alone,
 * so a reply the AI never saw is not marked as delivered.
 */
export async function markDelivered(root, refs) {
  const updated = [];
  for (const ref of refs) {
    const { id, answeredAt } = typeof ref === 'string' ? { id: ref } : ref;
    const item = await readItem(root, id);
    const unchanged = item && (answeredAt === undefined || (item.answer?.at ?? null) === answeredAt);
    const next = unchanged ? deliveredVersion(item) : null;
    if (next) updated.push(await writeItem(root, next));
  }
  return updated;
}

async function finishOne(root, id) {
  const item = await readItem(root, id);
  if (!item) return 'missing';
  // An answer the AI has not received yet must not be thrown away.
  if (item.status === STATUS.ANSWERED) return 'pending';
  if (CAN_BE_DONE.includes(item.status)) {
    await writeItem(root, { ...item, status: STATUS.DONE, updatedAt: now() });
  }
  return 'done';
}

export async function markDone(root, ids) {
  const outcomes = [];
  for (const id of ids) outcomes.push({ id, outcome: await finishOne(root, id) });
  const idsWith = (outcome) => outcomes.filter((entry) => entry.outcome === outcome).map((entry) => entry.id);
  return { done: idsWith('done'), missing: idsWith('missing'), pending: idsWith('pending') };
}

/** Finished items the AI already knows about. An undelivered dismissal stays until it is delivered. */
export const isClearable = (item) => item.status === STATUS.DONE
  || (item.status === STATUS.DISMISSED && Boolean(item.deliveredAt));

export async function clearHistory(root) {
  const { items } = await listItems(root);
  const finished = items.filter(isClearable);
  for (const item of finished) {
    await fs.rm(itemPath(root, item.id), { force: true });
    await fs.rm(path.join(root, 'artifacts', item.id), { recursive: true, force: true });
  }
  return finished.length;
}
