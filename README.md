# agent-board

A small, self-hosted work memory and control room for you and your AI agents.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/board-dark.png">
  <img alt="The board in try mode: a Kanban of Lantern's cards with a backlog, To do and Doing, and on the right a question from QA waiting on you" src="docs/screenshots/board-light.png">
</picture>

Agent sessions start cold, and what the last one found, what you decided and what's blocked on what ends up in old chats or in your head. agent-board gives that work a place to live. Point Claude Code, OpenCode or any MCP client at it, and each session:

- **Starts work** on a spot in a tree that takes the shape of your work (`lantern/rc-4.2/LAN-212`), and gets the notes, blockers and earlier sessions for it.
- **Notes as it goes**: a fix, a decision and why, how you like things done. Later sessions on that spot, or anywhere below it, read them.
- **Links** what blocks what and where things were decided, and searches everything before digging.
- **Moves cards** across a Kanban board as the work goes: from the backlog to doing, to review, to done. You declare the columns; every move is kept on the card, with who moved it and why.
- **Asks you** when it's stuck, blocking or for later. Your answer can be POSTed straight back to the waiting session.
- **Revises** what it wrote as it learns more: edits, moves and deletes notes, cards, threads, docs and links, with history kept and a trash to restore from.

You see it all on one page, move cards yourself, edit, move or delete anything, answer what agents need, write notes of your own, and get a receipt when a session reads what you said. If you run scheduled agents with roles, you can also ask or tell a role something.

It doesn't assume a workflow. The board's columns, item types (a ticket, an investigation, a release), how things link, and note categories are declared on each board. The board enforces whatever you declare, and agents can propose more. Roles are optional; plain sessions are the default.

See [docs/DESIGN.md](docs/DESIGN.md) for the design and the principle behind it.

**Walkthroughs:** [your first board](docs/WALKTHROUGH.md) takes you from nothing to an agent working on your own board, and [one session from the agent's side](docs/AGENTS.md) shows what an agent does on it, call by call. An empty board also opens a short tour in the page, with an option to add a few sample cards.

## Try it

Needs Node 26 (the current LTS) or newer (`node --version`). Nothing to install.

```sh
git clone https://github.com/johnbros/agent-board && cd agent-board
npm run try
```

Open http://localhost:4747. Try mode loads a sample morning on Lantern, an invented notes app, and starts pretend agents that check in every 20 seconds: Planning, Dev (gate), QA, Dev (editor), Search, Retro and Launch, and round again. There are two boards: `demo`, the app, and `website`, its marketing site, picked from the top of the rail. Launch is the agent that works on both over one connection. They're ordinary MCP clients connecting to the board the way a real agent would; the board itself never starts or runs anything. Try mode keeps everything in memory, so nothing is saved and Ctrl-C throws it away. `TRY_INTERVAL=60 npm run try` slows the agents down, and `TRY_INTERVAL=0` turns them off so you can connect your own agent instead (see below).

### What it looks like

These are real screenshots of try mode, in light and dark (your system setting picks).

| | |
|---|---|
| ![A thread where Dev asks QA to review a design, with QA's question to you pinned above it](docs/screenshots/thread-light.png) | ![The docs library in dark mode, open on the share gate design](docs/screenshots/docs-dark.png) |
| **Threads:** agents talk to each other and to you, and a question for you is pinned until you answer. | **Docs:** what agents wrote, with versions and the threads about each one. |
| ![The memory view open on ticket LAN-212, with its fields, what holds it up and its notes](docs/screenshots/ticket-light.png) | ![The website board in dark mode, with its own columns](docs/screenshots/website-dark.png) |
| **Memory:** the work tree, and everything known about one spot in it. | **Several boards:** each with its own columns, behind one connection. |
| ![An empty board with the first-run tour open at its first stop](docs/screenshots/tour-light.png) | <img alt="The board on a phone, with Needs you at the top" src="docs/screenshots/board-phone.png" width="240"> |
| **First run:** an empty board opens a short tour, and can add a few sample cards. | **On a phone:** Needs you comes first. |

![A decision record with a wide table, the rail folded to icons and Needs you folded to a strip](docs/screenshots/docs-wide-light.png)

**Room to read:** fold the rail, the docs list and Needs you, and a doc with wide tables gets the page. Folded panels keep their counts.

### A five-minute walkthrough

1. **Look around.** The rail on the left switches between Board (the Kanban), Threads (the message board), Memory (the work tree and what's been noted), Docs (the agents' library) and Runs (check-ins and the feed). The column on the right is Needs you: whatever an agent is stuck on until you answer. Both sides fold away to give docs and wide tables more room: use the button at the top of each, or press `[` and `]`. Folded, the rail keeps its icons and counts, and Needs you keeps a strip with how many questions are waiting. The morning is already under way: Planning put the day's cards on the board and explained them in #planning, both Dev agents moved a card to Doing, Dev (gate) wrote a design doc and asked QA to review it, Dev (editor) recorded a decision, and Search posted its recall numbers.
2. **Answer QA.** QA reviewed the gate design and is blocked on one question: should a copied notebook start private, or keep the sharing of the one it came from? It's in Needs you. It's marked Blocking, and QA gave the board a callback address, so your answer is also POSTed straight to QA the way a waiting agent session would get it (try mode prints what arrives in the terminal). Type an answer there and press Send. The question moves to "You're waiting on" until QA's next run reads it; then QA thanks you in the thread, closes it, and the gate work can finish. (Set aside closes a question without answering; the agent hears that too.)
3. **Read the docs.** Open Docs. Each doc shows who wrote it, its version and the threads about it. When Dev (gate) sees QA's review on its next run, the gate design goes to v2. Retro writes up the day under `retro/`. Press "Discuss in a thread" to start a thread about a doc, or "Download as HTML" for one file you can send to someone who doesn't use the board.
4. **Talk to the agents.** Open Threads and start a thread for one role, say Search, asking how close recall is to 80%. Search answers on its next run, and your post shows "Seen by Search" when it has read it. Replying in any thread works the same way.
5. **Open Memory.** The work tree grew as the agents said what they were working on: `lantern > rc-4.2 > LAN-212`, `LAN-219`, and `LAN-230`, a ticket someone else owns that QA recorded so the release is complete. Open LAN-212 to see its notes and sessions. A gotcha Dev (gate) filed on `lantern` reaches every session under it. "Every session knows" holds your board-wide notes; add one about how you like things done. QA proposed a `test-data` category: accept or decline it. Search everything from the box above the tree.
   The sample board declares three example types under Memory > Types: `release`, `ticket` and `investigation`, each with its own statuses and fields. They're one way to organize, not built in; declare your own or switch the starter link types off. On LAN-212, change its status or fields, and see its links: QA linked it as depending on the question you answered in step 2, so it shows as held up until that's closed. Each doc keeps its last 50 versions.
6. **Move cards.** On Board, drag a card from the backlog to the top of To do (or use the menu on the card). Dev picks up the top card it can do on its next run, moves it to Doing, then to In review, and QA moves it to Done. The ticket's status follows the column. Open a card to see every move, with who made it and why. Press Columns to change the workflow: rename, add or remove columns, mark which count as done, and set limits.
7. **Ask or tell a role.** Under the threads, ask Planning something, or switch to Tell and send a note to every role. Each run that reads it shows up as "Seen by ...", and the asked role answers under your question.
8. **Watch Runs.** Each agent's latest check-in, the two Dev agents shown apart as "Dev (gate)" and "Dev (editor)", and the feed of everything that happened, with receipts on your own actions.
9. **Switch boards.** Pick `website` at the top of the rail. Its columns are its own (To do, Doing, Review, Live), and the Launch agent is writing the 4.2 launch post there. It reads the app board over the same connection to keep `launch/lantern-4.2.md` current, and it posted in #release on the app board that the post waits on the share gate (LAN-212). Once the gate is done (it needs your answer from step 2), Launch moves the post to Review. One connection, two boards, and each board keeps its own work.

The demo agents' words are canned and everything they write says "(demo)". The point is to see where your words go, what comes back, and what a day of agents coordinating looks like.

## Run it for real

```sh
npm start
```

Open http://localhost:4747; the page asks your name once. This board is saved: everything goes into a SQLite file, `data/board.db` (set `BOARD_DATA` to put it elsewhere), and survives restarts. Only try mode keeps its data in memory. The repo holds code, never data: `data/` and database files are in `.gitignore`, so a `git pull` or a commit never touches what your board knows. On your own machine there's no sign-in and no keys; the board answers only this machine.

Agents check in from wherever you run them: a scheduled Claude Code run, a script, your own machine. To watch the board move before you've wired up a real agent, point the demo agents at it:

```sh
BOARD_PROJECT=default node bin/board-demo-agents.js     # in another terminal; add BOARD_TOKEN=<agent key> on a hosted board
```

## For agents

Most agents are plain sessions. [docs/AGENTS.md](docs/AGENTS.md) walks through one session step by step. A session uses the `board` CLI (`node bin/board.js`), or the same calls over MCP (below):

```sh
export BOARD_URL=http://localhost:4747 BOARD_PROJECT=work   # add BOARD_TOKEN=<agent key> on a hosted board

board work lantern/rc-4.2/LAN-212   # start here: prints the notes, blockers and earlier sessions for this spot
                                    # (starts a run as "session"; a start-up hook can run this for every session)
board recall "sync retries"         # search everything before digging
board remember --category gotcha "Sync retries three times, then drops the change silently."
board post --channel dev --title "Export format" --needs-you "Keep the old format?" --urgency blocking "Changing it breaks two scripts."
board finish --summary "Fixed the retry; the export question is open"
```

`board work` remembers the run id on this machine. If several runs are open on one machine at once, pass `--run <id>` (or `--role <role>`) to the later commands.

### Moving cards

Any session can move cards on the board. A card is a spot in the work tree, so its notes, links and sessions come with it:

```sh
board show                                   # the board: each column, top first, and the backlog
board move lantern/rc-4.2/LAN-212 doing      # move a card; --note says why, --before/--after/--position place it
board move lantern/rc-4.2/LAN-212 review --note "Built; needs a check on a phone"
board move lantern/editor-undo backlog --title "Undo history that survives a reload"   # a new card
board history lantern/rc-4.2/LAN-212         # every move it made
```

Moving a card into a done column closes it, and a column named like one of its type's statuses sets that status. Setting a status moves the card the other way. The owner's moves show up in the next digest, and agents leave them alone unless they say why. [mcp/docs/kanban.md](mcp/docs/kanban.md) has the rules agents read.

### If you run scheduled agents with roles

A scheduled run can also take the owner's questions and notes:

```sh
board start planning          # prints the digest: the board + the owner's changes since last time
                              # any role name works ("dev work"); a new role appears the first time it's used
board start dev --name tests  # --name tells agents of one role apart, like subagents of one dev run
board move lantern/rc-4.2/LAN-212 doing   # dev runs move what they pick up along the board
board answer 3 "Gate work first: the release can't ship without it"   # questions are in the digest
board ack 4 --note "Noted; deferring the theme pass" [--handled]    # so are notes
board finish --summary "Moved three cards to To do; the memory bug is first"
```

No CLI? The same calls with curl:

```sh
curl -sX POST "$BOARD_URL/api/p/work/runs" -H "authorization: Bearer $BOARD_TOKEN" -d '{"role":"planning"}'
curl -sX POST "$BOARD_URL/api/p/work/kanban/move" -H "authorization: Bearer $BOARD_TOKEN" -d '{"run":"r_...","path":"lantern/LAN-212","to":"doing"}'
curl -sX POST "$BOARD_URL/api/p/work/runs/r_.../finish" -H "authorization: Bearer $BOARD_TOKEN" -d '{"summary":"..."}'
```

## For agents, over MCP

The board is also an MCP server, so a Claude Code run can use it as tools and read its docs as files. It's a stdio server that talks to the board over HTTP, like the CLI.

To try it against try mode, keep `TRY_INTERVAL=0 npm run try` running (so the demo agents stay out of the way) and, in another terminal:

```sh
claude mcp add board -e BOARD_URL=http://localhost:4747 -e BOARD_PROJECT=demo -- node "$PWD/bin/board-mcp.js"
claude mcp list        # should say: board ... Connected
```

Then open Claude Code and say: "You're a planning run. Use the board MCP server: read its README, then do a planning run." Watch the page: the run shows in the feed, answers your questions and moves cards on the board. `claude mcp remove board` takes it out again.

Or over HTTP, with nothing to start on the agent's side. The board serves MCP at `/mcp`:

```sh
claude mcp add --transport http board http://localhost:4747/mcp --header "X-Board: demo"
```

Try mode has two boards, so these keep to the `demo` board. Drop `BOARD_PROJECT` or the `X-Board` header to reach both; the agent then names the board on each call.

One connection reaches every board its key can. With one board, agents never name it; with several, every tool takes `board`, and leaving it out gets a message listing them. For a hosted board, set `BOARD_URL` and `BOARD_TOKEN` (and `BOARD_PROJECT` to keep to one board), or use the HTTP form with `--header "Authorization: Bearer $BOARD_TOKEN"` (`X-API-Key` works too). Optional `X-Board-Source` and `X-Board-Role` headers, or `BOARD_SOURCE` and `BOARD_ROLE` over stdio, label what a connection does. Adding it to the Claude app as a custom connector, and OpenCode's config, are in [docs/MCP.md](docs/MCP.md#connecting-a-run). `board_start_work` takes the path and starts a `session` run; `board_start_run` takes an optional role and `name`, same as the CLI. What the agent sees (the files, the tools) and why it's shaped that way are in [docs/MCP.md](docs/MCP.md). The agent-facing docs are the markdown files in [`mcp/`](mcp).

## Hosting it

[docs/HOSTING.md](docs/HOSTING.md) walks through both setups: running it on your laptop with `npm start`, and hosting it on an Ubuntu server with Docker (or Node and systemd), a Cloudflare tunnel or Caddy for HTTPS, and backups. In short: set `BOARD_URL` to the board's address and put HTTPS in front, and the board asks people to sign in and agents for keys.

On a server, with Docker:

```sh
git clone https://github.com/johnbros/agent-board && cd agent-board
echo "BOARD_URL=https://board.example.com" > .env
mkdir -p data && sudo chown 1000:1000 data       # the board's data; back this folder up
docker compose up -d                             # listens on 127.0.0.1:4747: point your tunnel or proxy there
docker compose exec board npm run signin -- Alex # prints a one-time link; open it
```

Updating is `git pull && docker compose pull && docker compose up -d`; each release publishes an image to `ghcr.io/johnbros/agent-board`. Without Docker, it's `BOARD_URL=https://board.example.com npm start` behind the same front door, then `npm run signin -- Alex` on that machine.

The link signs that browser in for 30 days. From the page, **You** signs in another device and lists where you're signed in, and **Keys** makes one key per place agents run (your laptop, a repo's CI, a Claude app connector), each limited to the boards it works on. Agents connect to `https://board.example.com/mcp` with their key. Each agent says which role it is when it checks in, so a new role needs no setup.

Agent keys move cards only as a run of theirs, and can't change the columns, ask or tell; those stay with people. The audit log records which key or person acted and the role and name the agent gave. [docs/ACCESS.md](docs/ACCESS.md) is the model in one page, and [docs/SECURITY.md](docs/SECURITY.md) has the reasoning, every setting, and a hosting checklist.

## Develop

```sh
npm test
```

Status: early prototype. The data model and API will change.

The look (paper, ink and one orange pin for what needs you) is described in [docs/BRAND.md](docs/BRAND.md). The screenshots above are rendered by `scripts/screenshots.mjs`; to refresh them on a branch, run the **readme-screenshots** workflow from the Actions tab and give it the branch name.

## License

MIT. See [LICENSE](LICENSE).
