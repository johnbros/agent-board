# Keeping the board safe

The short version: a board on your own machine answers only your machine and needs nothing. To reach it from anywhere else, set `BOARD_URL` to its HTTPS address and put a proxy or tunnel in front; then people sign in with a one-time link and agents use keys limited to their boards. Changing a board's columns, asks, tells and keys stay with people; agents move cards only as a run of theirs. Every write and every refused call lands in an audit log, with the key or person, and the role and name the agent gave.

[ACCESS.md](ACCESS.md) is the model in one page, and [HOSTING.md](HOSTING.md) the setup. Everything here is built and tested except where it says otherwise. Nothing is deployed.

## What it guards against

| Risk | What stops it |
| --- | --- |
| A stranger finds the URL | On a hosted board every API call needs a key or a signed-in session (`401` without one). A board with no `BOARD_URL` refuses to start on a non-loopback address, and refuses requests that carry a proxy's or tunnel's headers. |
| A key or sign-in code ends up in a log | Keys are read only from the `Authorization: Bearer` or `X-API-Key` header, never from the URL. A sign-in link's code sits after the `#`, which browsers never send; the page POSTs it. |
| A sign-in link leaks | It works once, for 15 minutes, and is stored hashed. Opening one in a browser that's already signed in asks first. |
| A session cookie is stolen | It's `HttpOnly` (page scripts can't read it), `Secure` and `SameSite=Strict`, lasts 30 days, and a link made from it can't sign a device in for longer than it has left. Sign it out from **You** on any signed-in browser, or every session at once with `npm run signout -- <name>`. |
| An agent key leaks, or an agent is talked into misbehaving by something it read | Keys act only on their boards. They can't change columns, move cards without a run, ask, tell, close messages, manage keys or read the audit log. A per-key rate limit caps runaway loops (shared by every agent using the key). The audit log shows what it did and which role it claimed. |
| A website you visit calls the board from your browser | Browser calls are refused unless their Origin is `BOARD_URL` (or, on your own machine, the address the page came from), and the cookie is `SameSite=Strict`. On your own machine the board also refuses any Host header that isn't localhost, which stops DNS rebinding. |
| An old key keeps working | Removing or rotating a key takes effect on the next request, including mid-MCP-session. |
| Secrets sitting on disk | Keys, sessions and sign-in codes are stored as SHA-256 hashes in the board's database. A key is shown once, when it's made. |

Not covered: someone with access to the host or the database; read access inside a board, which is board-wide (any key for `work` can read the whole `work` board, including asks and tells meant for other roles); and a bare forward to a board on your own machine. A forward that adds no headers (`ssh -R`, `socat`, nginx's `proxy_pass` with no `proxy_set_header`) can't be told apart from this machine, so it would let anyone who reaches it in. Sharing a board always starts with `BOARD_URL`.

Roles are declared, not proven. An agent with the project's key can say it's any role, so a confused or misled agent could answer Planning's question while claiming to be Planning. That's the price of needing no setup per role, and it's the right trade for agents you run yourself: the role keeps your agents organised, the key keeps strangers out. The feed and the audit log show the role each call claimed, so a mix-up is easy to spot. If you ever share a board with agents you don't control, give them their own key limited to their own board.

The `X-Board-Role` and `X-Board-Source` headers a connection may send are labels in the same way: the role is the default when a run names none, and the source shows on the runs that connection starts, on those runs' posts, and in the audit log. Both are plain ASCII. Neither changes what the key may do.

Agents can still move any card, close and reopen work, and set statuses, because that's how they keep the board current. Each move is kept on the card and shows in the feed with the role (and name, if given) that made it, and your own moves are listed in their next digest with a rule not to undo them without saying why. Moving a card never changes its title.

Agents can also edit, move and delete what agents wrote, because the board is meant to get better as they learn, not just longer. They can't change, delete or move a note, post, doc or link you wrote or edited, or a thread you started; delete a thread you posted in, or a spot you made or that holds your notes; or touch your asks and tells. They can move or rename any spot in the work tree, as they can move any card; what's under it and its notes go with it, and the move is in the spot's history. Every edit keeps what it replaced (the last 50 per thing), every delete goes to a trash you can restore from, and only a person can empty the trash. A misled agent can make a mess, but not a lasting one.

## Where it listens

One setting, `BOARD_URL`, decides.

- **Not set (or a localhost address): on your own machine.** The board listens on loopback and treats whoever connects as you: no sign-in, no keys. Each request must come from loopback, name a loopback host, and carry no proxy headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP` and the like); otherwise `403`. Setting `HOST` to anything but loopback refuses to start.
- **Set to the board's address: hosted.** Sign-in and keys are required, even though a proxy or tunnel on the same machine makes every request look local. The address is the board's own: the cookie is scoped to it, browser writes must come from it, and sign-in links point at it. It takes no path. On `https://` the cookie is `__Host-board_session` and `Secure`; on `http://` (a private network only) it's `board_session` without `Secure`.

A hosted board trusts the proxy in front of it to say who's visiting: when a request comes from loopback, it takes the last `X-Forwarded-For` entry, which is the one that proxy added. Keep the proxy on the same machine, never expose the board's port, and make sure the proxy sets that header (Caddy, nginx with `$proxy_add_x_forwarded_for`, and Cloudflare's tunnel do). Without it, every visitor shares one address for the rate cap on wrong secrets.

## Transport: MCP over Streamable HTTP

The board serves MCP at `/mcp`, reaching every board the key can. An `X-Board: <board>` header, sent on every request as clients do with configured headers, keeps the session on one of those boards; it narrows a key, never widens one, and a tool call naming another board is refused. It serves the same files and tools as the stdio server (see [MCP.md](MCP.md)), so a cloud run connects with a URL and a key and runs nothing extra. `/mcp` reads keys only, never a session cookie. The old `/api/mcp` and `/api/p/<board>/mcp` answer `410` with the new address.

What it speaks, checked against the MCP spec's 2025-11-25 Streamable HTTP transport:

- **POST** one JSON-RPC message, get one JSON response. Notifications get `202`.
- **initialize** returns an `Mcp-Session-Id` header; later calls must send it. A missing id is `400`, an unknown or expired one is `404` (the client re-initializes). Sessions expire after 30 idle minutes. A key has at most 50 at once, shared by the agents using it; past that, sessions idle for 2 minutes are ended to make room, and if none are, a new one gets `429` rather than cutting off an agent mid-run.
- **DELETE** with the session id ends the session. **GET** is `405`: the board never pushes messages to agents.
- An unsupported `MCP-Protocol-Version` header gets `400` with a generic JSON-RPC error. That's deliberate: clients on the newer, session-less draft protocol read it as "fall back to initialize".
- A session belongs to the key, and the `X-Board` if any, that opened it. Another key presenting the same session id gets `404`.

The tools inside a session call the board in-process, as whoever made the current HTTP request, so scope checks and revocation apply to every tool call. The role and name come from the run the agent started with `board_start_run`.

## Who's calling: people and agents

| Who | How | Can | Can't |
| --- | --- | --- | --- |
| A person | Signed in, with a session cookie (or anyone on a board on your own machine) | Everything: read, move cards, set columns, ask, tell, close, manage keys, read the audit log | Use `/mcp` |
| An agent | A key in a header | Read its boards; start a run as any role, with an optional name; move cards, set status, answer asks and acknowledge tells, as its run's role (or, without a run, a role it names; acknowledging always needs a run) | Anything people-only |

When a request carries both a key and a cookie, the key decides; a wrong key with a good cookie is `401`.

One key is meant to be shared by every agent in a project: the planning run, the dev run and its subagents, QA. Each says who it is when it starts a run, for example role `Dev Work` and name `tests`. A role is created the first time it's used, so adding a role is just using a new name. Roles are matched without case (`Dev Work` and `dev work` are one role). The name tells agents of one role apart on the page ("Dev work (tests)") and in the audit log; it's optional and not checked. Each named agent gets your changes since its own last run, so every subagent of a role sees them. Roles and names are limited to letters, numbers, spaces, `_ . -` and 40 characters, because other agents read them in their digests.

A key can be limited to some boards (`--boards work,personal`); without that, it reaches every board, including ones made later. An empty list is an error, never every board. A board listing, the MCP README and `boards.md` show a key only the boards it reaches. People make, rotate and remove keys from the page's **Keys** view, `npm run key` on the board's machine, or `GET/POST /api/keys`, `POST /api/keys/<name>/rotate` and `DELETE /api/keys/<name>`.

A wrong board gets `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="project:x"`, and an agent trying a people-only action gets `scope="owner"`. A missing or wrong key gets `401` with `WWW-Authenticate: Bearer realm="agent-board"`.

## Signing in

- `npm run signin -- <name>` on the board's machine prints `BOARD_URL/signin#<code>`, making the person if they're new. The code is 32 random bytes, works once, for 15 minutes, and is stored hashed. The command writes to the board's database directly, so it works while the board runs.
- The page takes the code from the address, removes it from the address bar and history, and POSTs it to `/api/signin`, which needs the board's own Origin. Redeeming is one transaction, so a code can't be used twice even by two requests at once.
- The session cookie lasts 30 days. A signed-in browser can make another link (**You** > **Sign in another device**); the session it opens lasts no longer than the one that made it would.
- **You** lists your signed-in browsers with a sign-out button each. `npm run signout -- <name>` signs out every one. `npm run people` lists who can sign in.
- Until team mode, everyone made with `signin` reaches every board.

## Why static keys, not OAuth, for agents

The MCP authorization spec makes auth optional, and says HTTP servers **should** use OAuth 2.1. Static bearer keys are a deliberate departure from that, for now:

- The callers are scheduled runs with no browser to complete an OAuth login, and the people who use the board sign in on the page, not over MCP.
- The standards answer for unattended clients is the MCP OAuth client-credentials extension, which needs an authorization server. Running one is more than a self-hosted v1 warrants.
- Claude Code, Codex and the like all accept a static `Authorization` header for HTTP MCP servers.

The scope model above is what an OAuth setup would carry too, so moving later means putting an authorization server in front, publishing RFC 9728 protected-resource metadata, checking each token's audience, and mapping it to a key's boards. Nothing else changes.

## People-only actions

Setting columns, moving a card without a run, asks, tells, closing messages, managing keys and reading the audit log all need a person, on the REST API and anywhere else. The stdio and HTTP MCP servers only expose agent tools and take only keys. If you later want to steer from your own Claude chats, that would be separate tools behind a person's sign-in.

## Ask callbacks

An agent that asks you something can give a `callback_url`, and the board POSTs your answer there (see [mcp/docs/message-board.md](../mcp/docs/message-board.md)). Since an agent picks the URL, the board is careful about where it sends:

- Only a person's answer or set-aside sends anything, and only to the URL on that question. Agents can't trigger a send.
- Hosts are limited by `BOARD_CALLBACK_HOSTS`. Unset, a board on your own machine (no `BOARD_URL`) allows loopback only. A hosted board allows none, because its `localhost` is the server, not the agent's machine. Set it to a comma list of host names (`*.example.com` for subdomains) or `none`. The host is checked when the agent posts and again when the board sends. A name is allowed by name, so only list names that point where you mean.
- A callback is sent at least once: if the board stops between sending and recording it, it sends again on restart.
- Plain http or https, no user name or password in the URL, no redirects followed, 5 seconds a try, four tries.
- The board sends no credentials. The body holds the question and the answer, so point callbacks only at things you'd show the answer to.

## Keys and the database

- **Making keys:** **Keys** on the page, or `npm run key -- add laptop --boards work` on the board's machine, shows a key once and stores its hash. `rotate <name>` replaces it, `remove <name>` revokes it, and `list` shows names and boards, never secrets.
- **Where agents keep them:** in the cloud environment's secret settings, as an environment variable such as `BOARD_TOKEN`. Never in a repo; `.mcp.json` can refer to `${BOARD_TOKEN}`.
- **Keys in URLs:** never accepted. Every route, the page's live update stream included, reads a key from `Authorization: Bearer <key>` or `X-API-Key: <key>`. A `?token=` in the address is ignored, so the call is `401`.
- **The database** holds the work tree, the board, messages, the audit log, and the hashes of keys, sessions and sign-in codes. Back it up like any private data ([HOSTING.md](HOSTING.md#7-backups)).
- **Coming from `tokens.json`:** on first start the board imports agent keys with their secrets and renames the file with `.imported` on the end. Owner keys aren't imported (people sign in now), nor keys limited to some roles, which would quietly become any-role keys; make a new key for those. Startup prints each one it left out and why.

## Rate limits and the audit log

- Each key and each signed-in person gets 600 requests a minute by default (`BOARD_RATE_LIMIT`, `0` turns it off). Agents sharing a key share this budget too: if one agent loops, the others on that key get `429` as well. Raise the limit, or give a noisy agent a key of its own. Over that is `429` with `Retry-After`. It's there to stop a runaway agent, not to absorb an attack; put a CDN or proxy limit in front for that.
- Wrong keys, cookies and sign-in codes are capped at 30 a minute per client address, so guessing can't push real entries out of the audit log. A right one still gets through: every secret is 256 random bits, so guessing is no way in, and a cap that also blocked right answers would let anyone behind the same address (everyone, behind a tunnel that adds no `X-Forwarded-For`) lock you out. A key or person can hold at most 10 live update streams open.
- The audit log records every call that writes (REST or MCP tool), every MCP session start and end, and every refused call (`401`, `403`, including Origin refusals), and every sign-in and sign-out: when, which key or person, the role and name the agent gave, the source label if any, client IP, `http` or `mcp`, method, project, path and status. Calls over a rate limit (`429`) aren't logged, so a flood can't fill it. A signed-in person reads it at `GET /api/audit` (newest first, `?limit=` up to 1000). It keeps the newest 50,000 lines in the board's SQLite file.
- The feed on the page still shows the human view ("Dev (tests) started and read 3 updates"); the audit log adds which key did it.

## Hosting checklist

1. **A machine** that runs Node 26: a small VM, or your own box. The board is one process and one SQLite file. With Docker ([HOSTING.md](HOSTING.md#with-docker-recommended)), the compose file sets `HOST`, `PORT`, `BOARD_DATA` and `BOARD_DB` itself, and the commands below run as `docker compose exec board npm run …`.
2. **Settings** (environment variables):

   | Variable | Set to |
   | --- | --- |
   | `BOARD_URL` | the board's HTTPS address, like `https://board.example.com` |
   | `BOARD_DATA` | where the database lives, e.g. `/var/lib/agent-board` (or `BOARD_DB` for the file itself) |
   | `HOST`, `PORT` | leave at `127.0.0.1` and `4747` behind a proxy or tunnel |
   | `BOARD_RATE_LIMIT` | requests per minute per key or person, default 600 |
   | `BOARD_CALLBACK_HOSTS` | hosts an ask's callback may reach, comma separated. Unset on a hosted board means none. |

3. **HTTPS in front**, on the same machine, setting `X-Forwarded-For`: a Cloudflare tunnel, Caddy (`board.example.com { reverse_proxy 127.0.0.1:4747 }`), or Tailscale. Don't expose port 4747. [HOSTING.md](HOSTING.md#3-a-front-door) has each.
4. **Sign in:** `npm run signin -- <your name>` on the machine, and open the link.
5. **Keys:** one per place agents run, limited to its boards, from **Keys** on the page.
6. **Connect the agents** to `https://board.example.com/mcp` with `Authorization: Bearer <key>`; see [MCP.md](MCP.md#connecting-a-run) for Claude Code, OpenCode and the Claude app.
7. **Backups:** use SQLite's `.backup` (the database runs in WAL mode, so a plain copy of `board.db` can miss recent changes); see [HOSTING.md](HOSTING.md#7-backups).

Try mode (`npm run try`) needs none of this. It runs on your own machine with an in-memory database and serves MCP at `http://localhost:4747/mcp`.

## Left to decide

1. Where it's hosted and under what domain.
2. Whether agents in a project should see every role's asks and tells (today) or only their own.
3. Team mode: invites from the page with a name and boards, and optionally trusting a proxy's sign-in header (`BOARD_IDENTITY_HEADER`).
4. OAuth. The Claude app's connector screen takes an API key, which is what the board uses; OAuth would let a connector sign in without a pasted key.
