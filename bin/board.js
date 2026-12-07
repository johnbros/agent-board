#!/usr/bin/env node
// Agent-facing CLI. Scheduled runs call this from their shell.
import { readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HELP = `board: talk to an agent-board server

Usage:
  board start <role>              Start a run. Prints the digest (the plan plus the
                                  owner's changes since this role's last run) and
                                  marks those changes as read.
  board plan [file|-]             Post your ranked plan (JSON array of
                                  {key, title, role?, link?, detail?}). Reads stdin if no file.
  board show [--json]             Print the current plan.
  board status <key> <status>     Set an item's status: planned, doing, done, dropped.
         [--note "text"]
  board finish [--summary "text"] Finish the run and post its receipt.
  board demo                      Fill the "demo" project with sample data.

Options (or env vars):
  --url      BOARD_URL      default http://localhost:4747
  --token    BOARD_TOKEN    bearer token, if the server has one
  --project  BOARD_PROJECT  default "default"
  --run      BOARD_RUN      run id. Optional when this machine has one open run in the
                            project, or with --role when it has one open run for that role
  --role                    which role's run to use; also who you are when there is no run
  --json                    print raw JSON
`;

function parse(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (name === 'json' || name === 'help') opts[name] = true;
      else opts[name] = argv[++i];
    } else args.push(a);
  }
  return { args, opts };
}

const { args, opts } = parse(process.argv.slice(2));
const cmd = args[0];
const url = (opts.url || process.env.BOARD_URL || 'http://localhost:4747').replace(/\/$/, '');
const token = opts.token || process.env.BOARD_TOKEN || '';
const project = opts.project || process.env.BOARD_PROJECT || (cmd === 'demo' ? 'demo' : 'default');
// One file per open run, so overlapping runs on one machine don't share an id.
const runPrefix = `agent-board-${project}-`;
const runFile = (role, id) => join(tmpdir(), `${runPrefix}${role}-${id}.run`);

async function api(method, path, body) {
  const res = await fetch(`${url}/api/p/${encodeURIComponent(project)}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status}: ${data.error || res.statusText}`);
  return data;
}

async function openRunFiles() {
  const names = await readdir(tmpdir()).catch(() => []);
  return names.filter((n) => n.startsWith(runPrefix) && n.endsWith('.run'));
}

/** The run to act for: --run, BOARD_RUN, or the one open run this machine knows of. */
async function currentRun({ required = false } = {}) {
  if (opts.run || process.env.BOARD_RUN) return opts.run || process.env.BOARD_RUN;
  let files = await openRunFiles();
  if (opts.role) files = files.filter((n) => n.startsWith(`${runPrefix}${opts.role.toLowerCase()}-`));
  if (files.length === 1) return files[0].slice(0, -4).split('-').pop();
  if (files.length > 1) throw new Error('More than one run is open on this machine. Pass --run or set BOARD_RUN.');
  if (required) throw new Error('No open run. Pass --run or start one first.');
  return undefined;
}

function printPlan(plan) {
  if (!plan.length) return console.log('(plan is empty)');
  plan.forEach((it, i) => {
    const tags = [it.pinned ? 'pinned' : '', it.status === 'doing' ? 'in progress' : '', it.role].filter(Boolean);
    console.log(`${i + 1}. ${it.title} [${it.key}]${tags.length ? ` (${tags.join(', ')})` : ''}`);
  });
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  if (!cmd || opts.help) return console.log(HELP);

  if (cmd === 'start') {
    const role = args[1] || opts.role;
    if (!role) throw new Error('usage: board start <role>');
    const out = await api('POST', '/runs', { role });
    await writeFile(runFile(out.run.role, out.run.id), out.run.id);
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(out.digest);
    console.log(`\nBOARD_RUN=${out.run.id}`);
    return;
  }

  if (cmd === 'plan') {
    const src = args[1] && args[1] !== '-' ? await readFile(args[1], 'utf8') : await readStdin();
    const parsed = JSON.parse(src);
    const items = Array.isArray(parsed) ? parsed : parsed.items;
    const out = await api('PUT', '/plan', { run: await currentRun(), role: opts.role, items });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    for (const n of out.notes) console.log(`note: ${n}`);
    printPlan(out.plan);
    return;
  }

  if (cmd === 'show') {
    const out = await api('GET', '/plan');
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    printPlan(out.plan);
    return;
  }

  if (cmd === 'status') {
    const [, key, status] = args;
    if (!key || !status) throw new Error('usage: board status <key> <planned|doing|done|dropped>');
    const out = await api('POST', `/items/by-key/${encodeURIComponent(key)}/status`, {
      status,
      note: opts.note,
      run: await currentRun(),
      role: opts.role,
    });
    if (opts.json) return console.log(JSON.stringify(out, null, 2));
    console.log(`${out.item.title}: ${out.item.status}`);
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

  if (cmd === 'demo') return demo();

  throw new Error(`Unknown command "${cmd}". Run board --help.`);
}

// Sample data shaped like the Cards runs, so the page has something to show.
async function demo() {
  const plan = [
    { key: 'cards#1245', title: 'Finish the front-door gate: Overflow remix flow', role: 'dev' },
    { key: 'cards#1319', title: 'Studio rules editor: inline errors', role: 'dev' },
    { key: 'cards#1416', title: 'Theme pass on the beta site', role: 'dev' },
    { key: 'cards#1374', title: 'Unstick PR for #1241 part 3', role: 'dev' },
    { key: 'lang-corpus', title: 'Raise language corpus pass rate toward 80%', role: 'language' },
    { key: 'overflow-lines', title: 'Get Overflow under 20 lines', role: 'language' },
    { key: 'qa-phones', title: 'Real-phone check of live play', role: 'qa' },
  ];
  let r = await api('POST', '/runs', { role: 'planning' });
  await api('PUT', '/plan', { run: r.run.id, items: plan });
  await api('POST', `/runs/${r.run.id}/finish`, { summary: 'Ranked 7 items; gate work first.' });

  r = await api('POST', '/runs', { role: 'dev' });
  await api('POST', '/items/by-key/cards%231245/status', { run: r.run.id, status: 'doing' });
  console.log(`Demo data is in project "${project}". Open ${url}/#${project}`);
  console.log('A dev run is still running. Try dragging an item, then:');
  console.log(`  BOARD_PROJECT=${project} node bin/board.js start planning`);
}

main().catch((err) => {
  console.error(`board: ${err.message}`);
  process.exit(1);
});
