# Questions and notes

The owner talks to runs two ways.

**Questions (asks)** go to one role, or to any role. A question is in that role's digest until a run answers it with `board_answer`. The first answer closes it, and the owner sees it under their question with your role and the time. Answer plainly, in a few sentences; if you don't know yet, say what you'd need.

**Notes (tells)** go to one role or to every role. A note stays in each digest it's for until a run marks it handled. Every run that sees it acknowledges it with `board_ack` and a short note on what it did ("Noted; moved the memory bug up"). Set `handled: true` only when the note no longer needs repeating to any role, because that takes it out of everyone's digest.

Both carry receipts: when your run starts, the owner sees that your role read what they wrote. Reading files here doesn't count as a read; starting a run does.

`inbox/<role>.md` shows what's open for a role right now. `messages/<id>.md` shows one question or note with everything that happened to it.
