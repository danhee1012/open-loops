import { realpathSync } from 'node:fs';
import path from 'node:path';

/** One spelling per folder: resolves symlinks when the folder exists, drops trailing slashes. */
export function canonical(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** True when child is the same folder as parent or nested inside it. */
export function isInside(child, parent) {
  const childPath = canonical(child);
  const parentPath = canonical(parent);
  if (childPath === parentPath) return true;
  const prefix = parentPath.endsWith(path.sep) ? parentPath : parentPath + path.sep;
  return childPath.startsWith(prefix);
}

/**
 * An item belongs to a session when it was created by that session, or when
 * the item's folder and one of the session's folders contain one another.
 */
export function matchesSession(item, session) {
  if (session.sessionId && item.sessionId === session.sessionId) return true;
  if (!item.cwd) return false;
  return session.dirs.some((dir) => isInside(item.cwd, dir) || isInside(dir, item.cwd));
}
