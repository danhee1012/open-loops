import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEB_DIR = path.join(PLUGIN_ROOT, 'web');
export const BIN_PATH = path.join(PLUGIN_ROOT, 'bin', 'tracker');

export async function readVersion() {
  const manifest = JSON.parse(await fs.readFile(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  return manifest.version;
}
