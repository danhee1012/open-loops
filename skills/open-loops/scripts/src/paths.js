import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_NAME } from './constants.js';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEB_DIR = path.join(APP_ROOT, 'web');
export const BIN_PATH = path.join(APP_ROOT, 'bin', APP_NAME);

export async function readVersion() {
  const manifest = JSON.parse(await fs.readFile(path.join(APP_ROOT, 'package.json'), 'utf8'));
  return manifest.version;
}
