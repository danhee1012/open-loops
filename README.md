# Open Loops

[![tests](https://github.com/danhee1012/open-loops/actions/workflows/test.yml/badge.svg)](https://github.com/danhee1012/open-loops/actions/workflows/test.yml)

A skill for Claude Code that keeps track of what Claude is waiting on you
for. Install it as a plain skill or as a plugin.

Long sessions bury the important part: the confirmations, questions, and
requests for feedback you still owe an answer on. Open Loops moves each of
those out of the chat and onto one local browser page, next to the files,
mockups, and diffs you need to judge it. You answer on the page, and your
answers go back to Claude.

![Answering Claude's questions on the page, pressing Notify Claude, and Claude receiving the answers](docs/demo.gif)

## How the loop works

1. When Claude needs something from you, it adds one short item per decision,
   with the reference material attached.
2. A page on `localhost` lists every open item, grouped by project.
3. You answer on the page: Approve, Reject, pick an option, or type a reply.
4. Press **Notify Claude** at the bottom of the page. If Claude is waiting
   (it runs `open-loops wait` in the background after asking), it wakes up
   with your answers straight away. Otherwise they are handed over at the
   start of its next turn, when you send any message in the terminal.
5. Items live on disk, so `/clear`, compaction, and restarts do not lose them.

## Install

Needs Node.js 18 or newer. Works on macOS and Linux.

### As a skill

```
npx skills add danhee1012/open-loops -g
```

`-g` installs it for every project, in `~/.claude/skills/`. Without it the
skill goes into the current project's `.claude/skills/` folder.

Or copy the `skills/open-loops` folder into `~/.claude/skills/`. The folder is
complete on its own: the instructions, the program, and the page.

A skill cannot run anything by itself, so Claude collects your answers when it
next checks. To have them delivered at the start of every turn, and to have
Claude use the tracker in every session without being asked, run this once:

```
node ~/.claude/skills/open-loops/scripts/bin/open-loops setup
```

It adds three hooks to your Claude Code settings file and nothing else.
`open-loops setup --remove` takes them out again.

### As a plugin

```
/plugin marketplace add danhee1012/open-loops
/plugin install open-loops@open-loops
```

The plugin brings the same skill plus the hooks, so there is no setup step,
and adds `/open-loops:open` to reopen the page. Use one or the other, not
both.

Either way, once the hooks are in place it is on in every session. To turn it
off for one session, tell Claude; to turn it off for good, remove the skill
(after `open-loops setup --remove`) or disable the plugin.

## Using it

Claude drives it. You only need the page, which opens by itself when the first
item is added. To reopen it, ask Claude or run `open-loops open`.

The `open-loops` command is what Claude runs, and you can run it too:

```
open-loops add --kind confirm|question|feedback --title "..." [--detail "..."]
            [--project name] [--option "..."]...
            [--artifact <path|url>]... [--text-artifact name=text]... [--blocking]
open-loops list [--all] [--json]     open items for this folder (or every project)
open-loops pending [--json]          answered items not yet delivered
open-loops done <id>...              mark items as handled
open-loops log [--all]               what was asked and answered, as markdown
open-loops wait [--timeout minutes]  block until Notify Claude is pressed, then print the answers
open-loops open                      start the page if needed and open it
open-loops serve [--port N]          run the page server in the foreground
open-loops stop                      stop the background page server
open-loops status                    what is running, how answers arrive, what is outstanding
open-loops phone [--hours N]         open the page to your phone; prints a secret link and a code to scan
open-loops phone --off               close phone access
open-loops setup [--remove]          skill install: add or remove the hooks
```

With the skill install, `open-loops` is `scripts/bin/open-loops` in the skill folder.

Limits that keep items short: titles up to 120 characters, detail up to 600,
6 options, 8 artifacts of up to 10 MB each, replies up to 2,000 characters.

Two things happen away from the page:

- `open-loops log > decisions.md` keeps a record of what was asked and what
  you answered. History you cleared on the page is not in it.
- A new session is told when a question has been open for four hours or
  more, so Claude can remind you.

## Which session gets an answer

The session that asked. Pressing **Notify Claude** wakes it if it is waiting;
otherwise it gets the answer with your next message there.

Another session takes over an answer only when the one that asked can no
longer collect it: it ended (for example after `/clear`) or has shown no sign
of life for a week. Then the answer goes to a session started in the item's
project folder, in a folder above it, or in a folder below it.

## On the page

- The tab title counts what is waiting on you, for example `(3) Open Loops`.
- Tick **Alert me to new questions** to get a desktop alert when Claude adds a
  question while you are looking at something else. The browser asks for
  permission the first time.
- The ring in front of a session shows who it is waiting on: an open amber
  ring means you, a green ring means Claude has your answers and is not done
  with them, and grey means nothing is waiting.
- A question Claude cannot work without is listed first and marked
  "Claude is stopped on this".
- With two or more yes-or-no questions open, one button approves them all.
  Each can still be undone until it is sent off.
- Cmd or Ctrl + Enter in a reply box sends that answer (Approve for a
  yes-or-no question). Anywhere else on the page it presses Notify Claude.
- Click an attached image to see it at full window size.
- **Undo** on an answer you have not sent off yet reopens the question with
  your note and choice still in place.
- Light and dark themes; it follows your system unless you pick one.
- When the tool is updated, the open page reloads itself to the new version.

## Answering from your phone

Phone access is off unless you turn it on:

```
open-loops phone
```

This prints a secret link and a QR code of it. Scan the code with your phone
and the page opens there; answers and Notify Claude work as they do on the
computer. It closes by itself after 12 hours (`--hours N` changes that, up to
72), or at once with `open-loops phone --off`.

How it works, and what it costs you in privacy:

- It needs the free `cloudflared` program (`brew install cloudflared`); no
  account. `cloudflared` gives the page a random public address through
  Cloudflare's network, so while phone access is on, your questions and
  attached artifacts travel through Cloudflare, encrypted in transit.
- The public address answers only to someone who has the secret link. The
  key is random, is swapped for a cookie on first use so it does not stay in
  the address bar, and is thrown away when phone access closes. Each time you
  turn it on you get a new address and a new key.
- Anyone who gets the link can read and answer your questions until you
  close it, so do not share or post it.
- The page server itself still listens on this computer only. A separate
  small gateway checks the key and passes requests on.

Would you rather get a push notification on your phone the moment Claude asks
something? That needs a hosted relay, which I will only build if people want
it. If you do, add a thumbs-up to
[issue #1](https://github.com/danhee1012/open-loops/issues/1).

## Your data

Everything is stored in `~/.claude/open-loops/` (change it with the
`OPEN_LOOPS_HOME` environment variable): one small file per item, copies
of attached artifacts, and a record of the running page server. Finished items
stay in History until you press "Clear history" on the page. An item you
dismissed stays until Claude has been told about it. To remove
everything, run `open-loops stop` and delete that folder.

## Privacy and safety

- Nothing is uploaded, and the tracker makes no network requests of its own,
  unless you turn on phone access (see above).
- The page server listens on this computer only and refuses requests from
  other websites.
- HTML artifacts are shown in a sandbox that cannot reach the tracker page or
  other artifacts. They may load remote resources such as fonts and styles,
  as any mockup would in a browser.

## Roadmap

- Push notifications on your phone through a hosted relay, if there is
  interest ([issue #1](https://github.com/danhee1012/open-loops/issues/1)).
- A reminder when Claude asks something in chat that it did not add as an item.
- Search and filters in History.

## Development

```
npm test          # all tests, no dependencies to install
npm run coverage  # the same with a coverage report
```

Every push and pull request runs the tests on macOS and Linux with Node 18
and 22.

## License

MIT
