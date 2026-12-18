import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT } from '../src/paths.js';
import { APP_NAME } from '../src/constants.js';

const readJson = async (file) => JSON.parse(await fs.readFile(path.join(PLUGIN_ROOT, file), 'utf8'));
const readText = (file) => fs.readFile(path.join(PLUGIN_ROOT, file), 'utf8');
const trackedFiles = () => execFileSync('git', ['ls-files'], { cwd: PLUGIN_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);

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
  const commands = [...hooks.UserPromptSubmit, ...hooks.SessionStart].flatMap((group) => group.hooks.map((hook) => hook.command));
  assert.deepEqual(commands, [
    'node "${CLAUDE_PLUGIN_ROOT}/bin/tracker" hook prompt',
    'node "${CLAUDE_PLUGIN_ROOT}/bin/tracker" hook session',
  ]);
  const stats = await fs.stat(path.join(PLUGIN_ROOT, 'bin', 'tracker'));
  assert.ok(stats.mode & 0o111, 'bin/tracker must be executable');
});

test('the session hook matcher lists all five start kinds', async () => {
  const { hooks } = await readJson('hooks/hooks.json');
  assert.deepEqual(hooks.SessionStart[0].matcher.split('|').sort(), ['clear', 'compact', 'fork', 'resume', 'startup']);
});

test('both skills have name and description frontmatter', async () => {
  const main = frontmatter(await readText(`skills/${APP_NAME}/SKILL.md`));
  const open = frontmatter(await readText('skills/open/SKILL.md'));
  assert.equal(main.name, APP_NAME);
  assert.ok(main.description.length > 40);
  assert.equal(open.name, 'open');
  assert.ok(open.description);
});

test('the main skill stays short and shows every kind of item', async () => {
  const text = await readText(`skills/${APP_NAME}/SKILL.md`);
  assert.ok(text.split('\n').length <= 80);
  for (const kind of ['--kind confirm', '--kind question', '--kind feedback', '--project', 'tracker done']) {
    assert.ok(text.includes(kind), `skill should mention ${kind}`);
  }
});

test('no committed file contains an email address or a home-directory path', async () => {
  const skipped = (file) => file.startsWith('docs/superpowers/') || file === 'test/packaging.test.js';
  const offenders = [];
  for (const file of trackedFiles().filter((name) => !skipped(name))) {
    const buffer = await fs.readFile(path.join(PLUGIN_ROOT, file));
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text) || /\/Users\/\w|\/home\/\w/.test(text)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

test('the project name is hard-coded only where allowed', async () => {
  const hits = [];
  for (const file of trackedFiles().filter((name) => /^(src|web|bin)\//.test(name))) {
    const lines = (await readText(file)).split('\n');
    lines.forEach((line, index) => {
      if (line.includes(APP_NAME)) hits.push(`${file}:${index + 1}`);
    });
  }
  assert.equal(hits.length, 1, hits.join(', '));
  assert.match(hits[0], /^src\/constants\.js:/);
});

test('the readme covers install, the loop, and where data lives', async () => {
  const text = await readText('README.md');
  for (const needle of ['/plugin install', 'tracker add', '~/.claude/', 'MIT', 'macOS and Linux']) {
    assert.ok(text.includes(needle), `README should mention ${needle}`);
  }
  assert.match(await readText('LICENSE'), /^MIT License/);
});
