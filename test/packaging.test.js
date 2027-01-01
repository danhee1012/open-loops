import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_ROOT } from '../skills/open-loops/scripts/src/paths.js';
import { tmpDir } from './helpers.js';
import { SESSION_MATCHER } from '../skills/open-loops/scripts/src/setup.js';
import { APP_NAME } from '../skills/open-loops/scripts/src/constants.js';

const SKILL_DIR = path.resolve(APP_ROOT, '..');
const REPO_ROOT = path.resolve(SKILL_DIR, '..', '..');
const SCRIPTS = `skills/${APP_NAME}/scripts`;
const readJson = async (file) => JSON.parse(await fs.readFile(path.join(REPO_ROOT, file), 'utf8'));
const readText = (file) => fs.readFile(path.join(REPO_ROOT, file), 'utf8');
const trackedFiles = () => execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, 'missing frontmatter');
  return Object.fromEntries(match[1].split('\n').map((line) => {
    const index = line.indexOf(':');
    return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
  }));
}

test('manifests parse and agree on name and version', async () => {
  const pkg = await readJson('package.json');
  const plugin = await readJson('.claude-plugin/plugin.json');
  const runtime = await readJson(`${SCRIPTS}/package.json`);
  assert.equal(runtime.version, pkg.version);
  assert.equal(runtime.type, 'module');
  const market = await readJson('.claude-plugin/marketplace.json');
  assert.equal(pkg.name, APP_NAME);
  assert.equal(plugin.name, APP_NAME);
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.license, 'MIT');
  assert.ok(plugin.description && plugin.author.name);
  assert.equal(market.name, APP_NAME);
  assert.ok(market.owner.name);
  assert.deepEqual(market.plugins.map((entry) => [entry.name, entry.source]), [[APP_NAME, './']]);
});

test('hook commands point at a file that exists and is executable', async () => {
  const { hooks } = await readJson('hooks/hooks.json');
  const commands = [...hooks.UserPromptSubmit, ...hooks.SessionStart, ...hooks.SessionEnd].flatMap((group) => group.hooks.map((hook) => hook.command));
  assert.deepEqual(commands, [
    `node "\${CLAUDE_PLUGIN_ROOT}/${SCRIPTS}/bin/open-loops" hook prompt`,
    `node "\${CLAUDE_PLUGIN_ROOT}/${SCRIPTS}/bin/open-loops" hook session`,
    `node "\${CLAUDE_PLUGIN_ROOT}/${SCRIPTS}/bin/open-loops" hook end`,
  ]);
  const stats = await fs.stat(path.join(REPO_ROOT, SCRIPTS, 'bin/open-loops'));
  assert.ok(stats.mode & 0o111, 'the program must be executable');
});

test('the session hook matcher lists all five start kinds', async () => {
  const { hooks } = await readJson('hooks/hooks.json');
  assert.deepEqual(hooks.SessionStart[0].matcher.split('|').sort(), ['clear', 'compact', 'fork', 'resume', 'startup']);
  assert.equal(hooks.SessionStart[0].matcher, SESSION_MATCHER);
});

test('the repo holds exactly one skill, plus the open command for the plugin', async () => {
  assert.deepEqual(await fs.readdir(path.join(REPO_ROOT, 'skills')), [APP_NAME]);
  const main = frontmatter(await readText(`skills/${APP_NAME}/SKILL.md`));
  assert.equal(main.name, APP_NAME);
  assert.ok(main.description.length > 40);
  assert.ok(frontmatter(await readText('commands/open.md')).description);
});

test('the skill folder works on its own, copied anywhere', async () => {
  const target = path.join(await tmpDir('ct-skill-'), APP_NAME);
  await fs.cp(SKILL_DIR, target, { recursive: true });
  const env = { ...process.env, OPEN_LOOPS_HOME: await tmpDir(), CLAUDE_CONFIG_DIR: await tmpDir(), OPEN_LOOPS_NO_SERVER: '1' };
  const run = (...args) => execFileSync('node', [path.join(target, 'scripts', 'bin', APP_NAME), ...args], { env, encoding: 'utf8' });
  assert.equal(run('--version').trim(), (await readJson('package.json')).version);
  assert.match(run('add', '--kind', 'confirm', '--title', 'Ship it?'), /^Added [a-z0-9]{6}: Ship it\?/);
});

test('the plugin has no top-level bin folder, which claude.ai refuses, and names the program by path', async () => {
  await assert.rejects(fs.stat(path.join(REPO_ROOT, 'bin')), { code: 'ENOENT' });
  const program = `${SCRIPTS}/bin/${APP_NAME}`;
  assert.equal((await readJson('package.json')).bin[APP_NAME], program);
  assert.ok((await readText('commands/open.md')).includes(`node "\${CLAUDE_PLUGIN_ROOT}/${program}" open`));
});

test('the plugin icon is a square PNG the directory accepts', async () => {
  const icon = await fs.readFile(path.join(REPO_ROOT, '.claude-plugin/icon.png'));
  const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
  assert.equal(icon.toString('latin1', 1, 4), 'PNG');
  assert.equal(width, height);
  assert.ok(width >= 512 && width <= 2048);
});

test('the main skill stays short and shows every kind of item', async () => {
  const text = await readText(`skills/${APP_NAME}/SKILL.md`);
  assert.ok(text.split('\n').length <= 100);
  for (const kind of ['--kind confirm', '--kind question', '--kind feedback', '--project', 'open-loops done', 'scripts/bin/open-loops', 'open-loops setup', 'open-loops pending', 'open-loops wait']) {
    assert.ok(text.includes(kind), `skill should mention ${kind}`);
  }
});

test('no committed file contains an email address or a home-directory path', async () => {
  const skipped = (file) => file.startsWith('docs/superpowers/') || file === 'test/packaging.test.js';
  const offenders = [];
  for (const file of trackedFiles().filter((name) => !skipped(name))) {
    const buffer = await fs.readFile(path.join(REPO_ROOT, file));
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text) || /\/Users\/\w|\/home\/\w/.test(text)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

test('the project name is hard-coded only where allowed', async () => {
  const hits = [];
  for (const file of trackedFiles().filter((name) => name.startsWith(`${SCRIPTS}/`) && !name.endsWith('package.json'))) {
    const lines = (await readText(file)).split('\n');
    lines.forEach((line, index) => {
      if (line.includes(APP_NAME)) hits.push(`${file}:${index + 1}`);
    });
  }
  assert.equal(hits.length, 1, hits.join(', '));
  assert.ok(hits[0].startsWith(`${SCRIPTS}/src/constants.js:`), hits[0]);
});

test('the readme covers install, the loop, and where data lives', async () => {
  const text = await readText('README.md');
  for (const needle of ['/plugin install', 'npx skills add', 'open-loops setup', 'open-loops wait', 'Notify Claude', 'open-loops add', '~/.claude/', 'MIT', 'macOS and Linux']) {
    assert.ok(text.includes(needle), `README should mention ${needle}`);
  }
  assert.match(await readText('LICENSE'), /^MIT License/);
});
