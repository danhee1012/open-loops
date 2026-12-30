import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { APP_NAME, KINDS, STATUS, storeRoot } from './constants.js';
import { APP_ROOT, BIN_PATH, readVersion } from './paths.js';
import {
  SettingsError, settingsFile, readSettings, writeSettings, withHooks, withoutHooks, pluginEnabled, deliveryActive,
} from './setup.js';
import {
  ValidationError, validateNewItem, createItem, listItems, markDone, newId,
} from './store.js';
import {
  parseArtifactArg, parseTextArtifactArg, snapshotArtifacts, removeArtifacts,
} from './artifacts.js';
import { matchesSession } from './match.js';
import { runHook, deliver, describeAnswer } from './hook.js';
import {
  ensureServer, stopServer, runServer, removeRecordOnExit, fetchStatus, fetchWait, fetchWaitingSessions, readServerInfo, openBrowser, runningPage,
} from './daemon.js';
import {
  PhoneError, DEFAULT_HOURS, MAX_HOURS, readPhone, phoneLink, requireTunnel, startPhone, stopPhone, runGateway,
  isPublished, waitUntilPublished, DEFAULT_PUBLISH_WAIT_MS,
} from './phone.js';
import { qrText } from './qr.js';

const execFileAsync = promisify(execFile);
const STDIN_TIMEOUT_MS = 2000;
const HOOK_KINDS = Object.freeze(['prompt', 'session', 'end']);

const BOOLEAN_FLAGS = ['all', 'json', 'help', 'version', 'remove', 'off', 'blocking'];
const REPEATED_FLAGS = ['option', 'artifact', 'text-artifact'];
const VALUE_FLAGS = ['kind', 'title', 'detail', 'project', 'port', 'timeout', 'hours'];
const DEFAULT_WAIT_MINUTES = 240;
const RETRY_MS = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HELP = `Usage:
  ${APP_NAME} add --kind ${KINDS.join('|')} --title "..." [--detail "..."] [--project name]
              [--option "..."]... [--artifact <path|url>]... [--text-artifact name=text]...
              [--blocking]                  the work cannot go on without this answer
  ${APP_NAME} list [--all] [--json]     open items for this folder (or every project)
  ${APP_NAME} pending [--json]          answered items not yet delivered
  ${APP_NAME} done <id>...              mark items as handled
  ${APP_NAME} log [--all]               what was asked and answered, as markdown (history that was cleared is gone)
  ${APP_NAME} wait [--timeout minutes]  block until Notify is pressed on the page, then print the answers
  ${APP_NAME} open                      start the page if needed and open it
  ${APP_NAME} serve [--port N]          run the page server in the foreground
  ${APP_NAME} stop                      stop the background page server
  ${APP_NAME} status                    what is running, how answers arrive, what is outstanding
  ${APP_NAME} phone [--hours N]         open the page to your phone through a tunnel; prints a secret link and a code to scan
  ${APP_NAME} phone --off               close phone access
  ${APP_NAME} setup [--remove]          skill install only: have answers delivered by themselves
  ${APP_NAME} hook prompt|session|end   hook entry points (read JSON on stdin)
  ${APP_NAME} --version | --help`;

class UsageError extends Error {}

function readFlag(token, next) {
  const [name, inline] = token.slice(2).split(/=(.*)/s);
  if (BOOLEAN_FLAGS.includes(name)) return { name, value: true, used: 0 };
  if (!REPEATED_FLAGS.includes(name) && !VALUE_FLAGS.includes(name)) {
    throw new UsageError(`Unknown option --${name}.`);
  }
  if (inline !== undefined) return { name, value: inline, used: 0 };
  if (next === undefined) throw new UsageError(`--${name} needs a value.`);
  return { name, value: next, used: 1 };
}

export function parseArgs(argv) {
  const flags = Object.fromEntries(REPEATED_FLAGS.map((name) => [name, []]));
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const { name, value, used } = readFlag(token, argv[index + 1]);
    if (REPEATED_FLAGS.includes(name)) flags[name] = [...flags[name], value];
    else flags[name] = value;
    index += used;
  }
  const [command, ...rest] = positionals;
  return { command, flags, positionals: rest };
}

async function gitTopLevel(cwd) {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function resolveProject(cwd, flagValue) {
  const base = (await gitTopLevel(cwd)) ?? cwd;
  return { project: flagValue || path.basename(base), cwd: base };
}

function portFrom(flags, env) {
  const raw = flags.port ?? env.OPEN_LOOPS_PORT;
  if (raw === undefined || raw === '') return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`Not a valid port: ${raw}`);
  return port;
}

async function startPage(context) {
  const { root, flags, io } = context;
  return ensureServer(root, {
    version: await readVersion(),
    pluginRoot: APP_ROOT,
    port: portFrom(flags, io.env),
  });
}

/** Starts the page if needed and opens a tab only when none is already showing it. */
async function pageLine(context) {
  if (context.io.env.OPEN_LOOPS_NO_SERVER) return `not started (run: ${APP_NAME} open)`;
  try {
    const { url, port } = await startPage(context);
    const status = await fetchStatus(port);
    if (!status?.pageConnected) openBrowser(url, context.io.env);
    return url;
  } catch (error) {
    return `not started (${error.message})`;
  }
}

async function cmdAdd(context) {
  const { root, flags, io } = context;
  if (!flags.kind || !flags.title) {
    throw new UsageError(`${APP_NAME} add --kind ${KINDS.join('|')} --title "..." are both required.`);
  }
  const specs = [
    ...flags.artifact.map(parseArtifactArg),
    ...flags['text-artifact'].map(parseTextArtifactArg),
  ];
  const fields = { kind: flags.kind, title: flags.title, detail: flags.detail, options: flags.option };
  validateNewItem({ ...fields, artifacts: specs });
  const id = newId();
  const artifacts = await snapshotArtifacts(root, id, specs, io.cwd);
  try {
    const location = await resolveProject(io.cwd, flags.project);
    const sessionId = io.env.CLAUDE_CODE_SESSION_ID ?? '';
    const item = await createItem(root, { ...fields, ...location, id, artifacts, sessionId, blocking: flags.blocking });
    io.out(`Added ${item.id}: ${item.title}`);
  } catch (error) {
    await removeArtifacts(root, id);
    throw error;
  }
  io.out(`Page: ${await pageLine(context)}`);
  if (!(await hasWait(root, io.env))) io.out(WAIT_HINT);
  if (!(await answersArrive(io.env))) io.out(PENDING_HINT);
  return 0;
}

const WAIT_HINT = `Next: when you have added all your items, start \`${APP_NAME} wait\` as a background command and end your turn. Without it, pressing Notify Claude on the page cannot reach you.`;

/** True when this session already has a wait running, so a second one is not asked for. */
async function hasWait(root, env) {
  const sessionId = env.CLAUDE_CODE_SESSION_ID ?? '';
  const info = env.OPEN_LOOPS_NO_SERVER ? null : await readServerInfo(root);
  if (!info) return false;
  return (await fetchWaitingSessions(info.port)).includes(sessionId);
}

const PENDING_HINT = `Answers: run \`${APP_NAME} pending\` to collect them, or \`${APP_NAME} setup\` once to have them delivered by themselves.`;

async function answersArrive(env) {
  try {
    return deliveryActive(await readSettings(settingsFile(env)));
  } catch {
    return false;
  }
}

/** For a plain skill install: adds (or removes) the hooks the plugin would otherwise provide. */
async function cmdSetup({ flags, io }) {
  const file = settingsFile(io.env);
  const settings = await readSettings(file);
  if (flags.remove) {
    await writeSettings(file, withoutHooks(settings));
    io.out(`Removed the hooks from ${file}.`);
    return 0;
  }
  if (pluginEnabled(settings)) {
    io.out('The plugin is enabled and already delivers answers. Nothing to set up.');
    return 0;
  }
  await writeSettings(file, withHooks(settings, BIN_PATH));
  io.out(`Added three hooks to ${file}. They take effect in new sessions; undo with: ${APP_NAME} setup --remove`);
  return 0;
}

function sessionFor(io) {
  const dirs = [io.cwd, io.env.CLAUDE_PROJECT_DIR].filter(Boolean);
  return { sessionId: io.env.CLAUDE_CODE_SESSION_ID ?? '', dirs };
}

function printItems(items, flags, io) {
  if (flags.json) {
    io.out(JSON.stringify(items, null, 2));
    return;
  }
  if (items.length === 0) {
    io.out('No open items.');
    return;
  }
  for (const item of items) {
    io.out(`${item.id}  ${item.status.padEnd(9)}  [${item.project}]  ${item.title}`);
  }
}

async function selectItems({ root, flags, io }, keep) {
  const { items } = await listItems(root);
  const session = sessionFor(io);
  return items.filter((item) => keep(item) && (flags.all || matchesSession(item, session)));
}

async function cmdList(context) {
  const finished = [STATUS.DONE, STATUS.DISMISSED];
  printItems(await selectItems(context, (item) => !finished.includes(item.status)), context.flags, context.io);
  return 0;
}

async function cmdPending(context) {
  printItems(await selectItems(context, (item) => item.status === STATUS.ANSWERED), context.flags, context.io);
  return 0;
}

/** The decision record: every answer given so far, one markdown line each. */
async function cmdLog(context) {
  const answered = await selectItems(context, (item) => Boolean(item.answer));
  for (const item of answered) {
    context.io.out(`- ${item.answer.at.slice(0, 10)} [${item.project}] "${item.title}" → ${describeAnswer(item)}`);
  }
  return 0;
}

async function cmdDone({ root, positionals, io }) {
  if (positionals.length === 0) throw new UsageError(`${APP_NAME} done needs at least one item id.`);
  const { done, missing, pending } = await markDone(root, positionals);
  if (done.length > 0) io.out(`Done: ${done.join(' ')}`);
  if (pending.length > 0) io.out(`Left as is, the answer is not delivered yet: ${pending.join(' ')}`);
  if (missing.length > 0) io.err(`No such item: ${missing.join(' ')}`);
  return missing.length > 0 ? 1 : 0;
}

function waitMinutes(flags) {
  if (flags.timeout === undefined) return DEFAULT_WAIT_MINUTES;
  const minutes = Number(flags.timeout);
  if (!(minutes > 0)) throw new UsageError(`Not a valid number of minutes: ${flags.timeout}`);
  return minutes;
}

/** One ask: null when the server could not be reached, otherwise its answer. */
async function askOnce(context, waiter, limitMs) {
  try {
    const { port } = await startPage(context);
    const reply = await fetchWait(port, waiter, limitMs);
    return typeof reply?.seq === 'number' ? reply : null;
  } catch {
    return null;
  }
}

/** Blocks until the person presses Notify on the page and this session has answers, then prints them. */
async function cmdWait(context) {
  const { root, flags, io } = context;
  const minutes = waitMinutes(flags);
  const deadline = Date.now() + minutes * 60 * 1000;
  const session = sessionFor(io);
  const id = newId();
  let since;
  while (Date.now() < deadline) {
    const reply = await askOnce(context, { id, session: session.sessionId, since }, deadline - Date.now());
    if (!reply) {
      await sleep(Math.max(0, Math.min(RETRY_MS, deadline - Date.now())));
      continue;
    }
    since = reply.seq;
    if (reply.notified && await deliver(root, session, io.out, { ownOnly: true })) return 0;
  }
  io.out(`No answers were sent from the page within ${minutes} minutes. Collect any with: ${APP_NAME} pending`);
  return 0;
}

async function cmdOpen(context) {
  const { url } = await startPage(context);
  openBrowser(url, context.io.env);
  context.io.out(url);
  return 0;
}

async function cmdServe({ root, flags, io }) {
  const options = { version: await readVersion(), pluginRoot: APP_ROOT };
  const port = portFrom(flags, io.env);
  const { info } = await runServer(root, port === undefined ? options : { ...options, port });
  removeRecordOnExit(root);
  io.out(`Serving on http://localhost:${info.port}`);
  return new Promise(() => {});
}

async function cmdStop({ root, io }) {
  io.out((await stopServer(root)) ? 'Stopped.' : 'Not running.');
  return 0;
}

async function cmdHook({ root, positionals, io }) {
  const [kind] = positionals;
  if (!HOOK_KINDS.includes(kind)) return 0;
  const stdinText = await io.readStdin().catch(() => '');
  await runHook(kind, { root, stdinText, env: io.env, cwd: io.cwd, write: io.out });
  return 0;
}

function hoursFrom(flags) {
  if (flags.hours === undefined) return DEFAULT_HOURS;
  const hours = Number(flags.hours);
  if (!(hours > 0 && hours <= MAX_HOURS)) throw new UsageError(`--hours must be more than 0 and at most ${MAX_HOURS}.`);
  return hours;
}

const untilText = (info) => new Date(info.expiresAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

function codeFor(link) {
  try {
    return qrText(link);
  } catch {
    return '(The link is too long to draw as a code. Send it to your phone another way.)';
  }
}

const NOT_PUBLISHED = `Warning: the tunnel service has not published this address yet, so the link will not open. It can take a few minutes. If it still fails, turn phone access off and on again: ${APP_NAME} phone --off`;

function publishWaitMs(env) {
  const seconds = Number(env.OPEN_LOOPS_PHONE_WAIT);
  return env.OPEN_LOOPS_PHONE_WAIT !== undefined && seconds >= 0 ? seconds * 1000 : DEFAULT_PUBLISH_WAIT_MS;
}

/** Opens the page to the phone through a tunnel, behind a secret link, or closes it again. */
async function cmdPhone(context) {
  const { root, flags, io } = context;
  if (flags.off) {
    io.out((await stopPhone(root)) ? 'Phone access is off.' : 'Phone access was not on.');
    return 0;
  }
  let info = await readPhone(root);
  if (!info) {
    const hours = hoursFrom(flags);
    requireTunnel(io.env);
    await startPage(context);
    info = await startPhone(root, { binPath: BIN_PATH, env: io.env, hours });
  }
  const lookup = io.lookup ?? isPublished;
  const isReachable = await waitUntilPublished(info, { lookup, timeoutMs: publishWaitMs(io.env) });
  const link = phoneLink(info);
  io.out(`Phone access is on until ${untilText(info)}. Turn it off with: ${APP_NAME} phone --off`);
  io.out('Anyone who has this link can read and answer your questions, so keep it to yourself:');
  io.out(link);
  io.out(codeFor(link));
  if (!isReachable) io.out(NOT_PUBLISHED);
  return 0;
}

/** The background half of `phone`: checks the key and runs the tunnel until stopped. */
async function cmdPhoneGateway({ root, flags, io }) {
  return runGateway(root, { hours: hoursFrom(flags), env: io.env });
}

const plural = (count, noun) => `${count} ${noun}`;

async function phoneLine(phone, lookup) {
  if (!phone) return 'off';
  if (!(await lookup(new URL(phone.url).host))) {
    return `on until ${untilText(phone)}, but its address is not published, so the link will not open (restart it: ${APP_NAME} phone --off, then ${APP_NAME} phone)`;
  }
  return `on until ${untilText(phone)} (show the link with: ${APP_NAME} phone)`;
}

/** One screen that answers "is it working?": version, page, delivery, and what is outstanding. */
async function cmdStatus({ root, io }) {
  const version = await readVersion();
  const page = await runningPage(root);
  const { items } = await listItems(root);
  const open = items.filter((item) => item.status === STATUS.OPEN).length;
  const uncollected = items.filter((item) => item.status === STATUS.ANSWERED).length;
  const pageLineText = !page
    ? `not running (start it with: ${APP_NAME} open)`
    : `${page.url} (version ${page.version}${page.version === version ? '' : `, this command is ${version}`})`;
  io.out(`${APP_NAME} ${version}`);
  io.out(`Page: ${pageLineText}`);
  io.out(`Answers: ${(await answersArrive(io.env)) ? 'delivered by themselves' : `not delivered by themselves (run: ${APP_NAME} setup)`}`);
  const phone = await readPhone(root);
  io.out(`Phone: ${await phoneLine(phone, io.lookup ?? isPublished)}`);
  io.out(`Items: ${plural(open, 'waiting on you')}, ${plural(uncollected, 'answered and not yet collected')}`);
  return 0;
}

const COMMANDS = Object.freeze({
  status: cmdStatus,
  phone: cmdPhone,
  'phone-gateway': cmdPhoneGateway,
  add: cmdAdd,
  list: cmdList,
  pending: cmdPending,
  done: cmdDone,
  log: cmdLog,
  wait: cmdWait,
  open: cmdOpen,
  serve: cmdServe,
  stop: cmdStop,
  hook: cmdHook,
  setup: cmdSetup,
});

function readProcessStdin() {
  const stream = process.stdin;
  if (stream.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let text = '';
    const finish = () => {
      clearTimeout(timer);
      stream.pause();
      stream.unref?.();
      resolve(text);
    };
    const timer = setTimeout(finish, STDIN_TIMEOUT_MS);
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { text += chunk; });
    stream.on('end', finish);
    stream.on('error', finish);
  });
}

function defaultIo() {
  // A reader that goes away early (for example `| head -1`) must not crash the command half way.
  let readerGone = false;
  process.stdout.on('error', (error) => {
    if (error.code !== 'EPIPE') throw error;
    readerGone = true;
  });
  return {
    out: (text) => { if (!readerGone) process.stdout.write(`${text}\n`); },
    err: (text) => process.stderr.write(`${text}\n`),
    readStdin: readProcessStdin,
    env: process.env,
    cwd: process.cwd(),
  };
}

async function dispatch(argv, io) {
  const { command, flags, positionals } = parseArgs(argv);
  if (flags.version) {
    io.out(await readVersion());
    return 0;
  }
  if (flags.help || command === undefined || command === 'help') {
    io.out(HELP);
    return 0;
  }
  const handler = COMMANDS[command];
  if (!handler) throw new UsageError(`Unknown command: ${command}\n\n${HELP}`);
  return handler({ root: storeRoot(io.env), flags, positionals, io });
}

/** Runs one command and returns the process exit code. Expected errors print without a stack. */
export async function main(argv, io = defaultIo()) {
  const isHook = argv[0] === 'hook';
  try {
    return await dispatch(argv, io);
  } catch (error) {
    if (isHook) return 0;
    const expected = error instanceof UsageError || error instanceof ValidationError || error instanceof SettingsError
      || error instanceof PhoneError;
    io.err(expected ? error.message : `Unexpected error: ${error.message}`);
    return 1;
  }
}
