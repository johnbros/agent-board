import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { hostedBoard } from './hosted.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/board.js', import.meta.url));

// No token: a board on this machine. A token: a hosted board with an agent key.
async function boot(token) {
  const store = new Store(':memory:', { owner: 'John' });
  if (token) return hostedBoard({ store, keys: { [token]: { name: 'agent' } }, people: { own: 'John' } });
  const server = createBoardServer({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { store, server, url };
}

test('CLI round trip: start, move, owner move, receipt, history', async () => {
  const { server, url, as } = await boot('secret');
  const env = { ...process.env, BOARD_URL: url, BOARD_TOKEN: 'secret', BOARD_PROJECT: `t${Date.now()}` };
  const board = (...a) => run(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...a], { env });
  try {
    let out = await board('start', 'planning');
    assert.match(out.stdout, /BOARD_RUN=r_/);
    const runId = out.stdout.match(/BOARD_RUN=(\S+)/)[1];

    out = await board('move', 'app/a', 'todo', '--title', 'First', '--run', runId);
    assert.match(out.stdout, /app\/a is in todo \(status open\)/);
    out = await board('move', 'app/b', 'todo', '--title', 'Second', '--run', runId);
    out = await board('finish', '--run', runId, '--summary', 'put 2 cards up');
    assert.match(out.stdout, /Finished planning/);

    // John, signed in on the page, moves "Second" to the top.
    const auth = { ...as('own'), 'content-type': 'application/json' };
    const res = await fetch(`${url}/api/p/${env.BOARD_PROJECT}/kanban/move`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ path: 'app/b', to: 'todo', position: 0, note: 'this first' }),
    });
    assert.equal(res.status, 200);

    out = await board('start', 'planning');
    assert.match(out.stdout, /John reordered b "Second" in To do: this first/);

    out = await board('show');
    assert.match(out.stdout, /\*\*To do\*\* \[todo\]: 2 cards/);
    assert.ok(out.stdout.indexOf('app/b') < out.stdout.indexOf('app/a'), out.stdout);
    out = await board('history', 'app/b');
    assert.match(out.stdout, /John reordered/);

    // Only the owner sets the columns.
    const cols = await fetch(`${url}/api/p/${env.BOARD_PROJECT}/kanban/columns`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ columns: ['todo', 'doing', 'review', 'done'] }),
    });
    assert.equal(cols.status, 200);
    assert.deepEqual((await cols.json()).columns.map((c) => c.name), ['todo', 'doing', 'review', 'done']);

    // A second start of a role takes over from its last run here, so a run nobody finished doesn't get in the way.
    out = await board('start', 'planning');
    const latest = out.stdout.match(/BOARD_RUN=(\S+)/)[1];
    out = await board('move', 'app/a', 'todo', '--json');
    assert.equal(JSON.parse(out.stdout).card.path, 'app/a');
    // Two roles open: finish needs to be told which one.
    await board('start', 'dev');
    await assert.rejects(board('finish'), /more than one role are open/);
    out = await board('finish', '--role', 'dev');
    assert.match(out.stdout, /Finished dev/);
    out = await board('finish');
    assert.match(out.stdout, new RegExp(`Finished planning run ${latest}`));
  } finally {
    server.close();
  }
});

test('a hosted board asks for a key or a sign-in', async () => {
  const { server, url, as } = await boot('secret');
  try {
    assert.equal((await fetch(`${url}/api/projects`)).status, 401);
    assert.equal((await fetch(`${url}/api/projects`, { headers: as('own') })).status, 200);
    assert.equal((await fetch(`${url}/api/projects`, { headers: { cookie: as('own').cookie + 'x' } })).status, 401);
    assert.equal((await fetch(`${url}/api/projects`, { headers: { authorization: 'Bearer nope!' } })).status, 401);
    assert.equal((await fetch(`${url}/api/projects`, { headers: { authorization: 'Bearer secret' } })).status, 200);
    assert.equal((await fetch(`${url}/api/projects?token=secret`)).status, 401);
    assert.equal((await fetch(`${url}/`)).status, 200);
  } finally {
    server.close();
  }
});

test('stream pings when the project changes', async () => {
  const { store, server, url } = await boot();
  try {
    const res = await fetch(`${url}/api/p/demo/stream`);
    const reader = res.body.getReader();
    await reader.read(); // retry line
    store.moveCard('demo', { path: 'a', title: 'A', to: 'todo' });
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /event: change/);
    await reader.cancel();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('bad requests get clear errors', async () => {
  const { server, url } = await boot();
  try {
    let res = await fetch(`${url}/api/p/demo/kanban/move`, { method: 'POST', body: '{not json' });
    assert.equal(res.status, 400);
    res = await fetch(`${url}/api/p/demo/kanban/move`, { method: 'POST', body: JSON.stringify({ path: 'a' }) });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /to is required/);
    res = await fetch(`${url}/api/p/bad%20name/state`);
    assert.equal(res.status, 400);
    res = await fetch(`${url}/api/p/%E0/state`);
    assert.equal(res.status, 400);
    res = await fetch(`${url}/api/p/demo/runs`, { method: 'POST', body: 'null' });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('ask and tell over HTTP and the CLI', async () => {
  const { store, server, url } = await boot();
  const project = `talk${Date.now()}`;
  const env = { ...process.env, BOARD_URL: url, BOARD_PROJECT: project };
  const board = (...a) => run(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...a], { env });
  const post = (path, b) =>
    fetch(`${url}/api/p/${project}${path}`, { method: 'POST', body: JSON.stringify(b) }).then(async (r) => ({
      status: r.status,
      data: await r.json(),
    }));
  try {
    const ask = await post('/asks', { text: 'Why?', role: 'planning' });
    assert.equal(ask.status, 201);
    const tell = await post('/tells', { text: 'FYI' });
    assert.equal(tell.status, 201);

    let out = await board('start', 'planning');
    assert.match(out.stdout, new RegExp(`\\[${ask.data.message.id}\\] \\(to planning\\) Why\\?`));
    assert.match(out.stdout, /Notes from John/);
    out = await board('answer', String(ask.data.message.id), 'Because', 'reasons');
    assert.match(out.stdout, /Answered/);
    out = await board('ack', String(tell.data.message.id), '--note', 'ok', '--handled');
    assert.match(out.stdout, /Handled/);
    await board('finish');

    const state = await (await fetch(`${url}/api/p/${project}/state`)).json();
    const a = state.messages.find((m) => m.kind === 'ask');
    assert.equal(a.answer, 'Because reasons');
    assert.equal(state.messages.find((m) => m.kind === 'tell').status, 'handled');
    assert.equal((await post('/simulate', {})).status, 404, 'the board never runs agents');
    assert.equal((await post(`/messages/${a.id}/close`, {})).data.message.status, 'closed');
  } finally {
    server.close();
  }
});
