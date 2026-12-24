import fs from 'node:fs/promises';
import path from 'node:path';

/** A session not heard from for this long no longer holds on to its answers. */
export const SESSION_STALE_MS = 7 * 24 * 60 * 60 * 1000;

// Session ids become file names, so anything that could leave the folder is refused.
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const sessionsDir = (root) => path.join(root, 'sessions');
const sessionFile = (root, sessionId) => path.join(sessionsDir(root), `${sessionId}.json`);
const isoTime = (now) => new Date(now).toISOString();

async function writeRecord(root, record) {
  if (!SAFE_ID.test(record.sessionId)) return false;
  await fs.mkdir(sessionsDir(root), { recursive: true });
  const file = sessionFile(root, record.sessionId);
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(record, null, 2));
  await fs.rename(temp, file);
  return true;
}

/** Records that a session is alive right now. */
export function touchSession(root, sessionId, now = Date.now()) {
  return writeRecord(root, { sessionId, lastSeenAt: isoTime(now), endedAt: null });
}

/** Records that a session has ended, so its answers may go to the next session in its folder. */
export function endSession(root, sessionId, now = Date.now()) {
  return writeRecord(root, { sessionId, lastSeenAt: isoTime(now), endedAt: isoTime(now) });
}

/** Returns the record for a session, or null when there is none or it cannot be read. */
export async function readSession(root, sessionId) {
  if (!SAFE_ID.test(sessionId)) return null;
  try {
    const record = JSON.parse(await fs.readFile(sessionFile(root, sessionId), 'utf8'));
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch {
    return null;
  }
}

/**
 * True when a session can no longer collect its own answers: it ended, or it has
 * shown no sign of life for a week. Without a record, `lastSign` (for example
 * when its item was created) stands in for the last time it was seen.
 */
export function isSessionGone(record, lastSign, now = Date.now()) {
  if (record?.endedAt) return true;
  const lastSeen = Date.parse(record?.lastSeenAt ?? lastSign ?? '');
  return Number.isNaN(lastSeen) || now - lastSeen > SESSION_STALE_MS;
}
