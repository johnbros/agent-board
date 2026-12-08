# Access: who gets in, how, and to what

Status: built, December 8, 2026. [HOSTING.md](HOSTING.md) has the setup step by step, and [SECURITY.md](SECURITY.md) the details behind each check.

The short version: **people sign in, agents use keys, and both reach only their boards.** The page never asks for a key, and the MCP door never takes a sign-in.

## Why it changed

Before this, people and agents got in the same way, by holding a key. You pasted an "owner key" into the page, which kept it where any script on the page could read it. `BOARD_OWNER` looked like it made you the owner but was only a display name. Agents had two MCP URLs that did the same thing. And a hosted board took five settings (`BOARD_TOKENS_FILE`, `BOARD_MCP`, `BOARD_TRUST_PROXY`, `BOARD_ALLOWED_ORIGINS`, `BOARD_OWNER`) that each had to line up.

## The three layers

Each layer answers one question and knows nothing about the others.

| Layer | Question | Answer |
| --- | --- | --- |
| 1. Where it listens | Who can reach the port at all? | **Local:** this machine only. **Hosted:** your HTTPS proxy or tunnel, which is the only thing that can reach it. One setting, `BOARD_URL`, picks hosted. |
| 2. Who you are | A person or an agent? | **People** sign in in a browser and get a session cookie. **Agents** send a key in a header. |
| 3. What you reach | Which boards? | Every person and every key has a list of boards, or "all boards". That list is the only thing that limits access. |

Inside a board, the one line that stays is people versus agents: setting columns, asking, telling, managing keys and emptying the trash are things people do. Agents work the board, and can revise or delete what agents wrote but not what people wrote. That's the same line the old owner and agent keys drew, now drawn by how you got in instead of by which key you hold.

## Routes

One process, one address:

| Path | What | Who |
| --- | --- | --- |
| `/` | The page | Anyone can load it; on a hosted board it shows how to sign in until you do. |
| `/signin#<code>` | The page, which trades the link's code for a session | People |
| `/api/...` | What the page calls | People (cookie). Also agents' keys, for the CLI and the stdio MCP server. |
| `/mcp` | MCP for agents | Agents (key) |
| `/healthz` | Up or not | Anyone |

**One MCP URL.** The key decides the boards. A key for one board only ever sees that board, and the agent never names it. A key for several boards names one on each call. To keep one connection on one of its key's boards, send `X-Board: <board>`; it narrows a key, never widens one. `/api/mcp` and `/api/p/<board>/mcp` answer `410` with the new address.

## People: signing in

- **First time.** On the machine running the board: `npm run signin -- alex`. It prints a link that works once, for 15 minutes. Open it and you're signed in as Alex in that browser for 30 days. Run it again any time for another browser.
- **Another device.** On a signed-in page, **You** > **Sign in another device** makes the same kind of link. The device it signs in stays signed in no longer than the one that made the link would, so a stolen cookie can't keep renewing itself.
- **Signing out.** **You** lists your signed-in browsers; sign any of them out. `npm run signout -- alex` on the machine signs out every one at once. No key to rotate.
- **Locked out of every browser.** Run `npm run signin` on the machine again.
- **Later, for a team:** an admin invites someone from the page. An invite is the same one-time link, made for a name and a list of boards.

The session is a random value in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie scoped to `BOARD_URL` (named `__Host-board_session` on HTTPS), stored hashed in the board's database. Page scripts can't read it. The link's code sits after the `#`, so it never reaches proxy or server logs; the page sends it in a POST.

**Later, with team mode: trust your proxy's sign-in.** If you already put the board behind something that signs people in (Cloudflare Access, Tailscale, oauth2-proxy), `BOARD_IDENTITY_HEADER` names the header it sets, like `Tailscale-User-Login`, and the board signs in the person whose email matches. It would be off by default, nothing would assume a particular proxy, and it would only be read on a hosted board listening on loopback, where the proxy is the only way in. Not built yet.

**Later still:** passkeys, so a device can sign in with no link. OAuth stays parked; the Claude app's connector already takes an API key.

## Agents: keys

- A signed-in person makes keys on the **Keys** page (or `npm run key -- add laptop --boards work` on the machine). Each key has a name and a board list, and is shown once.
- Agents send it as `Authorization: Bearer <key>` or `X-API-Key: <key>`, never in the URL. `X-Board-Role` and `X-Board-Source` stay optional labels.
- One key per place agents run: your laptop, each repo's CI, each Claude app connector. Turning one off doesn't touch the rest.
- Keys are only for agents. There's no owner key any more.
- On a board with no `BOARD_URL`, there are no keys at all: agents connect with nothing.

## Setup

**On your laptop.** No sign-in, no keys. Only this machine can reach it.

```sh
npm start                                                   # http://localhost:4747
claude mcp add --transport http board http://localhost:4747/mcp
```

**Hosted, just you.**

1. Start it with your public address: `BOARD_URL=https://board.example.com npm start` (or the systemd unit in HOSTING.md). It listens on 127.0.0.1:4747.
2. Put HTTPS in front: a Cloudflare tunnel, Caddy (`board.example.com { reverse_proxy 127.0.0.1:4747 }`), or Tailscale. [HOSTING.md](HOSTING.md#3-a-front-door) has each.
3. On the server: `npm run signin -- alex`, and open the link.
4. On the page, **Keys** (or `npm run key -- add <name> --boards <board>`): make one per place agents run, and pick its boards.
5. Connect each agent: `claude mcp add --transport http board https://board.example.com/mcp --header "Authorization: Bearer $BOARD_KEY"`

**Team (later).** Hosted, plus invites from the **People** page, each with a name and boards. Optionally the proxy header above.

Other settings (`BOARD_DATA`, `BOARD_CALLBACK_HOSTS`, `BOARD_RATE_LIMIT`, `PORT`) keep working defaults.

## Coming from the key-based version

| Before | Now |
| --- | --- |
| MCP at `/api/mcp` and `/api/p/<board>/mcp` | `/mcp` only, plus `X-Board` to stay on one board |
| The page asked for an owner key and kept it in `localStorage` | A one-time sign-in link, then an `HttpOnly` cookie |
| Keys were `owner` or `agent` | Keys are for agents; people-only actions need a signed-in person |
| `BOARD_OWNER` (a display name) | Your name, from sign-in. Locally the page asks once (**You**). |
| `BOARD_TOKENS_FILE`, `BOARD_TOKEN`, `bin/board-token.js` | Keys, people and sessions in the board's database, under `BOARD_DATA`; `npm run key` and `npm run signin` |
| `BOARD_MCP=1` | MCP is always on |
| `BOARD_TRUST_PROXY`, `BOARD_ALLOWED_ORIGINS`, nginx's Host header | `BOARD_URL`: the board knows its own address, so it checks Origin against it and trusts the one proxy in front |
| No-key mode on loopback | Unchanged: it's what "no `BOARD_URL`" means |

**Migration.** For anyone who ran the earlier version:

- **Agent keys** keep their secrets. On first start the board imports `tokens.json` (from `BOARD_TOKENS_FILE`, or the data folder) into its database and renames it with `.imported` on the end. It prints any key it couldn't bring over and why: owner keys, keys limited to some roles (make a new one), and entries it can't read.
- **Owner keys** stop working. Run `npm run signin` once. A board started with `BOARD_TOKEN` set refuses to start and says so. Settings that no longer do anything (`BOARD_MCP`, `BOARD_TRUST_PROXY`, `BOARD_ALLOWED_ORIGINS`, `BOARD_OWNER`) get a line at startup.
- **MCP URLs:** change `/api/mcp` to `/mcp`, and `/api/p/<board>/mcp` to `/mcp` with `X-Board: <board>`. The old paths answer `410` with the new URL in the error for now.
- **The page** clears a key left in `localStorage` the first time it loads.

## What this keeps safe

- **Cross-site requests with your cookie:** `SameSite=Strict`, plus the existing Origin check, now against `BOARD_URL`, plus JSON-only writes.
- **A stolen cookie:** it expires in 30 days, can't make a link that outlives it, and you can sign it out from any signed-in browser or with `npm run signout`.
- **A leaked sign-in link:** one use, 15 minutes, stored hashed, and kept out of logs by the `#`.
- **Guessing:** wrong keys, cookies and sign-in codes are capped at 30 a minute per address, so guessing can't fill the audit log. A right one still works; at 256 bits, guessing is no way in, and a cap that also blocked right answers would let anyone sharing your address lock you out.
- **Agents driving a browser session, or a page driving an agent key:** `/mcp` reads only keys, and when a request carries a key the key decides, never a cookie beside it.
- **Cookie writes from elsewhere:** a write with a session cookie needs an Origin that is `BOARD_URL`.
- Unchanged: keys hashed at rest and read only from headers, per-key rate limits, the audit log (which now records the person for people's actions, not just "human").
- **What it trusts behind a proxy:** a hosted board takes the last `X-Forwarded-For` entry, which is what the proxy in front adds. A proxy that doesn't add one makes every visitor share one address for the rate cap, which is only a nuisance.

## Decided

1. **Sign-in:** a one-time link from the server, not a pasted key.
2. **The proxy header:** waits for team mode.
3. **Keys:** in the board's database, with `tokens.json` imported once.
