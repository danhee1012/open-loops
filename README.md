# Open Loops

[![tests](https://github.com/danhee1012/open-loops/actions/workflows/test.yml/badge.svg)](https://github.com/danhee1012/open-loops/actions/workflows/test.yml)

A skill for Claude Code that keeps track of what Claude is waiting on you
for. Install it as a plain skill or as a plugin.

Long sessions bury the important part: the confirmations, questions, and
requests for feedback you still owe an answer on. Open Loops moves each of
those out of the chat and onto one local browser page, next to the files,
mockups, and diffs you need to judge it. You answer on the page, and your
answers go back to Claude.

![Answering Claude's questions on the page, approving two at once, pressing Notify Claude, and Claude receiving the answers](docs/demo.gif)

## How the loop works

1. When Claude needs something from you, it adds one short item per decision,
   with the reference material attached.
2. A page on `localhost` lists every open item, grouped by the session that
   asked.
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
open-loops setup [--remove]          skill install: add or remove the hooks
```

`open-loops` here is short for `node <skill folder>/scripts/bin/open-loops`; it
is not added to your path. With the skill install the folder is
`~/.claude/skills/open-loops`. With the plugin, ask Claude to run it, or use
`/open-loops:open` for the page.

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
- The mark in front of a session shows who it is waiting on: an open amber
  ring with a pulsing dot means you, a green arc going round means Claude has
  your answers and is not done with them, and a grey tick means nothing is
  waiting. They hold still if your system is set to reduce motion.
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

## Try it

Ask Claude something that needs your say, for example:

- "Plan the new settings page, and put every decision you need from me on the
  tracker."
- "Draft three taglines and let me pick one on the tracker page."
- "Show me the diff for this rename and ask me to approve it on the page."

## What runs, and when

The plugin, or `open-loops setup` with the skill install, adds three hooks.
Each runs the program in this repository with Node and nothing else:

- **When a session starts**, including after `/clear`, it gives Claude a short
  reminder to put questions for you on the tracker, and lists what is still
  outstanding for that folder. This happens in every session. The full text is
  `STANDING_INSTRUCTION` in
  [`hook.js`](skills/open-loops/scripts/src/hook.js).
- **When you send a message**, it hands Claude any answers you gave on the
  page. It does not store or send your message.
- **When a session ends**, it notes that the session is over, so its answers
  can go to the next one.

Adding an item also starts the page server in the background and opens the
page in your browser. `open-loops stop` ends the server.

To be without the reminder in one session, tell Claude. To be without it
everywhere, disable the plugin, or run `open-loops setup --remove`.

## Your data

Everything is stored in `~/.claude/open-loops/` (change it with the
`OPEN_LOOPS_HOME` environment variable): one small file per item, copies
of attached artifacts, and a record of the running page server. Finished items
stay in History until you press "Clear history" on the page. An item you
dismissed stays until Claude has been told about it. To remove
everything, run `open-loops stop` and delete that folder.

## Privacy and safety

- Nothing is uploaded, and the tracker makes no network requests of its own.
- The page server listens on this computer only and refuses requests from
  other websites.
- HTML artifacts are shown in a sandbox that cannot reach the tracker page or
  other artifacts. They may load remote resources such as fonts and styles,
  as any mockup would in a browser.

## Roadmap

- Answering from your phone, with a push notification when Claude asks
  something, if there is interest ([issue #1](https://github.com/danhee1012/open-loops/issues/1)).
- A reminder when Claude asks something in chat that it did not add as an item.
- Search and filters in History.

## Help

`open-loops status` shows what is running and how answers arrive. For
questions, bugs and security reports, open an
[issue](https://github.com/danhee1012/open-loops/issues).

## Development

```
npm test          # all tests, no dependencies to install
npm run coverage  # the same with a coverage report
```

Every push and pull request runs the tests on macOS and Linux with Node 18
and 22.

## License

MIT
