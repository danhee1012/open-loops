import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Creates a fresh, empty directory for one test. Tests never touch the real store. */
export async function tmpDir(prefix = 'ct-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return fs.realpath(dir);
}

export function baseItem(overrides = {}) {
  return {
    kind: 'confirm',
    title: 'Ship it?',
    project: 'demo',
    cwd: '/tmp/demo',
    sessionId: 's1',
    ...overrides,
  };
}
