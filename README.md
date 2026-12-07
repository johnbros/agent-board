# agent-board

A small, self-hosted control room for steering AI agents that run on a schedule.

Scheduled agents (a planning run at 7 AM, dev runs through the day, a retro at night) are easy to start and hard to steer. You can't easily see what they think matters most, change it, or tell whether they noticed. agent-board gives you one page for that:

- **See** the agents' ranked plan and a live feed of what runs are doing.
- **Reorder** it by dragging. Your move pins the item, and the next run works around it.
- **Receipts** on everything you do: "Read by Planning at 7:01 AM".

Asking a role a question and telling every run a fact are next. See [docs/DESIGN.md](docs/DESIGN.md) for the whole plan.

## Run it

Needs Node 22.13 or newer. No other dependencies.

```sh
BOARD_OWNER=John npm start
```

Open http://localhost:4747. To see it with sample data, run this in a second terminal:

```sh
npm run demo
```

Then drag something in the "demo" project and start a planning run to watch the receipt appear:

```sh
BOARD_PROJECT=demo node bin/board.js start planning
```

### Settings

| Env var | Default | What it does |
| --- | --- | --- |
| `PORT` | `4747` | Port to listen on |
| `HOST` | `127.0.0.1` | Address to bind. Use `0.0.0.0` behind a proxy or VPN |
| `BOARD_DB` | `data/board.db` | SQLite file |
| `BOARD_TOKEN` | none | If set, every API call needs `Authorization: Bearer <token>`. The page asks for it once |
| `BOARD_OWNER` | `Owner` | Your name, as agents and the feed see it |

## For agents

An agent run does four things, all with the `board` CLI (`node bin/board.js`):

```sh
export BOARD_URL=https://board.example.com BOARD_TOKEN=... BOARD_PROJECT=cards

board start planning          # prints the digest: the plan + the owner's changes since last time
board plan plan.json          # post your ranked plan (JSON array of {key, title, role?, link?, detail?})
board status cards#1245 doing # dev runs mark what they pick up, then done
board finish --summary "Ranked 12 items; moved the memory bug up"
```

`board start` remembers the run id on this machine. If several runs are open on one machine at once, pass `--run <id>` (or `--role <role>`) to the later commands.

Rules agents should know:

- Items are matched by `key`, so posting the same plan twice leaves the order unchanged.
- A done item in a plan stays done. Set it back to `planned` if it needs more work.
- Items the owner pinned keep their place. The agent's order fills the other slots.
- Open items left out of a new plan are dropped, unless pinned or in progress.

No CLI? The same calls with curl:

```sh
curl -sX POST "$BOARD_URL/api/p/cards/runs" -H "authorization: Bearer $BOARD_TOKEN" -d '{"role":"planning"}'
curl -sX PUT  "$BOARD_URL/api/p/cards/plan" -H "authorization: Bearer $BOARD_TOKEN" -d '{"run":"r_...","items":[...]}'
curl -sX POST "$BOARD_URL/api/p/cards/runs/r_.../finish" -H "authorization: Bearer $BOARD_TOKEN" -d '{"summary":"..."}'
```

## Develop

```sh
npm test
```

Status: early prototype. The data model and API will change.
