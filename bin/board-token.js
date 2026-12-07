#!/usr/bin/env node
// Make and manage the board's access tokens. The tokens file keeps only hashes,
// so a new token is printed once and can't be shown again. See docs/SECURITY.md.
import { join, dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkEntry, hashToken, newToken, readTokensFile, writeTokensFile } from '../src/auth.js';

const HELP = `board-token: make and manage agent-board tokens

Usage:
  board-token add <name> --owner [--projects a,b]
  board-token add <name> --agent --roles dev,qa [--projects a,b]
                          Make a token and print it once. Owner tokens can do
                          everything; agent tokens can read and act only as their roles.
  board-token rotate <name>
                          Replace a token's secret, keeping its scope. The old one stops working.
  board-token remove <name>
  board-token list

Options:
  --file   tokens file (or BOARD_TOKENS_FILE), default data/tokens.json
  --projects  limit to these projects; default all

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

const list = (v) => (v === undefined ? '*' : v === '*' ? '*' : String(v).split(',').map((s) => s.trim()).filter(Boolean));

function main() {
  const { args, opts } = parse(process.argv.slice(2));
  const [cmd, name] = args;
  if (!cmd || opts.help || cmd === 'help') return console.log(HELP);
  const file = opts.file || process.env.BOARD_TOKENS_FILE || join(here, '..', 'data', 'tokens.json');
  const entries = readTokensFile(file);
  const find = () => {
    const e = entries.find((t) => t.name === name);
    if (!e) throw new Error(`No token named ${name} in ${file}`);
    return e;
  };

  if (cmd === 'list') {
    if (!entries.length) return console.log(`No tokens in ${file}`);
    for (const e of entries) {
      const roles = e.scope === 'agent' ? ` roles=${e.roles === '*' ? '*' : e.roles.join(',')}` : '';
      const projects = e.projects === '*' ? '*' : e.projects.join(',');
      console.log(`${e.name}  ${e.scope}${roles}  projects=${projects}  created=${e.created || '?'}`);
    }
    return;
  }
  if (cmd === 'add') {
    if (!name) throw new Error('Name the token: board-token add <name> --owner|--agent');
    if (entries.some((t) => t.name === name)) throw new Error(`There's already a token named ${name}. Use rotate to replace it.`);
    if (!!opts.owner === !!opts.agent) throw new Error('Say --owner or --agent');
    const token = newToken();
    const entry = checkEntry({
      name,
      scope: opts.owner ? 'owner' : 'agent',
      roles: opts.agent ? list(opts.roles) : undefined,
      projects: list(opts.projects),
      hash: hashToken(token),
      created: new Date().toISOString(),
    });
    if (entry.scope === 'agent' && opts.roles === undefined) throw new Error('An agent token needs --roles (or --roles "*")');
    mkdirSync(dirname(file), { recursive: true });
    writeTokensFile(file, [...entries, entry]);
    return printToken(name, token, file);
  }
  if (cmd === 'rotate') {
    const e = find();
    const token = newToken();
    e.hash = hashToken(token);
    e.created = new Date().toISOString();
    writeTokensFile(file, entries);
    return printToken(name, token, file);
  }
  if (cmd === 'remove') {
    find();
    writeTokensFile(file, entries.filter((t) => t.name !== name));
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
