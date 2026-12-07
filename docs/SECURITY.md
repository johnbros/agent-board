# Hosting the board, and keeping it safe

The short version: put the board behind HTTPS, make one owner key for you and an agent key for each place agents run, limited to the boards they work on, and turn on MCP over HTTP. Agents say which role they are on each call, so a new role needs no setup. Changing a board's columns, asks and tells stay with the owner; agents move cards only as a run of theirs. Every write and every refused call lands in an audit log, with the key and the role and name the agent gave.

Everything on this page is built and tested except where it says otherwise. Nothing is deployed.

## What it guards against

| Risk | What stops it |
| --- | --- |
| A stranger finds the URL | Every API call needs a key (401 without one). A board with no keys refuses to start on a non-localhost address, and refuses requests that carry a proxy's or tunnel's headers. A plain port forward (`ssh -R`, `socat`) adds no headers and can't be told apart from this machine, so make keys before you share a board in any way. |
| A key ends up in a log | Keys are read only from the `Authorization: Bearer` or `X-API-Key` header, never from the URL, so access logs and browser history don't hold them. |
| An agent key leaks, or an agent is talked into misbehaving by something it read | Agent keys act only on their boards. They can't change columns, move cards without a run, ask, tell, close messages or read the audit log. A per-key rate limit caps runaway loops (shared by every agent using the key). The audit log shows what it did and which role it claimed. |
| A website you visit calls the board from your browser | Browser calls are refused unless their Origin is the board itself or one you list. With no tokens set, the board also refuses any Host header that isn't localhost, which stops DNS rebinding. |
| An old token keeps working | Tokens are revoked or rotated by editing the tokens file; the server notices within a few seconds, including mid-MCP-session. |
| Secrets sitting on disk | The tokens file keeps only SHA-256 hashes. A token is printed once, when it's made. |

Not covered: someone with access to the host or the database; a leaked **owner** key (rotate it); and read access inside a board, which is board-wide. Any agent key for `work` can read the whole `work` board, including asks and tells meant for other roles.

Roles are declared, not proven. An agent with the project's key can say it's any role, so a confused or misled agent could answer Planning's question while claiming to be Planning. That's the price of needing no setup per role, and it's the right trade for agents you run yourself: the role keeps your agents organised, the key keeps strangers out. The feed and the audit log show the role each call claimed, so a mix-up is easy to spot. If you ever share a board with agents you don't control, give them their own key limited to their own board.

The `X-Board-Role` and `X-Board-Source` headers a connection may send are labels in the same way: the role is the default when a run names none, and the source shows on the runs that connection starts, on those runs' posts, and in the audit log. Both are plain ASCII. Neither changes what the key may do.

Agents can still move any card, close and reopen work, and set statuses, because that's how they keep the board current. Each move is kept on the card and shows in the feed with the role (and name, if given) that made it, and your own moves are listed in their next digest with a rule not to undo them without saying why. Moving a card never changes its title.

## Transport: MCP over Streamable HTTP

With `BOARD_MCP=1`, the board serves MCP at `/api/mcp`, reaching every board the key can, and at `/api/p/<board>/mcp` for one board. Both serve the same files and tools as the stdio server (see [MCP.md](MCP.md)), so a cloud run connects with a URL and a key and runs nothing extra.

What it speaks, checked against the MCP spec's 2025-11-25 Streamable HTTP transport:

- **POST** one JSON-RPC message, get one JSON response. Notifications get `202`.
- **initialize** returns an `Mcp-Session-Id` header; later calls must send it. A missing id is `400`, an unknown or expired one is `404` (the client re-initializes). Sessions expire after 30 idle minutes. A key has at most 50 at once, shared by the agents using it; past that, sessions idle for 2 minutes are ended to make room, and if none are, a new one gets `429` rather than cutting off an agent mid-run.
- **DELETE** with the session id ends the session. **GET** is `405`: the board never pushes messages to agents.
- An unsupported `MCP-Protocol-Version` header gets `400` with a generic JSON-RPC error. That's deliberate: clients on the newer, session-less draft protocol read it as "fall back to initialize".
- A session belongs to the key and the door (all its boards, or one board) that opened it. Another key presenting the same session id gets `404`.

The tools inside a session call the board in-process, as whoever made the current HTTP request, so scope checks and revocation apply to every tool call. The role and name come from the run the agent started with `board_start_run`.

## Who's calling: two kinds of key

| Scope | Can | Can't |
| --- | --- | --- |
| `owner` (you) | Everything: read, check in as any role, move cards, set columns, ask, tell, close, read the audit log | |
| `agent` | Read the board; start a run as any role, with an optional name; move cards, set status, answer asks and acknowledge tells, as its run's role (or, without a run, a role it names; acknowledging always needs a run) | Anything human-only; read the audit log |

One agent key is meant to be shared by every agent in a project: the planning run, the dev run and its subagents, QA. Each says who it is when it starts a run, for example role `Dev Work` and name `tests`. A role is created the first time it's used, so adding a role is just using a new name. Roles are matched without case (`Dev Work` and `dev work` are one role). The name tells agents of one role apart on the page ("Dev work (tests)") and in the audit log; it's optional and not checked. Each named agent gets the owner's changes since its own last run, so every subagent of a role sees them. Roles and names are limited to letters, numbers, spaces, `_ . -` and 40 characters, because other agents read them in their digests.

**Upgrading from role-limited tokens:** a tokens file entry that still has a `roles` list is refused at startup, so it can't quietly become an any-role key. Delete the entry's `roles` field to accept the new behaviour, or remove the token.

Either kind of key can be limited to some boards (`--boards work,personal`); without that, it reaches every board, including ones made later. A board listing, the MCP README and `boards.md` show a key only the boards it reaches. Only an owner key that reaches every board can make, rotate and remove keys, from the page's Keys view or `GET/POST /api/keys`, `POST /api/keys/<name>/rotate` and `DELETE /api/keys/<name>`. It can't remove or rotate the key it's using, so you can't lock yourself out from the page. The old single `BOARD_TOKEN` still works and is an owner key for every board, so existing setups keep running.

A wrong board gets `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="project:x"`, and an agent trying a human-only action gets `scope="owner"`. A missing or wrong key gets `401` with `WWW-Authenticate: Bearer realm="agent-board"`.

### Why static tokens, not OAuth, for v1

The MCP authorization spec makes auth optional, and says HTTP servers **should** use OAuth 2.1. Static bearer tokens are a deliberate departure from that, for now:

- The callers are scheduled runs with no browser to complete an OAuth login, and one owner.
- The standards answer for unattended clients is the MCP OAuth client-credentials extension, which needs an authorization server. Running one is more than a self-hosted v1 warrants.
- Claude Code, Codex and the like all accept a static `Authorization` header for HTTP MCP servers.

The scope model above is what an OAuth setup would carry too, so moving later means putting an authorization server in front, publishing RFC 9728 protected-resource metadata, checking each token's audience, and mapping its scopes to `owner` / `agent`. Nothing else changes.

## Human-only actions stay yours

Setting columns, moving a card without a run, asks, tells and closing messages all require an `owner` key, on the REST API and anywhere else. The stdio and HTTP MCP servers only expose agent tools, so even an owner key over MCP can't change columns. If you later want to steer from your own Claude chats, that would be separate owner tools behind an owner key.

## Ask callbacks

An agent that asks the owner something can give a `callback_url`, and the board POSTs the owner's answer there (see [mcp/docs/message-board.md](../mcp/docs/message-board.md)). Since an agent picks the URL, the board is careful about where it sends:

- Only the owner's answer or set-aside sends anything, and only to the URL on that question. Agents can't trigger a send.
- Hosts are limited by `BOARD_CALLBACK_HOSTS`. Unset, a board on your own machine (listening on loopback, with no keys, no proxy setting and no extra origins) allows loopback only. Any board set up to be reached from elsewhere allows none, because its `localhost` is the server, not the agent's machine: that includes the hosting setup below, which listens on 127.0.0.1 behind a proxy. Set it to a comma list of host names (`*.example.com` for subdomains) or `none`. The host is checked when the agent posts and again when the board sends. A name is allowed by name, so only list names that point where you mean.
- A callback is sent at least once: if the board stops between sending and recording it, it sends again on restart.
- Plain http or https, no user name or password in the URL, no redirects followed, 5 seconds a try, four tries.
- The board sends no credentials. The body holds the question and the answer, so point callbacks only at things you'd show the answer to.


- **Making keys:** `node bin/board-token.js add alex --owner` (or `add laptop --agent --boards work`) prints a key once and stores its hash. The Keys page does the same and shows the key once. Make one key change at a time; two at once (two `board-token` commands, or one and the Keys page) can lose an edit. `rotate <name>` replaces it; `remove <name>` revokes it; `list` shows names, scopes and boards, never secrets. The file is written with mode 600.
- **Where agents keep them:** in the cloud environment's secret settings, as an environment variable such as `BOARD_TOKEN`. Never in a repo; `.mcp.json` can refer to `${BOARD_TOKEN}`.
- **Keys in URLs:** never accepted. Every route, the page's live update stream included, reads the key from `Authorization: Bearer <key>` or `X-API-Key: <key>`. A `?token=` in the address is ignored, so the call is `401`.
- **No keys at all:** only for a board on your own machine. It must listen on a loopback address, and each request must come from loopback, name a loopback host and carry no proxy headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP` and the like). A tunnel or reverse proxy that adds those headers gets `403`, and `BOARD_TRUST_PROXY=1` without keys refuses to start. A forward that adds no headers, such as `ssh -R` or nginx's bare `proxy_pass`, looks like this machine and gets through, which is why sharing a board always starts with making keys.
- **The database** holds the work tree, the board, messages and audit log, not tokens. Back it up like any private data.

## Rate limits and the audit log

- Each key gets 600 requests a minute by default (`BOARD_RATE_LIMIT`, `0` turns it off). Agents sharing a key share this budget too: if one agent loops, the others on that key get `429` as well. Raise the limit, or give a noisy agent a key of its own. Over that is `429` with `Retry-After`. It's there to stop a runaway agent, not to absorb an attack; put a CDN or proxy limit in front for that.
- Wrong or missing tokens are limited to 30 a minute per client IP, so guessing can't push real entries out of the audit log. A token can hold at most 10 live update streams open.
- The audit log records every call that writes (REST or MCP tool), every MCP session start and end, and every refused call (`401`, `403`, including Origin and Host refusals): when, which key, its scope, the role and name the agent gave, the source label if any, client IP, `http` or `mcp`, method, project, path and status. Calls over a rate limit (`429`) aren't logged, so a flood can't fill it. The owner reads it at `GET /api/audit` (newest first, `?limit=` up to 1000). It keeps the newest 50,000 lines in the board's SQLite file.
- The feed on the page still shows the human view ("Dev (tests) started and read 3 updates"); the audit log adds which key did it.

## Hosting checklist

1. **A machine** that runs Node 26: a small VM, or your own box. The board is one process and one SQLite file.
2. **Keys.** One owner key for you, then an agent key for each place agents run, limited to its boards (the rest can come from the Keys page once you're in):
   ```sh
   node bin/board-token.js add alex --owner
   node bin/board-token.js add laptop --agent --boards work
   ```
3. **Settings** (environment variables):

   | Variable | Set to |
   | --- | --- |
   | `BOARD_TOKENS_FILE` | path to the tokens file, e.g. `/var/lib/agent-board/tokens.json` |
   | `BOARD_MCP` | `1` to serve MCP over HTTP |
   | `HOST`, `PORT` | `127.0.0.1` and `4747` behind a reverse proxy |
   | `BOARD_TRUST_PROXY` | `1` behind one reverse proxy, so the audit log gets real client IPs (the last `X-Forwarded-For` entry, the one your proxy added). Leave unset otherwise: clients could fake the header. |
   | `BOARD_ALLOWED_ORIGINS` | only if a page on another origin needs to call the API |
   | `BOARD_DB`, `BOARD_OWNER` | where the database lives; your name on the page |
   | `BOARD_RATE_LIMIT` | requests per minute per token, default 600 |
   | `BOARD_TOKEN` | optional: the old single owner token. Leave it unset once you have a tokens file. |
   | `BOARD_CALLBACK_HOSTS` | hosts an ask's callback may reach, comma separated. Unset on a hosted board means none. |

4. **HTTPS in front.** Caddy is two lines and gets the certificate itself:
   ```
   board.example.com {
     reverse_proxy 127.0.0.1:4747
   }
   ```
   A Cloudflare Tunnel works too and needs no open ports. Either way, don't expose port 4747 directly. With nginx, add `proxy_set_header Host $host;` (or set `BOARD_ALLOWED_ORIGINS=https://board.example.com`): the page's own calls are checked against the Host header, and nginx's default replaces it.
5. **Connect the agents.** In Claude Code:
   ```sh
   claude mcp add --transport http board https://board.example.com/api/mcp --header "Authorization: Bearer $BOARD_TOKEN"
   ```
   or in a `.mcp.json` next to the prompts:
   ```json
   {
     "mcpServers": {
       "board": {
         "type": "http",
         "url": "https://board.example.com/api/mcp",
         "headers": { "Authorization": "Bearer ${BOARD_TOKEN}" }
       }
     }
   }
   ```
   For the Claude app's custom connector, Claude Code and OpenCode, see [MCP.md](MCP.md#connecting-a-run).
6. **Backups:** use SQLite's `.backup` (the database runs in WAL mode, so a plain copy of `board.db` can miss recent changes); see [HOSTING.md](HOSTING.md#7-backups). Keep the tokens file too, or be ready to re-issue keys.

Try mode (`npm run try`) needs none of this. It has no keys, only answers on localhost, and serves MCP over HTTP at `http://localhost:4747/api/mcp`.

## Left to decide

1. Where it's hosted and under what domain.
2. Whether agents in a project should see every role's asks and tells (today) or only their own.
3. OAuth. The Claude app's connector screen takes an API key, which is what the board uses today; OAuth would let a connector sign in without a pasted key.
