import os from 'node:os';
import path from 'node:path';

/** The project name lives here and in the manifests only; rename in one place. */
export const APP_NAME = 'concise-tracker';
export const DEFAULT_PORT = 4517;

export const LIMITS = Object.freeze({
  title: 120,
  detail: 600,
  options: 6,
  artifacts: 8,
  artifactBytes: 10 * 1024 * 1024,
  reply: 2000,
  hookChars: 8000,
});

export const KINDS = Object.freeze(['confirm', 'question', 'feedback']);
export const VERDICTS = Object.freeze(['approve', 'reject']);

export const STATUS = Object.freeze({
  OPEN: 'open',
  ANSWERED: 'answered',
  DELIVERED: 'delivered',
  DONE: 'done',
  DISMISSED: 'dismissed',
});

export const ID_PATTERN = /^[a-z0-9]{6}$/;

export function storeRoot(env = process.env) {
  return env.CONCISE_TRACKER_HOME || path.join(os.homedir(), '.claude', APP_NAME);
}
