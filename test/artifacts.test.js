import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpDir } from './helpers.js';
import { LIMITS } from '../skills/open-loops/scripts/src/constants.js';
import { ValidationError } from '../skills/open-loops/scripts/src/store.js';
import {
  detectType, parseArtifactArg, parseTextArtifactArg,
  snapshotArtifacts, resolveArtifact, removeArtifacts,
} from '../skills/open-loops/scripts/src/artifacts.js';

const ID = 'abc123';

async function setup() {
  const root = await tmpDir();
  const work = await tmpDir('ct-work-');
  return { root, work };
}

test('detects types by extension, case-insensitively', () => {
  assert.equal(detectType('a.PNG'), 'image');
  assert.equal(detectType('x.html'), 'html');
  assert.equal(detectType('n.md'), 'markdown');
  assert.equal(detectType('c.diff'), 'diff');
  assert.equal(detectType('s.js'), 'text');
  assert.equal(detectType('z.zip'), 'file');
  assert.equal(detectType('Makefile'), 'file');
});

test('parses path, url, and inline text arguments', () => {
  assert.deepEqual(parseArtifactArg('https://example.com/a'), { kind: 'url', value: 'https://example.com/a' });
  assert.deepEqual(parseArtifactArg('src/a.js'), { kind: 'path', value: 'src/a.js' });
  assert.deepEqual(parseTextArtifactArg('change.diff=+a=b'), { kind: 'text', name: 'change.diff', value: '+a=b' });
  assert.throws(() => parseTextArtifactArg('no-equals'), ValidationError);
});

test('copies a file so later edits do not change the snapshot', async () => {
  const { root, work } = await setup();
  const source = path.join(work, 'note.txt');
  await fs.writeFile(source, 'original');
  const [artifact] = await snapshotArtifacts(root, ID, [{ kind: 'path', value: source }], work);
  await fs.writeFile(source, 'changed');
  assert.deepEqual(artifact, { name: 'note.txt', type: 'text', file: '0-note.txt' });
  assert.equal(await fs.readFile(resolveArtifact(root, ID, artifact.file), 'utf8'), 'original');
});

test('stores two files with the same name separately', async () => {
  const { root, work } = await setup();
  await fs.mkdir(path.join(work, 'sub'));
  await fs.writeFile(path.join(work, 'a.txt'), 'one');
  await fs.writeFile(path.join(work, 'sub', 'a.txt'), 'two');
  const artifacts = await snapshotArtifacts(root, ID, [
    { kind: 'path', value: 'a.txt' },
    { kind: 'path', value: 'sub/a.txt' },
  ], work);
  assert.deepEqual(artifacts.map((artifact) => artifact.file), ['0-a.txt', '1-a.txt']);
});

test('relative paths resolve against the given cwd', async () => {
  const { root, work } = await setup();
  await fs.writeFile(path.join(work, 'rel.md'), '# hi');
  const [artifact] = await snapshotArtifacts(root, ID, [{ kind: 'path', value: 'rel.md' }], work);
  assert.equal(artifact.type, 'markdown');
});

test('url becomes a link artifact with no file', async () => {
  const { root, work } = await setup();
  const url = 'https://example.com/design';
  const [artifact] = await snapshotArtifacts(root, ID, [{ kind: 'url', value: url }], work);
  assert.deepEqual(artifact, { name: url, type: 'link', url });
});

test('inline text is written as a file with the given name', async () => {
  const { root, work } = await setup();
  const [artifact] = await snapshotArtifacts(root, ID, [{ kind: 'text', name: 'change.diff', value: '+a\n-b' }], work);
  assert.equal(artifact.type, 'diff');
  assert.equal(await fs.readFile(resolveArtifact(root, ID, artifact.file), 'utf8'), '+a\n-b');
});

test('odd characters in a file name are replaced in the stored name', async () => {
  const { root, work } = await setup();
  await fs.writeFile(path.join(work, 'my shot (1).png'), 'x');
  const [artifact] = await snapshotArtifacts(root, ID, [{ kind: 'path', value: 'my shot (1).png' }], work);
  assert.equal(artifact.name, 'my shot (1).png');
  assert.equal(artifact.file, '0-my_shot__1_.png');
});

test('a missing path fails and names the path', async () => {
  const { root, work } = await setup();
  await assert.rejects(
    snapshotArtifacts(root, ID, [{ kind: 'path', value: 'nope.txt' }], work),
    (err) => err instanceof ValidationError && err.message.includes(path.join(work, 'nope.txt')),
  );
});

test('a directory fails with a plain message', async () => {
  const { root, work } = await setup();
  await assert.rejects(
    snapshotArtifacts(root, ID, [{ kind: 'path', value: work }], work),
    (err) => err instanceof ValidationError && err.message.includes('is a directory'),
  );
});

test('more than 8 artifacts is rejected', async () => {
  const { root, work } = await setup();
  const specs = Array.from({ length: 9 }, () => ({ kind: 'url', value: 'https://example.com' }));
  await assert.rejects(snapshotArtifacts(root, ID, specs, work), ValidationError);
});

test('a file over 10 MB is rejected', async () => {
  const { root, work } = await setup();
  const big = path.join(work, 'big.bin');
  await fs.writeFile(big, '');
  await fs.truncate(big, LIMITS.artifactBytes + 1);
  await assert.rejects(snapshotArtifacts(root, ID, [{ kind: 'path', value: big }], work), ValidationError);
});

test('a failed snapshot leaves no artifact folder behind', async () => {
  const { root, work } = await setup();
  await fs.writeFile(path.join(work, 'ok.txt'), 'ok');
  await assert.rejects(snapshotArtifacts(root, ID, [
    { kind: 'path', value: 'ok.txt' },
    { kind: 'path', value: 'missing.txt' },
  ], work));
  await assert.rejects(fs.stat(path.join(root, 'artifacts', ID)));
});

test('resolveArtifact blocks traversal', async () => {
  const { root, work } = await setup();
  await fs.writeFile(path.join(work, 'a.txt'), 'a');
  const [artifact] = await snapshotArtifacts(root, ID, [{ kind: 'path', value: 'a.txt' }], work);
  assert.equal(resolveArtifact(root, ID, '../../items/x.json'), null);
  assert.equal(resolveArtifact(root, ID, '..%2Fx'), null);
  assert.equal(resolveArtifact(root, ID, '/etc/passwd'), null);
  assert.equal(resolveArtifact(root, ID, 'a/b'), null);
  assert.equal(resolveArtifact(root, '../items', artifact.file), null);
  assert.equal(resolveArtifact(root, ID, '9-missing.txt'), null);
  assert.equal(resolveArtifact(root, ID, artifact.file), path.join(root, 'artifacts', ID, '0-a.txt'));
});

test('removeArtifacts deletes the item folder', async () => {
  const { root, work } = await setup();
  await snapshotArtifacts(root, ID, [{ kind: 'text', name: 'a.txt', value: 'a' }], work);
  await removeArtifacts(root, ID);
  await assert.rejects(fs.stat(path.join(root, 'artifacts', ID)));
});
