// Pure helpers shared by the page and the tests. No DOM access in this file.

const SUMMARY_LIMIT = 80;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const HISTORY = ['done', 'dismissed'];

export function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/** Inline markdown on text that is ALREADY escaped. Code spans are set aside so nothing inside them is styled. */
function renderInline(escaped) {
  const codeSpans = [];
  const withoutCode = escaped.replace(/`([^`]+)`/g, (_, code) => {
    codeSpans.push(code);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });
  return withoutCode
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\u0000(\d+)\u0000/g, (_, index) => `<code>${codeSpans[Number(index)]}</code>`);
}

const codeBlock = (lines) => `<pre><code>${lines.join('\n')}</code></pre>`;

function closeBlock(state) {
  const list = state.list.length > 0
    ? [`<ul>${state.list.map((entry) => `<li>${renderInline(entry)}</li>`).join('')}</ul>`]
    : [];
  const paragraph = state.paragraph.length > 0
    ? [`<p>${renderInline(state.paragraph.join(' '))}</p>`]
    : [];
  return { ...state, out: [...state.out, ...list, ...paragraph], list: [], paragraph: [] };
}

function addLine(state, line) {
  if (line.startsWith('```')) {
    if (state.code === null) return { ...closeBlock(state), code: [] };
    return { ...state, out: [...state.out, codeBlock(state.code)], code: null };
  }
  if (state.code !== null) return { ...state, code: [...state.code, line] };
  const heading = /^#{1,6}\s+(.*)$/.exec(line);
  if (heading) {
    const closed = closeBlock(state);
    return { ...closed, out: [...closed.out, `<h3>${renderInline(heading[1])}</h3>`] };
  }
  const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
  if (bullet) {
    const base = state.paragraph.length > 0 ? closeBlock(state) : state;
    return { ...base, list: [...base.list, bullet[1]] };
  }
  if (line.trim() === '') return closeBlock(state);
  const base = state.list.length > 0 ? closeBlock(state) : state;
  return { ...base, paragraph: [...base.paragraph, line] };
}

/** A small, safe subset of markdown. The whole input is escaped before any tag is added. */
export function renderMarkdown(text) {
  const lines = escapeHtml(text).split('\n');
  const start = { out: [], list: [], paragraph: [], code: null };
  const end = lines.reduce(addLine, start);
  const finished = end.code === null ? end : { ...end, out: [...end.out, codeBlock(end.code)], code: null };
  return closeBlock(finished).out.join('\n');
}

function diffClass(line) {
  if (line.startsWith('+++') || line.startsWith('---')) return 'ctx';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

export function renderDiff(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => `<span class="${diffClass(line)}">${escapeHtml(line)}</span>`)
    .join('\n');
}

export function groupItems(items) {
  const projects = [...new Set(items.filter((item) => item.status === 'open').map((item) => item.project))];
  return {
    open: projects.map((project) => ({
      project,
      items: items.filter((item) => item.status === 'open' && item.project === project),
    })),
    answered: items.filter((item) => item.status === 'answered'),
    delivered: items.filter((item) => item.status === 'delivered'),
    history: items
      .filter((item) => HISTORY.includes(item.status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };
}

export function timeAgo(iso, now) {
  const elapsed = now - Date.parse(iso);
  if (Number.isNaN(elapsed)) return '';
  if (elapsed < MINUTE_MS) return 'just now';
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)}m ago`;
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)}h ago`;
  return `${Math.floor(elapsed / DAY_MS)}d ago`;
}

function shorten(text) {
  return text.length <= SUMMARY_LIMIT ? text : `${text.slice(0, SUMMARY_LIMIT - 1)}…`;
}

export function answerSummary(item) {
  if (item.status === 'dismissed') return 'Dismissed';
  const answer = item.answer ?? {};
  const verdict = answer.verdict ? answer.verdict[0].toUpperCase() + answer.verdict.slice(1) : '';
  const head = verdict || answer.choice || '';
  const text = answer.text ?? '';
  if (head && text) return shorten(`${head} — ${text}`);
  return shorten(head || text || 'Answered');
}

/** The reply box contents to restore when an answer is undone. */
export function draftFromAnswer(item) {
  return { text: item.answer?.text ?? '', choice: item.answer?.choice ?? '' };
}

export function displayName(appName) {
  const words = String(appName ?? '').split('-').filter(Boolean);
  if (words.length === 0) return 'Tracker';
  return words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
}

const ACTIVE = ['open', 'answered', 'delivered'];

/** Items without a session id (older ones) are grouped by project instead. */
export function sessionKey(item) {
  return item.sessionId || `project:${item.project}`;
}

function summarizeSession(key, own) {
  const open = own.filter((item) => item.status === 'open').length;
  const waiting = own.filter((item) => item.status === 'answered' || item.status === 'delivered').length;
  return {
    key,
    projects: [...new Set(own.map((item) => item.project))],
    cwd: own[0].cwd ?? '',
    startedAt: own.map((item) => item.createdAt).sort()[0],
    lastAt: own.map((item) => item.updatedAt).sort().at(-1),
    open,
    waiting,
    total: own.length,
    active: own.some((item) => ACTIVE.includes(item.status)),
  };
}

const sessionRank = (session) => (session.open > 0 ? 0 : session.active ? 1 : 2);

/** One entry per session: open ones first, then waiting ones, then finished, newest first within each. */
export function groupSessions(items) {
  const keys = [...new Set(items.map(sessionKey))];
  return keys
    .map((key) => summarizeSession(key, items.filter((item) => sessionKey(item) === key)))
    .sort((a, b) => sessionRank(a) - sessionRank(b) || b.lastAt.localeCompare(a.lastAt));
}

/** Who a session is waiting on: 'needs-you' (open questions), 'with-claude' (answers Claude has yet to finish with), or 'finished'. */
export function sessionState(session) {
  if (session.open > 0) return 'needs-you';
  return session.waiting > 0 ? 'with-claude' : 'finished';
}

export function itemsForSession(items, key) {
  return key ? items.filter((item) => sessionKey(item) === key) : items;
}

const awaitsDelivery = (item) => item.status === 'answered' || (item.status === 'dismissed' && !item.deliveredAt);

/** What the Notify button at the bottom of the page shows. */
export function notifyState(items, waitingSessions = []) {
  const pending = items.filter(awaitsDelivery);
  const ready = pending.length;
  const covered = pending.filter((item) => waitingSessions.includes(item.sessionId)).length;
  const visible = ready > 0 || items.some((item) => item.status === 'open');
  const label = ready === 0 ? 'Notify Claude' : `Notify Claude (${ready} ${ready === 1 ? 'answer' : 'answers'})`;
  return { ready, visible, label, hint: notifyHint(ready, covered) };
}

function notifyHint(ready, covered) {
  if (ready === 0) return 'Answer above first.';
  if (covered === ready) return 'Claude is waiting for these.';
  if (covered > 0) return `Claude is waiting for ${covered} of these.`;
  return 'Claude is not waiting for these; they go out with your next message in that session.';
}

/** What to say after Notify was pressed. Only claims delivery for answers whose own session is waiting. */
export function notifyMessage({ ready, covered }) {
  if (covered >= ready && covered > 0) return 'Claude has been notified and is picking up your answers.';
  if (covered > 0) {
    return `Claude has been notified about ${covered} of ${ready} answers. The other ${ready - covered} go out with your next message in the session that asked.`;
  }
  return 'No Claude session is waiting for these. They go out with your next message in the session that asked.';
}

export function resolveTheme(choice, systemIsDark) {
  if (choice === 'light' || choice === 'dark') return choice;
  return systemIsDark ? 'dark' : 'light';
}

/** True when the server is a different version than the one this page was loaded from. */
export function needsReload(loadedVersion, serverVersion) {
  return Boolean(loadedVersion) && Boolean(serverVersion) && loadedVersion !== serverVersion;
}

/** Open items that were not there on the last look. `seenIds` is null on the first look. */
export function freshQuestions(seenIds, items) {
  if (!seenIds) return [];
  return items.filter((item) => item.status === 'open' && !seenIds.has(item.id));
}

/** The words for a desktop alert about new questions. */
export function alertText(fresh) {
  const [first] = fresh;
  if (fresh.length === 1) return { title: `Claude has a question (${first.project})`, body: first.title };
  return { title: `Claude has ${fresh.length} questions`, body: `${first.title} and ${fresh.length - 1} more` };
}

/** Questions that stop Claude's work come first; the order is otherwise kept. */
export function blockingFirst(items) {
  return [...items.filter((item) => item.blocking), ...items.filter((item) => !item.blocking)];
}
