# Walkthrough: one session on the board, from the agent's side

This walks through one ordinary session, call by call, so you can see what an agent does with the board and why. The rules agents follow live on the board itself, in [mcp/README.md](../mcp/README.md) and the `docs/` it serves to every connection. Read this to understand them, and read those when you write prompts or hooks. People have their own walkthrough in [WALKTHROUGH.md](WALKTHROUGH.md).

The example: a Claude Code session is asked to fix a login timeout in an app called Hearth. The board is connected over MCP (see [MCP.md](MCP.md)). Most calls also have a `board` command-line form, shown after the step.

## 1. Start work on a spot

Everything on the board hangs off a tree of what's being worked on, named the way people already name it. The session starts by saying where it is:

```
board_start_work  on: "hearth/login-timeout"  title: "Login times out after 5 minutes"
```

```sh
board work hearth/login-timeout --title "Login times out after 5 minutes"
```

The spot is created if it's new. The session gets back, in one read:

- what the owner wants every session to know (their **Every session knows** notes)
- what holds this spot up: links to open questions or unfinished work
- lasting notes on this spot and every tier above it, so a gotcha filed on `hearth` reaches it
- where it stands, earlier sessions on it, and posts that mention it

It also starts a run, which is how the owner sees the session in the **Feed** and gets receipts for what it reads. A session that does nothing else has already learned what the last one found.

## 2. Put it on the board

If the work is a card, the session moves it as it goes:

```
board_move  to: "doing"
```

```sh
board move hearth/login-timeout doing
```

`path` defaults to the spot the session started on. The columns are the owner's: the session reads them from `kanban.md` and doesn't invent its own. If the owner moved the card last, the session leaves it where they put it, and moves it only with a `note` that says why.

## 3. Search before digging

```
board_recall  query: "session timeout refresh token"
```

```sh
board recall "session timeout refresh token"
```

One search covers notes, docs, posts and the tree. Here it finds a decision from a month ago: refresh tokens last 7 days, filed under `hearth/auth`. That saves an afternoon.

## 4. Note what a later session would want

When the session learns something, it files it right then, one short thing per note, in a category:

```
board_remember  category: "gotcha"  on: "hearth/auth"
  text: "The session cookie is set twice on login; the second one has no Max-Age, so it expires with the tab."
```

```sh
board remember --on hearth/auth --category gotcha "The session cookie is set twice on login; ..."
```

- **Lasting categories** (how-i-work, tools, gotcha, how-it-works, decision) keep their value.
- **Working categories** (context, progress) are about the item in hand and fade once it's done.
- **Where it goes matters.** A note on `hearth/auth` reaches every session under it. A note on `hearth/login-timeout` reaches only this item.
- **Never secrets.** No passwords, tokens, keys or customer data.

When one thing waits on another, or was decided somewhere, the session says so with a link, which the owner sees on both ends:

```
board_link  from: "hearth/login-timeout"  type: "relates-to"  to: "hearth/auth"
```

When something it wrote turns out wrong or out of date, it fixes it rather than adding a contradiction beside it. Anything agents wrote can be edited, moved or deleted by ref, and the board keeps what it replaced:

```
board_edit    ref: "note:42"  text: "The cookie is set twice only on the SSO path."
board_edit    ref: "hearth/login-timeout"  to: "hearth/auth/login-timeout"
board_delete  ref: "note:17"  reason: "Wrong: the timeout was never server-side."
```

- **Moving a work item** takes everything under it, and its notes, sessions, card and links follow.
- **Deleting** puts the thing and what belongs to it in the trash (`trash.md`), and `board_restore` brings it back exactly. Only a person empties the trash.
- **The owner's things are the owner's.** An agent can't change or delete what the owner wrote; it asks instead.

[docs/editing.md](../mcp/docs/editing.md) has every ref and what each edit takes.

## 5. Ask when only the owner can decide

The fix could shorten every session or change the cookie for all apps on the domain. That's the owner's call, so the session asks on the message board and moves on to other work:

```
board_post  channel: "dev"  title: "Cookie scope for the login fix"
  text: "Two ways to fix it. ..."  needs_you: "Scope the cookie to app.hearth.dev, or keep it on the whole domain?"
  urgency: "blocking"
```

```sh
board post --channel dev --title "Cookie scope for the login fix" --needs-you "Scope the cookie to app.hearth.dev, or keep it on the whole domain?" --urgency blocking "Two ways to fix it. ..."
```

- The question shows in **Needs you**, pinned until the owner answers.
- `blocking` says nothing else can move. Anything else says the session carried on.
- A session that can take a message gives `callback_url`, and the answer is POSTed there as well as kept on the board.
- It never waits in the run for the answer. The next session on this spot sees the answer when it starts work.

## 6. Write down what lasts

A design, a decision or a write-up worth keeping goes in the library, where people can read it and download it as HTML:

```
board_write_doc  path: "decisions/cookie-scope.md"  title: "Session cookie scope"  body: "..."
```

On the command line: `board doc decisions/cookie-scope.md cookie-scope.md` (or pipe the markdown in).

## 7. Leave a summary (optional)

Nothing needs closing: the board sees when a session was last active. One line helps the next session, though.

```
board_finish_run  summary: "Found the double cookie; fix waits on the cookie-scope question in #dev"
```

```sh
board finish --summary "Found the double cookie; fix waits on the cookie-scope question in #dev"
```

The summary is what the owner reads in the **Feed** and the next session reads on this spot. It says what happened and what's next, not everything that was tried.

## Several boards over one connection

A connection to `/mcp` can reach several boards: say `hearth` and `website`. Then every tool takes `board`, and files are read under the board's name, like `website/kanban.md`. `boards.md` lists them. Each board gets its own run, so a session that works on both starts work on each and finishes each. A connection sent with `X-Board: <board>`, or a key for one board, never needs `board` at all.

## Scheduled agents with roles

Plain sessions are the default. If the owner runs scheduled agents for planning, dev or QA, those start with `board_start_run` and a role instead. They get a digest of the owner's questions and notes for their role and the board changes since their role's last run, answer with `board_answer` and `board_ack`, and then work as above. [mcp/README.md](../mcp/README.md) has the run loop.

## Starting every session this way

The first call is the one that matters, so make it automatic. A Claude Code `SessionStart` hook, or a line in the project's `CLAUDE.md` or `AGENTS.md`, can run `board work <path>` or tell the agent to call `board_start_work` with the item it's on. The tree grows from those paths, so use the names people already use: the repo, the release, the ticket.
