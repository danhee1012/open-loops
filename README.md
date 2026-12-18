# Concise Tracker

A Claude Code plugin that keeps track of what Claude is waiting on you for.

Long sessions bury the important part: the confirmations, questions, and
requests for feedback you still owe an answer on. Concise Tracker moves each of
those out of the chat and onto one local browser page, next to the files,
mockups, and diffs you need to judge it. You answer on the page, and your
answers go back to Claude.

![The tracker page](docs/screenshot.png)

## How the loop works

1. When Claude needs something from you, it adds one short item per decision,
   with the reference material attached.
2. A page on `localhost` lists every open item, grouped by project.
3. You answer on the page: Approve, Reject, pick an option, or type a reply.
4. Your answers are handed to Claude at the start of its next turn. Send any
   message in the terminal to trigger that.
5. Items live on disk, so `/clear`, compaction, and restarts do not lose them.

## Install

Needs Node.js 18 or newer. Works on macOS and Linux.

```
/plugin install danhee1012/concise-tracker
```

On older versions of Claude Code:

```
/plugin marketplace add danhee1012/concise-tracker
/plugin install concise-tracker@concise-tracker
```

Once installed it is on in every session. There is nothing to start. To turn
it off for one session, tell Claude; to turn it off for good, disable the
plugin.

## Using it

Claude drives it. You only need the page, which opens by itself when the first
item is added. To reopen it, run `/concise-tracker:open`.

The `tracker` command is what Claude runs, and you can run it too:

```
tracker add --kind confirm|question|feedback --title "..." [--detail "..."]
            [--project name] [--option "..."]...
            [--artifact <path|url>]... [--text-artifact name=text]...
tracker list [--all] [--json]     open items for this folder (or every project)
tracker pending [--json]          answered items not yet delivered
tracker done <id>...              mark items as handled
tracker open                      start the page if needed and open it
tracker serve [--port N]          run the page server in the foreground
tracker stop                      stop the background page server
```

Limits that keep items short: titles up to 120 characters, detail up to 600,
6 options, 8 artifacts of up to 10 MB each, replies up to 2,000 characters.

## Which session gets an answer

An answer is delivered to a session started in the item's project folder, in a
folder above it, or in a folder below it. A session started from your home
folder therefore receives answers for every project under it. If two sessions
qualify, the first to take a turn gets the answer.

## Your data

Everything is stored in `~/.claude/concise-tracker/` (change it with the
`CONCISE_TRACKER_HOME` environment variable): one small file per item, copies
of attached artifacts, and a record of the running page server. Finished items
stay in History until you press "Clear history" on the page. An item you
dismissed stays until Claude has been told about it. To remove
everything, run `tracker stop` and delete that folder.

## Privacy and safety

- Nothing is uploaded. The tracker makes no network requests of its own.
- The page server listens on this computer only and refuses requests from
  other websites.
- HTML artifacts are shown in a sandbox that cannot reach the tracker page or
  other artifacts. They may load remote resources such as fonts and styles,
  as any mockup would in a browser.

## Roadmap

- Wake Claude as soon as you answer, without sending a message.
- Access from a phone or another computer.
- A reminder when Claude asks something in chat that it did not add as an item.
- Desktop notifications for new items.
- Search and filters in History.

## Development

```
npm test          # all tests, no dependencies to install
npm run coverage  # the same with a coverage report
```

## License

MIT
