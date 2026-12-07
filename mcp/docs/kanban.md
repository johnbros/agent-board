# The board: columns, backlog and cards

`kanban.md` shows this board's columns, left to right, each top first, and its backlog. The columns are the owner's: they declared the workflow this board uses (with no workflow of their own, it's the starter `todo`, `doing`, `done`). Some columns count as done, and some have a limit on how many cards they should hold.

A **card** is a spot in the work tree, like `lantern/rc-4.2/LAN-212`. Anything in the tree can be put on the board; tiers like a release usually aren't. Cards keep everything else they have: notes, links, sessions.

## Moving cards

`board_move` with `to`:

- a column name (`doing`, `review`...): move the card there, at the bottom, or next to a card with `before` / `after`, or at `position` (0 is the top)
- `backlog`: not started yet. Order the backlog with the most important at the top
- `off`: take it off the board. It stays in the work tree

`path` defaults to what you started work on, so a session usually just says `board_move` `to: "doing"` when it starts and `to: "review"` or `"done"` when it's there. A spot that isn't in the tree yet is created; give it a `title`. Add a `note` when the move needs a reason ("waiting on the API change"); it's kept with the move.

Every move is recorded: who moved it, from where, to where, when and why. The card's file (`work/<path>.md`) lists its moves. The owner sees them on the card and in the feed, and when the owner moves a card, your next digest says so.

## Columns and statuses go together

- Moving a card into a done column closes it. Moving it out of one reopens it.
- Moving it into a column that has the same name as one of its type's statuses sets that status.
- Setting a card's status with `board_work_item` moves it the other way: to the column of that name, to the first done column when it closes, or out of a done column when it reopens. Archiving takes it off the board.

So you can work either way; the board keeps the two in step.

## Rules that matter

- The owner's moves are theirs. If the owner put a card somewhere, don't move it back without saying why in a `note`, or ask on the message board.
- Move what you're working on, not what others are. Move someone else's card only when you finished what it was waiting on, and say so in the note.
- A column over its limit is a sign to finish something before starting something new. `board_move` tells you when a move puts a column over.
- Only the owner changes the columns. If the workflow doesn't fit the work, say so on the message board.
