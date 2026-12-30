import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { tmpDir } from './helpers.js';
import { BIN_PATH } from '../skills/open-loops/scripts/src/paths.js';
import { STANDING_INSTRUCTION } from '../skills/open-loops/scripts/src/hook.js';

function tracker(args, { env, cwd, stdin = '' }) {
  return new Promise((resolve) => {
    const child = execFile(BIN_PATH, args, { env, cwd }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

test('the whole loop: add, answer in the page, deliver by hook, mark done', async (t) => {
  const root = await tmpDir();
  const cwd = await tmpDir('ct-work-');
  const env = { ...process.env, OPEN_LOOPS_HOME: root, OPEN_LOOPS_NO_OPEN: '1', OPEN_LOOPS_PORT: '0' };
  delete env.CLAUDE_PROJECT_DIR;
  const run = (args, stdin) => tracker(args, { env, cwd, stdin });
  t.after(() => run(['stop']));
  await fs.writeFile(path.join(cwd, 'plan.md'), '# The plan');

  // 1. The AI adds an item with an artifact.
  const added = await run(['add', '--kind', 'confirm', '--title', 'Ship it?', '--artifact', 'plan.md']);
  assert.equal(added.code, 0, added.stderr);
  const id = /^Added ([a-z0-9]{6}):/m.exec(added.stdout)[1];
  const url = /^Page: (http:\/\/localhost:\d+)$/m.exec(added.stdout)[1].replace('localhost', '127.0.0.1');

  // 2. The page lists it and can show the artifact.
  const listed = await (await fetch(`${url}/api/items`)).json();
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].status, 'open');
  const [artifact] = listed.items[0].artifacts;
  assert.equal(await (await fetch(`${url}/artifacts/${id}/${artifact.file}`)).text(), '# The plan');

  // 3. The person answers in the page.
  const answered = await fetch(`${url}/api/items/${id}/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ verdict: 'approve', text: 'go' }),
  });
  assert.equal(answered.status, 200);

  // 4. The next prompt, in a new session after /clear, delivers the answer once.
  await run(['hook', 'end'], JSON.stringify({ cwd, session_id: listed.items[0].sessionId, reason: 'clear' }));
  const hookInput = JSON.stringify({ cwd, session_id: 'new-session' });
  const delivered = await run(['hook', 'prompt'], hookInput);
  assert.equal(delivered.code, 0);
  assert.ok(delivered.stdout.includes(id) && delivered.stdout.includes('APPROVE') && delivered.stdout.includes('go'));

  // 5. It is not delivered twice.
  assert.equal((await run(['hook', 'prompt'], hookInput)).stdout, '');

  // 6. A fresh session is told the item is still to be finished.
  const session = await run(['hook', 'session'], hookInput);
  assert.ok(session.stdout.startsWith(STANDING_INSTRUCTION));
  assert.ok(session.stdout.includes(`delivered, not yet marked done: ${id}`));

  // 7. The AI marks it done.
  assert.equal((await run(['done', id])).code, 0);
  const after = await (await fetch(`${url}/api/items`)).json();
  assert.equal(after.items[0].status, 'done');
});

test('wait: the notify button on the page wakes a waiting command with the answers', async (t) => {
  const root = await tmpDir();
  const cwd = await tmpDir('ct-work-');
  const env = { ...process.env, OPEN_LOOPS_HOME: root, OPEN_LOOPS_NO_OPEN: '1', OPEN_LOOPS_PORT: '0', CLAUDE_CODE_SESSION_ID: 'sess-w' };
  delete env.CLAUDE_PROJECT_DIR;
  const run = (args, stdin) => tracker(args, { env, cwd, stdin });
  t.after(() => run(['stop']));
  const added = await run(['add', '--kind', 'confirm', '--title', 'Ship it?']);
  const id = /^Added ([a-z0-9]{6}):/m.exec(added.stdout)[1];
  const url = /^Page: (http:\/\/localhost:\d+)$/m.exec(added.stdout)[1].replace('localhost', '127.0.0.1');
  const post = (urlPath, body) => fetch(`${url}${urlPath}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body),
  });

  const waiting = run(['wait']);
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await (await fetch(`${url}/api/items`)).json()).listening) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await post(`/api/items/${id}/answer`, { verdict: 'approve' });
  assert.equal((await (await post('/api/notify', {})).json()).listening, 1);

  const woke = await waiting;
  assert.equal(woke.code, 0, woke.stderr);
  assert.ok(woke.stdout.includes(id) && woke.stdout.includes('APPROVE'));
  assert.ok(woke.stdout.includes(`open-loops done ${id}`));
  // Delivered once: the prompt hook has nothing left to hand over.
  assert.equal((await run(['hook', 'prompt'], JSON.stringify({ cwd, session_id: 'sess-w' }))).stdout, '');
});

test('wait gives up quietly after its time limit', async (t) => {
  const root = await tmpDir();
  const cwd = await tmpDir('ct-work-');
  const env = { ...process.env, OPEN_LOOPS_HOME: root, OPEN_LOOPS_NO_OPEN: '1', OPEN_LOOPS_PORT: '0' };
  t.after(() => tracker(['stop'], { env, cwd }));
  const result = await tracker(['wait', '--timeout', '0.005'], { env, cwd });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^No answers were sent/);
});

test('a reader that closes the pipe early does not crash the command', async () => {
  const root = await tmpDir();
  const cwd = await tmpDir('ct-work-');
  const errFile = path.join(root, 'stderr.txt');
  const env = { ...process.env, OPEN_LOOPS_HOME: root, CLAUDE_CONFIG_DIR: root, OPEN_LOOPS_NO_SERVER: '1', BIN: BIN_PATH, ERR: errFile };
  await new Promise((resolve) => {
    execFile('sh', ['-c', 'node "$BIN" add --kind confirm --title "Piped?" 2>"$ERR" | { exec <&-; sleep 0.6; }'], { env, cwd }, resolve);
  });
  assert.equal(await fs.readFile(errFile, 'utf8'), '');
  const listed = await tracker(['list', '--all'], { env, cwd });
  assert.match(listed.stdout, /Piped\?/);
});
