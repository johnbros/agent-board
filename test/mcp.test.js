import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { hostedBoard } from './hosted.js';
import { boardApi } from '../src/client.js';
import { createMcpServer, TOOLS } from '../src/mcp.js';

const bin = fileURLToPath(new URL('../bin/board-mcp.js', import.meta.url));

async function boot() {
  const store = new Store(':memory:', { owner: 'John' });
  const { server: http, url } = await hostedBoard({ store, keys: { secret: { name: 'agent' } } });
  const project = `m${Math.random().toString(36).slice(2, 8)}`;
  const api = boardApi({ url, token: 'secret', project });
  const mcp = createMcpServer({ api, now: () => store.now().getTime() });
  let id = 0;
  const rpc = async (method, params) => {
    const res = await mcp.handle({ jsonrpc: '2.0', id: ++id, method, params });
    if (res.error) throw Object.assign(new Error(res.error.message), { code: res.error.code });
    return res.result;
  };
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    return { text: r.content[0].text, isError: !!r.isError };
  };
  return { store, http, url, project, mcp, rpc, call, close: () => http.close() };
}

test('handshake: initialize, instructions, tools and server/discover fallback', async () => {
  const b = await boot();
  try {
    const init = await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.match(init.instructions, /README\.md/);
    assert.ok(init.capabilities.tools && init.capabilities.resources);

    const unknown = await b.rpc('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(unknown.protocolVersion, '2025-11-25', 'answers with our newest version');

    const { tools } = await b.rpc('tools/list');
    assert.deepEqual(
      tools.map((t) => t.name),
      ['board_read', 'board_start_work', 'board_remember', 'board_recall', 'board_work_item', 'board_link', 'board_unlink', 'board_edit', 'board_delete', 'board_restore', 'board_propose', 'board_start_run', 'board_move', 'board_answer', 'board_ack', 'board_post', 'board_write_doc', 'board_finish_run'],
    );
    for (const t of TOOLS) assert.ok(t.description.length < 300, `${t.name} keeps its description short; details live in the docs`);

    // Modern clients probe with server/discover first; an error tells them to fall back to initialize.
    await assert.rejects(b.rpc('server/discover', {}), (e) => e.code === -32601);
    assert.equal(await b.mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  } finally {
    b.close();
  }
});

test('the file tree: README first, docs, listings and live views', async () => {
  const b = await boot();
  try {
    b.store.humanMessage(b.project, 'ask', { text: 'Why is the theme low?', role: 'planning' });
    b.store.startRun(b.project, 'planning');

    const { resources } = await b.rpc('resources/list');
    const names = resources.map((r) => r.name);
    assert.equal(names[0], 'README.md');
    for (const n of ['kanban.md', 'kanban.json', 'run.md', 'feed.md', 'runs.md', 'inbox/planning.md', 'messages/1.md', 'docs/kanban.md'])
      assert.ok(names.includes(n), `lists ${n}`);
    assert.ok(resources.every((r) => r.uri === `board://${r.name}` && r.description));

    const readme = await b.rpc('resources/read', { uri: 'board://README.md' });
    assert.match(readme.contents[0].text, /board_start_run/);

    const top = await b.call('board_read', { path: '' });
    assert.match(top.text, /- README\.md  Start here/);
    assert.match(top.text, /- inbox\/  Open questions/);
    assert.match((await b.call('board_read', { path: 'docs' })).text, /kanban\.md/);
    assert.match((await b.call('board_read', { path: 'inbox/planning.md' })).text, /\[1\] \(to planning\) Why is the theme low\?/);
    assert.match((await b.call('board_read', { path: 'inbox/dev.md' })).text, /Nothing open/);
    assert.match((await b.call('board_read', { path: '/messages/1.md' })).text, /Question 1 from John/);

    const missing = await b.call('board_read', { path: 'nope.md' });
    assert.ok(missing.isError);
    assert.match((await b.call('board_read', { path: '../package.json' })).text, /No "\.\."/);
    await assert.rejects(b.rpc('resources/read', { uri: 'board://nope.md' }), (e) => e.code === -32002);
  } finally {
    b.close();
  }
});

test('a whole run through the tools: start, answer, ack, move cards, finish', async () => {
  const b = await boot();
  try {
    const ask = b.store.humanMessage(b.project, 'ask', { text: 'What first?' });
    const tell = b.store.humanMessage(b.project, 'tell', { text: 'The server has 16 GB.', role: 'planning' });

    const early = await b.call('board_move', { path: 'a', to: 'todo' });
    assert.ok(early.isError);
    assert.match(early.text, /board_start_run/);

    const digest = await b.call('board_start_run', { role: 'Planning' });
    assert.match(digest.text, /# Board digest for planning/);
    assert.match(digest.text, /board_answer tool/, 'the digest names the tools, not the CLI');
    assert.doesNotMatch(digest.text, /board answer <id>/);
    assert.match(digest.text, new RegExp(`\\[${tell.id}\\] \\(for planning\\) The server has 16 GB`));
    assert.match((await b.call('board_read', { path: 'run.md' })).text, /role: planning/);

    assert.match((await b.call('board_answer', { id: ask.id, text: 'The gate.' })).text, /Answered question/);
    assert.match((await b.call('board_ack', { id: tell.id, note: 'Sized tables for it', handled: true })).text, /Handled note/);

    assert.match((await b.call('board_move', { path: 'lantern/1', title: 'Gate', to: 'backlog' })).text, /lantern\/1 is in the backlog \(status open\)/);
    await b.call('board_move', { path: 'lantern/2', title: 'Memory', to: 'todo' });
    // With no path, the card is what this run started work on.
    await b.call('board_start_work', { on: 'lantern/1' });
    assert.match((await b.call('board_move', { to: 'doing', note: 'on it' })).text, /lantern\/1 is in doing/);
    const k = (await b.call('board_read', { path: 'kanban.md' })).text;
    assert.match(k, /\*\*Doing\*\* \[doing\]: 1 card\n  - lantern\/1: Gate/);
    assert.match(k, /board_move/);
    assert.match((await b.call('board_read', { path: 'work/lantern/1.md' })).text, /Moves on the board[\s\S]*on it/);
    assert.match((await b.call('board_move', { path: 'lantern/1', to: 'done' })).text, /status done/);
    const bad = await b.call('board_move', { path: 'lantern/1', to: 'review' });
    assert.ok(bad.isError);
    assert.match(bad.text, /todo, doing, done/);

    const msg = await b.call('board_read', { path: `messages/${ask.id}.md` });
    assert.match(msg.text, /## Answer \(planning, /);
    assert.match(msg.text, /The gate\./);

    assert.match((await b.call('board_finish_run', { summary: 'Ranked 2' })).text, /Finished planning run r_/);
    assert.match((await b.call('board_read', { path: 'runs.md' })).text, /last active .*: Ranked 2/);
    assert.match((await b.call('board_read', { path: 'feed.md' })).text, /Planning finished: Ranked 2/);

    const state = b.store.state(b.project);
    assert.equal(state.messages.find((m) => m.id === ask.id).answeredBy, 'planning');
    assert.deepEqual(state.kanban.columns.find((c) => c.name === 'done').cards.map((c) => c.path), ['lantern/1']);
  } finally {
    b.close();
  }
});

test('nothing needs closing: a run shows its last activity, and a new run starts past a forgotten one', async () => {
  const b = await boot();
  let t = Date.parse('2026-12-08T12:00:00Z');
  b.store.now = () => new Date(t);
  try {
    await b.call('board_start_run', { role: 'dev' });
    const first = b.store.state(b.project).runs[0];
    assert.equal(first.lastAt, '2026-12-08T12:00:00.000Z', 'starting counts as activity');

    t += 5 * 60_000;
    await b.call('board_move', { path: 'lantern/1', title: 'Gate', to: 'todo' });
    assert.equal(b.store.state(b.project).runs[0].lastAt, '2026-12-08T12:05:00.000Z', 'a write counts');

    t += 5 * 60_000;
    await b.call('board_recall', { query: 'gate' });
    assert.equal(b.store.state(b.project).runs[0].lastAt, '2026-12-08T12:10:00.000Z', 'a read-only call counts too');
    assert.equal(b.store.state(b.project).runs[0].finishedAt, null, 'and nothing closed it');
    const audit = b.store.auditLog({ projects: '*', limit: 200 });
    assert.ok(audit.some((e) => e.path === '/kanban/move'), 'writes are audited');
    assert.ok(!audit.some((e) => e.path.endsWith('/seen')), 'the ping stays out of the audit log');

    // The agent never finished. Another start just starts a fresh run.
    const again = await b.call('board_start_run', { role: 'dev' });
    assert.ok(!again.isError, again.text);
    assert.match(again.text, /# Board digest for dev/);
    assert.notEqual(b.store.state(b.project).runs[0].id, first.id);
    const runs = (await b.call('board_read', { path: 'runs.md' })).text;
    assert.match(runs, /last active 2026-12-08T12:10/);
    assert.doesNotMatch(runs, /still open/);
    assert.doesNotMatch((await b.call('board_read', { path: 'run.md' })).text, /Finish with/);
  } finally {
    b.close();
  }
});

test('board errors come back as tool errors, and a dead board says where it looked', async () => {
  const b = await boot();
  try {
    await b.call('board_start_run', { role: 'dev' });
    const bad = await b.call('board_move', { path: 'nope', to: 'off' });
    assert.ok(bad.isError);
    assert.match(bad.text, /404/);
  } finally {
    b.close();
  }
  const dead = createMcpServer({ api: boardApi({ url: 'http://127.0.0.1:9' }) });
  const res = await dead.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_start_run', arguments: { role: 'dev' } } });
  assert.ok(res.result.isError);
  assert.match(res.result.content[0].text, /Can't reach the board at http:\/\/127\.0\.0\.1:9/);
});

test('stdio: newline-delimited JSON-RPC through the real binary', async () => {
  const b = await boot();
  const child = spawn(process.execPath, [bin], {
    env: { ...process.env, BOARD_URL: b.url, BOARD_TOKEN: 'secret', BOARD_PROJECT: b.project },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const lines = [];
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    child.stdin.write('not json\n');
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board_start_run', arguments: { role: 'qa' } } });
    child.stdin.end();
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 0, 'exits when stdin closes');
    assert.equal(lines.length, 3, 'nothing but responses on stdout');
    assert.equal(lines.find((l) => l.id === 1).result.serverInfo.name, 'agent-board');
    assert.equal(lines.find((l) => l.id === null).error.code, -32700);
    assert.match(lines.find((l) => l.id === 2).result.content[0].text, /Board digest for qa/);
  } finally {
    child.kill();
    b.close();
  }
});

test('review fixes: odd roles, docs without a board, stuck finish, bad arguments', async () => {
  const b = await boot();
  try {
    b.store.humanMessage(b.project, 'tell', { text: 'Line one\nline two', role: 'code review' });
    b.store.startRun(b.project, 'code review');
    const { resources } = await b.rpc('resources/list');
    const inbox = resources.find((r) => r.name.startsWith('inbox/code'));
    assert.equal(inbox.uri, 'board://inbox/code%20review.md');
    const read = await b.rpc('resources/read', { uri: inbox.uri });
    assert.match(read.contents[0].text, /Line one \/ line two/);

    await assert.rejects(b.rpc('tools/call', { name: 'constructor', arguments: {} }), (e) => e.code === -32602);

    const run = await b.call('board_start_run', { role: 'dev' });
    const runId = run.text.match(/run (r_\w+)/)[1];
    const tell = b.store.humanMessage(b.project, 'tell', { text: 'x', role: 'dev' });
    await b.call('board_ack', { id: tell.id, handled: 'false' });
    assert.equal(b.store.messageById(b.project, tell.id).status, 'open', 'only a real true marks it handled');
    assert.match((await b.call('board_answer', { id: 'abc', text: 'x' })).text, /id must be the number/);
    assert.match((await b.call('board_move', { path: 'a' })).text, /to is required/);
    assert.match((await b.call('board_move', { path: 'a', to: 'todo', position: -1 })).text, /position is 0/);

    b.store.finishRun(b.project, runId, 'finished elsewhere');
    assert.match((await b.call('board_finish_run', { summary: 'again' })).text, /already finished/);
    assert.ok(!(await b.call('board_start_run', { role: 'dev' })).isError, 'not stuck after that');
  } finally {
    b.close();
  }
  const dead = createMcpServer({ api: boardApi({ url: 'http://127.0.0.1:9' }) });
  const res = await dead.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_read', arguments: { path: 'README.md' } } });
  assert.match(res.result.content[0].text, /board_start_run/, 'docs read even when the board is down');
  assert.equal((await dead.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: null })).result.serverInfo.name, 'agent-board');
});

test('edit, delete and restore through the tools', async () => {
  const b = await boot();
  try {
    await b.call('board_start_work', { on: 'lantern/LAN-1', title: 'First' });
    const noted = await b.call('board_remember', { text: 'Tokens cache 10 min.', category: 'gotcha' });
    const id = Number(noted.text.match(/\[(\d+)\]/)[1]);

    let r = await b.call('board_edit', { ref: `note:${id}`, text: 'Tokens cache 15 min.' });
    assert.match(r.text, /Edited note \[\d+\] \(gotcha, on lantern\/LAN-1\)/);
    r = await b.call('board_edit', { ref: 'lantern/LAN-1', summary: 'Fixed in 4.2', to: 'lantern/rc-4.2/LAN-1' });
    assert.match(r.text, /Updated lantern\/LAN-1\. Moved it to lantern\/rc-4\.2\/LAN-1\./);
    r = await b.call('board_edit', { ref: 'thread:1', text: 'x' });
    assert.equal(r.isError, true);
    assert.match(r.text, /doesn't take text/);

    await b.call('board_post', { channel: 'dev', title: 'Plan', text: 'first' });
    r = await b.call('board_read', { path: 'threads/1.md' });
    assert.match(r.text, /\[post 1\]/);
    await b.call('board_edit', { ref: 'post:1', text: 'first, revised' });
    r = await b.call('board_read', { path: 'threads/1.md' });
    assert.match(r.text, /\[post 1\] \(edited /);

    await b.call('board_work_item', { path: 'lantern/LAN-2' });
    await b.call('board_work_item', { path: 'lantern/LAN-3' });
    await b.call('board_link', { from: 'lantern/LAN-2', type: 'blocks', to: 'lantern/LAN-3' });
    r = await b.call('board_edit', { ref: 'link:1', to: 'lantern/rc-4.2/LAN-1' });
    assert.equal(r.text, 'Link 1 is now lantern/LAN-2 blocks lantern/rc-4.2/LAN-1. What it was is kept in its history.');

    r = await b.call('board_delete', { ref: 'lantern/rc-4.2', reason: 'release cancelled' });
    assert.match(r.text, /Deleted lantern\/rc-4\.2 \(1 item under it, 1 note\)\. It's in the trash as \[trash (\d+)\]/);
    const trashId = Number(r.text.match(/\[trash (\d+)\]/)[1]);
    r = await b.call('board_read', { path: 'trash.md' });
    assert.match(r.text, /\[trash \d+\] lantern\/rc-4\.2: lantern\/rc-4\.2 \(1 item under it, 1 note\)\. Deleted by Session at .*: release cancelled/);
    r = await b.call('board_restore', { id: trashId });
    assert.equal(r.text, 'Restored lantern/rc-4.2.');
    r = await b.call('board_read', { path: 'work/lantern/rc-4.2/LAN-1.md' });
    assert.match(r.text, /Tokens cache 15 min/);
  } finally {
    b.close();
  }
});
