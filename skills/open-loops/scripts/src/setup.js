import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { APP_NAME } from './constants.js';

/** The same session kinds the plugin's hooks.json listens for. */
export const SESSION_MATCHER = 'startup|resume|clear|compact|fork';

const OWN_COMMAND = new RegExp(`[\\\\/]scripts[\\\\/]bin[\\\\/]${APP_NAME}" hook (prompt|session|end)$`);
const HOOK_TIMEOUT_SECONDS = 10;
const EVENTS = Object.freeze([
  { event: 'UserPromptSubmit', kind: 'prompt' },
  { event: 'SessionStart', kind: 'session', matcher: SESSION_MATCHER },
  { event: 'SessionEnd', kind: 'end' },
]);

export class SettingsError extends Error {}

export function settingsFile(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isOwn = (hook) => typeof hook?.command === 'string' && OWN_COMMAND.test(hook.command);
const hooksOf = (group) => (Array.isArray(group?.hooks) ? group.hooks : []);

/** Reads the settings file. A missing file is an empty object; anything unreadable is an error. */
export async function readSettings(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new SettingsError(`Cannot read ${file}: ${error.message}`);
  }
  try {
    const settings = JSON.parse(text);
    if (isObject(settings)) return settings;
  } catch {
    // Reported below.
  }
  throw new SettingsError(`${file} is not a JSON object, so it was left unchanged. Fix it and run setup again.`);
}

export async function writeSettings(file, settings) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`);
  await fs.rename(temp, file);
}

/** Returns the settings without this tool's hooks; everything else is kept as it was. */
export function withoutHooks(settings) {
  if (!isObject(settings.hooks)) return settings;
  const events = Object.entries(settings.hooks).map(([event, groups]) => {
    if (!Array.isArray(groups)) return [event, groups];
    const kept = groups
      .map((group) => (hooksOf(group).some(isOwn) ? { ...group, hooks: hooksOf(group).filter((hook) => !isOwn(hook)) } : group))
      .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
    return [event, kept];
  }).filter(([, groups]) => !Array.isArray(groups) || groups.length > 0);
  const { hooks: _dropped, ...rest } = settings;
  return events.length > 0 ? { ...rest, hooks: Object.fromEntries(events) } : rest;
}

/** Returns the settings with the hooks pointing at this copy of the program. */
export function withHooks(settings, binPath) {
  const clean = withoutHooks(settings);
  const hooks = { ...(clean.hooks ?? {}) };
  for (const { event, kind, matcher } of EVENTS) {
    const hook = { type: 'command', command: `node "${binPath}" hook ${kind}`, timeout: HOOK_TIMEOUT_SECONDS };
    const group = matcher ? { matcher, hooks: [hook] } : { hooks: [hook] };
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), group];
  }
  return { ...clean, hooks };
}

export function pluginEnabled(settings) {
  const plugins = isObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
  return Object.entries(plugins).some(([name, on]) => on === true && name.startsWith(`${APP_NAME}@`));
}

/** True when answers reach the session by themselves: via the plugin or via hooks added by setup. */
export function deliveryActive(settings) {
  if (pluginEnabled(settings)) return true;
  const groups = isObject(settings.hooks) ? Object.values(settings.hooks).flat() : [];
  return groups.some((group) => hooksOf(group).some(isOwn));
}
