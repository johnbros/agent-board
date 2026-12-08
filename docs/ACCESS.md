# Access: who gets in, how, and to what

Status: proposal, December 8, 2026. Nothing here is built. It replaces the access parts of [SECURITY.md](SECURITY.md) and [HOSTING.md](HOSTING.md) once it is.

The short version: **people sign in, agents use keys, and both reach only their boards.** The page never asks for a key, and the MCP door never takes a sign-in.

## Why change it

Today people and agents get in the same way, by holding a key. You paste an "owner key" into the page, which keeps it where any script on the page can read it. `BOARD_OWNER` looks like it makes you the owner but is only a display name. Agents have two MCP URLs that do the same thing. And a hosted board takes five settings (`BOARD_TOKENS_FILE`, `BOARD_MCP`, `BOARD_TRUST_PROXY`, `BOARD_ALLOWED_ORIGINS`, `BOARD_OWNER`) that each have to line up.

## The three layers

Each layer answers one question and knows nothing about the others.

| Layer | Question | Answer |
| --- | --- | --- |
| 1. Where it listens | Who can reach the port at all? | **Local:** this machine only. **Hosted:** your HTTPS proxy or tunnel, which is the only thing that can reach it. One setting, `BOARD_URL`, picks hosted. |
| 2. Who you are | A person or an agent? | **People** sign in in a browser and get a session cookie. **Agents** send a key in a header. |
| 3. What you reach | Which boards? | Every person and every key has a list of boards, or "all boards". That list is the only thing that limits access. |

Inside a board, the one line that stays is people versus agents: setting columns, asking, telling and managing keys are things people do. Agents work the board. That's the same line as today's owner and agent keys, drawn by how you got in instead of by which key you hold.

## Routes

One process, one address:

| Path | What | Who |
| --- | --- | --- |
| `/` | The page | Anyone can load it; it's an empty shell until you sign in. |
| `/signin` | Turns a sign-in link into a session | People |
| `/api/...` | What the page calls | People (cookie). Also agents' keys, for the CLI and the stdio MCP server. |
| `/mcp` | MCP for agents | Agents (key) |
| `/healthz` | Up or not | Anyone |

**One MCP URL.** The key decides the boards. A key for one board only ever sees that board, and the agent never names it. A key for several boards names one on each call. `/api/mcp` and `/api/p/<board>/mcp` go away.

## People: signing in

- **First time.** On the machine running the board: `npm run signin -- alex`. It prints a link that works once, for 15 minutes. Open it and you're signed in as Alex in that browser for 30 days. The first person is the admin.
- **Another device.** On a signed-in page, **Sign in another device** makes the same kind of link (copy it, or scan the QR code on a phone).
- **Signing out.** The page lists your signed-in browsers; sign any of them out. No key to rotate.
- **Locked out of every browser.** Run the command on the machine again.
- **Later, for a team:** an admin invites someone from the page. An invite is the same one-time link, made for a name and a list of boards.

The session is a random value in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie, stored hashed in the board's database. Page scripts can't read it. The link's code sits after the `#`, so it never reaches proxy or server logs; the page sends it in a POST.

**Optional, later: trust your proxy's sign-in.** If you already put the board behind something that signs people in (Cloudflare Access, Tailscale, oauth2-proxy), `BOARD_IDENTITY_HEADER` names the header it sets, like `Tailscale-User-Login`, and the board signs in the person whose email matches. Off by default, nothing assumes a particular proxy, and it's only read on a hosted board listening on loopback, where the proxy is the only way in.

**Later still:** passkeys, so a device can sign in with no link. OAuth stays parked; the Claude app's connector already takes an API key.

## Agents: keys

Mostly as today:

- A signed-in person makes keys on the **Keys** page (or `npm run key -- add laptop --boards work` on the machine). Each key has a name and a board list, and is shown once.
- Agents send it as `Authorization: Bearer <key>` or `X-API-Key: <key>`, never in the URL. `X-Board-Role` and `X-Board-Source` stay optional labels.
- One key per place agents run: your laptop, each repo's CI, each Claude app connector. Turning one off doesn't touch the rest.
- Keys are only for agents. There's no owner key any more.

## Setup

**On your laptop.** No sign-in, no keys. Only this machine can reach it.

```sh
npm start                                                   # http://localhost:4747
claude mcp add --transport http board http://localhost:4747/mcp
```

**Hosted, just you.**

1. Start it with your public address: `BOARD_URL=https://board.example.com npm start` (or the systemd unit in HOSTING.md). It listens on 127.0.0.1:4747.
2. Put HTTPS in front. Caddy: `board.example.com { reverse_proxy 127.0.0.1:4747 }`. A tunnel works the same.
3. On the server: `npm run signin -- alex`, and open the link.
4. On the page, **Keys**: make one per place agents run, and pick its boards.
5. Connect each agent: `claude mcp add --transport http board https://board.example.com/mcp --header "Authorization: Bearer $BOARD_KEY"`

**Team (later).** Hosted, plus invites from the **People** page, each with a name and boards. Optionally the proxy header above.

Other settings (`BOARD_DATA`, `BOARD_CALLBACK_HOSTS`, `BOARD_RATE_LIMIT`, `PORT`) keep working defaults.

## What changes from today

| Today | Proposed |
| --- | --- |
| MCP at `/api/mcp` and `/api/p/<board>/mcp` | `/mcp` only |
| The page asks for an owner key and keeps it in `localStorage` | A one-time sign-in link, then an `HttpOnly` cookie |
| Keys are `owner` or `agent` | Keys are for agents; people-only actions need a signed-in person |
| `BOARD_OWNER` (a display name) | Your name, from sign-in. Locally the page asks once. |
| `BOARD_TOKENS_FILE`, `BOARD_TOKEN` | Keys, people and sessions in the board's database, under `BOARD_DATA` |
| `BOARD_MCP=1` | MCP is always on (it needs a key anyway) |
| `BOARD_TRUST_PROXY`, `BOARD_ALLOWED_ORIGINS`, nginx's Host header | `BOARD_URL`: the board knows its own address, so it checks Origin against it and trusts the one proxy in front |
| No-key mode on loopback | Unchanged: it's what "no `BOARD_URL`" means |

**Migration.** Nothing is deployed, so this can be a clean break. For anyone already running it:

- **Agent keys** keep their secrets. On first start the board imports `tokens.json` into its database and renames the file `tokens.json.imported`.
- **Owner keys** stop working. Run `npm run signin` once. A board with `BOARD_TOKEN` set prints this at startup.
- **MCP URLs:** change `/api/mcp` or `/api/p/<board>/mcp` to `/mcp`. The old paths answer `410` with the new URL in the error for one release, then go.
- **The page** clears a key left in `localStorage` the first time it loads.

## What this keeps safe

- **Cross-site requests with your cookie:** `SameSite=Strict`, plus the existing Origin check, now against `BOARD_URL`, plus JSON-only writes.
- **A stolen cookie:** it expires in 30 days and you can sign it out from any signed-in browser.
- **A leaked sign-in link:** one use, 15 minutes, stored hashed, and kept out of logs by the `#`.
- **Guessing:** sign-in and key attempts share today's per-IP limit of 30 failures a minute.
- **Agents driving a browser session, or a page driving an agent key:** `/mcp` reads only keys and the page reads only its cookie, so neither door can be used through the other.
- Unchanged: keys hashed at rest and read only from headers, per-key rate limits, the audit log (which now records the person for people's actions, not just "human").

## Choices for you

1. **How you sign in on a hosted board.** A one-time link from the server (proposed: no lasting secret for people, and invites later work the same way), or paste a key once and get the same cookie (one less thing to build, but you keep a long-lived key in a password manager).
2. **The proxy header.** Build `BOARD_IDENTITY_HEADER` now as an opt-in, or leave it for team mode (proposed: leave it; one sign-in path to start).
3. **Where keys live.** In the board's database with people and sessions (proposed: one thing to back up), or keep the hand-editable `tokens.json` beside it.
