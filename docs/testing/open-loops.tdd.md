# TDD evidence: Open Loops v0.1.0

Source plan: `docs/superpowers/plans/2026-12-16-open-loops.md`
Spec: `docs/superpowers/specs/2026-12-15-open-loops-design.md`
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

## Review round

After task 7, a code review and a security review were run. Their findings
were reproduced as failing tests first (two `test:` commits, 6 and 7 tests
failing), then fixed (148 pass).

| Finding | Fix | Test |
|---------|-----|------|
| Another website could frame the page and trick clicks | `frame-ancestors 'none'` and `X-Frame-Options: DENY`; artifacts framable by the page only | `server.test.js` |
| Parallel `tracker add` calls each started a server (reproduced: 4 servers) | lock file around check-and-start; `serve` refuses a second server | `daemon.test.js` |
| A reply changed during delivery could be marked delivered unseen | delivery checks the answer's timestamp | `store.test.js` |
| "Clear history" could delete a dismissal the AI had not been told about | only done items and delivered dismissals are cleared | `store.test.js` |
| `tracker done` on an undelivered answer discarded it | left as is and reported | `store.test.js`, `cli.test.js` |
| A hidden tab looked closed after 6 s, so each add opened a new tab | 90 s window, and the page reports when it closes | `server.test.js` |
| Unreadable item files were invisible to the hook | logged to `hook.log` | `hook.test.js` |
| A crafted `server.json` pid could signal other processes | pid must be greater than 1 | `daemon.test.js` |
| Control characters survived into the AI's context | stripped | `hook.test.js` |
| Item files with invalid ids were trusted | reported as unreadable | `store.test.js` |
| No request timeout | 15 s | `server.test.js` |

Not fixed, by choice: an Undo that lands in the few milliseconds while a hook
is delivering can leave the item open after the AI already received the
answer (the AI then gets it a second time; nothing is lost). Artifact iframes
reload when the item list changes.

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

`npm run coverage` at 0.1.0: 148 tests pass; all files 98.86% lines, 93.77% branches,
97.31% functions.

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

## Changes after the first release

| Version | What changed | Evidence |
|---------|--------------|----------|
| 0.1.0 | Project renamed from its working name to `open-loops` | RED: packaging and CLI tests failed on the old name. GREEN: 148 pass. |
| 0.2.0 | Sessions sidebar, per-session view, light/dark/auto theme, new visual design | RED: `render.test.js` failed on the missing `groupSessions` export. GREEN: 154 pass. Layout checked by screenshot in dark, light, and a narrow window; clicking the sidebar and theme switch in a real browser was not checked. |
| 0.3.0 | The skill folder is complete on its own (`skills/open-loops/scripts`); `setup` adds the hooks for a plain skill install | RED: every suite failed with module-not-found. GREEN: 162 pass; `setup.js` 100% lines. A headless Claude Code session used a copy of the folder as a project skill and added an item with it. `npx skills add` was not run. |
| 0.4.0 | The command is `open-loops` instead of `tracker`; questions on the page use the sans face | RED: 11 tests failed on the old command name. GREEN: 162 pass. Font checked by screenshot. |
| 0.5.0 | Notify Claude button at the bottom of the page, `wait` command that it wakes, and `add` no longer crashes when its reader closes the pipe | RED: 11 tests failed (no `notifyState`, no `/api/wait` or `/api/notify`, no `wait` command, EPIPE stack on a closed pipe). GREEN: 171 pass. |
| 0.5.1 | Notify only claims success for answers whose own session is waiting; a waiting session takes only answers to its own questions | Found in real use: the page said Claude was notified because a different session was waiting. RED: 4 tests failed. GREEN: 175 pass. |
| 0.6.0 | A typed message delivers answers only to the session that asked; another session in the folder gets them only after that session ended (new SessionEnd hook) or went a week without a sign of life. A newer running page server is no longer replaced by an older command | Found in real use: a session in the home folder received answers meant for two project sessions, and an old session kept swapping the page back to an old version. RED: 6 tests failed. GREEN: 182 pass; `sessions.js` and `match.js` 100% lines. Versions before 0.6.0 still replace a newer server, so sessions started on them need a restart. |
| 0.7.0 | The open page reloads itself when the server changes version; optional desktop alerts for new questions; `status` command; demo GIF in the README; install line uses `-g` | RED: 4 tests failed (missing `needsReload`, `freshQuestions`, `alertText`; no `status` command). GREEN: 189 pass. `npx skills add` run in an empty scratch project: installed to `.claude/skills/open-loops` and the copy ran. The GIF was recorded from the real page and a real `wait` in headless Chrome with sample data. The alert switch renders; granting permission and receiving an alert in a real browser was not checked. |
| 0.8.0 | `phone` command: opens the page to a phone through a cloudflared quick tunnel, behind a secret link shown as a QR code; `phone --off`; closes itself after 12 hours; `status` shows whether it is on | RED: both new suites failed to import (`qr.js`, `phone.js` missing). GREEN: 208 pass. The gateway is tested against a stand-in page server and a stand-in tunnel program. QR codes of every size the encoder makes (versions 1 to 6) were rendered to images and decoded back to the same text by the Mac's built-in reader (CIDetector). Checked afterwards with a real cloudflared quick tunnel: no key 403, wrong key 403, right key 302 to the bare address, page and items 200 with the cookie, a write with another site's origin 403, a write with the page's own origin 200. Not checked: scanning the code and answering on a real phone. |
| 0.8.1 | `add` ends with a `Next:` line telling Claude to start `wait` in the background unless its session already has one; the session-start instruction says the same | Found in real use: a session added questions without starting `wait`, so the page kept saying no Claude session was waiting. RED: 3 tests failed. GREEN: 211 pass. |
| 0.8.2 | `phone` waits up to a minute for the tunnel address to exist in public DNS and warns when it does not; `status` says so too | Found in real use: cloudflared reported a connected quick tunnel and printed an address that Cloudflare never published (NXDOMAIN from its own name servers), so the printed link was dead. RED: suite failed to import `waitUntilPublished`. GREEN: 214 pass. |
| 0.8.3 | An attached image opens at full window size when clicked; a click or Esc closes it | No automated test: the page script has no test harness. Checked in real Chrome against a throwaway copy of the page with one image item: the image grew from 720 to 1648 pixels wide (window height), stayed open through page refreshes, and a click removed it. Not checked: Esc and focus returning with a real keyboard. 214 pass. |
| 0.9.0 | Page restyled after chat apps: warm neutral colours, sidebar sessions grouped under Needs you / Active / Finished, a centred column, each question a card, the reply and its buttons in one rounded composer, options as selectable rows, a floating Notify bar | No automated test: styles and page script only. Checked in real Chrome on a throwaway copy with three sample questions, in light and dark: sidebar groups, cards, selected option, opened image and the Notify bar all render. Not checked: the narrow (phone) layout. The README demo GIF still shows the old look. 214 pass. |
| 0.9.1 | A vector logo (`logo.svg`) in the sidebar header and as the tab icon; the small rings are drawn with borders so they stay sharp; fonts switched to the system UI face and the system serif | RED: 1 test failed (`/logo.svg` not served). GREEN: 214 pass. Checked in real Chrome on a throwaway copy: the logo loads and the rings and new fonts render. The look itself has no automated test. |
| 0.9.2 | Ring colour shows who a session is waiting on: amber open ring for you, green closed ring for Claude, grey when nothing is waiting; answered and delivered rows use the green ring; the sidebar group is named Waiting on Claude | RED: render suite failed to import `sessionState`. GREEN: 215 pass. Checked in real Chrome on a throwaway copy: a session with every question answered moved to the second group with a green ring, and answered rows showed green rings. |
| 0.9.3 | Undo on an answered question puts the comment and the chosen option back in its reply box | RED: render suite failed to import `draftFromAnswer`. GREEN: 216 pass. Checked in real Chrome on a throwaway copy: answered a choice question with a note, pressed Undo, and the note and the option were back with Send enabled; the same for the note on a yes-or-no question. |
| 0.10.0 | `add --blocking` marks a question Claude cannot work without, and the page lists it first with a label; `log` prints what was asked and answered as markdown; a new session is told when the oldest open question has waited four hours or more; one button approves every open yes-or-no question; Cmd or Ctrl + Enter sends the answer in a reply box or presses Notify; tests run on GitHub Actions (Linux and macOS, Node 18 and 22); the phone layout no longer leaves a gap under the session list | RED: 4 failures (`add --blocking`, `log`, the stale note, `blockingFirst` import). GREEN: 220 pass. Checked in real Chrome on a throwaway copy with four sample questions: the blocking one came first with its label, Cmd + Enter sent a feedback answer, approved a yes-or-no question and pressed Notify, and the button approved two questions. Checked at 390 pixels wide in headless Chrome: nothing wider than the screen. No automated test for the page script, the styles, or the shortcut. |
| 0.10.1 | A wait whose `since` is not a number is held like one without it, instead of being answered at once; README gains a test badge and puts the decision log and the four-hour reminder under "Using it"; the unused `docs/screenshot.png` is removed | RED: 1 failure (the wait came back at once). GREEN: 221 pass. |
| 0.10.2 | Phone access is held back from the public version: the command is no longer in the help text, the skill instructions or the README, and `status` shows a Phone line only while it is on. The code and the command itself are unchanged | RED: 2 failures (status printed `Phone: off`, help listed the command). GREEN: 222 pass. |
| 0.11.0 | Phone access is taken out of the public version: the `phone` command, its gateway, the code drawing and their tests are removed. If phone access was on when you update, it closes by itself when its hours run out | RED: 1 failure (`phone` still ran). GREEN: 200 pass (22 phone and code-drawing tests went with the code). |
| 0.12.0 | Ready for the Claude plugin directory: the top-level `bin` folder, which claude.ai refuses, is gone, so the plugin no longer puts `open-loops` on the path and the skill and `/open-loops:open` run the program by its full path; the plugin has an icon | RED: 2 failures (`bin` still there, no icon). GREEN: 201 pass. |
| 0.13.0 | Session marks differ by shape and motion, not only colour: a pulsing dot in an open ring (you), an arc going round (Claude), a still tick (finished). The logo in the page closes its loop and opens it again | No automated test: styles and page script only. Checked in headless Chrome on a throwaway store with one session in each state, in dark and light: all marks render at six points of the cycle, a redraw keeps every animation's start time, and nothing is animated under reduced motion. 201 pass. |
| 0.13.1 | An open artifact no longer loads again, and text being typed is no longer broken off, when the page redraws because another session changed something. Waiting sessions are listed in one order, so a wait that asks again does not cause a redraw | RED: 3 failures. GREEN: 204 pass. In headless Chrome, with an HTML artifact open and Korean being composed while another session added two items: before, 5 loads and garbled text; after, 1 load and the right text. |
