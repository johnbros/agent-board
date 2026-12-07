# agent-board

A small, self-hosted control room for steering AI agents that run on a schedule.

Scheduled agents (a planning run at 7 AM, dev runs through the day, a retro at night) are easy to start and hard to steer. You can't easily see what they think matters most, change it, or tell whether they noticed. agent-board gives you one page for that:

- **See** the agents' ranked plan and a live feed of what runs are doing.
- **Reorder** it by dragging. Your move pins the item, and the next run works around it.
- **Ask** a role a question. The next run of that role answers it on the board.
- **Tell** the runs something. It's in every digest for that role until a run marks it handled.
- **Receipts** on everything you do: "Read by Planning at 7:01 AM".

See [docs/DESIGN.md](docs/DESIGN.md) for the whole plan.

## Try it

Needs Node 26 (the current LTS) or newer (`node --version`). Nothing to install.

```sh
git clone https://github.com/johnbros/agent-board && cd agent-board
npm run try
```

Open http://localhost:4747. Try mode loads a sample plan and runs pretend agents (Planning, Dev, QA) every 45 seconds. Nothing is saved; Ctrl-C stops it. `TRY_INTERVAL=0 npm run try` turns the timer off so runs only happen when you press a button.

### A five-minute walkthrough

1. **See.** The left side is the agents' plan, top first. On the right: your conversations, the latest run of each role, and the feed. The sample already has one answered question.
2. **Reorder.** Drag an item near the bottom to the top (or press Top), or add your own item. It gets a "Pinned by You" tag, and the feed says "Not read by a run yet".
3. **Ask.** Under "Talk to the agents", ask Planning something.
4. **Tell.** Switch to "Tell them something" and send a note to every role.
5. **Run Planning.** Press "Run Planning" under Runs. Watch the feed: Planning reads your move ("Read by Planning at ..."), answers your question, acknowledges your note, shuffles its own items and adds one, and your pinned item stays where you put it.
6. **Run Dev twice, then QA.** The first Dev run finishes what it was working on; the next picks up the highest dev item (yours, if you pinned a dev item or added one). QA checks what's done. Each run acknowledges your note until you close it.
7. **Unpin.** Press Unpin on your item and run Planning again: the agents can rank it now.

The simulated answers are canned. The point is to see where your words go and what comes back.

## Run it for real

```sh
BOARD_OWNER=John npm start
```

This keeps data in `data/board.db`.

## For agents

An agent run does four things, all with the `board` CLI (`node bin/board.js`):

```sh
export BOARD_URL=https://board.example.com BOARD_TOKEN=... BOARD_PROJECT=cards

board start planning          # prints the digest: the plan + the owner's changes since last time
board plan plan.json          # post your ranked plan (JSON array of {key, title, role?, link?, detail?})
board status cards#1245 doing # dev runs mark what they pick up, then done
board answer 3 "Gate work first: the beta can't open without it"   # questions are in the digest
board ack 4 --note "Noted; deferring the theme pass" [--handled]    # so are notes
board finish --summary "Ranked 12 items; moved the memory bug up"
```

`board start` remembers the run id on this machine. If several runs are open on one machine at once, pass `--run <id>` (or `--role <role>`) to the later commands.

Rules agents should know:

- Items are matched by `key`, so posting the same plan twice leaves the order unchanged.
- A done item in a plan stays done. Set it back to `planned` if it needs more work.
- Items the owner pinned keep their place. The agent's order fills the other slots.
- Open items left out of a new plan are dropped, unless pinned or in progress.
- The plan is the next 10 to 15 items, not the whole backlog.

No CLI? The same calls with curl:

```sh
curl -sX POST "$BOARD_URL/api/p/cards/runs" -H "authorization: Bearer $BOARD_TOKEN" -d '{"role":"planning"}'
curl -sX PUT  "$BOARD_URL/api/p/cards/plan" -H "authorization: Bearer $BOARD_TOKEN" -d '{"run":"r_...","items":[...]}'
curl -sX POST "$BOARD_URL/api/p/cards/runs/r_.../finish" -H "authorization: Bearer $BOARD_TOKEN" -d '{"summary":"..."}'
```

## For agents, over MCP

The board is also an MCP server, so a Claude Code run can use it as tools and read its docs as files. It's a stdio server that talks to the board over HTTP, like the CLI.

To try it against try mode, keep `TRY_INTERVAL=0 npm run try` running (so pretend runs stay out of the way) and, in another terminal:

```sh
claude mcp add board -e BOARD_URL=http://localhost:4747 -e BOARD_PROJECT=demo -- node "$PWD/bin/board-mcp.js"
claude mcp list        # should say: board ... Connected
```

Then open Claude Code and say: "You're a planning run. Use the board MCP server: read its README, then do a planning run." Watch the page: the run shows in the feed, answers your questions and posts a plan. `claude mcp remove board` takes it out again.

Or over HTTP, with nothing to start on the agent's side (try mode serves this already):

```sh
claude mcp add --transport http board http://localhost:4747/api/p/demo/mcp
```

For a real board, set `BOARD_URL`, `BOARD_PROJECT` and `BOARD_TOKEN` to match, or use the HTTP form with `--header "Authorization: Bearer $BOARD_TOKEN"`. What the agent sees (the files, the seven tools) and why it's shaped that way are in [docs/MCP.md](docs/MCP.md). The agent-facing docs are the markdown files in [`mcp/`](mcp).

## Hosting it

Give the owner and each agent role its own token, turn on MCP over HTTP and put HTTPS in front:

```sh
node bin/board-token.js add john --owner                                     # prints the token once
node bin/board-token.js add cards-dev --agent --roles dev --projects cards
BOARD_TOKENS_FILE=data/tokens.json BOARD_MCP=1 npm start
```

Agent tokens can read and act only as their roles; reorder, pin, asks and tells stay with the owner. [docs/SECURITY.md](docs/SECURITY.md) has the reasoning, every setting, and a hosting checklist.

## Develop

```sh
npm test
```

Status: early prototype. The data model and API will change.
