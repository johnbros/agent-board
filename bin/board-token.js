#!/usr/bin/env node
// Make and manage the board's access tokens. The tokens file keeps only hashes,
// so a new token is printed once and can't be shown again. See docs/SECURITY.md.
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addKey, readTokensFile, removeKey, rotateKey } from '../src/auth.js';

const HELP = `board-token: make and manage agent-board tokens

Usage:
  board-token add <name> --owner [--boards a,b]
  board-token add <name> --agent [--boards a,b]
                          Make a key and print it once. An owner key can do
                          everything on its boards; one for every board also
                          manages keys. An agent key is for the agents you run:
                          they read the board and act as whatever role they say
                          they are, but can't set columns, ask or tell.
  board-token rotate <name>
                          Replace a token's secret, keeping its scope. The old one stops working.
  board-token remove <name>
  board-token list

Options:
  --file   tokens file (or BOARD_TOKENS_FILE), default data/tokens.json
  --boards    limit the key to these boards; default every board (--projects works too)

The server re-reads the file within a few seconds of a change; no restart needed.
`;

const here = dirname(fileURLToPath(import.meta.url));

function parse(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) args.push(a);
    else if (['owner', 'agent', 'help'].includes(a.slice(2))) opts[a.slice(2)] = true;
    else {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = v;
    }
  }
  return { args, opts };
}

const list = (v) => (v === undefined || v === '*' ? '*' : String(v).split(',').map((s) => s.trim()).filter(Boolean));

function main() {
  const { args, opts } = parse(process.argv.slice(2));
  const [cmd, name] = args;
  if (!cmd || opts.help || cmd === 'help') return console.log(HELP);
  const file = opts.file || process.env.BOARD_TOKENS_FILE || join(here, '..', 'data', 'tokens.json');
  const entries = readTokensFile(file);

  if (cmd === 'list') {
    if (!entries.length) return console.log(`No tokens in ${file}`);
    for (const e of entries) {
      const boards = e.projects === '*' ? '*' : e.projects.join(',');
      console.log(`${e.name}  ${e.scope}  boards=${boards}  created=${e.created || '?'}`);
    }
    return;
  }
  if (cmd === 'add') {
    if (!name) throw new Error('Name the key: board-token add <name> --owner|--agent');
    if (!!opts.owner === !!opts.agent) throw new Error('Say --owner or --agent');
    const { token } = addKey(file, { name, scope: opts.owner ? 'owner' : 'agent', projects: list(opts.boards ?? opts.projects) });
    return printToken(name, token, file);
  }
  if (cmd === 'rotate') {
    if (!name) throw new Error('Name the key: board-token rotate <name>');
    return printToken(name, rotateKey(file, name).token, file);
  }
  if (cmd === 'remove') {
    if (!name) throw new Error('Name the key: board-token remove <name>');
    removeKey(file, name);
    return console.log(`Removed ${name}. It stops working within a few seconds.`);
  }
  throw new Error(`Unknown command ${cmd}. Try board-token --help`);
}

function printToken(name, token, file) {
  // The token alone on stdout, so `TOKEN=$(board-token add ...)` works; the rest on stderr.
  console.error(`Token for ${name}, saved as a hash in ${file}. Copy it now; it can't be shown again:`);
  console.log(token);
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
