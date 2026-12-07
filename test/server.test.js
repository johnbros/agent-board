import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/board.js', import.meta.url));

async function boot(token) {
  const store = new Store(':memory:', { owner: 'John' });
  const server = createBoardServer({ store, token });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { store, server, url };
}

test('CLI round trip: start, plan, human move, receipt', async () => {
  const { server, url } = await boot('secret');
  const env = { ...process.env, BOARD_URL: url, BOARD_TOKEN: 'secret', BOARD_PROJECT: `t${Date.now()}` };
  const board = (...a) => run(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...a], { env });
  try {
    let out = await board('start', 'planning');
    assert.match(out.stdout, /BOARD_RUN=r_/);
    const runId = out.stdout.match(/BOARD_RUN=(\S+)/)[1];

    const plan = JSON.stringify([
      { key: 'a', title: 'First' },
      { key: 'b', title: 'Second' },
    ]);
    const child = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'plan', '-', '--run', runId], { env });
    child.stdin.end(plan);
    const planOut = await new Promise((resolve, reject) => {
      let s = '';
      child.stdout.on('data', (d) => (s += d));
      child.on('exit', (code) => (code === 0 ? resolve(s) : reject(new Error(`exit ${code}`))));
    });
    assert.match(planOut, /1\. First/);

    out = await board('finish', '--run', runId, '--summary', 'posted 2');
    assert.match(out.stdout, /Finished planning/);

    // Human moves "Second" to the top over HTTP.
    const auth = { authorization: 'Bearer secret', 'content-type': 'application/json' };
    const state = await (await fetch(`${url}/api/p/${env.BOARD_PROJECT}/state`, { headers: auth })).json();
    const second = state.plan.find((it) => it.key === 'b');
    const res = await fetch(`${url}/api/p/${env.BOARD_PROJECT}/items/${second.id}/move`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ to: 0 }),
    });
    assert.equal(res.status, 200);

    out = await board('start', 'planning');
    assert.match(out.stdout, /John moved "Second" from #2 to #1/);

    out = await board('show');
    assert.match(out.stdout, /1\. Second \[b\] \(pinned\)/);

    // Two open runs: finish needs to be told which one.
    await board('start', 'dev');
    await assert.rejects(board('finish'), /More than one run is open/);
    out = await board('finish', '--role', 'dev');
    assert.match(out.stdout, /Finished dev/);
    out = await board('finish');
    assert.match(out.stdout, /Finished planning/);
  } finally {
    server.close();
  }
});

test('token is required when set', async () => {
  const { server, url } = await boot('secret');
  try {
    assert.equal((await fetch(`${url}/api/projects`)).status, 401);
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
    store.pushPlan('demo', { role: 'planning', items: [{ key: 'a', title: 'A' }] });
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
    let res = await fetch(`${url}/api/p/demo/plan`, { method: 'PUT', body: '{not json' });
    assert.equal(res.status, 400);
    res = await fetch(`${url}/api/p/demo/plan`, { method: 'PUT', body: JSON.stringify({ items: [{ key: 'a' }] }) });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /key and a title/);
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

test('ask, tell and simulate over HTTP and the CLI', async () => {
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
    assert.equal(state.simulated, false);
    assert.equal((await post('/simulate', {})).status, 404);
    assert.equal((await post(`/messages/${a.id}/close`, {})).data.message.status, 'closed');
  } finally {
    server.close();
  }
});
