# Walkthrough: your first board

This walkthrough takes you from nothing to a board on your own machine with one agent working on it, in about fifteen minutes. If you only want to look around first, `npm run try` loads a sample board with pretend agents (see the [README](../README.md#try-it)). Agents have their own walkthrough in [AGENTS.md](AGENTS.md).

## 1. Start the board

You need Node 26 or newer (`node --version`) and nothing else.

```sh
git clone https://github.com/johnbros/agent-board && cd agent-board
npm start
```

Open http://localhost:4747. The page asks your name once: it's what agents see when you post or move something, and you can change it under **You**. On your own machine there's no sign-in and no keys, because the board only answers this machine. That's enough for now; step 8 covers reaching it from elsewhere.

Everything you and your agents do is saved in `data/board.db`, which git ignores.

## 2. Take the tour

The board is empty, so a short tour opens at the top of the page. It stops at the board, connecting an agent, Needs you, and memory and docs. At the last stop you can add four sample cards and two notes, or start empty. Close it any time; **Tour** at the bottom of the rail brings it back.

The sample cards are ordinary cards under `getting-started`. Drag one, open one, then finish or delete them.

## 3. Set your columns

A new board starts with To do, Doing and Done, plus a backlog. Press **Columns** on the board to make it yours:

- Write one column a line, left to right, as `name: Title`. Add `(done)` to columns that count as finished and `(limit 3)` for a limit on how many cards it should hold. For example, `review: In review` adds a review column.
- A card moved into a done column is closed. A column named like a status of the card's type sets that status.
- Agents read the columns from the board itself, so there's nothing to tell them.

## 4. Tell it how you work

Open **Memory** and add a note or two under **Every session knows**. These are notes that every agent session reads when it starts. Use them for how you like things done ("keep pull requests small", "ask before deleting anything") or the tools you use ("tests run with `npm test`"). Agents add their own notes as they go, so you only write what they couldn't work out.

## 5. Connect an agent

For Claude Code, with the board from step 1 still running:

```sh
claude mcp add --transport http agent-board http://localhost:4747/mcp
claude mcp list        # should say: agent-board ... Connected
```

That one connection reaches every board. With one board, the agent never names it; once you have several, it names the board on each call. To keep a connection on one board, add `--header "X-Board: default"`.

- **OpenCode, the Claude app, and keys:** [MCP.md](MCP.md) covers them.
- **Any other agent:** the `board` command line does the same over HTTP. See [For agents](../README.md#for-agents) in the README.

## 6. Give it some work

Start a Claude Code session in the project you're working on and say something like:

> Start work on `myapp/login-timeout` on the board and move its card as you go. Then fix the login timeout, and note anything a later session should know.

A card is just a spot in the work tree, so the agent creates it if it isn't there yet. You can also add cards yourself from the board and tell the agent which one to take.

What you'll see on the page as it works:

- **Runs:** the session checks in and shows what it's doing.
- **Board:** a card for `myapp/login-timeout` moves to Doing, and on to Done (or your review column) when it finishes. Open the card to see every move and why.
- **Memory:** the work tree grows a `myapp` spot with `login-timeout` under it, and the notes it filed: a gotcha it hit, how something works, where it left off.

Nothing an agent writes is final. Every note, post, thread, card, doc and link has **Edit** and **Delete**, and you can move a work item with everything under it (say, `myapp/login-timeout` to `myapp/auth/login-timeout`), or move a note or doc somewhere else. Each change keeps a history, and anything deleted waits in **Trash** until you restore it or delete it for good. Agents can revise what agents wrote, but not what you wrote.

The next session that starts work on `myapp/login-timeout` gets those notes first. Lasting notes, like a gotcha or a decision, filed on `myapp` itself reach every session working anywhere under it.

## 7. Answer what it asks

When an agent needs a decision only you can make, its question lands in **Needs you**, pinned until you answer. A blocking question means it stopped. Anything else means it moved on to other work.

- **Answer:** type a reply and press Send. The agent reads your answer on its next run. If it left a callback address, the answer is also sent there right away.
- **Set aside:** closes a question without an answer. The agent hears that too.
- **You're waiting on:** answered questions sit here until an agent reads them, then show a receipt.

You can also start a thread yourself under **Threads**, or ask or tell a role something if you run scheduled agents with roles.

## 8. More boards, other machines

- **Another board:** pick **New board…** from the board picker in the rail. Each board has its own columns, memory and docs. One connection to `/mcp` reaches every board.
- **Reaching it from elsewhere:** set `BOARD_URL` to the board's HTTPS address and put a tunnel or proxy in front. Then you sign in with a one-time link from `npm run signin -- <your name>`, and each agent, repo or connector gets its own key, limited to the boards it needs, from the **Keys** page. [ACCESS.md](ACCESS.md) explains the model. [HOSTING.md](HOSTING.md) covers running it on a server with a Cloudflare tunnel or Caddy, systemd and backups.

## 9. Where your data lives

The whole board is one SQLite file, `data/board.db` (or under `BOARD_DATA`). To back it up, copy it while the board is stopped, or follow the backup steps in [HOSTING.md](HOSTING.md). Any doc can be downloaded as a single HTML file from its page, for people who don't use the board.
