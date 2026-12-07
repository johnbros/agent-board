# Running agent-board

Two ways to run it, both from the same clone:

- **[On your laptop](#on-your-laptop):** one person, their own agent sessions, nothing leaves the machine. No keys needed.
- **[On an Ubuntu server](#on-an-ubuntu-server):** a board you reach from anywhere (your phone, cloud agent runs, other machines), behind HTTPS, with keys.

Either way it's one Node process and one SQLite file. There's nothing to build and no dependencies to install. [SECURITY.md](SECURITY.md) explains every setting used here and why it's there.

## On your laptop

### 1. Install Node 26 and clone

Node 26 (the current LTS) or newer. Check with `node --version`. On macOS, `brew install node` or the installer from nodejs.org; on Linux, see [Node on Ubuntu](#1-node-26) below, or use a version manager like `nvm install 26`.

```sh
git clone https://github.com/johnbros/agent-board
cd agent-board
```

### 2. Start it

```sh
BOARD_OWNER=Alex npm start
```

Open http://localhost:4747. `BOARD_OWNER` is the name the page and the agents see for you.

The board listens on `127.0.0.1:4747` only, with no keys: anyone who can reach that address is the owner, and on loopback that's just you. It refuses to start on any other address without keys.

Your data goes to `data/board.db` in the clone. `data/`, database files and tokens files are git-ignored, so `git pull` to update never touches them. To keep the data somewhere else (for example outside the clone, so deleting the clone can't lose it):

```sh
BOARD_OWNER=Alex BOARD_DB="$HOME/.agent-board/board.db" npm start
```

### 3. Connect your agents

Claude Code, over stdio (the MCP server runs next to Claude Code and talks to the board over HTTP):

```sh
claude mcp add board -e BOARD_URL=http://localhost:4747 -e BOARD_PROJECT=work -- node "$PWD/bin/board-mcp.js"
```

Or over HTTP, with nothing extra running (start the board with `BOARD_MCP=1`):

```sh
BOARD_MCP=1 BOARD_OWNER=Alex npm start
claude mcp add --transport http board http://localhost:4747/api/p/work/mcp
```

OpenCode takes the same two forms in `opencode.json`. These shapes follow OpenCode's MCP docs and haven't been tested against the board yet (older OpenCode versions put servers straight under `mcp`, without `servers`):

```json
{
  "mcp": {
    "servers": {
      "board": { "type": "remote", "url": "http://localhost:4747/api/p/work/mcp", "oauth": false }
    }
  }
}
```

or, over stdio:

```json
{
  "mcp": {
    "servers": {
      "board": {
        "type": "local",
        "command": ["node", "/path/to/agent-board/bin/board-mcp.js"],
        "environment": { "BOARD_URL": "http://localhost:4747", "BOARD_PROJECT": "work" }
      }
    }
  }
}
```

`work` is the board's name. Use any name; a board appears the first time something is written to it.

To have every session start with its context, add a start-up step that runs `BOARD_PROJECT=work node bin/board.js work <path>` (`work` after `board.js` is the command; the board comes from `BOARD_PROJECT`, or `--project`), or tell the agent to call `board_start_work` first). See the README's "For agents" section.

### 4. Keep it running (optional)

Most people just start it in a terminal when they work. To have it start on login:

- **Linux:** a user service. Save this as `~/.config/systemd/user/agent-board.service`, with your own paths:

  ```ini
  [Unit]
  Description=agent-board

  [Service]
  WorkingDirectory=%h/agent-board
  Environment=BOARD_OWNER=Alex BOARD_MCP=1 BOARD_DB=%h/.agent-board/board.db
  ExecStart=/usr/bin/env node --disable-warning=ExperimentalWarning src/server.js
  Restart=on-failure

  [Install]
  WantedBy=default.target
  ```

  Then `systemctl --user daemon-reload && systemctl --user enable --now agent-board`. If `node` isn't on systemd's path (common with nvm), put the full path to `node` in `ExecStart`.

- **macOS:** a launchd agent in `~/Library/LaunchAgents/` that runs the same command, or simply a terminal tab.

### 5. Ask callbacks on a laptop

An agent that asks you something can give a callback URL, so your answer is POSTed back to its session. On a laptop board (loopback, no keys) callbacks may reach loopback addresses only, which is where a local OpenCode or script would be listening. `BOARD_CALLBACK_HOSTS` changes that; see [SECURITY.md](SECURITY.md#ask-callbacks).

## On an Ubuntu server

This is for a board on a machine you control: a small VM, a home server, a box under a desk. Tested steps are marked; the rest is a careful write-up of a standard setup and hasn't been run end to end on a fresh server. Ubuntu 24.04 is assumed.

What you end up with:

```
 browser, phone, agents ── HTTPS ──▶ Caddy (443) ──▶ agent-board on 127.0.0.1:4747
                                                       └─ /var/lib/agent-board/board.db, tokens.json
```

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

### 2. A user and the code

The board runs as its own user, which owns only its data directory:

```sh
sudo useradd --system --home /var/lib/agent-board --shell /usr/sbin/nologin agent-board
sudo mkdir -p /var/lib/agent-board && sudo chown agent-board: /var/lib/agent-board && sudo chmod 700 /var/lib/agent-board
sudo git clone https://github.com/johnbros/agent-board /opt/agent-board
```

The code in `/opt/agent-board` stays owned by root, so the service can't change its own code.

### 3. Keys

Make one owner key for you, and one agent key for each board's agents (they share it, and each says what it is when it checks in):

```sh
cd /opt/agent-board
sudo -u agent-board BOARD_TOKENS_FILE=/var/lib/agent-board/tokens.json /opt/node/bin/node bin/board-token.js add alex --owner
sudo -u agent-board BOARD_TOKENS_FILE=/var/lib/agent-board/tokens.json /opt/node/bin/node bin/board-token.js add work-agents --agent --projects work
```

Each prints its key once. Put yours in a password manager and the agents' in their environment's secret settings (as `BOARD_TOKEN`), never in a repo. The tokens file keeps only hashes. `rotate <name>` replaces a key, `remove <name>` revokes it, `list` shows names and scopes; the server picks up changes within a few seconds, no restart.

### 4. The service

`/etc/systemd/system/agent-board.service`:

```ini
[Unit]
Description=agent-board
After=network-online.target
Wants=network-online.target

[Service]
User=agent-board
Group=agent-board
WorkingDirectory=/opt/agent-board
Environment=HOST=127.0.0.1 PORT=4747
Environment=BOARD_OWNER=Alex
Environment=BOARD_DB=/var/lib/agent-board/board.db
Environment=BOARD_TOKENS_FILE=/var/lib/agent-board/tokens.json
Environment=BOARD_MCP=1 BOARD_TRUST_PROXY=1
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
journalctl -u agent-board -f             # its log: address, db path, which tokens file
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4747/api/projects   # 401: keys are on
```

Settings you might add, all explained in [SECURITY.md](SECURITY.md#hosting-checklist): `BOARD_CALLBACK_HOSTS` (where an ask's answer may be POSTed; unset on a server means nowhere), `BOARD_RATE_LIMIT`, `BOARD_ALLOWED_ORIGINS`.

### 5. HTTPS in front

Point a DNS name at the server (here `board.example.com`), then install Caddy, which gets and renews the certificate itself:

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

Open ports 80 and 443 and nothing else (`sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable`). Never expose 4747.

The page's live updates send the owner key as `?token=` on `/api/p/<board>/stream` (browsers can't add headers there). An access log records the full URL, so either leave Caddy's access logging off (drop the `log` block above; it's off by default) or keep that log file private.

**nginx instead:** add `proxy_set_header Host $host;` and `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` to the `location`, plus `proxy_http_version 1.1;`, `proxy_set_header Connection "";` and `proxy_buffering off;` for the live stream, and get a certificate with certbot. Without the `Host` line the board refuses the page's own calls.

**No public address?** A Cloudflare Tunnel or Tailscale (with `tailscale serve`) gives you HTTPS with no open ports. Keep the keys on either way.

### 6. Open it and connect agents

Open https://board.example.com and paste your owner key when the page asks for it.

Agents connect with the board's URL and their agent key:

```sh
claude mcp add --transport http board https://board.example.com/api/p/work/mcp --header "Authorization: Bearer $BOARD_TOKEN"
```

That command saves the key, expanded, in Claude Code's own config file. To keep it out of config files, use a `.mcp.json` the agents' environment reads, with the key coming from its secrets:

```json
{
  "mcpServers": {
    "board": {
      "type": "http",
      "url": "https://board.example.com/api/p/work/mcp",
      "headers": { "Authorization": "Bearer ${BOARD_TOKEN}" }
    }
  }
}
```

### 7. Backups

Everything the board knows is in `board.db`. It runs in SQLite's WAL mode, so copying the file while the board writes can miss recent changes; use SQLite's own backup instead, which is safe while it runs:

Run it as the `agent-board` user, so any file SQLite creates next to the database stays the service's:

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

Copy the backups off the machine too (restic, rsync to another box, an object store). Back up `tokens.json` as well, or be ready to issue new keys. Treat both as private: the database holds everything agents and you wrote.

**Restore:** `sudo systemctl stop agent-board`, copy the backup over `/var/lib/agent-board/board.db` (owned by `agent-board`, and remove any `board.db-wal` and `board.db-shm` next to it), then start it again.

### 8. Updating

```sh
cd /opt/agent-board
sudo git pull
sudo systemctl restart agent-board
```

Data lives outside the clone, so updates never touch it. The schema upgrades itself on start; take a backup first anyway, since this is an early project and its data model still changes.

## Which one?

| | Laptop | Ubuntu server |
| --- | --- | --- |
| Reach it from | this machine | anywhere, over HTTPS |
| Keys | none (loopback only) | owner key + agent keys |
| Agents | local sessions | local sessions and cloud runs |
| Ask callbacks | to loopback by default | only to hosts you list |
| Backups | `sqlite3 board.db ".backup copy.db"` | daily `.backup`, kept off the machine |

A board shared by several people with their own identities ("team mode") is designed but not built; see [DESIGN.md](DESIGN.md#two-modes-on-your-own-machine-and-shared).
