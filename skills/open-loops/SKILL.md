---
name: open-loops
description: Use whenever you are about to ask the user for a confirmation, a decision, or feedback, especially several at once or with files, mockups, or diffs to look at. Puts each request on the tracker page instead of in a long chat reply.
---

# Open Loops

Long replies bury the things the user still has to answer. Put each one on the
tracker page instead. The user answers there; their answers come back to you at
the start of your next turn. Items live on disk, so `/clear` does not lose them.

## The `open-loops` command

`open-loops` is the program in this skill's folder:
`node "${CLAUDE_SKILL_DIR}/scripts/bin/open-loops"` (that is, `scripts/bin/open-loops`
next to this file; needs Node.js 18+). When the plugin is installed, plain
`open-loops` is already on the path. Every example below uses the short form.

## Rules

1. **One item per decision.** Three questions are three `open-loops add` calls.
2. **The title is one question the user can answer without reading the chat.**
   At most 120 characters. Put extra context in `--detail` (at most 600).
3. **Attach what they need to judge it**: the file, mockup, screenshot, or diff
   (up to 8 per item). A copy is taken, so later edits do not change it.
4. **Keep the chat reply short.** One or two lines: what you added and the page
   address. Do not repeat the questions in prose.
5. **A single trivial question may stay in chat.** If the user says to stop
   using the tracker for this session, stop.

## Adding items

```bash
# Yes or no. The page shows Approve / Reject and an optional note.
open-loops add --kind confirm --title "Approve the shop tab layout?" \
  --detail "Three tabs, Featured first." \
  --artifact mockups/shop.html --artifact src/shop.js

# A choice. Options become radio buttons (up to 6); a free reply is also allowed.
open-loops add --kind question --title "Which auth provider?" \
  --option "Supabase" --option "Clerk"

# Open feedback. The page shows a reply box.
open-loops add --kind feedback --title "Anything to change in the intro copy?" \
  --artifact docs/intro.md

# A diff or snippet that is not a file on disk.
open-loops add --kind confirm --title "Apply this rename?" \
  --text-artifact "rename.diff=$(git diff -- src/config.js)"
```

**Blocking.** Add `--blocking` when you cannot go on without the answer. The
page puts those questions first and marks them. Do not use it for everything.

Artifacts can be file paths, `http(s)` links, or `--text-artifact name=text`.
Images, HTML, markdown, diffs, and code are shown in the page.

**Project name.** Items are grouped by project: the git repository's folder
name, or the current folder's name. If the session was started from a parent
folder (for example the home folder) and you are working on a named project
inside it, pass `--project <name>` so the item is grouped correctly.

## When answers arrive

After adding items, always start `open-loops wait` as a background command (in
Claude Code: Bash with `run_in_background: true`) and end your turn. `add`
reminds you with a `Next:` line when no wait is running for your session.
Skipping it leaves the user pressing Notify Claude with nobody listening. The page
has a **Notify Claude** button; when the user presses it, the command exits
and prints their answers, which wakes you. Without a wait running, answers
arrive at the start of your next turn instead. Either way they look like this:

```
[open-loops] 2 responses from the user:
- k3f9x2 [storefront] "Approve the shop tab layout?" → APPROVE — note: "make tabs wider"
- p8w1aa [docs-site] "Which auth provider?" → Supabase
Act on these, then run: open-loops done k3f9x2 p8w1aa
```

If `open-loops add` ends with an `Answers:` line, nothing delivers answers at
the start of a turn: rely on `open-loops wait`, or run `open-loops pending`.
Offer the user `open-loops setup` once; it adds three hooks to their Claude Code
settings. Run it only if they agree.

Treat each line as the user's answer to that item. Act on it, then run
`open-loops done <ids>` so the item leaves the page. `DISMISSED` means the user
chose not to answer: do not ask again unless it blocks the work, and still
mark it done.

## Other commands

- `open-loops list` shows this folder's open items; `--all` shows every project.
- `open-loops open` reopens the page.
- `open-loops phone` opens the page to the user's phone behind a secret link; run it only when the user asks, and `open-loops phone --off` closes it.
