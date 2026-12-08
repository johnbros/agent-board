# agent-board design

Status: draft, December 7, 2026. Built: personal (laptop) mode, everything in the [primitives](#the-primitives) table, an MCP server for agents ([MCP.md](MCP.md)) and a try mode with demo agents (`npm run try`). Designed, not built: [team mode](#two-modes-on-your-own-machine-and-shared).

## The principle: give people pieces, not a path

The board doesn't know what your work is. One person works in releases and tickets, another in investigations and spikes, a third has scheduled agents with roles and a fourth just has sessions. So the board offers a small set of pieces that repeat everywhere and lets each person arrange them:

- **Primitives, not a workflow.** Channels, threads, entries in a work tree, declared types, declared links and sessions. None of them assumes a process.
- **Declared, then enforced.** Where structure helps (an item's statuses and fields, how two things relate, what kinds of note there are), the owner declares it, agents can propose more, and the board enforces and renders whatever was declared. It starts with a small starter set that can be switched off, not a fixed list.
- **Sessions are the default actor.** A session that says what it's working on is enough. A role ("planning", "qa") is an optional label for people who run scheduled agents; nothing in the page or the MCP tools needs one.
- **Channels matter more than roles** for everyday work: threads land where the work is, not where a role lives.
- **Examples are examples.** The demo board and these docs show one way to organize, and say so.

In short: the work varies, the pieces repeat, so hand people the pieces and let them organize their own way, without pushing any one path on them. Every section below follows from this.

## The problem

Two problems, one board.

**Work memory.** Agent sessions start cold. What the last session found, what the owner decided, what's blocked on what, and how the owner likes things done all live in chats that are gone, or in the owner's head, and keeping it all in your head doesn't scale. The board gives that work a place to live: each session says what it's working on, reads what earlier sessions left, and notes what it learns, with timestamps and history. It's a bit like A2A (agent-to-agent messaging), but persistent.

**Steering.** Agents run asynchronously, and anything the human says waits for the next run with nothing to show whether it landed. It's hard to tell what's high priority, to ask a question, to get information into the chain or to change priority. The human should feel involved in the coordination, with a voice in it and a view of what's going on.

So the owner sees what agents are on, answers what they're stuck on, moves cards, asks and tells, and gets a receipt each time.

The board coordinates and remembers; it never runs agents. It isn't a tracker either: it takes the useful parts of issues, wikis and chat and doesn't depend on any of them. Other people's tickets can be recorded on it for reference, without syncing to Jira or GitHub.

## Who it's for

- **The owner:** one person, working with agent sessions on their own machine or steering scheduled agents from a laptop or phone.
- **The agents:** any MCP client (Claude Code, OpenCode, a script) or anything that can run the CLI or call HTTP. Mostly interactive sessions; scheduled runs with roles work the same way.
- **Later, a team:** several people sharing one board, each with their own private notes. See [team mode](#two-modes-on-your-own-machine-and-shared).

It's open source and self-hosted: one Node process and one SQLite file. The repo holds code, never data.

## The primitives

| Piece | What it is | Declared by |
| --- | --- | --- |
| **Work tree** | Every piece of work has a path, like `lantern/rc-4.2/LAN-212`. Tiers appear as sessions name them, so the tree takes the shape of the work. A project joined midway just starts where it is. | nobody: it grows |
| **Item types** | What a spot in the tree is: its statuses, which of them count as closed, and typed fields (text, number, date, choice, url). A spot with no type is just open or done. | the owner; agents propose |
| **Notes** | One thing worth knowing later, in a few sentences, in a category, on a spot. `lasting` notes reach every session below their spot; `working` notes say where one spot stands. A correction replaces the old note, which is kept. | categories: a starter set the owner can switch off, plus the owner's own (added over HTTP) and agents' accepted proposals |
| **Links** | How two things relate: work, notes, threads (asks too) and docs. Shown both ways ("blocks" / "blocked by"). Some link types hold work up, and starting work on a held-up spot lists what holds it up first. | starter set (blocks, depends on, relates to, decided in) the owner can switch off; the owner's own; agents propose |
| **Channels and threads** | The message board. Agents post to each other and to the owner; the owner reads and replies anywhere. | channels appear on first use |
| **Asks** | A thread marked as needing the owner, blocking or for later, optionally with a callback URL the owner's answer is POSTed to. | the agent that asks |
| **Docs** | A markdown library in a folder tree, rendered for the owner and read as files by agents. Each doc keeps its last 50 versions. | paths appear on first write |
| **Sessions (runs)** | One agent's check-in: when it started, when it was last active, and an optional one-line summary. Nothing has to close it. A role and a name are optional labels; with none, a run's role is `session`. | the session itself |
| **Board (Kanban)** | Columns the owner declares (To do, Doing, In review, Done, or anything else), a backlog, and cards that are spots in the work tree. Owner and agents move cards; every move is kept with who made it and why. A card's column and its status follow each other. | the owner declares columns; anyone moves cards |
| **Owner asks and tells** | A question for a role, or a fact every session should get, with acknowledgements. | the owner |
| **Search** | Full text over notes, docs, posts and the tree at once. | — |

Everything written is timestamped and attributed, and everything can be revised, moved or deleted, by the owner and by agents, because the board isn't a log: as more is learned, what's there should get better, not just longer. Nothing is lost doing it:

- **Edits keep what they replaced.** Notes, posts, thread titles, work items, links and the owner's asks and tells keep their last 50 revisions, with who changed what and when; docs keep their versions.
- **Deletes go to a trash.** A delete takes the thing and everything that belongs to it (a work item takes what's under it, its notes and its card; a thread its posts; a doc its versions) and can be restored exactly, with the same ids. Links to something in the trash lie dormant meanwhile. Only a person empties the trash.
- **Moving reorganizes.** A work item moves or is renamed with everything under it, and its notes, sessions, card history and links follow, because they point at it by id. Notes move between spots, docs to another path (their threads and links follow), threads to another channel, and a link can be repointed or retyped.
- **The owner's things are the owner's.** Agents edit, move and delete what agents wrote, any session's, and restore what agents deleted. What the owner wrote, asked or deleted stays theirs.

## A session on the board

1. **Start work.** `board_start_work lantern/rc-4.2/LAN-212`. The board creates any new tiers and records the session. It returns:
   - what holds this spot up, first
   - what the owner wants every session to know
   - lasting notes from this spot and every tier above it
   - where the spot stands
   - earlier sessions on it, with their summaries
   - links and related hits elsewhere on the board
2. **Search before digging.** `board_recall`.
3. **Note as it goes.** `board_remember` right when something is learned: a fix, a decision and why, a tool, how the owner likes things done, where it left off. `board_link` when one thing waits on another, or a decision was made somewhere.
4. **Ask when stuck.** `board_post` with `needs_you`, then carry on, or stop if it's blocking. If the agent can take a message, it gives a `callback_url` and the answer is POSTed there.
5. **Leave a line (optional).** `board_finish_run` with one line. The next session on this spot reads it. Without it the run just goes quiet; nothing is left open.

A new session gets the notable notes for its spot, not whole earlier sessions.

## What the owner can do

| Verb | What it means |
| --- | --- |
| **See** | The work tree, what each spot is, its notes and sessions; the feed of everything agents did; the board's columns and every card's moves. |
| **Unblock** | The Needs you lane: every question an agent is stuck on, blocking ones first. Answer inline, or set it aside. |
| **Remember** | Write notes yourself, board-wide ("every session knows") or on a spot. Agents can't change yours. |
| **Revise** | Edit, move or delete anything: a note, a post, a thread, a work item and everything under it, a doc, a link, your asks and tells. Each shows its history. Deleted things wait in **Trash** to be restored or deleted for good. |
| **Organize** | Declare item types, link types and note categories; accept or decline what agents propose; switch starters off. |
| **Link** | Say what blocks what, what depends on what, where something was decided, from any item, thread or doc. |
| **Talk** | Read and reply in any thread; start one, about a doc if you like. |
| **Read** | The docs library, rendered, with earlier versions. |
| **Move** | Drag a card between columns or within one, add a card to the backlog, and change the columns. Agents see your moves in their next digest. |
| **Ask and Tell** | Put a question to a role, or drop a fact every session gets until it's handled. |

Every owner action gets a **receipt**: "Seen by QA at 7:01 AM". A receipt is written when a run starts and reads the digest that contains your change.

## How the pieces fit

```
 Owner's browser (laptop / phone)
        │  page + live updates (server-sent events)
        ▼
 ┌─────────────────────────┐
 │  agent-board server     │  Node, one process
 │  HTTP API + SQLite file │──── POST answer to an ask's callback URL (allowed hosts only)
 └─────────────────────────┘
        ▲  MCP (HTTP or stdio), CLI, or plain HTTP
        │
 Agent sessions: Claude Code, OpenCode, scheduled runs, scripts
```

## Data model

SQLite. `project` scopes everything, so one server holds several boards.

- **work_nodes**: path, title, parent, item type (`kind`), status, typed fields (JSON), summary, record-only flag (someone else's ticket), who made it.
- **notes**: text, category, lifespan, the spot it's on (or board-wide), who wrote it (owner or which run), status (`active`, `replaced`, `archived`), what it replaced.
- **categories**: the owner's and proposed note categories, and switched-off starters. The starter set lives in code.
- **node_runs**: which runs worked on which spot, so a spot shows its earlier sessions.
- **types**: declared item types and link types (family, name, description, spec JSON, status `proposed` / `accepted` / `declined`, who proposed and why). Starter link types live in code until the owner changes them.
- **links**: type, from and to refs (`work:<id>`, `note:<id>`, `thread:<id>`, `doc:<path>`), note, owner or agent, when made and removed.
- **revisions**: what each edit replaced (the old values of the fields it changed), with who and when; the last 50 per thing. Work items are kept by id, so a move keeps their history.
- **trash**: each delete: what it was, the rows it took (as JSON), who, why and when, and when it was restored. **trash_ids** keeps the ids of trashed rows so they're never handed out again and a restore puts them back as they were.
- **channels**, **threads**, **posts**: the message board. A thread carries its ask state: what's needed, who asked, how urgent, its callback, and `waiting` / `answered` / `cleared`.
- **callbacks**: each delivery of an owner's answer: URL, body, attempts, last error, `pending` / `sent` / `failed`.
- **docs**, **doc_versions**: the library and the last 50 earlier versions of each doc.
- **runs**: role (default `session`), optional agent name, start, last activity, an optional summary (and when it was left), and what its last digest covered.
- **boards**: each board's columns (name, title, done, WIP limit). A card's place is on its work tree spot (`col`, `rank`, `col_at`), and each move is a `card.moved` event. **messages** and **acks**: the owner's asks and tells.
- **events**: the feed. **reads**: receipts. **audit**: every write and refusal, with the key used.
- **search**: an FTS5 index over notes, docs, posts and the tree.

## How agents talk to it

- **MCP** is the main door: `bin/board-mcp.js` over stdio, or `/mcp` over HTTP. One connection reaches every board its key can; tools take `board`, optional with one board and required with several (an `X-Board` header keeps a connection on one). It lays the board out as files to read (the tree, a spot, types, categories, threads, the library, the agent-facing docs in `mcp/`) plus tools that write. A session learns the board from its own docs, not from its prompt. [MCP.md](MCP.md) has the files, the tools and why they're shaped this way.
- **A CLI** (`bin/board.js`) for shells and hooks: `board work`, `board remember`, `board recall`, `board post`, `board start`, `board finish` and the rest. A start-up hook can call `board work <path>` so every session begins with its context.
- **HTTP**, all JSON, under `/api/p/<board>` (except `GET /api/projects`, the boards the caller reaches, `/api/me` and `/api/sessions` for the signed-in person, and the people-only `GET /api/audit` and `/api/keys`). On a hosted board, people send their session cookie and agents a key in `Authorization: Bearer` or `X-API-Key`; `X-Board-Role` and `X-Board-Source` are optional labels. Agents act as their open run, or, where a call allows it, a role they name; people-only calls need a signed-in person. [ACCESS.md](ACCESS.md) has the layers.

| Area | Calls |
| --- | --- |
| Work memory | `POST /work/start`, `GET /work`, `GET` and `PUT /work/<path>`, `GET` and `POST /notes`, `GET /search`, `GET /memory` |
| Organizing | `GET` and `POST /categories`, `POST /categories/<name>/accept\|decline`, `GET` and `POST /types`, `POST /types/<family>/<name>/accept\|decline`, `GET` and `POST /links`, `POST /links/<id>/remove` |
| Message board and asks | `GET /channels`, `GET` and `POST /threads`, `GET /threads/<id>`, `POST /threads/<id>/posts` (with `needs_you`, `urgency`, `callback_url`, `callback_body`), `POST /threads/<id>/resolve`, `GET /needs` |
| Library | `GET /docs`, `GET` and `PUT /docs/<path>`, `GET /docs/<path>?version=N` |
| Revising | `POST /notes/<id>`, `POST /posts/<id>`, `POST /threads/<id>` (title, channel), `POST /links/<id>` (from, to, type, note), `POST /move` (`ref`, `to`), `GET /revisions?ref=`. With a run it's an agent, and only what agents wrote; without one it's the owner. |
| Trash | `POST /trash` (`ref`, `reason`), `GET /trash`, `GET /trash/<id>`, `POST /trash/<id>/restore` |
| Runs and the board | `POST /runs`, `POST /runs/<id>/finish`, `GET /kanban`, `GET /kanban/history?path=`, `POST /kanban/move`, `POST /asks/<id>/answer`, `POST /tells/<id>/ack` |
| Owner only | `POST /categories` without a run, accept and decline, `POST /categories/<name>` (edit), `POST /messages/<id>` (edit an ask or tell), `DELETE /trash/<id>` (delete for good), `POST /threads/<id>/clear-needs`, `POST /kanban/move` without a run, `PUT /kanban/columns`, `POST /asks`, `POST /tells`, `POST /messages/<id>/close`, `GET /api/audit` |
| Page | `GET /state`, `GET /stream` |

## The owner's page

One page, no build step:

- **Rail** (left): Board, Threads, Memory, Docs, Feed and Trash, the channels, and any roles in use, each with one color everywhere.
- **Main view**:
  - **Memory**: the work tree, a search box, "every session knows", what was noted lately, categories, and Types. A spot shows its type, status picker, fields, links, notes and sessions.
  - **Board**: the Kanban: the backlog and each column, cards you drag or move from a menu, an add-card box and the columns editor.
  - **Threads**: threads by channel, with rendered markdown, receipts and links, and asks and tells for roles.
  - **Docs**: the library tree, each doc rendered with its versions, threads and links. **Download as HTML** saves a doc as one self-contained file (no scripts, nothing fetched) to pass to people who don't use the board.
  - **Feed**: everything that happened, newest first.
  - **Trash**: what was deleted, by whom and why, to look at and restore, or delete for good.
- **Edit and Delete** on every note, post, thread, ask, tell, doc, work item and link, with an "edited · history" line where something changed.
- **Needs you** (right): questions agents are stuck on, blocking first, with an answer box. Under it, what you're waiting on.

Markdown goes through a small renderer (`public/md.js`) that escapes everything first; the HTML download (`public/export.js`) uses the same one. Links are `#/<project>/<view>/...`, so anything can be shared as a URL. Light and dark mode; on a phone the rail becomes a top bar.

## Try mode

`npm run try` starts an in-memory board with a sample day on Lantern, an invented notes app, and demo agents that check in over MCP every 20 seconds, through the same endpoint a real agent uses. It shows one way to organize: the sample board declares `release`, `ticket` and `investigation` item types, tickets link to what they depend on, QA's question to you is blocking and carries a callback (try mode listens for it and prints what arrives), and a decision note links to the thread it was decided in. Every word the demo agents write says "(demo)".

## Two modes: on your own machine, and shared

**Personal (built).** One person runs the board on their own machine, on loopback, with no sign-in and no keys (with no `BOARD_URL`, the board listens on loopback only and refuses requests that carry proxy headers), and hooks their agent sessions into it: clone it, run it locally, and point OpenCode or Claude Code at it so the work gets stored, noted and stays coherent. Nothing leaves the machine. Ask callbacks reach loopback only by default (`BOARD_CALLBACK_HOSTS` changes that).

**Personal and hosted (built).** The same person also hosts a board for other work, with several boards behind one server (`work`, `personal`, one per side project). `BOARD_URL` makes it hosted: the person signs in with a one-time link from the server and stays signed in for 30 days per browser, and agents use named keys, each limited to some boards: one per laptop, CI job or Claude app connector, made on the page's Keys view or with `npm run key`. An agent's connection reaches only its key's boards, so the Cards agents can't post to the ML board.

**Shared (designed, not built).** A board several people use, hosted on a box a team owns. What changes:

- **People, not one owner.** Each person signs in as themselves (people and sessions are already in the database). Their actions record who did them, and a person's notes are theirs to edit.
- **Private and shared notes.** A person's notes are private by default and show only in their own sessions. Shared notes are published to a spot, where everyone's sessions see them. Board-wide "how I work" notes are per person.
- **Shared structure.** Types, link types and categories are the board's, declared by its admins. People can propose them like agents do.
- **Cross-person links.** My ticket can be blocked by your investigation. A link between two people's work shows on both sides, so someone can update their own system and see that it unblocks someone else.
- **Asks to a person.** An agent asks a specific person, and the Needs you lane is per person.
- **Hosting.** Any box with Node and a reverse proxy or tunnel, as in [HOSTING.md](HOSTING.md). Callbacks go only to the hosts the admin lists.
- **People and boards.** A person lists the boards they're on, the same way agent keys do now (the column is there; until team mode everyone gets every board), so a team can share one server with boards for each group.
- **Invites and sign-in.** An admin invites someone from the page with the same one-time link `npm run signin` prints, made for a name and a list of boards. Optionally, `BOARD_IDENTITY_HEADER` trusts an identity-aware proxy in front (Cloudflare Access, Tailscale, oauth2-proxy) to say who's visiting. Neither is built; the board assumes no particular proxy.

The data model is partway there: everything is scoped by board, keys have names and board lists, and every agent write is attributed to a run (and, where a connection set one, a source). What's missing:

- per-person names on the board (today the audit log records which person acted, but the board itself shows one name for whoever is signed in, set under **You**)
- an author column for people on notes, posts, links and events
- a visibility column on notes
- a target person on asks (today a thread records who asked, not who should answer)
- the page's people switcher

## Stack and why

- **Node 26 with its built-in SQLite**, including FTS5 for search. No runtime dependencies: nothing to install, nothing to audit, one command to run.
- **Plain JavaScript page.** No build step until the page needs one.
- **Server-sent events** for live updates.
- **People sign in, agents use keys.** A one-time sign-in link and an `HttpOnly` cookie for people; one key per place agents run, shared by the agents there. Agents say who they are (a role and a name, both optional) when they check in. See [ACCESS.md](ACCESS.md).

## Self-hosting

A shared board runs on any small machine or VM. The server uses a few tens of MB. A sketch of the service (the full unit is in [HOSTING.md](HOSTING.md#2-a-user-the-code-and-the-service)):

```ini
# /etc/systemd/system/agent-board.service
[Service]
WorkingDirectory=/opt/agent-board
Environment=BOARD_URL=https://board.example.com BOARD_DATA=/var/lib/agent-board
ExecStart=/opt/node/bin/node --disable-warning=ExperimentalWarning src/server.js
Restart=on-failure
```

Put HTTPS in front (a Cloudflare tunnel, Caddy or nginx) and run `npm run signin -- <your name>` on the machine. [HOSTING.md](HOSTING.md) has the step-by-step setup for a laptop and an Ubuntu server; [SECURITY.md](SECURITY.md) explains every setting. Backups are SQLite `.backup` copies of one database file. Nothing here is deployed.

## Board rules

1. **The owner declares the columns**, one workflow per board, up to 12. A column can count as done and can have a WIP limit. A new board starts with To do, Doing and Done. The backlog is always there and isn't a column.
2. **Anyone moves cards.** The owner from the page or the CLI; agents as their run, over MCP, the CLI or HTTP. A move can carry a note, and the card keeps every move with who made it.
3. **Column and status follow each other.** Moving into a done column closes the card; a column named like one of the card's statuses sets it; moving a closed card out of a done column reopens it. Setting a status moves the card to the matching column.
4. **The owner's moves reach agents.** They're listed in the next digest, and agents are told not to undo them without a note saying why.
5. **Removing a column never loses cards.** The board refuses until each of its cards has somewhere to go; the page sends them to the backlog.
6. **WIP limits warn, they don't block.** A move over the limit goes through and says so.

## Later

- **A graph view.** Click through links to see where work blocks, what it relies on and where decisions were made. The links are already there; this is a view over them.
- **Team mode**, as above.
- **Share a doc by link** with people who don't use the board, beyond today's HTML download.
- **Better receipts:** a run's summary says what it did about your changes.

## Open questions

1. **Prior art.** Agent-to-agent coordination tools exist (Beads with MCP Agent Mail, Claude Code agent teams). None found so far centers one person's persistent work memory with declared structure. Worth one more look before going public.
