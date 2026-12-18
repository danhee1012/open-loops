# Concise Tracker — Design

Date: 2026-12-15
Status: approved 2026-12-16

## Intent and why

AI coding sessions often ask for many confirmations, answers, and pieces of
feedback at once, wrapped in long replies and many artifacts. The person loses
track of what they still owe a response on, and context is missed.

Concise Tracker is a feedback loop that pulls those requests out of the chat:

1. The AI records each thing it needs from the person as one short item, with
   the reference material attached.
2. The person sees all open items on one browser page and responds there, at
   their own pace.
3. The responses flow back to the AI on its next turn.

The list lives on disk, so `/clear`, compaction, and restarts never lose it.

## Goals

- One browser page listing every open item across all projects, grouped by
  project, each with its artifacts viewable in place.
- Respond in the page: approve, reject, pick an option, or type a reply.
- Responses reach the AI automatically, without it having to remember to check.
- Items survive `/clear`, compaction, session restarts, and machine reboots.
- Installable by anyone from a public GitHub repo with one command.
- Zero runtime dependencies beyond Node.js (18+).
- Works on macOS and Linux.

## Non-goals (v1)

- Waking the AI the instant an answer is submitted (the person still sends one
  message in the terminal; any message will do).
- Access from a phone or another machine.
- Automatically extracting questions from the AI's prose.
- Multiple users, accounts, or sharing.
- Editing an item's text in the page.
- Support for agents other than Claude Code.
- Windows support.

## Anti-goals

- The page becoming another wall of text. Items are short by construction.
- Project material leaving the machine. The tracker itself uploads nothing
  and makes no network requests.
- Silent loss: an answer the person gave that never reaches the AI, or an item
  that disappears without being answered or dismissed.

## Constraints

- Claude Code only learns of outside events at hook points. The one that fits
  is `UserPromptSubmit`, whose output is added to the AI's context.
- Several Claude sessions may write items at the same time.
- The server renders files chosen by an AI and is reachable by any page open in
  the person's browser, so it must be locked to the local machine.
- The repo is public: no personal data, paths, or email addresses in it.
  Commits use the GitHub noreply address.

## Approaches considered

**A. Local page with a small local server (chosen).** Items in files under the
home directory, a tiny Node server on localhost, a hook that delivers answers.
Artifacts are instant and private, and it works for anyone who clones the
repo. Trade-off: only reachable on this computer.

**B. Hosted page on claude.ai.** Reachable from a phone with no server to run,
but every artifact must be uploaded, project material leaves the machine, and
other people cannot install it without the same account setup.

**C. Static HTML file regenerated on each change.** Simplest, but the page
cannot send answers back, which breaks the loop. Dropped.

The person picked A. B's remote access can be layered on the same item store
later.

## Decisions made with the person

- Name: `concise-tracker` for now. The person may rename it before the public
  repo is created, so the name is defined in one place (plugin manifest plus
  one constants module) and never hard-coded elsewhere.
- Public GitHub repo, grown feature by feature.
- Items must not be cleared by `/clear`.
- The page lists items needing confirmation, an answer, or feedback, with
  artifacts for reference.
- Answers are given in the page and picked up by the AI (not read-only).
- Approach A.
- Always on: once installed it applies to every session with no slash command
  and no wrapper around `claude`. Not opt-in per session.

## Design (builder's calls unless listed above)

### Packaging

The repo is a Claude Code plugin that is also its own marketplace:

```
.claude-plugin/plugin.json
.claude-plugin/marketplace.json
skills/concise-tracker/SKILL.md
skills/open/SKILL.md
hooks/hooks.json
bin/tracker               executable shim (shebang, CommonJS, imports src/cli.js)
src/store.js              item files: create, read, update
src/artifacts.js          snapshot and type detection
src/server.js             HTTP server and JSON API
src/hook.js               hook output formatting
src/cli.js                argument parsing and commands
web/index.html, app.js, style.css
test/
```

Install in one command: `/plugin install danhee1012/concise-tracker`
(older Claude Code: `/plugin marketplace add danhee1012/concise-tracker`, then
`/plugin install concise-tracker@concise-tracker`). Installing brings the skill
and the hooks together, so there is no manual settings edit.

`marketplace.json`: name `concise-tracker`, owner name `danhee1012`, one
plugin with `"source": "./"`. Licence: MIT. No email addresses anywhere.

Publishing is part of the work: the last step creates the public repo
`danhee1012/concise-tracker` and pushes. Commits use the GitHub noreply
address already configured in the local repo.

Language: plain JavaScript on Node 18+, ES modules, no npm dependencies, no
build step. Tests use the built-in `node:test`.

### Storage

Root: `~/.claude/concise-tracker/` (override with `CONCISE_TRACKER_HOME`).

```
items/<id>.json           one file per item
artifacts/<id>/<n>-<name> snapshot copies
server.json               pid and port of the running server
```

One file per item, written to a temp file then renamed, so concurrent sessions
never corrupt each other and no lock is needed.

Item shape:

```json
{
  "id": "k3f9x2",
  "project": "storefront",
  "cwd": "/abs/path/to/project",
  "sessionId": "…",
  "kind": "confirm | question | feedback",
  "title": "Approve shop tab layout?",
  "detail": "optional short markdown",
  "options": ["Supabase", "Clerk"],
  "artifacts": [{ "name": "shop-mockup.png", "type": "image", "file": "0-shop-mockup.png" }],
  "status": "open | answered | delivered | done | dismissed",
  "answer": { "verdict": "approve | reject | null", "choice": "…", "text": "…", "at": "ISO" },
  "createdAt": "ISO",
  "updatedAt": "ISO"
}
```

Limits that keep it concise: title up to 120 characters, detail up to 600,
up to 6 options, up to 8 artifacts, 10 MB per artifact. The CLI rejects
anything over, with a message saying what to shorten.

`project` is, in order: the `--project` flag if given; the git repo's
top-level folder name when the working directory is inside a repo; otherwise
the folder name of the working directory. The skill tells the AI to pass
`--project` when it is working on a named project from a parent folder (for
example a session launched from the home directory).

`cwd` is the git top-level when inside a repo, otherwise the working directory
at add time. `sessionId` comes from `CLAUDE_CODE_SESSION_ID` when present,
otherwise empty.

### Status lifecycle

```
open ──answer in page──▶ answered ──hook delivers──▶ delivered ──AI finishes──▶ done
  └──dismiss in page──▶ dismissed (also delivered to the AI, as "dismissed")
```

`done` and `dismissed` items stay on disk and show in a collapsed History
section. Nothing is deleted automatically; the page has a "Clear history"
button that deletes done and dismissed items and their artifacts after a
confirmation.

### Artifacts

Each artifact is one of:

- a file path: copied into the store at add time, so the reference still shows
  what was being asked about even if the file changes later;
- a URL: stored as a link, opened in a new tab;
- inline text given on the command line (for a diff or a snippet).

HTML artifacts may load remote resources (mock-ups commonly use CDN fonts and
styles). They are served with a `Content-Security-Policy: sandbox
allow-scripts` header and shown in a sandboxed iframe without same-origin, so
they cannot read the tracker page, call its API, or see other artifacts.

Rendering by type: images inline; HTML in the sandboxed iframe; markdown
rendered; diffs
with added and removed lines coloured; other text as monospace; anything else
as a download link.

### CLI

`tracker` (run by the AI through Bash; the plugin puts `bin/` on the Bash
tool's PATH, so the executable must be named `tracker` with no extension):

```
tracker add --kind confirm --title "…" [--detail "…"] [--option "…"]…
            [--artifact <path|url>]… [--text-artifact <name>=<text>]…
tracker list [--all] [--json]         open items for this project (or all)
tracker pending [--json]              answered items not yet delivered
tracker done <id> […]                 mark handled
tracker open                          start the server if needed, open the page
tracker serve [--port N]              run the server in the foreground
tracker stop                          stop the background server
tracker hook prompt|session           hook entry points (read JSON on stdin)
```

`add` prints the new id and the page URL, starts the server in the background
if it is not running, and opens the browser tab only when no tab is currently
connected (so it does not spawn a tab per item).

### Server and page

- Binds to `127.0.0.1` only. Default port 4517; if taken, the next free port,
  recorded in `server.json`.
- Rejects requests whose `Host` header is not `localhost` or `127.0.0.1` on
  its port, and state-changing requests whose `Origin` is not its own. This
  blocks other websites from reading or answering items.
- Serves artifacts only from the store's `artifacts/` folder, with path
  traversal blocked.
- API: `GET /api/items`, `POST /api/items/:id/answer`,
  `POST /api/items/:id/dismiss`, `POST /api/items/:id/reopen`,
  `POST /api/history/clear`, `GET /artifacts/:id/:file`.
- Plugin updates move the plugin folder. The server records its version in
  `server.json`; when the CLI finds a running server from a different version
  or a folder that no longer exists, it stops it and starts a fresh one.
- The page polls `/api/items` every 2 seconds and tells the server it is
  connected, which is how `add` knows whether a tab is open.

Page layout:

```
Concise Tracker                          3 open · 5 in history
──────────────────────────────────────────────────────────────
storefront
  ⏳ confirm   Approve shop tab layout?                  2m ago
     Short detail line if present.
     📎 shop-mockup.png   📎 shop.js.diff      (click to expand)
     [Approve] [Reject]   [reply… ]                   [Dismiss]

docs-site
  ❓ question  Which auth provider?                     10m ago
     ( ) Supabase  ( ) Clerk    [reply… ]  [Send]     [Dismiss]

Answered, waiting for Claude (1)
  ✓ Rename the config file?  → Approve                  [Undo]

Delivered, Claude is working on it (1)
  ✓ Keep the old API route?  → Reject

History (5)  ▸
```

- `confirm` shows Approve / Reject plus an optional note.
- `question` shows the options as radio buttons when given, plus a reply box.
- `feedback` shows a reply box only.
- An answered item moves to "Answered, waiting for Claude" and can be undone
  until it has been delivered.
- The tab title shows the open count, e.g. `(3) Concise Tracker`.
- Light and dark follow the system setting.

### Hooks

Hook commands in `hooks/hooks.json` call the script by full path, because
hook processes do not get the plugin's `bin/` on PATH:
`node "${CLAUDE_PLUGIN_ROOT}/bin/tracker" hook prompt`.

`UserPromptSubmit`: runs `tracker hook prompt`. It reads the hook's JSON input
(`cwd`, `session_id`), finds matching `answered` and newly `dismissed` items,
prints them as a short block the AI sees, and then marks them `delivered`
(only after the output has been written). Prints nothing when there is
nothing, so it costs no tokens.

```
[concise-tracker] 2 responses from the user:
- k3f9x2 [storefront] "Approve shop tab layout?" → APPROVE — note: "make tabs wider"
- p8w1aa [docs-site] "Which auth provider?" → Supabase
Act on these, then run: tracker done k3f9x2 p8w1aa
```

Hook output over 10,000 characters is cut off by Claude Code, so reply text in
the page is limited to 2,000 characters and the hook delivers at most as many
items as fit in 8,000 characters per turn; the rest stay `answered` and go out
on the next turn.

`SessionStart` (startup, resume, clear, compact, fork): runs
`tracker hook session`. Prints a one-line-per-item summary of matching open
and delivered-but-not-done items, so a fresh or cleared session knows what is
outstanding.

It also always prints a short standing instruction, even when there are no
items, so that use of the tracker does not depend on the AI noticing that the
skill applies (the person chose always-on):

```
[concise-tracker] Active. When you need a confirmation, a decision, or
feedback from the user, add each one with `tracker add` (see the
concise-tracker skill) instead of asking in chat, and keep the reply short.
A single trivial question may stay in chat. The user can turn this off for
the session by saying so.
```

Because `SessionStart` also fires on clear and compact, the instruction
survives both.

Matching rule (same for both hooks and for `tracker list` without `--all`).
An item matches a session when any of these holds:

1. the item's `sessionId` equals the hook's `session_id`;
2. the item's `cwd` is the session directory or inside it;
3. the session directory is inside the item's `cwd`.

The session directory is `CLAUDE_PROJECT_DIR` (the launch folder) when set,
and the hook's `cwd` is checked as well. This is deliberately not an exact
match: the AI may `cd` between adding an item and the next prompt, and after
`/clear` or a restart a new session must still receive the answers. A session
launched from a parent folder (such as the home directory) therefore receives
answers for every project under it. If two sessions both match, whichever
takes the next turn receives the answer; the delivered block names the
project so the receiving session can tell what it belongs to.

Delivery is not shown in the terminal, so the page is where the person sees
it: the item moves from "Answered, waiting for Claude" to "Delivered".

Both hooks must never block or fail a prompt: any error exits 0 and writes to
a log file in the store. They do only local file reads and finish well inside
the 30-second hook timeout.

### The skill

`SKILL.md` tells the AI:

- When it needs a confirmation, an answer, or feedback, add one item per
  decision with `tracker add`, attaching the artifacts the person needs to
  judge it. Especially when there is more than one request or any artifact.
- Keep the chat reply short: a line or two saying what was added and the page
  URL. Do not repeat the questions in prose.
- Titles are a single question the person can answer without reading the chat.
- When responses arrive, act on them and run `tracker done`.
- A single trivial question mid-conversation can stay in chat.

The plugin also ships a second skill, `/concise-tracker:open`, that opens the
page (plugin commands are always prefixed with the plugin name).

### Error handling

- CLI validates every input and exits non-zero with a plain message.
- A missing or unreadable artifact fails the `add`, naming the path.
- A corrupt item file is skipped by the server and listed in a visible
  "could not read N items" banner, not hidden.
- The page shows a "disconnected" banner when polling fails and keeps typed
  replies in the box.

### Testing

- Unit: store (create, update, concurrent writes, limits), artifact type
  detection, hook output formatting, argument parsing.
- Matching rule: same session, item below session folder, session below item
  folder, unrelated folders, and after a simulated `/clear` (new session id).
- Integration: the HTTP API against a temp store, including Host and Origin
  rejection and path traversal; the CLI end to end against a temp store.
- End to end: add via CLI, answer via HTTP, deliver via hook, mark done — the
  whole loop in one test.
- The page itself is checked by hand in a browser for v1.
- Target 80% line coverage, measured with Node's built-in coverage.

## Later features (not v1)

- Wake the AI as soon as an answer is submitted.
- Remote and phone access.
- A reminder when the AI's reply contains questions it did not add as items.
- Desktop notification when new items arrive.
- Filters and search in history.

## Left to the builder

- Visual styling of the page within the layout above.
- Item id format.
- Exact wording of CLI messages and hook output.
- How the background server is detached and how stale `server.json` is
  detected.
- Markdown and diff rendering (small hand-written renderers; no dependencies).
