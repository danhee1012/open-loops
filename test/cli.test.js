import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpDir, baseItem } from './helpers.js';
import { BIN_PATH, readVersion } from '../skills/open-loops/scripts/src/paths.js';
import { createItem, answerItem, listItems, readItem } from '../skills/open-loops/scripts/src/store.js';
import { parseArgs, resolveProject, main } from '../skills/open-loops/scripts/src/cli.js';

const run = promisify(execFile);

async function setup({ stdin = '', env = {} } = {}) {
  const root = await tmpDir();
  const cwd = await tmpDir('ct-work-');
  const out = [];
  const err = [];
  const io = {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    readStdin: async () => stdin,
    env: { OPEN_LOOPS_HOME: root, CLAUDE_CONFIG_DIR: root, OPEN_LOOPS_NO_OPEN: '1', OPEN_LOOPS_NO_SERVER: '1', ...env },
    cwd,
  };
  return { root, cwd, io, out, err };
}

test('parseArgs collects repeated flags into arrays', () => {
  const args = parseArgs(['add', '--kind', 'question', '--title=Which one?', '--option', 'A', '--option', 'B', '--artifact', 'a.png', '--json', 'extra']);
  assert.equal(args.command, 'add');
  assert.equal(args.flags.kind, 'question');
  assert.equal(args.flags.title, 'Which one?');
  assert.deepEqual(args.flags.option, ['A', 'B']);
  assert.deepEqual(args.flags.artifact, ['a.png']);
  assert.deepEqual(args.flags['text-artifact'], []);
  assert.equal(args.flags.json, true);
  assert.deepEqual(args.positionals, ['extra']);
});

test('parseArgs rejects an unknown flag and a flag with no value', () => {
  assert.throws(() => parseArgs(['add', '--nope', 'x']), /Unknown option --nope/);
  assert.throws(() => parseArgs(['add', '--title']), /--title needs a value/);
});

test('add creates an item with options and artifacts and prints its id and the page url', async (t) => {
  const { root, cwd, io, out } = await setup({ env: { OPEN_LOOPS_NO_SERVER: '', OPEN_LOOPS_PORT: '0', CLAUDE_CODE_SESSION_ID: 'sess-1' } });
  t.after(() => main(['stop'], io));
  await fs.writeFile(path.join(cwd, 'mock.html'), '<h1>x</h1>');
  const code = await main([
    'add', '--kind', 'question', '--title', 'Which auth provider?', '--detail', 'Pick one.',
    '--option', 'Supabase', '--option', 'Clerk', '--artifact', 'mock.html',
    '--artifact', 'https://example.com/doc', '--text-artifact', 'change.diff=+a',
  ], io);
  assert.equal(code, 0);
  const { items } = await listItems(root);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(out[0], `Added ${item.id}: Which auth provider?`);
  assert.match(out[1], /^Page: http:\/\/localhost:\d+$/);
  assert.deepEqual(item.options, ['Supabase', 'Clerk']);
  assert.deepEqual(item.artifacts.map((artifact) => artifact.type), ['html', 'link', 'diff']);
  assert.equal(item.sessionId, 'sess-1');
  assert.equal(item.cwd, cwd);
  assert.equal(item.project, path.basename(cwd));
});

test('add with a title over 120 characters exits 1 and says what to shorten', async () => {
  const { root, io, err } = await setup();
  const code = await main(['add', '--kind', 'confirm', '--title', 'x'.repeat(121)], io);
  assert.equal(code, 1);
  assert.match(err.join('\n'), /120/);
  assert.equal((await listItems(root)).items.length, 0);
});

test('add with a missing artifact exits 1, names the path, and leaves no item behind', async () => {
  const { root, cwd, io, err } = await setup();
  const code = await main(['add', '--kind', 'confirm', '--title', 'Ok?', '--artifact', 'missing.png'], io);
  assert.equal(code, 1);
  assert.ok(err.join('\n').includes(path.join(cwd, 'missing.png')));
  assert.equal((await listItems(root)).items.length, 0);
  const leftovers = await fs.readdir(path.join(root, 'artifacts')).catch(() => []);
  assert.deepEqual(leftovers, []);
});

test('add without --kind or --title exits 1 with usage', async () => {
  const { io, err } = await setup();
  assert.equal(await main(['add', '--title', 'Ok?'], io), 1);
  assert.equal(await main(['add', '--kind', 'confirm'], io), 1);
  assert.match(err.join('\n'), /open-loops add --kind/);
});

test('add without a running server still records the item', async () => {
  const { root, io, out } = await setup();
  assert.equal(await main(['add', '--kind', 'feedback', '--title', 'Thoughts?'], io), 0);
  assert.equal((await listItems(root)).items.length, 1);
  assert.match(out[1], /^Page: not started/);
});

test('project is the git top-level folder name inside a repo', async () => {
  const repo = await tmpDir('ct-repo-');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const sub = path.join(repo, 'src', 'deep');
  await fs.mkdir(sub, { recursive: true });
  assert.deepEqual(await resolveProject(sub), { project: path.basename(repo), cwd: repo });
});

test('project is the folder name outside a repo, and --project overrides both', async () => {
  const dir = await tmpDir('ct-plain-');
  assert.deepEqual(await resolveProject(dir), { project: path.basename(dir), cwd: dir });
  assert.deepEqual(await resolveProject(dir, 'storefront'), { project: 'storefront', cwd: dir });
});

test('list shows only items for this folder; --all shows every project', async () => {
  const { root, cwd, io, out } = await setup();
  const mine = await createItem(root, baseItem({ cwd, title: 'Mine?' }));
  const other = await createItem(root, baseItem({ cwd: '/somewhere/else', title: 'Theirs?', sessionId: 'zz' }));
  await main(['list'], io);
  assert.ok(out.join('\n').includes(mine.id));
  assert.ok(!out.join('\n').includes(other.id));
  out.length = 0;
  await main(['list', '--all'], io);
  assert.ok(out.join('\n').includes(mine.id) && out.join('\n').includes(other.id));
});

test('list --json prints parseable JSON and an empty list says so', async () => {
  const { root, cwd, io, out } = await setup();
  await main(['list'], io);
  assert.equal(out[0], 'No open items.');
  out.length = 0;
  const item = await createItem(root, baseItem({ cwd }));
  await main(['list', '--json'], io);
  assert.deepEqual(JSON.parse(out.join('\n')).map((entry) => entry.id), [item.id]);
});

test('pending lists answered items for this folder', async () => {
  const { root, cwd, io, out } = await setup();
  const answered = await createItem(root, baseItem({ cwd }));
  const open = await createItem(root, baseItem({ cwd }));
  await answerItem(root, answered.id, { verdict: 'approve' });
  await main(['pending', '--json'], io);
  assert.deepEqual(JSON.parse(out.join('\n')).map((entry) => entry.id), [answered.id]);
  assert.ok(open.id);
});

test('done marks items and exits 1 naming an unknown id', async () => {
  const { root, cwd, io, out, err } = await setup();
  const item = await createItem(root, baseItem({ cwd }));
  assert.equal(await main(['done', item.id, 'nope00'], io), 1);
  assert.equal((await readItem(root, item.id)).status, 'done');
  assert.ok(out.join('\n').includes(item.id));
  assert.ok(err.join('\n').includes('nope00'));
  assert.equal(await main(['done'], io), 1);
});

test('hook prompt reads stdin, prints the block, and exits 0', async () => {
  const { root, cwd, io, out } = await setup();
  const item = await createItem(root, baseItem({ cwd }));
  await answerItem(root, item.id, { verdict: 'approve', text: 'go' });
  const withStdin = { ...io, readStdin: async () => JSON.stringify({ cwd, session_id: 's1' }) };
  assert.equal(await main(['hook', 'prompt'], withStdin), 0);
  assert.ok(out.join('\n').includes(item.id) && out.join('\n').includes('APPROVE'));
  assert.equal((await readItem(root, item.id)).status, 'delivered');
});

test('hook with garbage on stdin, or an unknown hook name, exits 0', async () => {
  const { io } = await setup({ stdin: 'not json' });
  assert.equal(await main(['hook', 'prompt'], io), 0);
  assert.equal(await main(['hook', 'session'], io), 0);
  assert.equal(await main(['hook', 'end'], io), 0);
  assert.equal(await main(['hook', 'whatever'], io), 0);
});

test('an unknown command exits 1; --help and --version exit 0', async () => {
  const { io, out, err } = await setup();
  assert.equal(await main(['frobnicate'], io), 1);
  assert.match(err.join('\n'), /Unknown command/);
  assert.equal(await main(['--help'], io), 0);
  assert.match(out.join('\n'), /open-loops add/);
  out.length = 0;
  assert.equal(await main(['--version'], io), 0);
  assert.equal(out[0], await readVersion());
  assert.equal(await main([], io), 0);
});

test('open starts the server and prints the url; stop stops it', async () => {
  const { io, out } = await setup({ env: { OPEN_LOOPS_NO_SERVER: '', OPEN_LOOPS_PORT: '0' } });
  assert.equal(await main(['open'], io), 0);
  assert.match(out[0], /^http:\/\/localhost:\d+$/);
  out.length = 0;
  assert.equal(await main(['stop'], io), 0);
  assert.equal(out[0], 'Stopped.');
  out.length = 0;
  await main(['stop'], io);
  assert.equal(out[0], 'Not running.');
});

test('the bin shim runs', async () => {
  const { stdout } = await run(BIN_PATH, ['--version']);
  assert.equal(stdout.trim(), await readVersion());
});

test('the bin shim exits 1 with a plain message on a bad command', async () => {
  await assert.rejects(run(BIN_PATH, ['frobnicate']), (error) => error.code === 1 && /Unknown command/.test(error.stderr) && !/at .*\.js/.test(error.stderr));
});

test('done says so when an answer has not reached Claude yet', async () => {
  const { root, cwd, io, out } = await setup();
  const item = await createItem(root, baseItem({ cwd }));
  await answerItem(root, item.id, { text: 'wait for me' });
  assert.equal(await main(['done', item.id], io), 0);
  assert.match(out.join('\n'), /not delivered yet/);
  assert.equal((await readItem(root, item.id)).status, 'answered');
});

const settingsOf = async (root) => JSON.parse(await fs.readFile(path.join(root, 'settings.json'), 'utf8'));
const hookCommands = (settings, event) => (settings.hooks?.[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command));

test('setup adds all three hooks to the settings file, keeps what is there, and is safe to repeat', async () => {
  const { root, io, out } = await setup();
  const theirs = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] };
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({ model: 'opus', hooks: { SessionStart: [theirs] } }));
  assert.equal(await main(['setup'], io), 0);
  assert.equal(await main(['setup'], io), 0);
  const settings = await settingsOf(root);
  assert.equal(settings.model, 'opus');
  assert.deepEqual(hookCommands(settings, 'UserPromptSubmit'), [`node "${BIN_PATH}" hook prompt`]);
  assert.deepEqual(hookCommands(settings, 'SessionStart'), ['echo hi', `node "${BIN_PATH}" hook session`]);
  assert.deepEqual(hookCommands(settings, 'SessionEnd'), [`node "${BIN_PATH}" hook end`]);
  assert.match(out[0], /new sessions/);
});

test('setup creates the settings file when there is none', async () => {
  const { root, io } = await setup();
  assert.equal(await main(['setup'], io), 0);
  assert.equal(hookCommands(await settingsOf(root), 'UserPromptSubmit').length, 1);
});

test('setup --remove takes only its own hooks out', async () => {
  const { root, io } = await setup();
  const theirs = { hooks: [{ type: 'command', command: 'echo hi' }] };
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [theirs] } }));
  await main(['setup'], io);
  assert.equal(await main(['setup', '--remove'], io), 0);
  assert.deepEqual(await settingsOf(root), { hooks: { UserPromptSubmit: [theirs] } });
});

test('setup leaves the settings alone when the plugin is enabled', async () => {
  const { root, io, out } = await setup();
  const before = JSON.stringify({ enabledPlugins: { [['open-loops', 'open-loops'].join('@')]: true } });
  await fs.writeFile(path.join(root, 'settings.json'), before);
  assert.equal(await main(['setup'], io), 0);
  assert.equal(await fs.readFile(path.join(root, 'settings.json'), 'utf8'), before);
  assert.match(out[0], /plugin/);
});

test('setup refuses a settings file it cannot read as JSON and does not change it', async () => {
  const { root, io, err } = await setup();
  await fs.writeFile(path.join(root, 'settings.json'), '{ broken');
  assert.equal(await main(['setup'], io), 1);
  assert.equal(await fs.readFile(path.join(root, 'settings.json'), 'utf8'), '{ broken');
  assert.match(err[0], /settings\.json/);
});

test('add says how answers come back only when delivery is not set up', async () => {
  const { io, out } = await setup();
  await main(['add', '--kind', 'confirm', '--title', 'One?'], io);
  assert.match(out.at(-1), /^Answers: .*open-loops pending.*open-loops setup/);
  await main(['setup'], io);
  out.length = 0;
  await main(['add', '--kind', 'confirm', '--title', 'Two?'], io);
  assert.ok(!out.some((line) => line.startsWith('Answers:')));
});

test('status reports the version, that the page is not running, missing delivery, and what is outstanding', async () => {
  const { root, cwd, io, out } = await setup();
  await createItem(root, baseItem({ cwd }));
  const answered = await createItem(root, baseItem({ cwd }));
  await answerItem(root, answered.id, { verdict: 'approve' });
  assert.equal(await main(['status'], io), 0);
  const text = out.join('\n');
  assert.ok(text.includes(`open-loops ${await readVersion()}`));
  assert.match(text, /^Page: not running/m);
  assert.match(text, /^Answers: not delivered by themselves \(run: open-loops setup\)/m);
  assert.match(text, /^Items: 1 waiting on you, 1 answered and not yet collected/m);
});

test('status says answers arrive by themselves once setup has added the hooks', async () => {
  const { io, out } = await setup();
  await main(['setup'], io);
  out.length = 0;
  assert.equal(await main(['status'], io), 0);
  assert.match(out.join('\n'), /^Answers: delivered by themselves/m);
});

test('status shows the running page and its version', async (t) => {
  const { root, io, out } = await setup({ env: { OPEN_LOOPS_NO_SERVER: '', OPEN_LOOPS_PORT: '0' } });
  t.after(() => main(['stop'], io));
  assert.equal(await main(['open'], io), 0);
  out.length = 0;
  assert.equal(await main(['status'], io), 0);
  assert.match(out.join('\n'), new RegExp(`^Page: http://localhost:\\d+ \\(version ${await readVersion()}\\)`, 'm'));
  assert.ok(root);
});

test('add tells Claude to start a wait when none is running for its session', async () => {
  const { io, out } = await setup({ env: { CLAUDE_CODE_SESSION_ID: 'sess-1' } });
  await main(['add', '--kind', 'confirm', '--title', 'One?'], io);
  const hint = out.find((line) => line.startsWith('Next: '));
  assert.ok(hint, out.join('\n'));
  assert.match(hint, /open-loops wait/);
  assert.match(hint, /background/);
});

test('add does not ask for a second wait when one is already running for its session', async (t) => {
  const { root, io, out } = await setup({ env: { OPEN_LOOPS_NO_SERVER: '', OPEN_LOOPS_PORT: '0', CLAUDE_CODE_SESSION_ID: 'sess-1' } });
  t.after(() => main(['stop'], io));
  await main(['open'], io);
  const { port } = JSON.parse(await fs.readFile(path.join(root, 'server.json'), 'utf8'));
  const { fetchWait } = await import('../skills/open-loops/scripts/src/daemon.js');
  fetchWait(port, { id: 'w1', session: 'sess-1' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  out.length = 0;
  await main(['add', '--kind', 'confirm', '--title', 'One?'], io);
  assert.ok(!out.some((line) => line.startsWith('Next: ')), out.join('\n'));
  out.length = 0;
  await main(['add', '--kind', 'confirm', '--title', 'Two?'], { ...io, env: { ...io.env, CLAUDE_CODE_SESSION_ID: 'sess-2' } });
  assert.ok(out.some((line) => line.startsWith('Next: ')), out.join('\n'));
});

test('add --blocking stores the item as blocking', async () => {
  const { root, io } = await setup();
  assert.equal(await main(['add', '--kind', 'confirm', '--title', 'Drop the table?', '--blocking'], io), 0);
  const { items } = await listItems(root);
  assert.equal(items[0].blocking, true);
});

test('log prints each answered item of this folder as a markdown line', async () => {
  const { root, cwd, io, out } = await setup();
  const asked = await createItem(root, baseItem({ cwd, sessionId: '' }));
  await createItem(root, baseItem({ cwd, sessionId: '', title: 'Still open?' }));
  const answered = await answerItem(root, asked.id, { verdict: 'approve', text: 'go' });
  assert.equal(await main(['log'], io), 0);
  assert.deepEqual(out, [`- ${answered.answer.at.slice(0, 10)} [demo] "Ship it?" → APPROVE — note: "go"`]);
});

test('phone is not a command in the public version', async () => {
  const { io, err } = await setup();
  assert.equal(await main(['phone'], io), 1);
  assert.match(err.join('\n'), /Unknown command: phone/);
});
