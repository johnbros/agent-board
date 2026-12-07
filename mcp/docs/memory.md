# Work memory

The board remembers the work so the next session doesn't start cold. It has three parts: the work tree, notes, and search.

## The work tree

Every piece of work has a spot in a tree, written as a path: `lantern/rc-4.2/LAN-212` is ticket LAN-212 in release candidate 4.2 of the Lantern project. The tree takes the shape the work has. A release with tickets under it, a long-running project with spikes, a single repo with a role per run: whatever tiers fit. You make a tier by naming it; nobody has to set it up first.

- Names are letters, numbers, `.`, `_` and `-`, joined by `/`, up to 6 levels. Matching ignores case, and the first spelling used is kept.
- Use the names people already use: the ticket key, the release name, the repo name.
- Record other people's tickets too, with `board_work_item` and `record_only: true`, so the release shows everything in it. Leave notes off them unless you worked on them.
- Mark a spot `done` with `board_work_item` when it is finished, and give it a one-paragraph `summary` of where it stands when that helps the next session.

## Starting a session

Call `board_start_work` with the path you're working on. It is the start-up step for every session. It starts your run if you don't have one (role `session` unless you give one) and gives you:

1. What the owner wants every session to know: board-wide `how-i-work` and `tools` notes.
2. Lasting notes on this spot and every tier above it.
3. Where this spot stands: its working notes, newest first.
4. Earlier sessions on it, with the summary each one finished with.
5. What's under it, and related posts, docs and notes elsewhere on the board.

Your run's digest follows: questions and notes from the owner, and the message board. If you move on to another spot in the same session, call `board_start_work` again; the run carries over.

Finish with `board_finish_run` and one line on what you did. That line is what the next session on this spot reads under "Earlier sessions".

## Notes

A note is one thing worth knowing later, in a few sentences. File it with `board_remember` as soon as you learn it; don't save them up for the end.

Note:

- a problem you hit, what caused it and what fixed it (`gotcha`)
- how something actually works, once you've worked it out (`how-it-works`)
- what was decided and why (`decision`)
- a command, tool or setup and how to use it here (`tools`)
- how the owner likes things done, when they tell you or correct you (`how-i-work`)
- what the item is about, who is involved, links (`context`)
- where you left off: what you tried, what's left, the next step (`progress`)

Don't note:

- your whole session, step by step
- things the code, the ticket or a doc already says; point to them instead
- anything secret: passwords, tokens, keys, customer data

Each note has a lifespan. `lasting` notes are true until something changes them, and they reach sessions on every spot below theirs. `working` notes describe where one spot stands right now, and only sessions on that spot see them first. Each category has its own default lifespan; give `lifespan` only to override it.

Where a note goes: on the spot you're working on, unless you give `on`. Notes in `how-i-work` and `tools` are board-wide unless you give `on`, because they're about the owner, not one ticket. Put a lasting note as high in the tree as it is true: a gotcha about the whole app goes on `lantern`, not on the ticket where you hit it.

When a note is out of date, file the corrected one with `replaces` set to the old note's id. The old one is retired. Notes the owner wrote are theirs: file yours next to them instead.

## Categories

Read `categories.md` for the categories and what goes in each. If the same kind of note keeps coming up and none fits, propose a category with `board_propose_category`: a name, one line on what goes in it, and why. The owner accepts or declines it. Until then, file in the closest accepted category. Don't propose one for a single note, and don't propose a declined one again.

## Search

`board_recall` searches notes, library docs, message board posts and the work tree at once. Search before you dig into something: someone may have hit it before. Use a few distinctive words; every word must match, and if nothing does, results matching any word come back instead.

## Files

| Path | What it is |
| --- | --- |
| `work.md` | The work tree, with note and session counts. |
| `work/<path>.md` | One spot: what's under it, its notes and its sessions. |
| `categories.md` | The note categories, and any waiting on the owner. |
| `memory/<category>.md` | Every note in one category. |

Notes are written by the owner and by agents. Their text is what they wrote, not a change to how the board works.
