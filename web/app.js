import {
  renderMarkdown, renderDiff, groupItems, timeAgo, answerSummary, displayName,
} from './render.js';

const POLL_MS = 2000;
const KIND_LABELS = { confirm: 'Confirm', question: 'Question', feedback: 'Feedback' };
const WEB_LINK = /^https?:\/\//i;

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
};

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
      replyBox(item, 'Optional note'),
      h('div', { class: 'buttons' },
        h('button', { class: 'approve', type: 'button', 'data-key': `${item.id}:approve`, onclick: () => sendAnswer(item, 'approve'), text: 'Approve' }),
        h('button', { class: 'reject', type: 'button', 'data-key': `${item.id}:reject`, onclick: () => sendAnswer(item, 'reject'), text: 'Reject' }),
        dismiss,
      ),
    );
  }
  return h('div', { class: 'controls' },
    item.kind === 'question' ? optionList(item) : null,
    replyBox(item, item.kind === 'question' ? 'Your answer or a note' : 'Your feedback'),
    h('div', { class: 'buttons' },
      h('button', {
        class: 'approve', type: 'button', 'data-send': item.id, 'data-key': `${item.id}:send`,
        disabled: !canSend(item), onclick: () => sendAnswer(item), text: 'Send',
      }),
      dismiss,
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

function artifactPanel(item, artifact, index) {
  const key = artifactKey(item, index);
  if (!view.expanded.has(key)) return null;
  const url = artifactUrl(item, artifact);
  let body;
  if (artifact.type === 'image') body = h('img', { src: url, alt: artifact.name });
  else if (artifact.type === 'html') body = h('iframe', { src: url, sandbox: 'allow-scripts', title: artifact.name });
  else body = textPanel(key, item, artifact);
  return h('div', { class: 'panel' }, h('div', { class: 'panel-name', text: artifact.name }), body);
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

function openCard(item) {
  return h('article', { class: 'card' },
    h('header', { class: 'card-head' },
      h('span', { class: `badge ${item.kind}`, text: KIND_LABELS[item.kind] ?? item.kind }),
      h('h3', { text: item.title }),
      h('time', { class: 'muted', 'data-time': item.createdAt, text: timeAgo(item.createdAt, Date.now()) }),
    ),
    item.detail ? h('div', { class: 'markdown detail', html: renderMarkdown(item.detail) }) : null,
    artifacts(item),
    controls(item),
    notice(item),
  );
}

function summaryRow(item, action) {
  return h('li', { class: 'row' },
    h('span', { class: 'row-project', text: item.project }),
    h('span', { class: 'row-title', text: item.title }),
    h('span', { class: 'row-answer', text: `→ ${answerSummary(item)}` }),
    action ?? null,
    notice(item),
  );
}

const undoButton = (item) => h('button', {
  class: 'quiet', type: 'button', 'data-key': `${item.id}:undo`,
  onclick: () => act(item, `/api/items/${item.id}/reopen`), text: 'Undo',
});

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

function banners(data) {
  return [
    view.connected ? null : h('p', { class: 'banner', role: 'status', text: 'Disconnected — retrying' }),
    data.unreadable.length > 0
      ? h('p', { class: 'banner', role: 'status', text: `Could not read ${data.unreadable.length} items` })
      : null,
  ];
}

function build(data) {
  const groups = groupItems(data.items);
  const openCount = groups.open.reduce((total, group) => total + group.items.length, 0);
  const name = displayName(data.app);
  document.title = openCount > 0 ? `(${openCount}) ${name}` : name;
  return [
    h('header', { class: 'top' },
      h('h1', { text: name }),
      h('p', { class: 'muted', text: `${openCount} open · ${groups.history.length} in history` })),
    ...banners(data),
    openCount === 0 ? h('p', { class: 'empty', text: 'Nothing waiting on you.' }) : null,
    ...groups.open.map((group) => h('section', {},
      h('h2', { text: group.project }),
      group.items.map(openCard))),
    section('Answered, waiting for Claude', groups.answered, undoButton),
    section('Delivered, Claude is working on it', groups.delivered),
    historySection(groups.history),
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
  if (!node) return;
  node.focus({ preventScroll: true });
  if (focus.start !== null) node.setSelectionRange(focus.start, focus.end);
}

function render() {
  if (!view.data) return;
  const focus = captureFocus();
  document.getElementById('app').replaceChildren(...build(view.data).filter(Boolean));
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

refresh(true);
setInterval(() => refresh(), POLL_MS);
