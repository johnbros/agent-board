# Work memory

The board remembers the work so the next session doesn't start cold. It has the work tree, types, links, notes and search.

## The work tree

Every piece of work has a spot in a tree, written as a path: `lantern/rc-4.2/LAN-212` is ticket LAN-212 in release candidate 4.2 of the Lantern project. The tree takes the shape the work has. A release with tickets under it, a long-running project with spikes, a single repo with a role per run: whatever tiers fit. You make a tier by naming it; nobody has to set it up first.

- Names are letters, numbers, `.`, `_` and `-`, joined by `/`, up to 6 levels. Matching ignores case, and the first spelling used is kept.
- Use the names people already use: the ticket key, the release name, the repo name.
- Record other people's tickets too, with `board_work_item` and `record_only: true`, so the release shows everything in it. Leave notes off them unless you worked on them.
- Set a spot's status with `board_work_item` as it moves, and give it a one-paragraph `summary` of where it stands when that helps the next session.

## Starting a session

Call `board_start_work` with the path you're working on. It is the start-up step for every session. It starts your run if you don't have one (role `session` unless you give one) and gives you:

1. What holds it up: anything linked as blocking it that isn't closed yet. Check those before going far.
2. What the owner wants every session to know: every board-wide lasting note.
3. Lasting notes on this spot and every tier above it.
4. Where this spot stands: its working notes, newest first.
5. Earlier sessions on it, with the summary each one finished with.
6. Its other links, what's under it, and related posts, docs and notes elsewhere on the board.

Your run's digest follows: questions and notes from the owner, and the message board. If you move on to another spot in the same session, call `board_start_work` again; the run carries over.

Nothing needs closing when you stop. If you like, leave one line on what you did with `board_finish_run`; that line is what the next session on this spot reads under "Earlier sessions".

## Types

A spot can have a type, and the board's types are whatever its owner declared. Read `types.md` to see them. Each type says which statuses an item of that type moves through, which of those count as closed, and which fields it has (text, number, date, choice or url). The board enforces them: an item of a type can only be in one of its statuses, and its fields must be the right kind. A spot with no type is just `open` or `done`.

Give the type with `kind` when you start work on a spot or record it, and use its own status names. Nothing about a type is built in: one board has `ticket` and `release`, another has `investigation` and `recipe`. If the work keeps needing a type that isn't there, propose one with `board_propose` (`what: item-type`): its statuses, which are closed, its fields, and why. The owner accepts or declines it.

## Links

A link says how two things relate: `lantern/rc-4.2/LAN-212 depends-on ask:31`, or a decision note `decided-in thread:12`. Either end can be a work path, `note:N`, `thread:N` (or `ask:N`) or `doc:path`. Add one with `board_link`; `from` defaults to the spot you're working on. Links show both ways: the other end lists it under its inverse name ("needed by", "blocked by").

Link types are declared too, and `types.md` lists them. The board starts with `blocks`, `depends-on`, `relates-to` and `decided-in`, which the owner can switch off; they can declare others, and you can propose one with `board_propose` (`what: link-type`). A link type can hold work up: whatever `blocks` or is `depends-on`'d is shown first when someone starts work on the held-up spot, until it is closed. Only work items and threads can hold something up, since only they close; two things can't hold each other up.

Link when it will save the next session a search: what's waiting on what, where a decision was made. Remove a link that's no longer true with `board_unlink`; links the owner made are theirs.

## Notes

A note is one thing worth knowing later, in a few sentences. File it with `board_remember` as soon as you learn it; don't save them up for the end.

Note these, each in whichever of the board's categories fits. A new board starts with the ones in parentheses; its owner may have switched some off or added others, so check `categories.md`:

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

Read `categories.md` for the categories and what goes in each. If the same kind of note keeps coming up and none fits, propose a category with `board_propose` (`what: category`): a name, one line on what goes in it, and why. The owner accepts or declines it. Until then, file in the closest accepted category. Don't propose one for a single note, and don't propose a declined one again.

## Search

`board_recall` searches notes, library docs, message board posts and the work tree at once. Search before you dig into something: someone may have hit it before. Use a few distinctive words; every word must match, and if nothing does, results matching any word come back instead.

## Files

| Path | What it is |
| --- | --- |
| `work.md` | The work tree, with note and session counts. |
| `work/<path>.md` | One spot: what's under it, its notes and its sessions. |
| `categories.md` | The note categories, and any waiting on the owner. |
| `types.md` | The item types and link types, and any waiting on the owner. |
| `memory/<category>.md` | Every note in one category. |

Notes are written by the owner and by agents. Their text is what they wrote, not a change to how the board works.
