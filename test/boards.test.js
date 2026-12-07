// Several boards behind one server and one MCP connection, keys limited to
// some of them, the headers a connection can send, and keys made from the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { Auth, hashToken, writeTokensFile } from '../src/auth.js';
import { connectMcp } from '../src/mcp-client.js';
import { boardsApi, envSettings } from '../src/client.js';

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'board-boards-'));
  const file = join(dir, 'tokens.json');
  writeTokensFile(file, [
    { name: 'john', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' },
    { name: 'org-owner', scope: 'owner', projects: ['org'], hash: hashToken('org-own'), created: '' },
    { name: 'managers', scope: 'agent', projects: ['org', 'cards'], hash: hashToken('mgr'), created: '' },
    { name: 'devs', scope: 'agent', projects: ['cards'], hash: hashToken('dev'), created: '' },
  ]);
  const store = new Store(':memory:', { owner: 'John' });
  const server = createBoardServer({ store, auth: new Auth({ tokensFile: file, recheckMs: 0 }), mcp: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (headers, method, path, body) => {
    const res = await fetch(`${url}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(typeof headers === 'string' ? { authorization: `Bearer ${headers}` } : headers) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };
  // Three boards; only the owner's key reaches "personal".
  for (const b of ['org', 'cards', 'personal']) await call('own', 'PUT', `/p/${b}/kanban/columns`, { columns: [{ name: 'todo' }, { name: 'done', done: true }] });
  return { store, url, call, close: () => (server.close(), rmSync(dir, { recursive: true, force: true })) };
}

test('one MCP connection reaches the boards its key does, and names the board on every call when there are several', async () => {
  const b = await boot();
  try {
    assert.deepEqual((await b.call('mgr', 'GET', '/projects')).data.projects, ['org', 'cards']);
    assert.deepEqual((await b.call('own', 'GET', '/projects')).data.projects, ['cards', 'org', 'personal']);

    // A key for one board: nothing to choose, and the board needn't be named.
    const dev = await connectMcp({ url: b.url, token: 'dev' });
    assert.match(dev.instructions, /one board, "cards"/);
    assert.match(await dev.call('board_start_work', { on: 'app/LAN-1', title: 'Gate' }), /LAN-1/);
    assert.match(await dev.call('board_move', { to: 'todo' }), /is in todo/);
    assert.match(await dev.read('README.md'), /one board, \*\*cards\*\*/);
    assert.match(await dev.read('kanban.md'), /LAN-1/);
    await assert.rejects(dev.call('board_move', { board: 'org', to: 'todo' }), /No board "org" on this connection. It reaches "cards"/);
    await dev.close();

    // A key for two boards: every tool needs the board, and the files sit under each board's name.
    const mgr = await connectMcp({ url: b.url, token: 'mgr' });
    assert.match(mgr.instructions, /2 boards \("org", "cards"\)/);
    await assert.rejects(mgr.call('board_start_work', { on: 'themes/sync' }), /reaches 2 boards, so say which with board: "org", "cards"/);
    await assert.rejects(mgr.call('board_start_work', { board: 'personal', on: 'x' }), /No board "personal"/);
    assert.match(await mgr.call('board_start_work', { board: 'org', on: 'themes/sync', title: 'Sync everywhere' }), /themes\/sync/);
    assert.match(await mgr.call('board_move', { board: 'org', to: 'todo' }), /is in todo/);
    // A run is per board: starting on org didn't start one on cards.
    await assert.rejects(mgr.call('board_move', { board: 'cards', path: 'app/LAN-2', to: 'todo' }), /No run yet/);
    assert.match(await mgr.call('board_start_work', { board: 'cards', on: 'app/LAN-2', title: 'Hand-off from org' }), /LAN-2/);

    const boards = await mgr.read('boards.md');
    assert.match(boards, /\*\*org\*\*: Todo 1/);
    assert.match(boards, /\*\*cards\*\*/);
    assert.doesNotMatch(boards, /personal/);
    assert.match(await mgr.read('README.md'), /2 boards: \*\*org\*\*, \*\*cards\*\*/);
    assert.match(await mgr.read('org/kanban.md'), /themes\/sync/);
    assert.match(await mgr.call('board_read', { board: 'cards', path: 'kanban.md' }), /LAN-1/);
    const top = await mgr.read('');
    assert.match(top, /- org\//);
    assert.match(top, /- cards\//);
    await assert.rejects(mgr.read('kanban.md'), /put the board first, like "org\/kanban.md"/);
    await mgr.close();

    // The one-board door still works, and still can't reach a board the key doesn't.
    const old = await connectMcp({ url: b.url, token: 'mgr', project: 'cards' });
    assert.match(await old.read('work.md'), /LAN-2/);
    await old.close();

    // A named board reads that board's files; a path is never taken as another board.
    const again = await connectMcp({ url: b.url, token: 'mgr' });
    assert.match(await again.call('board_read', { board: 'cards', path: 'org/kanban.md' }).catch((e) => e.message), /No file "org\/kanban.md"/);
    assert.match(await again.read('Org/kanban.md'), /themes\/sync/);
    await again.close();
    await assert.rejects(connectMcp({ url: b.url, token: 'dev', project: 'org' }), /403|isn't for board org/);
  } finally {
    b.close();
  }
});

test('keys come from Bearer or X-API-Key, never the URL; role and source headers are labels only', async () => {
  const b = await boot();
  try {
    assert.equal((await b.call({ 'x-api-key': 'dev' }, 'GET', '/p/cards/kanban')).status, 200);
    assert.equal((await b.call({}, 'GET', '/p/cards/kanban?token=dev')).status, 401);
    // A role header is the default when a call names none, and a source is kept on the run.
    let r = await b.call({ 'x-api-key': 'dev', 'x-board-role': 'Reviewer', 'x-board-source': 'claude-app' }, 'POST', '/p/cards/runs', {});
    assert.equal(r.status, 201);
    assert.equal(r.data.run.role, 'reviewer');
    assert.equal(r.data.run.source, 'claude-app');
    r = await b.call({ 'x-api-key': 'dev', 'x-board-role': 'reviewer' }, 'POST', '/p/cards/runs', { role: 'qa' });
    assert.equal(r.data.run.role, 'qa');
    // A label grants nothing: an agent key that says it's the owner is still an agent key.
    assert.equal((await b.call({ 'x-api-key': 'dev', 'x-board-role': 'owner' }, 'PUT', '/p/cards/kanban/columns', { columns: [{ name: 'a' }] })).status, 403);
    assert.equal((await b.call({ 'x-api-key': 'dev', 'x-board-source': 'bad;value' }, 'GET', '/p/cards/kanban')).status, 400);

    // Over MCP too: a post from the connection shows where it came from.
    const mcp = await connectMcp({ url: b.url, token: 'dev', headers: { 'x-board-source': 'claude-app' } });
    await mcp.call('board_start_work', { on: 'app/LAN-9' });
    await mcp.call('board_post', { channel: 'dev', title: 'Hello', text: 'From the app' });
    await mcp.close();
    const st = (await b.call('own', 'GET', '/p/cards/state')).data;
    assert.ok(st.runs.some((x) => x.source === 'claude-app' && x.role === 'session'));
    const thread = (await b.call('own', 'GET', `/p/cards/threads/${st.threads[0].id}`)).data.thread;
    assert.equal(thread.posts[0].source, 'claude-app');
    assert.ok(b.store.auditLog({ limit: 50 }).some((a) => a.source === 'claude-app'));
  } finally {
    b.close();
  }
});

test('an owner key for every board makes, rotates and removes keys from the page', async () => {
  const b = await boot();
  try {
    assert.equal((await b.call('mgr', 'GET', '/keys')).status, 403);
    assert.equal((await b.call('org-own', 'GET', '/keys')).status, 403, 'an owner key for some boards can not');
    let r = await b.call('own', 'GET', '/keys');
    assert.equal(r.data.managed, true);
    assert.deepEqual(r.data.keys.map((k) => [k.name, k.scope, k.boards]), [
      ['john', 'owner', '*'],
      ['org-owner', 'owner', ['org']],
      ['managers', 'agent', ['org', 'cards']],
      ['devs', 'agent', ['cards']],
    ]);
    assert.ok(r.data.keys.every((k) => !('hash' in k)));

    r = await b.call('own', 'POST', '/keys', { name: 'claude-app-org', scope: 'agent', boards: ['org'] });
    assert.equal(r.status, 201);
    const key = r.data.token;
    assert.match(key, /^brd_/);
    assert.deepEqual((await b.call(key, 'GET', '/projects')).data.projects, ['org']);
    assert.equal((await b.call(key, 'GET', '/p/cards/kanban')).status, 403);
    assert.equal((await b.call('own', 'POST', '/keys', { name: 'claude-app-org', scope: 'agent' })).status, 409);
    assert.equal((await b.call('own', 'POST', '/keys', { name: 'x', boards: ['no/slash'] })).status, 400);

    const rotated = (await b.call('own', 'POST', '/keys/claude-app-org/rotate')).data.token;
    assert.equal((await b.call(key, 'GET', '/projects')).status, 401);
    assert.equal((await b.call(rotated, 'GET', '/projects')).status, 200);
    assert.equal((await b.call('own', 'DELETE', '/keys/john')).status, 409, "you can't remove the key you're using");
    assert.equal((await b.call('own', 'DELETE', '/keys/claude-app-org')).status, 200);
    assert.equal((await b.call(rotated, 'GET', '/projects')).status, 401);
  } finally {
    b.close();
  }
});

test('BOARD_ROLE and BOARD_SOURCE in the environment become the label headers', async () => {
  const b = await boot();
  try {
    const env = envSettings({ BOARD_URL: b.url, BOARD_TOKEN: 'dev', BOARD_ROLE: 'tester', BOARD_SOURCE: 'laptop' });
    assert.equal(env.project, '');
    const api = boardsApi(env);
    const { run } = await api('POST', '/runs', {}, 'cards');
    assert.equal(run.role, 'tester');
    assert.equal(run.source, 'laptop');
    assert.deepEqual(envSettings({}).headers, {});
  } finally {
    b.close();
  }
});

test('a board named like a folder keeps its folders, and labels and key scopes are checked', async () => {
  const b = await boot();
  try {
    await b.call('own', 'PUT', '/p/work/kanban/columns', { columns: ['todo', { name: 'done', done: true }] });
    // On the one-board door, "work/..." is the board's work tree, not a board called work.
    const one = await connectMcp({ url: b.url, token: 'own', project: 'work', headers: { 'x-board-role': 'planner' } });
    assert.match(await one.call('board_start_work', { on: 'site/launch', title: 'Launch' }), /site\/launch/);
    assert.match(await one.read('work/site/launch.md'), /Launch/);
    await one.close();
    // board_start_work starts as the connection's default role when it names none.
    assert.ok((await b.call('own', 'GET', '/p/work/state')).data.runs.some((r) => r.role === 'planner'));

    // Labels are plain ASCII; an unknown scope is refused rather than guessed.
    assert.equal((await b.call({ 'x-api-key': 'dev', 'x-board-source': 'caf\u00e9' }, 'GET', '/p/cards/kanban')).status, 400);
    assert.equal((await b.call('own', 'POST', '/keys', { name: 'x', scope: 'admin', boards: ['cards'] })).status, 400);
  } finally {
    b.close();
  }
});
