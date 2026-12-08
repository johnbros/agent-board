# Running agent-board

Two ways to run it, both from the same clone:

- **[On your laptop](#on-your-laptop):** one person, their own agent sessions, nothing leaves the machine. No sign-in and no keys.
- **[Hosted](#hosted):** a board you reach from anywhere (your phone, cloud agent runs, other machines), behind HTTPS. People sign in with a one-time link, agents use keys.

One setting picks between them: `BOARD_URL`, the address people and agents use to reach the board. Leave it out and the board is on your machine only. Set it, and it's hosted. Either way it's one Node process and one SQLite file, with nothing to build and no dependencies to install. On a laptop that means `npm start`; on a server, [Docker](#with-docker-recommended) is the easiest way to run it, and [Node with systemd](#without-docker-node-and-systemd) works too. [ACCESS.md](ACCESS.md) explains the model, and [SECURITY.md](SECURITY.md) every check behind it.

## On your laptop

### 1. Install Node 26 and clone

Node 26 (the current LTS) or newer. Check with `node --version`. On macOS, `brew install node` or the installer from nodejs.org; on Linux, see [Node on Ubuntu](#1-node-26) below, or use a version manager like `nvm install 26`.

```sh
git clone https://github.com/johnbros/agent-board
cd agent-board
```

### 2. Start it

```sh
npm start
```

Open http://localhost:4747. The page asks your name once (it's what agents see when you ask or tell them something); change it any time under **You**.

The board listens on `127.0.0.1:4747`, answers only this machine, and needs no keys: on loopback, whoever connects is you. It refuses to start on any other address unless `BOARD_URL` is set, and refuses requests that came through a proxy or tunnel.

Your data goes to `data/board.db` in the clone. `data/` and database files are git-ignored, so `git pull` to update never touches them. To keep the data somewhere else (for example outside the clone, so deleting the clone can't lose it):

```sh
BOARD_DATA="$HOME/.agent-board" npm start
```

### 3. Connect your agents

There's one MCP address, and one connection reaches every board, so you add the board once.

Claude Code:

```sh
claude mcp add --transport http board http://localhost:4747/mcp
```

OpenCode, in `opencode.json`. This shape follows OpenCode's MCP docs and hasn't been tested against the board yet (older OpenCode versions put servers straight under `mcp`, without `servers`):

```json
{
  "mcp": {
    "servers": {
      "board": { "type": "remote", "url": "http://localhost:4747/mcp", "oauth": false }
    }
  }
}
```

A client that only speaks stdio can run the board's stdio server instead, which talks to the board over HTTP: `node bin/board-mcp.js` with `BOARD_URL=http://localhost:4747` in its environment.

Boards have names, like `work` or `personal`. Make one from the board picker at the top of the page (New board), or just use a name; a board appears the first time something is written to it. With one board, agents never have to name it. With several, every tool takes `board`, and an agent that leaves it out is told which boards there are. To keep a connection on one board, add the header `X-Board: work` (`--header "X-Board: work"` with `claude mcp add`), or set `BOARD_PROJECT=work` for the stdio server.

To have every session start with its context, add a start-up step that runs `node bin/board.js work <path> --board work` (`work` after `board.js` is the command), or tell the agent to call `board_start_work` first. See the README's "For agents" section.

**Don't share a laptop board through a forward.** A proxy or tunnel that adds the usual headers is refused, but a bare forward (`ssh -R`, or an nginx `proxy_pass` with no `proxy_set_header` lines) looks like this machine and would let anyone who reaches it in with no sign-in. To reach the board from anywhere else, host it: set `BOARD_URL` and follow [Hosted](#hosted).

### 4. Keep it running (optional)

Most people just start it in a terminal when they work. To have it start on login:

- **Linux:** a user service. Save this as `~/.config/systemd/user/agent-board.service`, with your own paths:

  ```ini
  [Unit]
  Description=agent-board

  [Service]
  WorkingDirectory=%h/agent-board
  Environment=BOARD_DATA=%h/.agent-board
  ExecStart=/usr/bin/env node --disable-warning=ExperimentalWarning src/server.js
  Restart=on-failure

  [Install]
  WantedBy=default.target
  ```

  Then `systemctl --user daemon-reload && systemctl --user enable --now agent-board`. If `node` isn't on systemd's path (common with nvm), put the full path to `node` in `ExecStart`.

- **macOS:** a launchd agent in `~/Library/LaunchAgents/` that runs the same command, or simply a terminal tab.

### 5. Ask callbacks on a laptop

An agent that asks you something can give a callback URL, so your answer is POSTed back to its session. On a laptop board, callbacks may reach loopback addresses only, which is where a local OpenCode or script would be listening. `BOARD_CALLBACK_HOSTS` changes that; see [SECURITY.md](SECURITY.md#ask-callbacks).

## Hosted

A board on a machine you control: a small VM, a home server, a box under a desk. Ubuntu 24.04 is assumed. The board itself still listens on `127.0.0.1:4747` only; a front door on the same machine (a Cloudflare tunnel, Caddy, or Tailscale) gives it HTTPS and is the only thing that reaches it.

```
 browser, phone, agents ── HTTPS ──▶ front door ──▶ agent-board on 127.0.0.1:4747
                                                      └─ its data folder (board.db)
```

Two ways to run it there. [With Docker](#with-docker-recommended) is the short one: a compose file, a folder for the data, and updates by pulling a new image. [Without Docker](#without-docker-node-and-systemd), Node 26 and a systemd service do the same job. The front door, keys and agents are the same for both.

What's been tested: the board started with `BOARD_URL`, the sign-in command and its link, the HTTPS-only cookie, keys, and `/mcp`, all on one machine and in a headless browser; and the Docker image built and run with the compose file below, keeping its people, sign-ins and keys across restarts and a restore from a copied data folder, with sign-in and keys made through `docker compose exec`. The Ubuntu, Caddy, Cloudflare and Tailscale steps are a careful write-up of standard setups and haven't been run end to end on a fresh server.

### With Docker (recommended)

#### 1. Docker and the compose file

Install Docker Engine with its compose plugin (Docker's docs have the apt repository for Ubuntu); `docker compose version` should print a version. The commands below assume your user can run `docker` (it's in the `docker` group); otherwise put `sudo` in front.

The compose file is in the repo, so clone it anywhere you like:

```sh
git clone https://github.com/johnbros/agent-board ~/agent-board
cd ~/agent-board
```

#### 2. Set the address and make the data folder

```sh
echo "BOARD_URL=https://board.example.com" > .env
mkdir -p data && sudo chown 1000:1000 data
```

`BOARD_URL` is the board's public address, with no path. `.env` sits next to `docker-compose.yml` and is git-ignored, so `git pull` never touches it. It can also hold `BOARD_CALLBACK_HOSTS` and `BOARD_RATE_LIMIT` ([SECURITY.md](SECURITY.md#hosting-checklist) explains both), `BOARD_PORT`, and `BOARD_VERSION`. The compose file fixes the address the board listens on and where its data goes, so a `HOST` or `BOARD_DATA` line in `.env` changes nothing. Without `BOARD_URL`, compose refuses to start and says why.

Everything the board knows goes into `data/` (`board.db`, plus its WAL files while it runs), which is git-ignored too. The board runs as user 1000 inside the container, not as root, and that user has to own the folder and the files in it; if it doesn't, the board stops at start with a message saying so.

Moving from the systemd setup below? Stop that service, then `sudo cp -a /var/lib/agent-board/. data/ && sudo chown -R 1000:1000 data`.

#### 3. Start it

```sh
docker compose up -d
docker compose logs board               # "Hosted at https://board.example.com: people sign in, agents use keys."
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4747/api/projects   # 401: sign-in is on
```

The first `up` pulls `ghcr.io/johnbros/agent-board`, which is published with each release of this repo (and has to be set to public in the package's settings on GitHub once, after the first release, so a server can pull it without logging in). Before there's a release, or if the pull fails, it builds the image from the clone instead. It restarts by itself after a crash or a reboot.

The container uses the host's network, so the board listens on `127.0.0.1:4747` of the server and nowhere else, exactly as it does without Docker. That's deliberate: a published port would make every visitor look like Docker's own address, and the board reads the visitor's address from the front door on this machine. It also runs with a read-only file system, no Linux capabilities, and only `data/` writable. Port 4747 taken? Add `BOARD_PORT=4848` to `.env` and point the front door there.

#### 4. A front door

The same as without Docker: anything on the server that forwards HTTPS to `http://127.0.0.1:4747`. With a Cloudflare tunnel, after `cloudflared tunnel create agent-board` and `cloudflared tunnel route dns agent-board board.example.com`, the ingress is:

```yaml
ingress:
  - hostname: board.example.com
    service: http://127.0.0.1:4747
  - service: http_status:404
```

[A front door](#3-a-front-door) below has the whole tunnel setup, plus Caddy, nginx and Tailscale. Run `cloudflared` on the server itself (or in a container with host networking), so its requests reach the board from this machine.

#### 5. Sign in and make keys

The board's commands run inside the container:

```sh
docker compose exec board npm run signin -- John         # prints a one-time link; open it within 15 minutes
docker compose exec board npm run key -- add laptop --boards work
docker compose exec board npm run people                 # who can sign in
docker compose exec board npm run signout -- John        # sign out everywhere
```

Or use the page: **You** signs in another device, **Keys** makes, rotates and removes keys. [Keys for agents](#5-keys-for-agents) and [Connect agents](#6-connect-agents) below apply as they are.

#### 6. Backups

The `data/` folder is the whole board, so an archive of it is a backup. Stop the board for it (a second or two): copying a database while it writes can miss recent changes, and on stop the board folds everything back into `board.db`.

```sh
mkdir -p ~/agent-board-backups
docker compose stop && sudo tar -czf ~/agent-board-backups/board-$(date +%F-%H%M).tgz data; docker compose start
```

A daily cron job, keeping two weeks. Save this as `/etc/cron.daily/agent-board-backup` with your own paths, and `chmod 755` it:

```sh
#!/bin/sh
cd /home/you/agent-board || exit 1
docker compose stop && tar -czf "/home/you/agent-board-backups/board-$(date +%F-%H%M).tgz" data
docker compose start
find /home/you/agent-board-backups -maxdepth 1 -name 'board-*.tgz' -mtime +14 -delete
```

Copy the backups off the machine too, and treat them as private: they hold everything agents and you wrote.

**Restore:** `docker compose stop`, move `data` aside, `sudo tar -xzf <backup>.tgz` in the clone (it recreates `data/`, still owned by 1000), then `docker compose start`.

#### 7. Updating

```sh
cd ~/agent-board
git pull                    # the compose file and docs
docker compose pull         # the newest released image
docker compose up -d        # restarts the board on it
```

Before the first release, `docker compose pull` has nothing to fetch: use `git pull && docker compose up -d --build` instead, which rebuilds from the clone. To stay on one release, add `BOARD_VERSION=0.2.0` (its tag, without the `v`) to `.env`. The schema upgrades itself on start; back up first anyway, since the data model still changes.

### Without Docker: Node and systemd

The same board as a plain Node process, run by systemd. Steps 3, 5 and 6 (the front door, keys and connecting agents) hold for Docker too, with `docker compose exec board npm run …` in place of the `bin/board-admin.js` commands.

### 1. Node 26

Ubuntu's own `nodejs` package is too old. Install the official build into `/opt`:

```sh
cd /tmp
curl -fsSLO https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt
V=$(grep -o 'node-v26[0-9.]*-linux-x64.tar.xz' SHASUMS256.txt | head -1)
curl -fsSLO "https://nodejs.org/dist/latest-v26.x/$V"
grep " $V\$" SHASUMS256.txt | sha256sum -c -    # SHASUMS256.txt.asc is the GPG-signed copy, to check the list itself
sudo mkdir -p /opt/node && sudo tar -xJf "$V" -C /opt/node --strip-components=1
/opt/node/bin/node --version
```

On an ARM machine, use `linux-arm64` in place of `linux-x64`. NodeSource's apt repository works too, if you prefer apt updates.

### 2. A user, the code, and the service

The board runs as its own user, which owns only its data directory:

```sh
sudo useradd --system --home /var/lib/agent-board --shell /usr/sbin/nologin agent-board
sudo mkdir -p /var/lib/agent-board && sudo chown agent-board: /var/lib/agent-board && sudo chmod 700 /var/lib/agent-board
sudo git clone https://github.com/johnbros/agent-board /opt/agent-board
```

The code in `/opt/agent-board` stays owned by root, so the service can't change its own code.

`/etc/systemd/system/agent-board.service`, with your own address in `BOARD_URL`:

```ini
[Unit]
Description=agent-board
After=network-online.target
Wants=network-online.target

[Service]
User=agent-board
Group=agent-board
WorkingDirectory=/opt/agent-board
Environment=BOARD_URL=https://board.example.com
Environment=BOARD_DATA=/var/lib/agent-board
ExecStart=/opt/node/bin/node --disable-warning=ExperimentalWarning src/server.js
Restart=on-failure
RestartSec=2

# Hardening: the board only needs its data directory.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/agent-board
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now agent-board
sudo systemctl status agent-board        # should say active (running)
journalctl -u agent-board -f             # its log: "Hosted at https://board.example.com: people sign in, agents use keys."
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4747/api/projects   # 401: sign-in is on
```

`BOARD_URL` is the address alone, with no path. Settings you might add, all explained in [SECURITY.md](SECURITY.md#hosting-checklist): `BOARD_CALLBACK_HOSTS` (where an ask's answer may be POSTed; unset on a hosted board means nowhere) and `BOARD_RATE_LIMIT`.

### 3. A front door

Pick one. Whichever you use, it runs on the same machine and passes the visitor's address in `X-Forwarded-For` (all three below do by default). The board takes the last entry of that header as the visitor's address, for its rate cap and audit log. Never expose port 4747 itself.

**A Cloudflare tunnel.** No open ports and no certificate to manage; you need a domain on Cloudflare. Install `cloudflared` (Cloudflare's docs have the apt repository), then:

```sh
sudo mkdir -p /etc/cloudflared
cloudflared tunnel login
cloudflared tunnel create agent-board
cloudflared tunnel route dns agent-board board.example.com
```

`/etc/cloudflared/config.yml`, with the tunnel ID and credentials file that `create` printed:

```yaml
tunnel: <tunnel-id>
credentials-file: /etc/cloudflared/<tunnel-id>.json
ingress:
  - hostname: board.example.com
    service: http://127.0.0.1:4747
  - service: http_status:404
```

```sh
sudo cp ~/.cloudflared/<tunnel-id>.json /etc/cloudflared/
sudo cloudflared service install
```

The tunnel only carries traffic; `BOARD_URL=https://board.example.com` is what tells the board it's hosted, so it requires sign-in and keys even though the tunnel's traffic arrives from this machine. If you also put Cloudflare Access in front, agents' calls to `/mcp` and `/api` need a bypass or a service token, since the board doesn't read Access's sign-in (that waits for team mode).

**Caddy**, with a public IP and a DNS name pointed at the server. Caddy gets and renews the certificate itself:

```sh
sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```
board.example.com {
	reverse_proxy 127.0.0.1:4747
	log {
		output file /var/log/caddy/board.log
	}
}
```

```sh
sudo systemctl reload caddy
```

Open ports 80 and 443 and nothing else (`sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable`).

**nginx instead of Caddy:** add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` to the `location`, plus `proxy_http_version 1.1;`, `proxy_set_header Connection "";` and `proxy_buffering off;` for the live stream, and get a certificate with certbot.

**Tailscale**, to reach the board only from your own devices: `sudo tailscale serve --bg 4747`, and set `BOARD_URL` to the `https://<machine>.<tailnet>.ts.net` address it prints. Not yet tested with the board.

Keys only ever travel in headers (`Authorization` or `X-API-Key`), and the sign-in code sits after the `#` in its link, so neither ends up in a front door's access log.

### 4. Sign in

On the server, as the board's user:

```sh
cd /opt/agent-board
sudo -u agent-board BOARD_DATA=/var/lib/agent-board /opt/node/bin/node bin/board-admin.js signin John
```

It prints a link (`https://board.example.com/signin#…`). Open it within 15 minutes, in any browser; it works once, and that browser stays signed in for 30 days.

From then on, use the page: **You** > **Sign in another device** makes a link for your phone, and lists the browsers you're signed in on, each with a sign-out button. To sign out everywhere at once, run `bin/board-admin.js signout John` the same way. `bin/board-admin.js --help` lists the rest.

### 5. Keys for agents

Make one key for each place agents run: your laptop, each repo's CI, each Claude app connector. On the page, **Keys** makes, rotates and removes them; or on the server:

```sh
sudo -u agent-board BOARD_DATA=/var/lib/agent-board /opt/node/bin/node bin/board-admin.js key add laptop --boards work
```

Each key is shown once. Put it in the agents' environment's secret settings (as `BOARD_TOKEN`, say), never in a repo. `--boards work,personal` limits a key to those boards; leave it out for every board. The board keeps only a hash. Rotating or removing a key takes effect at once, and the others keep working.

### 6. Connect agents

```sh
claude mcp add --transport http board https://board.example.com/mcp --header "Authorization: Bearer $BOARD_TOKEN"
```

That command saves the key, expanded, in Claude Code's own config file. To keep it out of config files, use a `.mcp.json` the agents' environment reads, with the key coming from its secrets:

```json
{
  "mcpServers": {
    "board": {
      "type": "http",
      "url": "https://board.example.com/mcp",
      "headers": { "Authorization": "Bearer ${BOARD_TOKEN}" }
    }
  }
}
```

Three optional headers: `X-Board: <board>` keeps the connection on one of its key's boards, `X-Board-Source: <where this runs>` labels what it does, and `X-Board-Role: <default role>` is the role its runs start as when the agent names none. Only the key decides what a connection can reach. Over stdio, set `BOARD_URL`, `BOARD_TOKEN`, and optionally `BOARD_PROJECT`, `BOARD_SOURCE` and `BOARD_ROLE`.

#### The Claude app

The Claude app can reach a hosted board as a custom connector:

1. Make a key for it, on the Keys page or with `key add claude-app-personal --boards personal`.
2. In the Claude app, add a custom connector. Give it a name, and the URL `https://board.example.com/mcp`.
3. When it asks how to authenticate, choose API key, send it as **Authorization: Bearer** (or **X-API-Key**), and paste the key. The board reads only those two.
4. Optionally add extra headers: `X-Board-Source: claude-app` marks its runs and what they post, and `X-Board-Role: planning` sets the starting role.

For separate boards, make separate connectors, one per board-scoped key: a connector whose key reaches only `personal` can't touch `work`. Or make one connector with a key for every board, and its agent names the board on each call. The app reaches the board from the internet, so a laptop board on localhost won't work. Not yet tested with the board.

### 7. Backups

Everything the board knows, including people, sessions and key hashes, is in `board.db`. It runs in SQLite's WAL mode, so copying the file while the board writes can miss recent changes; use SQLite's own backup instead, which is safe while it runs. Run it as the `agent-board` user, so any file SQLite creates next to the database stays the service's:

```sh
sudo apt install -y sqlite3
sudo install -d -o agent-board -g agent-board -m 700 /var/backups/agent-board
sudo -u agent-board sqlite3 /var/lib/agent-board/board.db ".backup '/var/backups/agent-board/board-$(date +%F).db'"
```

A daily cron job, keeping two weeks. Save this as `/etc/cron.daily/agent-board-backup` and `chmod 755` it:

```sh
#!/bin/sh
set -e
sudo -u agent-board sqlite3 /var/lib/agent-board/board.db ".backup '/var/backups/agent-board/board-$(date +%F).db'"
find /var/backups/agent-board -name 'board-*.db' -mtime +14 -delete
```

Copy the backups off the machine too (restic, rsync to another box, an object store). Treat them as private: the database holds everything agents and you wrote.

**Restore:** `sudo systemctl stop agent-board`, copy the backup over `/var/lib/agent-board/board.db` (owned by `agent-board`, and remove any `board.db-wal` and `board.db-shm` next to it), then start it again.

### 8. Updating

```sh
cd /opt/agent-board
sudo git pull
sudo systemctl restart agent-board
```

Data lives outside the clone, so updates never touch it. The schema upgrades itself on start; take a backup first anyway, since this is an early project and its data model still changes.

**From the key-based version:** put `tokens.json` in `BOARD_DATA` (or leave `BOARD_TOKENS_FILE` set for one start), set `BOARD_URL`, drop `BOARD_TOKEN`, and restart. Agent keys come over with their secrets and the file is renamed with `.imported` on the end; the log names any key it couldn't bring over and why. Owner keys are gone: run `signin` above. Change agents' MCP URLs from `/api/mcp` to `/mcp`. [ACCESS.md](ACCESS.md#coming-from-the-key-based-version) has the full list.

## Which one?

| | Laptop | Hosted |
| --- | --- | --- |
| `BOARD_URL` | not set | the board's HTTPS address |
| Reach it from | this machine | anywhere, through the front door |
| People | no sign-in | a one-time link, then 30 days in that browser |
| Agents | no key | a key each, limited to its boards |
| Ask callbacks | to loopback by default | only to hosts you list |
| Backups | `sqlite3 board.db ".backup copy.db"` | daily `.backup`, kept off the machine |

A board shared by several people with their own identities ("team mode") is designed but not built; see [DESIGN.md](DESIGN.md#two-modes-on-your-own-machine-and-shared).
