#!/usr/bin/env node
// Run this on the machine that runs the board: sign-in links for people, keys
// for agents. It writes to the board's own database, so it works while the
// board runs. See docs/ACCESS.md.
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccessDb, LINK_MINUTES, SESSION_DAYS } from '../src/access.js';
import { boardSite } from '../src/server.js';

const HELP = `board-admin: sign-in links and agent keys for an agent-board server

Usage:
  npm run signin -- <name>        Print a link that signs <name> in on one browser.
                                  It works once, for ${LINK_MINUTES} minutes; the browser stays
                                  signed in for ${SESSION_DAYS} days. Makes the person if new.
  npm run signout -- <name>       Sign every browser of <name> out.
  npm run key -- add <name> [--boards a,b]
                                  Make an agent key and print it once. Without
                                  --boards it reaches every board, now and later.
  npm run key -- rotate <name>    A new secret for a key. The old one stops working.
  npm run key -- remove <name>
  npm run key -- list
  npm run people                  Who can sign in.

Where the board is: BOARD_DATA (default data/ in this folder), or BOARD_DB for
the database file itself, the same as the server. --db <file> also works.
`;

const here = dirname(fileURLToPath(import.meta.url));

function parse(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) args.push(a);
    else if (a === '--help') opts.help = true;
    // Flags from the old board-token command, so its habits get a clear answer.
    else if (a === '--owner' || a === '--agent') opts[a.slice(2)] = true;
    else {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = v;
    }
  }
  return { args, opts };
}

const boardsText = (b) => (b === '*' ? 'every board' : b.join(','));
const list = (v) => (v === undefined || v === '*' ? '*' : String(v).split(',').map((s) => s.trim()).filter(Boolean));
// --boards "$BOARD" with BOARD unset must not make a key for every board.
const err = (...a) => console.error(...a);

function open(opts) {
  const path = opts.db || process.env.BOARD_DB || join(process.env.BOARD_DATA || join(here, '..', 'data'), 'board.db');
  // A typo'd path would make a new, empty board that nothing reads. Say so instead.
  if (!existsSync(path)) throw new Error(`No board database at ${path}. Run this where the board runs, with the same BOARD_DATA (or start the board once first).`);
  return new AccessDb(path);
}

function main() {
  const { args, opts } = parse(process.argv.slice(2));
  const [cmd, sub, name] = args;
  if (!cmd || opts.help || cmd === 'help') return console.log(HELP);
  const db = open(opts);
  try {
    if (cmd === 'signin') {
      if (!sub) throw new Error('Say who: npm run signin -- <your name>');
      // The server records its BOARD_URL when it starts; BOARD_URL here works too.
      const base = db.setting('public_url') || boardSite(process.env.BOARD_URL || '').origin;
      if (!base)
        throw new Error(
          "This board runs on your machine (no BOARD_URL), so there's no sign-in: just open it. " +
            'To host it, start it with BOARD_URL set to its address, then run this again.',
        );
      const person = db.ensurePerson(sub);
      const link = db.makeSignInLink(person.name);
      // The link alone on stdout; the rest on stderr.
      console.log(`${base}/signin#${link.code}`);
      err(`Open that link within ${LINK_MINUTES} minutes, once, to sign ${person.name} in on that browser for ${SESSION_DAYS} days.`);
      err('From a signed-in browser, You > Sign in another device makes more.');
      return;
    }
    if (cmd === 'signout') {
      if (!sub) throw new Error('Say who: npm run signout -- <name>');
      const n = db.endSessions(sub);
      return err(`Signed ${sub} out of ${n} browser${n === 1 ? '' : 's'}.`);
    }
    if (cmd === 'people') {
      const people = db.people();
      if (!people.length) return err('No one yet. npm run signin -- <your name> makes the first person, the admin.');
      for (const p of people) console.log(`${p.name}  ${p.admin ? 'admin' : 'member'}  boards=${boardsText(p.boards)}  since ${p.created.slice(0, 10)}`);
      return;
    }
    if (cmd === 'key') {
      if (sub === 'list') {
        const keys = db.keys();
        if (!keys.length) return err('No keys yet. npm run key -- add <name> --boards <board> makes one.');
        for (const k of keys) console.log(`${k.name}  boards=${boardsText(k.boards)}  made ${k.created.slice(0, 10)}`);
        return;
      }
      if (!name) throw new Error(`Name the key: npm run key -- ${sub || 'add'} <name>`);
      if (sub === 'add') {
        if (opts.owner || opts.scope) throw new Error('Keys are for agents. People sign in: npm run signin -- <name>');
        const { key, token } = db.addKey({ name, boards: list(opts.boards ?? opts.projects) });
        console.log(token);
        return err(`Key ${key.name} for ${boardsText(key.boards)}. It isn't shown again: put it where the agent reads it (BOARD_TOKEN), never in a repo.`);
      }
      if (sub === 'rotate') {
        console.log(db.rotateKey(name).token);
        return err(`New secret for ${name}. The old one has stopped working.`);
      }
      if (sub === 'remove') {
        db.removeKey(name);
        return err(`Removed ${name}. It has stopped working.`);
      }
    }
    throw new Error(`Unknown command: ${args.join(' ')}. Try --help`);
  } finally {
    db.close();
  }
}

try {
  main();
} catch (e) {
  err(e.message);
  process.exit(1);
}
