# Open Loops Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code plugin that records each thing the AI needs from the person as an item on a local browser page, lets them answer there, and delivers the answers back to the AI on its next turn.

**Architecture:** Items are one JSON file each under `~/.claude/open-loops/`. A `tracker` CLI writes items and starts a small localhost HTTP server that serves the page and a JSON API. Two hooks (`UserPromptSubmit`, `SessionStart`) call the CLI to hand answers and outstanding items to the AI.

**Tech Stack:** Node.js 18+, ES modules, no npm dependencies, `node:test`, plain HTML/CSS/JS page.

**Spec:** `docs/superpowers/specs/2026-12-15-open-loops-design.md` — read it first; this plan does not repeat it.

## Global Constraints

- Node 18+; zero npm dependencies; no build step; macOS and Linux only.
- The project name is provisional. It appears only in `src/constants.js` (`APP_NAME`), `.claude-plugin/*.json`, `package.json`, the skill folder name and skill text, README and LICENSE. No other file hard-codes it.
- Immutable updates: never mutate an item object; build a new one and write it.
- Files under 400 lines, functions under 50 lines, named constants for every limit.
- No email addresses, home paths, or personal data in any committed file. Commits use the noreply identity already set in the repo's local git config; do not change it.
- Commit format `<type>: <description>`; end each commit message with `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
- The tracker makes no outbound network requests.
- Limits (spec): title 120, detail 600, options 6, artifacts 8, artifact 10 MB, reply 2,000, hook block 8,000 characters.
- Tests never touch the real store: every test uses a fresh `fs.mkdtemp` directory as root.
- Run all tests with `npm test`; coverage with `npm run coverage`, target 80% lines for `src/`.

## Review Focus

1. **Same folder, two spellings** (`/tmp/x` vs `/private/tmp/x` on macOS, trailing slash, symlink): matching must treat them as the same folder. → Task 3.
2. **Item text containing HTML** (`<img onerror=…>` in a title, detail, reply, or artifact name): the page must show it as text, never run it. → Task 6.
3. **Hook input that is empty or not JSON**: the hook must exit 0, print nothing harmful, and fall back to the process working directory. → Task 3.
4. **Answering an item that is no longer open** (double click, two tabs, already delivered): the API must refuse with 409 and leave the stored answer unchanged. → Task 4.
5. **Stale server record** (`server.json` names a dead process, or the port is taken by something else): `tracker add`/`open` must start a fresh server on a free port rather than print a dead URL. → Task 5.

---

## File Structure

```
package.json                    type: module, scripts, engines
src/constants.js                APP_NAME, limits, enums, storeRoot()
src/store.js                    item files: create, read, list, transitions
src/artifacts.js                type detection, snapshot copy, safe lookup
src/match.js                    which items belong to which session
src/hook.js                     hook input parsing and output text
src/server.js                   HTTP server, API, static files, guards
src/daemon.js                   background server lifecycle, browser open
src/cli.js                      argument parsing and commands
bin/package.json                {"type":"commonjs"} so the shim loads on Node 18
bin/tracker                     executable shim → src/cli.js
web/index.html, app.js, render.js, style.css
.claude-plugin/plugin.json, marketplace.json
hooks/hooks.json
skills/open-loops/SKILL.md
skills/open/SKILL.md
test/*.test.js
README.md, LICENSE, .gitignore
```

---

### Task 1: Project scaffold, constants, item store

**Files:**
- Create: `package.json`, `.gitignore`, `src/constants.js`, `src/store.js`
- Test: `test/store.test.js`

**Interfaces:**
- Produces, `src/constants.js`:
  - `APP_NAME = 'open-loops'`, `DEFAULT_PORT = 4517`
  - `LIMITS = { title: 120, detail: 600, options: 6, artifacts: 8, artifactBytes: 10 * 1024 * 1024, reply: 2000, hookChars: 8000 }`
  - `KINDS = ['confirm', 'question', 'feedback']`
  - `STATUS = { OPEN: 'open', ANSWERED: 'answered', DELIVERED: 'delivered', DONE: 'done', DISMISSED: 'dismissed' }`
  - `storeRoot(env = process.env): string` — `env.OPEN_LOOPS_HOME` or `~/.claude/<APP_NAME>`
- Produces, `src/store.js`:
  - `class ValidationError extends Error`, `class ConflictError extends Error`, `class NotFoundError extends Error`
  - `newId(): string` — 6 lowercase base36 characters
  - `createItem(root, { id?, kind, title, detail?, options?, artifacts?, project, cwd, sessionId? }): Promise<Item>` — status `open`, `answer: null`, `deliveredAt: null`
  - `readItem(root, id): Promise<Item | null>`
  - `listItems(root): Promise<{ items: Item[], unreadable: string[] }>` — sorted by `createdAt` ascending
  - `answerItem(root, id, { verdict?, choice?, text? }): Promise<Item>` — `open → answered`
  - `dismissItem(root, id): Promise<Item>` — `open → dismissed`
  - `reopenItem(root, id): Promise<Item>` — `answered → open`, or `dismissed → open` while `deliveredAt` is null
  - `markDelivered(root, ids): Promise<Item[]>` — `answered → delivered`; `dismissed` keeps status; both get `deliveredAt`
  - `markDone(root, ids): Promise<{ done: string[], missing: string[] }>` — from `open`, `answered`, or `delivered`
  - `clearHistory(root): Promise<number>` — deletes `done` and `dismissed` item files and their artifact folders

- [ ] **Step 1: Write `package.json` and `.gitignore`**

`package.json`: `"name": "open-loops"`, `"version": "0.1.0"`, `"type": "module"`, `"license": "MIT"`, `"engines": { "node": ">=18" }`, scripts `"test": "node --test test/"` and `"coverage": "node --test --experimental-test-coverage test/"`. `.gitignore`: `node_modules/`, `coverage/`, `.DS_Store`.

- [ ] **Step 2: Write the failing tests in `test/store.test.js`**

Each test makes its own temp root. Tests and their assertions:
- `creates an open item and reads it back` — `createItem` result has `status === 'open'`, a 6-character `id`, ISO `createdAt`; `readItem` deep-equals it.
- `rejects a title over 120 characters` — 121 characters rejects with `ValidationError` whose message includes `120`.
- `rejects detail over 600, more than 6 options, an unknown kind, an empty title` — four `assert.rejects` with `ValidationError`.
- `answer moves open to answered and stores the answer` — `answer.verdict === 'approve'`, `answer.text === 'ok'`, ISO `answer.at`.
- `rejects a reply over 2000 characters` — `ValidationError`.
- `rejects a verdict other than approve or reject` — `ValidationError`.
- `answering an item that is not open is a conflict` — second `answerItem` rejects with `ConflictError`; stored answer text is still the first.
- `unknown id is not found` — `answerItem(root, 'zzzzzz', {})` rejects with `NotFoundError`; `readItem` returns `null`.
- `reopen returns an answered item to open and clears the answer`.
- `reopen is refused once delivered` — `ConflictError`.
- `markDelivered sets delivered on answered items and deliveredAt on dismissed ones` — dismissed item keeps `status === 'dismissed'`.
- `markDone reports missing ids` — `{ done: [id], missing: ['nope00'] }`.
- `listItems skips a corrupt file and reports it` — write `items/bad.json` containing `{oops`; result `unreadable` deep-equals `['bad.json']`, `items.length` is the valid count.
- `twenty concurrent creates all survive` — `Promise.all` of 20 `createItem`; `listItems` returns 20 distinct ids.
- `clearHistory deletes done and dismissed items and their artifact folders, keeps the rest` — returns `2`; an `open` item remains; `artifacts/<doneId>` no longer exists.
- `storeRoot honours OPEN_LOOPS_HOME` — `storeRoot({ OPEN_LOOPS_HOME: '/x/y' }) === '/x/y'`.

- [ ] **Step 3: Run `npm test`** — expect failures: cannot find module `../src/store.js`.

- [ ] **Step 4: Implement `src/constants.js` and `src/store.js`**

Item files live at `<root>/items/<id>.json`. Writes go to `<id>.json.<pid>.<random>.tmp` then `fs.rename`. Ids must match `/^[a-z0-9]{6}$/` before any path is built (reject otherwise with `NotFoundError`). Every transition goes through one private `transition(root, id, allowedFrom, buildNext)` that reads, checks status, and writes the new object with a fresh `updatedAt`.

- [ ] **Step 5: Run `npm test`** — expect all store tests to pass.

- [ ] **Step 6: Commit** — `feat: add item store with status transitions`

---

### Task 2: Artifacts

**Files:**
- Create: `src/artifacts.js`
- Test: `test/artifacts.test.js`

**Interfaces:**
- Consumes: `LIMITS`, `ValidationError`.
- Produces:
  - `detectType(name: string): 'image' | 'html' | 'markdown' | 'diff' | 'text' | 'file'` — by extension: png/jpg/jpeg/gif/webp/svg → image; html/htm → html; md/markdown → markdown; diff/patch → diff; a fixed list of code and text extensions (txt, js, ts, jsx, tsx, json, css, py, sh, yml, yaml, toml, rs, go, java, c, h, cpp, sql, log, csv, xml) → text; otherwise file.
  - `parseArtifactArg(value: string): Spec` — `http://` or `https://` prefix → `{ kind: 'url', value }`, otherwise `{ kind: 'path', value }`
  - `parseTextArtifactArg(value: string): Spec` — `name=text` → `{ kind: 'text', name, value }`; no `=` → `ValidationError`
  - `snapshotArtifacts(root, id, specs: Spec[], cwd: string): Promise<Artifact[]>` — `Artifact = { name, type, file?, url? }`; url artifacts have `type: 'link'` and no `file`
  - `resolveArtifact(root, id, file): string | null` — absolute path inside `<root>/artifacts/<id>/`, or `null`
  - `removeArtifacts(root, id): Promise<void>`

- [ ] **Step 1: Write the failing tests**

- `detects types by extension, case-insensitively` — `a.PNG → image`, `x.html → html`, `n.md → markdown`, `c.diff → diff`, `s.js → text`, `z.zip → file`, `Makefile → file`.
- `copies a file so later edits do not change the snapshot` — snapshot, overwrite the source, read the stored copy: original content.
- `stores two files with the same name separately` — files `0-a.txt` and `1-a.txt`.
- `relative paths resolve against the given cwd`.
- `url becomes a link artifact with no file` — `{ name: url, type: 'link', url }`.
- `inline text is written as a file with the given name` — `--text-artifact change.diff=…` gives `type: 'diff'`.
- `a missing path fails and names the path` — `ValidationError` message includes the path.
- `a directory fails with a plain message` — `ValidationError` message includes `is a directory`.
- `more than 8 artifacts is rejected`; `a file over 10 MB is rejected` (create with `fs.truncate` to `LIMITS.artifactBytes + 1`).
- `a failed snapshot leaves no artifact folder behind`.
- `resolveArtifact blocks traversal` — `'../../items/x.json'`, `'..%2Fx'`, an absolute path, and `'a/b'` all return `null`; a real stored file returns its path.

- [ ] **Step 2: Run `npm test`** — expect failures: cannot find module.

- [ ] **Step 3: Implement `src/artifacts.js`**

Stored file name is `<index>-<basename>` with any character outside `[A-Za-z0-9._-]` replaced by `_`. `resolveArtifact` accepts only names matching `/^\d+-[A-Za-z0-9._-]+$/` and confirms the resolved path starts with the item's artifact folder.

- [ ] **Step 4: Run `npm test`** — expect pass.

- [ ] **Step 5: Commit** — `feat: add artifact snapshots`

---

### Task 3: Session matching and hook output

**Files:**
- Create: `src/match.js`, `src/hook.js`
- Test: `test/match.test.js`, `test/hook.test.js`

**Interfaces:**
- Consumes: `listItems`, `markDelivered`, `STATUS`, `LIMITS`, `APP_NAME`.
- Produces, `src/match.js`:
  - `canonical(dir: string): string` — `fs.realpathSync` when the path exists, else `path.resolve`; no trailing slash
  - `isInside(child: string, parent: string): boolean` — true when equal or nested, compared on canonical paths by segment (so `/a/bc` is not inside `/a/b`)
  - `matchesSession(item, session: { sessionId: string, dirs: string[] }): boolean` — the spec's three-part rule, tried against every entry of `dirs`
- Produces, `src/hook.js`:
  - `parseHookInput(stdinText: string, env, fallbackCwd: string): { sessionId: string, dirs: string[] }` — `dirs` is the de-duplicated list of `env.CLAUDE_PROJECT_DIR`, the input's `cwd`, and, only when both are absent, `fallbackCwd`
  - `formatPrompt(items: Item[]): { text: string, ids: string[] }` — takes `answered` items and `dismissed` items with `deliveredAt === null`
  - `formatSession(items: Item[], pageUrl: string | null): string`
  - `runHook(kind: 'prompt' | 'session', { root, stdinText, env, cwd, write }): Promise<void>` — never rejects

Output formats (exact; the bracketed prefix is `[${APP_NAME}]`):

```
[open-loops] 3 responses from the user:
- k3f9x2 [storefront] "Approve shop tab layout?" → APPROVE — note: "make tabs wider"
- p8w1aa [docs-site] "Which auth provider?" → Supabase
- q1q1q1 [docs-site] "Rename the config file?" → DISMISSED (the user chose not to answer)
Act on these, then run: tracker done k3f9x2 p8w1aa q1q1q1
```

A feedback or free-text answer renders as `→ "the text"`; verdicts as `APPROVE`/`REJECT`; a choice plus text as `→ Supabase — note: "…"`.

```
[open-loops] 3 items outstanding for this folder:
- 2 waiting on the user (run: tracker open)
- 1 answered and delivered, not yet marked done: k3f9x2 "Approve shop tab layout?" → APPROVE
```

`formatSession` always starts with the standing instruction below (exported as `STANDING_INSTRUCTION`, built from `APP_NAME`), followed by the outstanding block only when there are matching items:

```
[open-loops] Active. When you need a confirmation, a decision, or
feedback from the user, add each one with `tracker add` (see the
open-loops skill) instead of asking in chat, and keep the reply short.
A single trivial question may stay in chat. The user can turn this off for
the session by saying so.
```

- [ ] **Step 1: Write the failing tests**

`test/match.test.js`:
- `same session id matches even when folders are unrelated`.
- `item folder inside the session folder matches` — item `cwd` `<tmp>/home/proj`, session dir `<tmp>/home`.
- `session folder inside the item folder matches`.
- `sibling folders do not match`; `a folder that only shares a name prefix does not match` — `<tmp>/ab` vs `<tmp>/a`.
- `a symlinked spelling of the same folder matches` — create a real dir and a symlink to it; item uses one, session the other. (Review Focus 1)
- `a trailing slash does not matter`.
- `an empty session id never matches an item with an empty session id`.

`test/hook.test.js`:
- `parseHookInput reads cwd and session_id and adds CLAUDE_PROJECT_DIR`.
- `parseHookInput falls back to the working directory on empty input` and `on input that is not JSON` — `dirs` deep-equals `[fallbackCwd]`, `sessionId === ''`. (Review Focus 3)
- `formatPrompt renders a verdict with a note, a choice, free text, and a dismissal` — compare against the exact block above.
- `formatPrompt returns empty text and no ids when nothing is pending`.
- `formatPrompt stops before 8000 characters and reports only the ids it printed` — 10 items each with a 2,000-character reply: `text.length <= 8000`, `ids.length < 10`, every id in `ids` appears in `text`.
- `prompt hook prints matching answers and marks them delivered` — after `runHook('prompt', …)`, the answered item is `delivered`, an unrelated folder's item is still `answered`.
- `prompt hook does not mark delivered when writing fails` — `write` throws: item stays `answered`, `runHook` resolves, `<root>/hook.log` contains the error message.
- `prompt hook prints nothing when there is nothing to deliver` — `write` is never called.
- `after a new session id in the same folder, undelivered answers still arrive` (the `/clear` case).
- `session hook summarises open and delivered-not-done items`.
- `session hook prints the standing instruction even when there are no items, and nothing else` — output equals `STANDING_INSTRUCTION`.
- `session hook still prints the standing instruction when the store cannot be read`.
- `a newline or quote in a title or reply cannot break the block` — newlines become spaces, `"` becomes `'`.

- [ ] **Step 2: Run `npm test`** — expect failures: cannot find module.

- [ ] **Step 3: Implement `src/match.js` and `src/hook.js`**

In `runHook`, call `write(text)` first and `markDelivered` second, both inside one `try`; the `catch` appends a timestamped line to `<root>/hook.log`.

- [ ] **Step 4: Run `npm test`** — expect pass.

- [ ] **Step 5: Commit** — `feat: add session matching and hook output`

---

### Task 4: HTTP server and API

**Files:**
- Create: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: store functions, `resolveArtifact`, `detectType`, error classes.
- Produces:
  - `createServer({ root, webDir, version }): http.Server` — caller calls `.listen(port, '127.0.0.1')`
  - Routes:
    - `GET /` and `GET /app.js`, `/render.js`, `/style.css` — static files from `webDir`
    - `GET /api/items` → `200 { items, unreadable, version }`; marks the page as seen now
    - `GET /api/status` → `200 { app: APP_NAME, version, pageConnected: boolean }` — true when `/api/items` was requested in the last 6 seconds; does not itself mark the page as seen
    - `POST /api/items/:id/answer` body `{ verdict?, choice?, text? }` → `200 { item }`
    - `POST /api/items/:id/dismiss`, `POST /api/items/:id/reopen` → `200 { item }`
    - `POST /api/history/clear` → `200 { removed: number }`
    - `GET /artifacts/:id/:file` → the file
  - Errors as `{ error: string }`: `ValidationError` 400, `NotFoundError` 404, `ConflictError` 409, bad JSON 400, body over 64 KB 413, unknown route 404, wrong method 405, anything else 500 with a generic message and the detail logged to `<root>/server.log`.

Guards on every request: `Host` must be `localhost:<port>` or `127.0.0.1:<port>`, else 403. On `POST`: `Origin` must be `http://localhost:<port>` or `http://127.0.0.1:<port>`, else 403 (a missing `Origin` is also 403), and `Content-Type` must be `application/json`, else 415.

Artifact responses: `html` type gets `Content-Type: text/html` and `Content-Security-Policy: sandbox allow-scripts`; `image` gets its image type (`svg` also gets the sandbox CSP); every other type is sent as `text/plain; charset=utf-8`, except `file`, which is `application/octet-stream` with `Content-Disposition: attachment`. All artifact and API responses carry `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

- [ ] **Step 1: Write the failing tests**

Each test starts a server on port 0 against a temp root and a temp `webDir`, and uses `http.request` so `Host` and `Origin` can be set freely.
- `lists items and reports unreadable files`.
- `answer stores the answer and returns the item`.
- `answering twice returns 409 and keeps the first answer` (Review Focus 4).
- `answering a delivered item returns 409`.
- `unknown item returns 404`; `reply over 2000 characters returns 400`; `malformed JSON returns 400`; `a body over 64 KB returns 413`.
- `dismiss, then reopen, returns the item to open`.
- `clear history removes done and dismissed items`.
- `a request with a foreign Host header is refused` — `Host: evil.example` → 403 on `GET /api/items`.
- `a POST from another origin is refused` — `Origin: http://evil.example` → 403, item unchanged; same for a missing `Origin`.
- `a POST that is not JSON is refused` — `Content-Type: text/plain` → 415.
- `serves a stored artifact`; `an html artifact carries the sandbox policy` — header equals `sandbox allow-scripts`.
- `artifact path traversal returns 404` — `/artifacts/<id>/..%2F..%2Fitems%2F<id>.json` and `/artifacts/../items/<id>.json`.
- `static file traversal returns 404` — `/..%2Fsrc%2Fstore.js`.
- `status reports whether a page polled recently` — false, then true after `GET /api/items`.

- [ ] **Step 2: Run `npm test`** — expect failures: cannot find module.

- [ ] **Step 3: Implement `src/server.js`**

Static files come from a fixed allow-list map of URL path to file name, not from the URL joined onto `webDir`. Route handlers are small functions in a table keyed by method and pattern.

- [ ] **Step 4: Run `npm test`** — expect pass.

- [ ] **Step 5: Commit** — `feat: add local server and API`

---

### Task 5: Background server and CLI

**Files:**
- Create: `src/daemon.js`, `src/cli.js`, `bin/tracker`, `bin/package.json`
- Test: `test/daemon.test.js`, `test/cli.test.js`

**Interfaces:**
- Consumes: everything from Tasks 1–4.
- Produces, `src/daemon.js`:
  - `readServerInfo(root): Promise<{ pid, port, version, pluginRoot } | null>`
  - `isHealthy(info): Promise<boolean>` — `GET http://127.0.0.1:<port>/api/status` within 500 ms returns `app === APP_NAME`
  - `ensureServer(root, { version, pluginRoot }): Promise<{ port, url, started: boolean }>`
  - `stopServer(root): Promise<boolean>`
  - `runServer(root, { port?, version, pluginRoot }): Promise<http.Server>` — foreground; tries `DEFAULT_PORT` then the next 20 ports, writes `<root>/server.json`, removes it on `SIGTERM`/`SIGINT`
  - `openBrowser(url, env): void` — `open` on macOS, `xdg-open` on Linux; skipped when `env.OPEN_LOOPS_NO_OPEN` is set
- Produces, `src/cli.js`:
  - `parseArgs(argv: string[]): { command, flags, positionals }` — repeatable flags `--option`, `--artifact`, `--text-artifact` collect into arrays
  - `resolveProject(cwd, flagValue?): Promise<{ project, cwd }>` — per the spec: flag, else git top-level folder name, else folder name; `cwd` is the git top-level when inside a repo
  - `main(argv, io = { stdout, stderr, stdin, env, cwd }): Promise<number>` — the exit code
- `bin/tracker`: `#!/usr/bin/env node`, CommonJS, `import('../src/cli.js')` then set `process.exitCode` from `main(process.argv.slice(2))`. File mode 755. `bin/package.json` is `{"type":"commonjs"}`.

Commands (exact wording is the builder's; these facts are fixed):
- `add` prints two lines: `Added <id>: <title>` and `Page: <url>`. Stores `env.CLAUDE_CODE_SESSION_ID` (or `''`) as the item's `sessionId`. Starts the server if needed. Opens the browser only when `/api/status` reports `pageConnected: false`.
- `list [--all] [--json]` — without `--all`, only items matching this folder and `CLAUDE_CODE_SESSION_ID`; excludes `done` and `dismissed`.
- `pending [--json]` — `answered` items matching this folder.
- `done <id>…` — exit 1 and name the ids if any are missing; ids that exist are still marked.
- `open` — ensure the server, open the browser, print the URL.
- `serve [--port N]`, `stop`, `hook prompt|session` (reads stdin, always exit 0), `--help`, `--version`.
- Unknown command or a `ValidationError`: message on stderr, exit 1. No stack traces for expected errors.

Version comes from `package.json`. `pluginRoot` is the repo root resolved from `import.meta.url`. `ensureServer` restarts the server when the recorded `version` differs or the recorded `pluginRoot` no longer exists.

- [ ] **Step 1: Write the failing tests**

`test/cli.test.js` calls `main` with a fake `io` (arrays collecting output, `env` with `OPEN_LOOPS_HOME` set to a temp root and `OPEN_LOOPS_NO_OPEN=1`):
- `parseArgs collects repeated flags into arrays`.
- `add creates an item with options and artifacts and prints its id and the page url`.
- `add with a title over 120 characters exits 1 and says what to shorten` — stderr includes `120`; no item file was written.
- `add with a missing artifact exits 1, names the path, and leaves no item behind`.
- `add without --kind or --title exits 1 with usage`.
- `project is the git top-level folder name inside a repo` (run `git init` in a temp dir, call from a subfolder) and `the folder name outside one`; `--project overrides both`.
- `list shows only items for this folder; --all shows every project`.
- `list --json prints parseable JSON`.
- `done marks items and exits 1 naming an unknown id`.
- `hook prompt reads stdin, prints the block, and exits 0`; `hook prompt with garbage on stdin exits 0`.
- `an unknown command exits 1`.
- `the bin shim runs` — `execFile('bin/tracker', ['--version'])` prints the `package.json` version.

`test/daemon.test.js`:
- `ensureServer starts a server, records it, and reuses it on the second call` — second call `started === false`, same port.
- `a server record pointing at a dead process is replaced` — write `server.json` with an unused pid and port; `ensureServer` returns `started === true` and a URL that answers `/api/status` (Review Focus 5).
- `a record whose port is held by another program is replaced` — a plain `http.createServer` on that port returning 404.
- `a busy default port falls through to the next one`.
- `a version mismatch restarts the server`.
- `stopServer stops it and removes server.json`.

Every test that starts a server stops it in an `after` hook.

- [ ] **Step 2: Run `npm test`** — expect failures: cannot find module.

- [ ] **Step 3: Implement `src/daemon.js`, `src/cli.js`, and the shim**

The background server is `spawn(process.execPath, [binPath, 'serve'], { detached: true, stdio: 'ignore' })` followed by `unref()`, then polling `isHealthy` for up to 3 seconds.

- [ ] **Step 4: Run `npm test`** — expect pass.

- [ ] **Step 5: Commit** — `feat: add tracker CLI and background server`

---

### Task 6: The page

**Files:**
- Create: `web/index.html`, `web/app.js`, `web/render.js`, `web/style.css`
- Test: `test/render.test.js`

**Interfaces:**
- Consumes: the API from Task 4.
- Produces, `web/render.js` (pure functions, no DOM, importable from Node and the browser):
  - `escapeHtml(text: string): string`
  - `renderMarkdown(text: string): string` — escapes first, then supports headings, bold, italic, inline code, fenced code, unordered lists, and links whose target starts with `http://` or `https://`
  - `renderDiff(text: string): string` — one `<span class="add|del|hunk|ctx">` per line, content escaped
  - `groupItems(items): { open: { project, items }[], answered: Item[], delivered: Item[], history: Item[] }` — `open` grouped by project in first-seen order; `history` is `done` and `dismissed`, newest first
  - `timeAgo(iso: string, now: number): string` — `just now`, `5m ago`, `3h ago`, `2d ago`
  - `answerSummary(item): string` — `Approve`, `Reject`, the choice, or the reply text cut to 80 characters
  - `displayName(appName: string): string` — `open-loops` → `Open Loops`

Page behaviour (layout per the spec's sketch):
- Polls `/api/items` every 2 seconds; a failed poll shows a `Disconnected — retrying` banner and never clears a reply box.
- A re-render must not wipe text being typed or collapse an expanded artifact: keep per-item draft text and expanded state in a map keyed by item id and restore them.
- All item text is inserted with `textContent`. `innerHTML` is used only for the output of `renderMarkdown` and `renderDiff`.
- Artifacts expand on click: image → `<img>`; html → `<iframe sandbox="allow-scripts" src="/artifacts/…">`; markdown/diff/text → fetched and rendered; link → `<a target="_blank" rel="noopener noreferrer">`; file → download link.
- `confirm`: Approve, Reject, optional note. `question`: radio buttons when options exist, reply box, Send. `feedback`: reply box, Send. Every open item has Dismiss.
- Send is disabled for a `question`/`feedback` with no choice and empty text. Reply boxes carry `maxlength="2000"`.
- Sections in order: open by project, `Answered, waiting for Claude` (with Undo), `Delivered, Claude is working on it`, `History` (collapsed, with a `Clear history` button that asks for confirmation using an in-page confirm row, not `window.confirm`).
- An `unreadable` list shows a banner `Could not read N items`.
- Empty state: `Nothing waiting on you.`
- `document.title` is `(N) <display name>` when N open items, else the display name, taken from `/api/status`'s `app` value.
- A 409 from the API shows `This item was already answered` on that item and refreshes.
- Light and dark via `prefers-color-scheme`; buttons are real `<button>` elements with visible focus; no external fonts, scripts, or images.

- [ ] **Step 1: Write the failing tests in `test/render.test.js`**

- `escapeHtml escapes & < > " '`.
- `markdown output never contains raw HTML from the input` — input `<img src=x onerror=alert(1)> **b**` gives output containing `&lt;img` and `<strong>b</strong>` and not `<img` (Review Focus 2).
- `markdown refuses javascript: links` — `[x](javascript:alert(1))` produces no `href`.
- `markdown renders a fenced block without interpreting its contents`.
- `diff lines are classed and escaped` — `+<b>` becomes a `class="add"` span containing `+&lt;b&gt;`; `@@` lines get `hunk`; `+++`/`---` header lines get `ctx`.
- `groupItems sorts items into the four sections and groups open ones by project`.
- `timeAgo formats minutes, hours, and days`.
- `answerSummary shortens a long reply to 80 characters`.
- `displayName turns a hyphenated name into title case`.

- [ ] **Step 2: Run `npm test`** — expect failures: cannot find module.

- [ ] **Step 3: Implement `web/render.js`, then `web/app.js`, `web/index.html`, `web/style.css`**

- [ ] **Step 4: Run `npm test`** — expect pass.

- [ ] **Step 5: Check the page by hand**

With `OPEN_LOOPS_HOME` set to a scratch folder: add one item of each kind, including a title of `<img src=x onerror=alert(1)>`, with an image, an HTML file, a markdown file, a diff, and a URL attached. Run `tracker open`. Confirm: nothing executes from the title; each artifact renders; typing in a reply box survives several polls; Approve moves the item to "Answered"; Undo returns it; stopping the server shows the disconnected banner; dark mode is readable. Save a screenshot of the page to `docs/screenshot.png` for the README.

- [ ] **Step 6: Commit** — `feat: add tracker page`

---

### Task 7: Plugin packaging, whole-loop test, docs

**Files:**
- Create: `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/hooks.json`, `skills/open-loops/SKILL.md`, `skills/open/SKILL.md`, `README.md`, `LICENSE`
- Test: `test/loop.test.js`, `test/packaging.test.js`

**Interfaces:**
- Consumes: the `tracker` executable.

Fixed content:
- `plugin.json`: `name` `open-loops`, `version` matching `package.json`, a one-sentence `description`, `author.name` `danhee1012`, `license` `MIT`. No email.
- `marketplace.json`: `name` `open-loops`, `owner.name` `danhee1012`, `plugins: [{ name: 'open-loops', source: './', description }]`.
- `hooks/hooks.json`: top-level `"hooks"` key. `UserPromptSubmit` → `node "${CLAUDE_PLUGIN_ROOT}/bin/tracker" hook prompt`. `SessionStart` with matcher `startup|resume|clear|compact|fork` → `node "${CLAUDE_PLUGIN_ROOT}/bin/tracker" hook session`. Timeout 10 seconds each.
- `skills/open-loops/SKILL.md`: frontmatter `name: open-loops` and a `description` that triggers when the AI is about to ask the person for a confirmation, a decision, or feedback, especially several at once or with artifacts. Body covers the five rules in the spec's "The skill" section, the `tracker add` syntax with one example per kind, the `--project` rule for sessions launched from a parent folder, and what to do when a `[open-loops]` block arrives. Under 80 lines.
- `skills/open/SKILL.md`: frontmatter `name: open`, description "Open the tracker page in the browser"; body: run `tracker open` and report the URL.
- `README.md`: what it is and the problem it solves, the screenshot, install commands from the spec, a 5-line "how the loop works", CLI reference, where data is stored and how to remove it, the privacy note (local only; HTML artifacts may load remote resources), macOS/Linux only, the spec's "Later features" list as a roadmap. No personal paths.
- `LICENSE`: MIT, copyright holder `danhee1012`, year 2026.

- [ ] **Step 1: Write the failing tests**

`test/loop.test.js` — `the whole loop: add, answer in the page, deliver by hook, mark done`, using only the executable and HTTP against a temp root:
1. `tracker add --kind confirm --title "Ship it?" --artifact <temp file>` → exit 0; parse the id and URL from stdout.
2. `GET <url>/api/items` → one `open` item with one artifact; `GET` the artifact → the file's content.
3. `POST /api/items/<id>/answer` `{ "verdict": "approve", "text": "go" }` → 200.
4. `tracker hook prompt` with stdin `{"cwd": "<same folder>", "session_id": "new-session"}` → stdout contains the id, `APPROVE`, and `go`.
5. Run the same hook again → stdout is empty.
6. `tracker hook session` with the same stdin → stdout starts with the standing instruction and mentions the id as delivered and not done.
7. `tracker done <id>` → exit 0; `GET /api/items` shows `done`.
8. `tracker stop` in `after`.

`test/packaging.test.js`:
- `manifests parse and agree on name and version` — `plugin.json`, `marketplace.json`, `package.json`.
- `hook commands point at a file that exists and is executable` — replace `${CLAUDE_PLUGIN_ROOT}` with the repo root and check `bin/tracker` mode.
- `the session hook matcher lists all five start kinds`.
- `both skills have name and description frontmatter`.
- `no committed file contains an email address or a home-directory path` — scan every file from `git ls-files` except `docs/superpowers/` and `test/packaging.test.js` for `/[\w.+-]+@[\w-]+\.[a-z]{2,}/i` and `/\/Users\/\w|\/home\/\w/`; expect no matches.
- `the project name is hard-coded only where allowed` — search `src/`, `web/`, `bin/` for `open-loops` (case-sensitive, so the `OPEN_LOOPS_` env prefix is exempt); the only hit is the `APP_NAME` line in `src/constants.js`.

- [ ] **Step 2: Run `npm test`** — expect the new tests to fail on missing files.

- [ ] **Step 3: Write the manifests, hooks file, skills, README, and LICENSE**

- [ ] **Step 4: Run `npm test` and `npm run coverage`** — all pass; `src/` line coverage at least 80%. If below, add tests for the uncovered branches rather than excluding files.

- [ ] **Step 5: Try the plugin for real**

Run `claude --plugin-dir <repo>` in a scratch folder. Confirm: `/open-loops:open` opens the page; asking Claude to "ask me two questions using the tracker" produces two items; answering one in the page and sending any message makes Claude act on it and run `tracker done`; after `/clear`, the session-start summary lists the other item. Record anything that does not match the spec as a failing test before fixing it.

- [ ] **Step 6: Commit** — `feat: package as a Claude Code plugin`

---

### Task 8: Publish

**Files:** none new.

This task changes things outside the machine. Do not start it without the person's go-ahead in the conversation, and settle the name first.

- [x] **Step 1: Ask the person for the final name.** If it changes: update `APP_NAME`, `package.json`, both manifests, the skill folder and its frontmatter, README, and the local folder name; run `npm test` (the packaging test catches leftovers). Data under the old store folder is test data and can be left.

- [x] **Step 2: Final checks** — `npm test` passes; `git status` is clean; `git log --format='%an <%ae>' | sort -u` shows only the noreply identity.

- [x] **Step 3: With the person's confirmation, create and push** — `gh repo create danhee1012/<name> --public --source . --push --description "<one sentence>"`.

- [x] **Step 4: Install from GitHub** — in Claude Code: `/plugin install danhee1012/<name>`; repeat the Task 7 Step 5 check against the installed copy, then report the repo URL.

**Done.** The final name is `open-loops`; the repo is public at `danhee1012/open-loops` and the install was checked against the published copy.
