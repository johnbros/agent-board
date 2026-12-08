#!/usr/bin/env node
// Agent-facing CLI. Scheduled runs call this from their shell.
import { readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardApi, envSettings, listBoards } from '../src/client.js';
import { searchText } from '../src/memory-text.js';
import { kanbanLines } from '../src/digest.js';

const HELP = `board: talk to an agent-board server

Usage:
  board start [role] [--name x]   Start a run, as "session" or any role; a new role appears on first
                                  use, and --name tells agents of one role apart. Prints
                                  the digest (the board plus the owner's changes since
                                  this role's last run) and marks those changes as read.
  board show [--json]             Print the board: its columns and the backlog.
  board move <path> <column>      Move a card on the board, like board move lantern/LAN-212 review.
         [--note "text"]          <column> can also be backlog, or off to take it off the board.
         [--before p|--after p]   Put it next to another card, or at --position (0 is the top).
         [--title t]              A title, if the spot isn't in the work tree yet.
  board history <path>            Print a card's moves.
  board answer <id> "text"        Answer a question the owner asked (ids are in the digest).
  board ack <id> [--note "text"]  Acknowledge a note from the owner. Add --handled when
         [--handled]              it no longer needs to be in digests.
  board post --channel c --title t "text"
                                  Start a thread on the message board. Add --to <role>,
                                  --doc <library path>, or --needs-you "what you need"
                                  when you're blocked on the owner, with --urgency
                                  blocking|later, --callback <url> to have the answer
                                  POSTed there, and --callback-body '<json template>'.
  board post --thread <id> "text" Reply in a thread. Add --resolve to close it.
  board doc <path> [file|-]       Write a markdown doc to the library, like
                                  design/gate.md. Reads stdin if no file.
  board finish [--summary "text"] Optional: leave a one-line summary for the feed.

Work memory:
  board work <path> [--title t]   Say what this run works on, like lantern/rc-4.2/LAN-212,
                                  and print its notes, earlier sessions and related posts.
                                  Starts a run as --role (default "session") if none is open.
  board remember --category c "text"
                                  File a note. Add --on <path> for where (default: what this run
                                  last started work on; how-i-work and tools go board-wide),
                                  --title, --lifespan lasting|working, --replaces <note id>.
  board recall "words"            Search notes, docs, posts and the work tree.

Options (or env vars):
  --url      BOARD_URL      default http://localhost:4747
  --token    BOARD_TOKEN    an agent key, if the board is hosted
  --board    BOARD_PROJECT  which board. Optional when the token reaches one board;
                            with several, say which (--project works too)
  --run      BOARD_RUN      run id. Optional when this machine has one open run on the
                            board, or with --role when it has one open run for that role
  --role     BOARD_ROLE     which role's run to use; also who you are when there is no run,
                            and the role "board start" uses when you give none
             BOARD_SOURCE   a label shown on what this machine posts, like "laptop"
  --json                    print raw JSON
`;

function parse(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (name === 'json' || name === 'help' || name === 'handled' || name === 'resolve') opts[name] = true;
      else opts[name] = argv[++i];
    } else args.push(a);
  }
  return { args, opts };
}

const { args, opts } = parse(process.argv.slice(2));
if (!opts.role && process.env.BOARD_ROLE) opts.role = process.env.BOARD_ROLE;
const cmd = args[0];
const url = (opts.url || process.env.BOARD_URL || 'http://localhost:4747').replace(/\/$/, '');
const token = opts.token || process.env.BOARD_TOKEN || '';
const project = opts.board || opts.project || process.env.BOARD_PROJECT || (cmd && !opts.help && cmd !== 'help' ? await onlyBoard() : 'default');

/** With no board named, the one board this token reaches; with several, say which. */
async function onlyBoard() {
  let boards;
  try {
    boards = await listBoards({ url, token });
  } catch {
    return 'default'; // the call that follows says what's wrong
  }
  if (boards.length === 1) return boards[0];
  console.error(`This token reaches ${boards.length} boards: ${boards.join(', ')}. Say which with --board or BOARD_PROJECT.`);
  process.exit(1);
}
// One file per open run, so overlapping runs on one machine don't share an id.
// `~` can't appear in a board or role name, so one board's files never match another's.
const runPrefix = `agent-board-${project}~`;
// Roles can be any name now ("dev work"), so keep them filename-safe.
// The server takes letters, numbers, spaces, _ . - only; `~` never appears, so it separates role and run id.
const roleSlug = (role) => encodeURIComponent(String(role).replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 40));
const runFile = (role, id) => join(tmpdir(), `${runPrefix}${roleSlug(role)}~${id}.run`);

const api = boardApi({ url, token, project, headers: envSettings().headers });

async function openRunFiles() {
  const names = await readdir(tmpdir()).catch(() => []);
  return names.filter((n) => n.startsWith(runPrefix) && n.endsWith('.run'));
}

/** The run to act for: --run, BOARD_RUN, or the one open run this machine knows of. */
async function currentRun({ required = false } = {}) {
  if (opts.run || process.env.BOARD_RUN) return opts.run || process.env.BOARD_RUN;
  let files = await openRunFiles();
  if (opts.role) files = files.filter((n) => n.startsWith(`${runPrefix}${roleSlug(opts.role)}~`));
  if (files.length === 1) return files[0].slice(0, -4).split('~').pop();
  if (files.length > 1) throw new Error('More than one run is open on this machine. Pass --role or --run, or set BOARD_RUN.');
  if (required) throw new Error('No open run. Pass --run or start one first.');
  return undefined;
}

function printBoard(k) {
  console.log(kanbanLines(k).join('\n'));
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  if (!cmd || opts.help) return console.log(HELP);

  if (cmd === 'start') {
    const role = args[1] || opts.role || 'session';
    const out = await api('POST', '/runs', { role, ...(opts.name ? { name: opts.name } : {}) });
    // Finishing is optional, so a new start of a role takes over from that role's last run on this machine.
    for (const f of await openRunFiles()) if (f.startsWith(`${runPrefix}${roleSlug(out.run.role)}~`)) await rm(join(tmpdir(), f), { force: true });
    await writeFile(runFile(out.run.role, out.run.id), out.run.id);
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(out.digest);
    console.log(`\nBOARD_RUN=${out.run.id}`);
    return;
  }

  if (cmd === 'show') {
    const out = await api('GET', '/kanban');
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    printBoard(out);
    return;
  }

  if (cmd === 'move') {
    const [, path, to] = args;
    if (!path || !to) throw new Error('usage: board move <path> <column|backlog|off> [--note "text"]');
    const position = opts.position === undefined ? undefined : Number(opts.position);
    const out = await api('POST', '/kanban/move', {
      run: await currentRun(),
      path, to, note: opts.note, title: opts.title, before: opts.before, after: opts.after, position,
    });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    const c = out.card;
    console.log(`${c.path} is ${c.column === null ? 'off the board' : `in ${c.column === 'backlog' ? 'the backlog' : c.column}`} (status ${c.status}).`);
    if (out.warning) console.log(`note: ${out.warning}`);
    return;
  }

  if (cmd === 'history') {
    const path = args[1];
    if (!path) throw new Error('usage: board history <path>');
    const out = await api('GET', `/kanban/history?path=${encodeURIComponent(path)}`);
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    if (!out.moves.length) return console.log('(no moves yet)');
    for (const m of out.moves) console.log(`${m.at}  ${m.text}`);
    return;
  }

  if (cmd === 'post') {
    const text = args.slice(1).join(' ');
    if (!text) throw new Error('usage: board post --channel <c> --title <t> "text"   or   board post --thread <id> "text"');
    const run = await currentRun({ required: true });
    const ask = { needs_you: opts['needs-you'], urgency: opts.urgency, callback_url: opts.callback, callback_body: opts['callback-body'] };
    const out = opts.thread
      ? await api('POST', `/threads/${encodeURIComponent(opts.thread)}/posts`, { run, text, ...ask, resolve: !!opts.resolve })
      : await api('POST', '/threads', { run, text, channel: opts.channel, title: opts.title, to: opts.to, doc: opts.doc, ...ask });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`Posted in thread ${out.thread.id}: "${out.thread.title}" (#${out.thread.channel})`);
    return;
  }

  if (cmd === 'doc') {
    const path = args[1];
    if (!path) throw new Error('usage: board doc <path.md> [file|-]');
    const body = args[2] && args[2] !== '-' ? await readFile(args[2], 'utf8') : await readStdin();
    const clean = path.replace(/^library\//, '');
    const out = await api('PUT', `/docs/${clean.split('/').map(encodeURIComponent).join('/')}`, { run: await currentRun({ required: true }), body, title: opts.title });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`Wrote library/${out.doc.path} (v${out.doc.version})`);
    return;
  }

  if (cmd === 'answer') {
    const [, id, ...words] = args;
    const text = words.join(' ');
    if (!id || !text) throw new Error('usage: board answer <id> "your answer"');
    const out = await api('POST', `/asks/${encodeURIComponent(id)}/answer`, { text, run: await currentRun(), role: opts.role });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`Answered ask ${out.message.id}`);
    return;
  }

  if (cmd === 'ack') {
    const [, id] = args;
    if (!id) throw new Error('usage: board ack <id> [--note "text"] [--handled]');
    const out = await api('POST', `/tells/${encodeURIComponent(id)}/ack`, {
      note: opts.note,
      handled: !!opts.handled,
      run: await currentRun({ required: true }),
    });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`${opts.handled ? 'Handled' : 'Acknowledged'} note ${out.message.id}`);
    return;
  }

  if (cmd === 'work') {
    const path = args[1];
    if (!path) throw new Error('usage: board work <path> [--title "title"] [--role r] [--name n]');
    let run = await currentRun();
    if (!run) {
      const out = await api('POST', '/runs', { role: opts.role || 'session', ...(opts.name ? { name: opts.name } : {}) });
      await writeFile(runFile(out.run.role, out.run.id), out.run.id);
      run = out.run.id;
      if (!opts.json) console.log(`Started run ${run} as ${out.run.role}.\nBOARD_RUN=${run}\n\n${out.digest}\n\n---\n`);
    }
    const out = await api('POST', '/work/start', { run, path, title: opts.title, kind: opts.kind, via: 'cli' });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(out.text);
    return;
  }

  if (cmd === 'remember') {
    const text = args.slice(1).join(' ');
    if (!text || !opts.category) throw new Error('usage: board remember --category <c> [--on <path>] "text"');
    const replaces = opts.replaces === undefined ? undefined : Number(opts.replaces);
    const out = await api('POST', '/notes', {
      run: await currentRun({ required: true }), text, category: opts.category, on: opts.on, title: opts.title, lifespan: opts.lifespan, replaces,
    });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`Noted [${out.note.id}] in ${out.note.category}, ${out.note.on ? `on ${out.note.on}` : 'board-wide'}`);
    return;
  }

  if (cmd === 'recall') {
    const q = args.slice(1).join(' ');
    if (!q) throw new Error('usage: board recall "words"');
    const out = await api('GET', `/search?q=${encodeURIComponent(q)}`);
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(searchText(out));
    return;
  }

  if (cmd === 'finish') {
    const run = await currentRun({ required: true });
    const out = await api('POST', `/runs/${encodeURIComponent(run)}/finish`, { summary: opts.summary || '' });
    await rm(runFile(out.run.role, out.run.id), { force: true });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`Finished ${out.run.role} run ${out.run.id}`);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run board --help.`);
}

main().catch((err) => {
  console.error(`board: ${err.message}`);
  process.exit(1);
});
