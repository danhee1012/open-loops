import {
  renderMarkdown, renderDiff, groupItems, timeAgo, answerSummary, displayName,
  groupSessions, itemsForSession, resolveTheme, notifyState, notifyMessage,
  needsReload, freshQuestions, alertText, sessionState, draftFromAnswer, blockingFirst,
} from './render.js';
import { patchChildren } from './patch.js';

const POLL_MS = 2000;
const KIND_LABELS = { confirm: 'Yes or no', question: 'Choice', feedback: 'Feedback' };
const THEME_KEY = 'theme';
const ALERTS_KEY = 'alerts';
const THEMES = [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']];
const FINISHED_LIMIT = 8;
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const WEB_LINK = /^https?:\/\//i;
// The ring of logo.svg, drawn in the page so that style.css can move it.
const LOGO = '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="22"/></svg>';

const STATE_RINGS = {
  'needs-you': ['ring', 'Waiting on you'],
  'with-claude': ['ring closed claude', 'Waiting on Claude'],
  finished: ['ring closed', 'Nothing waiting'],
};
const WITH_CLAUDE = ['answered', 'delivered'];

// View state that must survive a re-render: half-typed replies, open artifacts, notices.
const view = {
  data: null,
  signature: '',
  connected: true,
  drafts: new Map(),
  expanded: new Set(),
  contents: new Map(),
  notices: new Map(),
  historyNotice: '',
  requestSeq: 0,
  historyOpen: false,
  confirmingClear: false,
  session: decodeURIComponent(window.location.hash.slice(1)) || null,
  theme: readTheme(),
  alerts: readAlerts(),
  loadedVersion: null,
  seenIds: null,
};

function readTheme() {
  try {
    return window.localStorage.getItem(THEME_KEY) ?? 'auto';
  } catch {
    // Storage is blocked in this browser: follow the system setting.
    return 'auto';
  }
}

function applyTheme() {
  document.documentElement.dataset.theme = resolveTheme(view.theme, darkQuery.matches);
}

function setTheme(choice) {
  view.theme = choice;
  try {
    window.localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Storage is blocked: the choice still applies until the page is closed.
  }
  applyTheme();
  render();
}

const canAlert = () => 'Notification' in window;

function readAlerts() {
  try {
    return window.localStorage.getItem(ALERTS_KEY) === 'on' && canAlert() && Notification.permission === 'granted';
  } catch {
    // Storage is blocked in this browser: alerts stay off.
    return false;
  }
}

/** Turning alerts on asks the browser for permission; a refusal leaves them off. */
async function setAlerts(on) {
  const granted = on && canAlert() && (await Notification.requestPermission()) === 'granted';
  view.alerts = granted;
  view.alertsNotice = on && !granted ? 'The browser did not allow alerts for this page.' : '';
  try {
    window.localStorage.setItem(ALERTS_KEY, granted ? 'on' : 'off');
  } catch {
    // Storage is blocked: the choice still applies until the page is closed.
  }
  render();
}

/** Shows a desktop alert for questions that arrived while the page was not being looked at. */
function alertNewQuestions(items) {
  const fresh = freshQuestions(view.seenIds, items);
  view.seenIds = new Set(items.map((item) => item.id));
  if (!view.alerts || fresh.length === 0 || document.visibilityState === 'visible') return;
  const { title, body } = alertText(fresh);
  const alert = new Notification(title, { body, tag: 'new-questions' });
  alert.onclick = () => { window.focus(); alert.close(); };
}

function selectSession(key) {
  view.session = key;
  window.history.replaceState(null, '', key ? `#${encodeURIComponent(key)}` : window.location.pathname);
  render();
  window.scrollTo(0, 0);
}

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'text') node.textContent = value;
    else if (name === 'html') node.innerHTML = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (value === true) node.setAttribute(name, '');
    else node.setAttribute(name, value);
  }
  node.append(...children.flat().filter(Boolean));
  return node;
}

const draftFor = (id) => view.drafts.get(id) ?? { text: '', choice: '' };
const setDraft = (id, change) => view.drafts.set(id, { ...draftFor(id), ...change });
const artifactUrl = (item, artifact) => `/artifacts/${item.id}/${encodeURIComponent(artifact.file)}`;
const artifactKey = (item, index) => `${item.id}:${index}`;

async function post(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function act(item, path, body) {
  try {
    const result = await post(path, body);
    if (result.ok) {
      view.drafts.delete(item.id);
      view.notices.delete(item.id);
      view.notifyNotice = '';
    } else if (result.status === 409) {
      view.notices.set(item.id, 'This item was already answered or has changed.');
    } else {
      view.notices.set(item.id, result.data.error ?? 'That did not work. Try again.');
    }
  } catch {
    view.notices.set(item.id, 'Could not reach the tracker. Your text is kept; try again.');
  }
  await refresh(true);
}

function canSend(item) {
  const draft = draftFor(item.id);
  return draft.text.trim() !== '' || draft.choice !== '';
}

function sendAnswer(item, verdict) {
  const draft = draftFor(item.id);
  const body = { text: draft.text };
  if (verdict) body.verdict = verdict;
  if (draft.choice) body.choice = draft.choice;
  return act(item, `/api/items/${item.id}/answer`, body);
}

function replyBox(item, placeholder) {
  return h('textarea', {
    class: 'reply',
    rows: '2',
    maxlength: '2000',
    placeholder,
    'aria-label': placeholder,
    'data-key': `${item.id}:text`,
    'data-keep': `${item.id}:text`,
    oninput: (event) => {
      setDraft(item.id, { text: event.target.value });
      syncSendButton(item);
    },
  }, draftFor(item.id).text);
}

function syncSendButton(item) {
  const button = document.querySelector(`[data-send="${CSS.escape(item.id)}"]`);
  if (button) button.disabled = !canSend(item);
}

function optionList(item) {
  if (!item.options || item.options.length === 0) return null;
  return h('fieldset', { class: 'options' },
    h('legend', { class: 'sr-only', text: 'Options' }),
    item.options.map((option, index) => h('label', { class: 'option' },
      h('input', {
        type: 'radio',
        name: `choice-${item.id}`,
        'data-key': `${item.id}:option:${index}`,
        checked: draftFor(item.id).choice === option,
        onchange: () => {
          setDraft(item.id, { choice: option });
          syncSendButton(item);
        },
      }),
      h('span', { text: option }),
    )),
  );
}

function controls(item) {
  const dismiss = h('button', {
    class: 'quiet', type: 'button', 'data-key': `${item.id}:dismiss`,
    onclick: () => act(item, `/api/items/${item.id}/dismiss`),
    text: 'Dismiss',
  });
  if (item.kind === 'confirm') {
    return h('div', { class: 'controls' },
      h('div', { class: 'composer' },
        replyBox(item, 'Optional note'),
        h('div', { class: 'buttons' },
          h('button', { class: 'approve', type: 'button', 'data-key': `${item.id}:approve`, onclick: () => sendAnswer(item, 'approve'), text: 'Approve' }),
          h('button', { class: 'reject', type: 'button', 'data-key': `${item.id}:reject`, onclick: () => sendAnswer(item, 'reject'), text: 'Reject' }),
          dismiss,
        ),
      ),
    );
  }
  return h('div', { class: 'controls' },
    item.kind === 'question' ? optionList(item) : null,
    h('div', { class: 'composer' },
      replyBox(item, item.kind === 'question' ? 'Your answer or a note' : 'Your feedback'),
      h('div', { class: 'buttons' },
        h('button', {
          class: 'approve', type: 'button', 'data-send': item.id, 'data-key': `${item.id}:send`,
          disabled: !canSend(item), onclick: () => sendAnswer(item), text: 'Send',
        }),
        dismiss,
      ),
    ),
  );
}

async function loadContent(key, url) {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    view.contents.set(key, res.ok ? await res.text() : 'Could not load this artifact.');
  } catch {
    view.contents.set(key, 'Could not load this artifact.');
  }
  render();
}

function textPanel(key, item, artifact) {
  if (!view.contents.has(key)) {
    loadContent(key, artifactUrl(item, artifact));
    return h('p', { class: 'muted', text: 'Loading…' });
  }
  const text = view.contents.get(key);
  if (artifact.type === 'markdown') return h('div', { class: 'markdown', html: renderMarkdown(text) });
  if (artifact.type === 'diff') return h('pre', { class: 'diff', html: renderDiff(text) });
  return h('pre', { class: 'code', text });
}

/** Shows one image at full window size, outside #app so a re-render leaves it open. */
function enlargeImage(url, name) {
  const dialog = h('dialog', { class: 'zoom', 'aria-label': name, onclick: () => dialog.close(), onclose: () => dialog.remove() },
    h('img', { src: url, alt: name }),
    h('button', { class: 'zoom-close', type: 'button', text: 'Close' }),
  );
  document.body.append(dialog);
  dialog.showModal();
}

function imagePanel(key, url, name) {
  return h('button', {
    class: 'zoom-open', type: 'button', 'data-key': `${key}:zoom`, title: 'Click to enlarge',
    'aria-label': `Enlarge ${name}`, onclick: () => enlargeImage(url, name),
  }, h('img', { src: url, alt: name }));
}

function artifactPanel(item, artifact, index) {
  const key = artifactKey(item, index);
  if (!view.expanded.has(key)) return null;
  const url = artifactUrl(item, artifact);
  let body;
  // Still loading: not kept, so the next redraw can put the text in.
  const ready = ['image', 'html'].includes(artifact.type) || view.contents.has(key);
  if (artifact.type === 'image') body = imagePanel(key, url, artifact.name);
  else if (artifact.type === 'html') body = h('iframe', { src: url, sandbox: 'allow-scripts', title: artifact.name });
  else body = textPanel(key, item, artifact);
  return h('div', { class: 'panel', 'data-keep': ready ? `${key}:panel` : null }, h('div', { class: 'panel-name', text: artifact.name }), body);
}

function artifactChip(item, artifact, index) {
  if (artifact.type === 'link') {
    if (!WEB_LINK.test(String(artifact.url))) return h('span', { class: 'chip', text: artifact.name });
    return h('a', { class: 'chip', href: artifact.url, target: '_blank', rel: 'noopener noreferrer', text: artifact.name });
  }
  if (artifact.type === 'file') {
    return h('a', { class: 'chip', href: artifactUrl(item, artifact), download: artifact.name, text: `${artifact.name} (download)` });
  }
  const key = artifactKey(item, index);
  const isOpen = view.expanded.has(key);
  return h('button', {
    class: isOpen ? 'chip open' : 'chip', type: 'button', 'aria-expanded': String(isOpen), 'data-key': `${key}:chip`,
    onclick: () => {
      if (isOpen) view.expanded.delete(key);
      else view.expanded.add(key);
      render();
    },
    text: artifact.name,
  });
}

function artifacts(item) {
  const list = item.artifacts ?? [];
  if (list.length === 0) return null;
  return h('div', { class: 'artifacts' },
    h('div', { class: 'chips' }, list.map((artifact, index) => artifactChip(item, artifact, index))),
    list.map((artifact, index) => artifactPanel(item, artifact, index)),
  );
}

function notice(item) {
  const message = view.notices.get(item.id);
  return message ? h('p', { class: 'notice', role: 'status', text: message }) : null;
}

const since = (iso) => h('time', { 'data-time': iso, text: timeAgo(iso, Date.now()) });

function openCard(item) {
  return h('article', { class: 'loop' },
    h('span', { class: 'ring', 'aria-hidden': 'true' }),
    h('div', { class: 'loop-body' },
      h('h3', { text: item.title }),
      h('p', { class: 'meta' },
        item.blocking ? h('span', { class: 'blocking', text: 'Claude is stopped on this' }) : null,
        `${KIND_LABELS[item.kind] ?? item.kind}, asked `, since(item.createdAt)),
      item.detail ? h('div', { class: 'markdown detail', html: renderMarkdown(item.detail) }) : null,
      artifacts(item),
      controls(item),
      notice(item),
    ),
  );
}

function summaryRow(item, action) {
  return h('li', { class: 'row' },
    h('span', { class: WITH_CLAUDE.includes(item.status) ? 'ring closed claude' : 'ring closed', 'aria-hidden': 'true' }),
    h('span', { class: 'row-title' }, item.title, h('span', { class: 'row-project', text: item.project })),
    h('span', { class: 'row-answer', text: answerSummary(item) }),
    action ?? null,
    notice(item),
  );
}

const undoButton = (item) => h('button', {
  class: 'quiet', type: 'button', 'data-key': `${item.id}:undo`,
  onclick: () => undoAnswer(item), text: 'Undo',
});

/** Reopens an item and puts what was written back in its reply box. */
async function undoAnswer(item) {
  const draft = draftFromAnswer(item);
  await act(item, `/api/items/${item.id}/reopen`);
  if (view.notices.has(item.id)) return;
  view.drafts.set(item.id, draft);
  render();
}

function section(title, items, action) {
  if (items.length === 0) return null;
  return h('section', {},
    h('h2', { text: `${title} (${items.length})` }),
    h('ul', { class: 'rows' }, items.map((item) => summaryRow(item, action?.(item)))),
  );
}

const isClearable = (item) => item.status === 'done' || Boolean(item.deliveredAt);

async function clearHistory() {
  view.confirmingClear = false;
  const result = await post('/api/history/clear').catch(() => null);
  view.historyNotice = result?.ok ? '' : 'Could not clear history. Try again.';
  await refresh(true);
}

function historySection(items) {
  if (items.length === 0) return null;
  const toggle = h('button', {
    class: 'toggle', type: 'button', 'aria-expanded': String(view.historyOpen), 'data-key': 'history:toggle',
    onclick: () => { view.historyOpen = !view.historyOpen; render(); },
    text: `${view.historyOpen ? '▾' : '▸'} History (${items.length})`,
  });
  if (!view.historyOpen) return h('section', {}, toggle);
  const setConfirm = (value) => () => { view.confirmingClear = value; render(); };
  const clear = view.confirmingClear
    ? h('div', { class: 'confirm-row' },
      h('span', { text: `Delete ${items.filter(isClearable).length} finished items and their artifacts?` }),
      h('button', { class: 'reject', type: 'button', 'data-key': 'history:delete', onclick: clearHistory, text: 'Delete' }),
      h('button', { class: 'quiet', type: 'button', 'data-key': 'history:cancel', onclick: setConfirm(false), text: 'Cancel' }))
    : h('button', { class: 'quiet', type: 'button', 'data-key': 'history:clear', onclick: setConfirm(true), text: 'Clear history' });
  const undoable = (item) => (item.status === 'dismissed' && !item.deliveredAt ? undoButton(item) : null);
  return h('section', {}, toggle,
    h('ul', { class: 'rows' }, items.map((item) => summaryRow(item, undoable(item)))),
    items.some(isClearable) ? clear : null,
    view.historyNotice ? h('p', { class: 'notice', role: 'status', text: view.historyNotice }) : null);
}

async function notifyClaude() {
  const result = await post('/api/notify').catch(() => null);
  if (!result?.ok) view.notifyNotice = 'Could not reach the tracker. Try again.';
  else view.notifyNotice = notifyMessage(result.data);
  await refresh(true);
}

function notifyBar(data) {
  const { ready, visible, label, hint } = notifyState(data.items, data.waitingSessions ?? []);
  if (!visible && !view.notifyNotice) return null;
  return h('footer', { class: 'notify' },
    h('button', {
      class: 'approve', type: 'button', 'data-key': 'notify', disabled: ready === 0, onclick: notifyClaude, text: label,
    }),
    h('p', { class: 'notify-note', role: 'status', text: view.notifyNotice || hint }));
}

function banners(data) {
  return [
    view.connected ? null : h('p', { class: 'banner', role: 'status', text: 'Lost the connection. Trying again.' }),
    data.unreadable.length > 0
      ? h('p', { class: 'banner', role: 'status', text: `Could not read ${data.unreadable.length} items` })
      : null,
  ];
}

const sessionName = (session) => session.projects.join(', ');

function sessionButton(key, label, sub, count, state = count > 0 ? 'needs-you' : 'finished') {
  const isSelected = view.session === key;
  const [ringClass, ringTitle] = STATE_RINGS[state];
  return h('button', {
    class: isSelected ? 'session selected' : 'session', type: 'button',
    'aria-current': isSelected ? 'true' : null, 'data-key': `session:${key ?? 'all'}`,
    onclick: () => selectSession(key),
  },
  h('span', { class: ringClass, title: ringTitle }),
  h('span', { class: 'session-text' },
    h('span', { class: 'session-name', text: label }),
    sub ? h('span', { class: 'session-sub' }, 'started ', since(sub)) : null),
  count > 0 ? h('span', { class: 'count', title: `${count} waiting on you`, text: String(count) }) : null);
}

function themeSwitch() {
  return h('div', { class: 'theme', role: 'group', 'aria-label': 'Theme' },
    THEMES.map(([choice, label]) => h('button', {
      type: 'button', 'aria-pressed': String(view.theme === choice), 'data-key': `theme:${choice}`,
      onclick: () => setTheme(choice), text: label,
    })));
}

function alertSwitch() {
  if (!canAlert()) return null;
  return h('div', { class: 'alerts' },
    h('label', {},
      h('input', {
        type: 'checkbox', checked: view.alerts ? '' : null, 'data-key': 'alerts',
        onchange: (event) => setAlerts(event.target.checked),
      }),
      ' Alert me to new questions'),
    view.alertsNotice ? h('p', { class: 'meta', role: 'status', text: view.alertsNotice }) : null);
}

function sidebar(name, sessions, openCount) {
  const entry = (session) => sessionButton(session.key, sessionName(session), session.startedAt, session.open, sessionState(session));
  const group = (label, list) => (list.length > 0 ? [h('p', { class: 'side-label', text: label }), ...list.map(entry)] : null);
  const quiet = sessions.filter((session) => session.open === 0);
  return h('aside', { class: 'side' },
    h('h1', {}, h('span', { class: 'logo', 'aria-hidden': 'true', html: LOGO }), name),
    h('nav', { 'aria-label': 'Sessions' },
      sessionButton(null, 'All sessions', null, openCount),
      group('Needs you', sessions.filter((session) => session.open > 0)),
      group('Waiting on Claude', quiet.filter((session) => session.active)),
      group('Finished', quiet.filter((session) => !session.active).slice(0, FINISHED_LIMIT))),
    alertSwitch(),
    themeSwitch());
}

function paneHead(current, openCount) {
  const waiting = openCount > 0 ? `${openCount} waiting on you` : 'Nothing is waiting on you';
  return h('header', { class: 'pane-head' },
    h('h2', { class: 'pane-title', text: current ? sessionName(current) : 'All sessions' }),
    current
      ? h('p', { class: 'meta' }, `${waiting}, started `, since(current.startedAt))
      : h('p', { class: 'meta', text: waiting }),
    current?.cwd ? h('p', { class: 'path', text: current.cwd }) : null);
}

function openLoops(current, sessions, items) {
  const open = blockingFirst(items.filter((item) => item.status === 'open'));
  if (open.length === 0) {
    return [h('p', { class: 'empty', text: 'Claude adds its questions here as it works.' })];
  }
  const confirms = open.filter((item) => item.kind === 'confirm');
  const approveAll = confirms.length > 1 ? h('button', {
    class: 'quiet approve-all', type: 'button', 'data-key': 'approve-all',
    onclick: () => Promise.all(confirms.map((item) => sendAnswer(item, 'approve'))),
    text: `Approve all ${confirms.length} yes-or-no questions`,
  }) : null;
  if (current) return [approveAll, h('section', { class: 'loops' }, open.map(openCard))];
  return [approveAll, ...sessions.filter((session) => session.open > 0).map((session) => h('section', { class: 'loops' },
    h('h3', { class: 'group-name' }, sessionName(session), h('span', { class: 'meta' }, ' started ', since(session.startedAt))),
    itemsForSession(open, session.key).map(openCard)))];
}

function build(data) {
  const sessions = groupSessions(data.items);
  const current = sessions.find((session) => session.key === view.session) ?? null;
  const items = itemsForSession(data.items, current?.key ?? null);
  const groups = groupItems(items);
  const totalOpen = sessions.reduce((total, session) => total + session.open, 0);
  const name = displayName(data.app);
  document.title = totalOpen > 0 ? `(${totalOpen}) ${name}` : name;
  return [
    sidebar(name, sessions, totalOpen),
    h('main', { class: 'pane' },
      paneHead(current, current ? current.open : totalOpen),
      ...banners(data),
      ...openLoops(current, sessions, items),
      section('Answered, waiting for Claude', groups.answered, undoButton),
      section('Delivered, Claude is working on it', groups.delivered),
      historySection(groups.history),
      notifyBar(data)),
  ];
}

function captureFocus() {
  const active = document.activeElement;
  if (!active?.dataset?.key) return null;
  const isText = active.tagName === 'TEXTAREA';
  return { key: active.dataset.key, start: isText ? active.selectionStart : null, end: isText ? active.selectionEnd : null };
}

function restoreFocus(focus) {
  if (!focus) return;
  const node = document.querySelector(`[data-key="${CSS.escape(focus.key)}"]`);
  if (!node || node === document.activeElement) return;
  node.focus({ preventScroll: true });
  if (focus.start !== null) node.setSelectionRange(focus.start, focus.end);
}

function render() {
  if (!view.data) return;
  const focus = captureFocus();
  // Open artifacts stay as they are, and so does the box being typed in (a redraw would break off Korean or Japanese input).
  patchChildren(document.getElementById('app'), build(view.data).filter(Boolean),
    (node) => node.tagName !== 'TEXTAREA' || node === document.activeElement);
  // One shared start time, so a redraw does not make the session marks jump back to their first frame.
  for (const mark of document.getAnimations()) if (mark.animationName?.startsWith('mark-')) mark.startTime = 0;
  restoreFocus(focus);
}

function updateTimes() {
  for (const node of document.querySelectorAll('[data-time]')) {
    node.textContent = timeAgo(node.dataset.time, Date.now());
  }
}

/** Re-renders only when something changed, so typing and open artifacts are left alone. */
async function refresh(force = false) {
  let changed = force;
  view.requestSeq += 1;
  const seq = view.requestSeq;
  try {
    const res = await fetch('/api/items', { cache: 'no-store' });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const text = await res.text();
    // A newer request has started since this one: its answer is the one to show.
    if (seq !== view.requestSeq) return;
    changed = changed || text !== view.signature || !view.connected;
    view.signature = text;
    view.data = JSON.parse(text);
    view.connected = true;
    // The server was replaced by another version: load the page that belongs to it.
    view.loadedVersion = view.loadedVersion ?? view.data.version;
    if (needsReload(view.loadedVersion, view.data.version)) {
      window.location.reload();
      return;
    }
    alertNewQuestions(view.data.items);
  } catch {
    if (seq !== view.requestSeq) return;
    changed = changed || view.connected;
    view.connected = false;
    view.data = view.data ?? { app: '', items: [], unreadable: [] };
  }
  if (changed) render();
  else updateTimes();
}

// Tell the server this tab is going away, so the next new item opens a fresh one.
window.addEventListener('pagehide', () => {
  fetch('/api/page/closed', {
    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: '{}',
  }).catch(() => {});
});

// Cmd or Ctrl + Enter: in a reply box it sends that answer (Approve for a yes-or-no); elsewhere it presses Notify.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
  const card = event.target.tagName === 'TEXTAREA' ? event.target.closest('.loop') : null;
  const button = card ? card.querySelector('[data-send], [data-key$=":approve"]') : document.querySelector('[data-key="notify"]');
  if (!button || button.disabled) return;
  event.preventDefault();
  button.click();
});

darkQuery.addEventListener('change', applyTheme);
applyTheme();
refresh(true);
setInterval(() => refresh(), POLL_MS);
