# TDD evidence: Concise Tracker v0.1.0

Source plan: `docs/superpowers/plans/2026-12-16-concise-tracker.md`
Spec: `docs/superpowers/specs/2026-12-15-concise-tracker-design.md`
Runner: Node's built-in `node --test` (`npm test`); coverage via `npm run coverage`.

## User journeys

1. As the AI, I record each thing I need from the person as one short item
   with its artifacts, so my requests are not buried in a long reply.
2. As the person, I see every open item on one page and answer there.
3. As the AI, I receive those answers at the start of my next turn, even after
   `/clear` or a restart, and mark the items done.

## Task report

Each task was committed twice: a `test:` commit with the failing tests (RED),
then a `feat:` commit once they passed (GREEN). RED in every case was the
intended one: the module or file under test did not exist yet.

| Plan task | Tests | RED evidence | GREEN evidence |
|-----------|-------|--------------|----------------|
| 1 Item store | `test/store.test.js` | `Cannot find module src/store.js`, 1 file failing | 22 pass |
| 2 Artifacts | `test/artifacts.test.js` | `Cannot find module src/artifacts.js` | 37 pass |
| 3 Matching and hook output | `test/match.test.js`, `test/hook.test.js` | both modules missing, 2 files failing | 66 pass |
| 4 Server and API | `test/server.test.js` | `Cannot find module src/server.js` | 86 pass |
| 5 CLI and background server | `test/cli.test.js`, `test/daemon.test.js` | `Cannot find module src/paths.js`, 3 failing | 115 pass |
| 6 Page | `test/render.test.js` | `Cannot find module web/render.js` | 126 pass |
| 7 Packaging and whole loop | `test/packaging.test.js`, `test/loop.test.js` | 6 packaging tests failing on missing manifests, hooks, skills, README, LICENSE | 135 pass |

Note on task 7: `test/loop.test.js` passed on first run. It drives code built
in tasks 1 to 5 through the real executable and HTTP, so it is a confirmation
of the whole, not a reproducer.

## What the passing tests guarantee

| # | Guarantee | Where | Type |
|---|-----------|-------|------|
| 1 | Items over the size limits are refused with a message naming the limit | `store.test.js`, `cli.test.js` | unit |
| 2 | An item can only be answered while open; a second answer is refused and the first is kept | `store.test.js`, `server.test.js` | unit, integration |
| 3 | Twenty items created at once all survive; a corrupt item file is reported, not hidden | `store.test.js` | unit |
| 4 | Artifacts are copied at add time; a failed add leaves no item and no files behind | `artifacts.test.js`, `cli.test.js` | unit |
| 5 | Artifact and static paths cannot escape their folders | `artifacts.test.js`, `server.test.js` | unit, integration |
| 6 | A session receives answers for items in its folder, above it, or below it, under any spelling of the path, and after a new session id | `match.test.js`, `hook.test.js` | unit |
| 7 | An answer is marked delivered only after it was written out; nothing is delivered twice | `hook.test.js`, `loop.test.js` | unit, end to end |
| 8 | The hook block stays under 8,000 characters and user text cannot forge extra lines | `hook.test.js` | unit |
| 9 | Hooks never fail: empty, malformed, or unreadable input still exits 0 | `hook.test.js`, `cli.test.js` | unit |
| 10 | The always-on instruction is printed at every session start, even with an unreadable store | `hook.test.js` | unit |
| 11 | Requests with a foreign Host, a foreign or missing Origin, or a non-JSON body are refused | `server.test.js` | integration |
| 12 | HTML and SVG artifacts are served with a sandbox policy; other text is served as plain text | `server.test.js` | integration |
| 13 | A stale, foreign, outdated, or moved server record is replaced by a fresh server | `daemon.test.js` | integration |
| 14 | Markdown and diff rendering never emit HTML from the input; `javascript:` links are dropped | `render.test.js` | unit |
| 15 | Add, answer on the page, deliver by hook, mark done works through the real executable | `loop.test.js` | end to end |
| 16 | No committed file holds an email address or home path; the project name is hard-coded in one source line | `packaging.test.js` | unit |

## Coverage

`npm run coverage`: 135 tests pass; all files 98.79% lines, 93.25% branches,
97.62% functions. Lowest file: `src/daemon.js` at 96.65% lines.

## Checked by hand, not by automated tests

- The page in Chrome against a scratch store: all artifact types render; a
  title containing an `<img onerror>` tag shows as text; a script inside an
  HTML artifact runs but cannot reach the parent page; typed text and open
  artifacts survive refreshes; approve, undo, send, and dismiss work; no
  console errors. One bug found and fixed there (diff lines were
  double-spaced).
- A real Claude Code session started with `--plugin-dir`: the session-start
  instruction arrived, an answered item was delivered by the prompt hook, and
  `tracker done` ran from the session's shell.

## Known gaps

- `web/app.js` has no automated tests; it is covered only by the manual check.
- Only Node 25 on macOS was available. Node 18 and Linux are untested.
- No test runs two sessions against one item at the same moment.
