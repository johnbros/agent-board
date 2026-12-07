import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync as writeFs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { createBoardServer, startupProblem, envOptions } from '../src/server.js';
import { Auth, hashToken, writeTokensFile, RateLimit } from '../src/auth.js';

const run = promisify(execFile);
const tokenCli = fileURLToPath(new URL('../bin/board-token.js', import.meta.url));

function tokensDir() {
  const dir = mkdtempSync(join(tmpdir(), 'board-sec-'));
  return { dir, file: join(dir, 'tokens.json'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

// An owner, an agent key for project "p1", and the old single token.
function setup(extra = {}) {
  const t = tokensDir();
  writeTokensFile(t.file, [
    { name: 'john', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' },
    { name: 'my-dev', scope: 'agent', projects: ['p1'], hash: hashToken('dev'), created: '' },
  ]);
  return { t, auth: new Auth({ token: 'legacy', tokensFile: t.file, recheckMs: 0 }), ...extra };
}

async function boot(opts = {}) {
  const { t, auth } = setup();
  const store = new Store(':memory:', { owner: 'John' });
  const server = createBoardServer({ store, auth, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body, headers = {}) => {
    const res = await fetch(`${url}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
  };
  return { t, auth, store, server, url, call, close: () => (server.close(), t.done()) };
}

test('one agent key acts as whatever role it declares; the owner keeps columns, asks and tells', async () => {
  const b = await boot();
  try {
    // No token, or a wrong one.
    let r = await b.call('', 'GET', '/p/p1/state');
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /^Bearer realm=/);
    assert.equal((await b.call('nope', 'GET', '/p/p1/state')).status, 401);

    // The dev agent reads, starts a dev run, moves cards, finishes.
    assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 200);
    r = await b.call('dev', 'POST', '/p/p1/runs', { role: 'dev' });
    assert.equal(r.status, 201);
    const devRun = r.data.run.id;
    r = await b.call('dev', 'POST', '/p/p1/kanban/move', { run: devRun, path: 'a', title: 'A', to: 'todo' });
    assert.equal(r.status, 200);
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run: devRun, path: 'b', title: 'B', to: 'todo' })).status, 200);
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run: devRun, path: 'a', to: 'doing' })).status, 200);

    // The same key works for any role, new ones included, with optional names.
    r = await b.call('dev', 'POST', '/p/p1/runs', { role: 'Dev Work', name: 'tests' });
    assert.equal(r.status, 201);
    assert.equal(r.data.run.role, 'dev work');
    assert.equal(r.data.run.agent, 'tests');
    const subRun = r.data.run.id;
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run: subRun, path: 'b', to: 'doing' })).status, 200);
    assert.equal((await b.call('dev', 'POST', `/p/p1/runs/${subRun}/finish`, { summary: 'sub done' })).status, 200);
    const feed = (await b.call('dev', 'GET', '/p/p1/state')).data.events.map((e) => e.text);
    assert.ok(feed.some((t) => t.startsWith('Dev work (tests) moved b "B" from To do to Doing')), feed.join('\n'));
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { path: 'a', to: 'done', run: 'r_missing' })).status, 404);

    // Human-only actions stay the owner's: moving with no run is the owner moving.
    r = await b.call('dev', 'POST', '/p/p1/kanban/move', { path: 'b', to: 'todo' });
    assert.equal(r.status, 403);
    assert.match(r.headers.get('www-authenticate'), /insufficient_scope", scope="owner"/);
    for (const [m, path, body] of [
      ['POST', '/p/p1/kanban/move', { path: 'b', to: 'todo' }],
      ['PUT', '/p/p1/kanban/columns', { columns: ['a', 'b'] }],
      ['POST', '/p/p1/asks', { text: 'Why?' }],
      ['POST', '/p/p1/tells', { text: 'Do X' }],
      ['POST', '/p/p1/messages/1/close', {}],
      ['GET', '/audit'],
    ]) {
      assert.equal((await b.call('dev', m, path, body)).status, 403, `${m} ${path}`);
    }
    assert.equal((await b.call('own', 'POST', '/p/p1/kanban/move', { path: 'b', to: 'todo' })).status, 200);
    assert.equal((await b.call('legacy', 'POST', '/p/p1/asks', { text: 'Still works?' })).status, 201, 'the old BOARD_TOKEN is an owner');

    // Projects: the dev token is for p1 only.
    assert.equal((await b.call('dev', 'GET', '/p/p2/state')).status, 403);
    await b.call('own', 'POST', '/p/p2/kanban/move', { path: 'x', title: 'Elsewhere', to: 'todo' });
    assert.deepEqual((await b.call('dev', 'GET', '/projects')).data.projects, ['p1']);
    assert.deepEqual((await b.call('own', 'GET', '/projects')).data.projects, ['p1', 'p2']);

    assert.equal((await b.call('dev', 'POST', `/p/p1/runs/${devRun}/finish`, { summary: 'ok' })).status, 200);

    // The audit log names who did what, including refusals.
    const audit = (await b.call('own', 'GET', '/audit')).data.audit;
    assert.ok(audit.some((a) => a.who === 'my-dev' && a.path === '/runs' && a.status === 201 && a.role === 'dev'));
    assert.ok(audit.some((a) => a.who === 'my-dev' && a.path === '/runs' && a.role === 'dev work' && a.agent === 'tests'));
    assert.ok(audit.some((a) => a.who === 'my-dev' && a.path === '/kanban/move' && a.role === 'dev work' && a.agent === 'tests'));
    assert.ok(audit.some((a) => a.who === 'my-dev' && a.path.endsWith('/move') && a.status === 403));
    assert.ok(audit.some((a) => a.who === '-' && a.status === 401));
    assert.ok(audit.some((a) => a.who === 'john' && a.method === 'POST' && a.path === '/kanban/move'));
  } finally {
    b.close();
  }
});

test('revoking a token in the file takes effect without a restart; a bad edit keeps the last good list', async () => {
  const b = await boot();
  try {
    assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 200);
    writeTokensFile(b.t.file, [{ name: 'john', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' }]);
    utimesSync(b.t.file, new Date(), new Date(Date.now() + 5000));
    assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 401);

    const { writeFileSync } = await import('node:fs');
    writeFileSync(b.t.file, '{ not json');
    utimesSync(b.t.file, new Date(), new Date(Date.now() + 10_000));
    const errors = [];
    const orig = console.error;
    console.error = (m) => errors.push(m);
    try {
      assert.equal((await b.call('own', 'GET', '/p/p1/state')).status, 200);
    } finally {
      console.error = orig;
    }
    assert.match(errors.join('\n'), /not reloaded/);
  } finally {
    b.close();
  }
});

test('browsers from other sites are refused, and an open board only answers to localhost', async () => {
  const b = await boot({ origins: ['https://board.example'] });
  try {
    assert.equal((await b.call('own', 'GET', '/p/p1/state', undefined, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await b.call('own', 'GET', '/p/p1/state', undefined, { origin: 'https://board.example' })).status, 200);
    assert.equal((await b.call('own', 'GET', '/p/p1/state', undefined, { origin: b.url })).status, 200);
  } finally {
    b.close();
  }

  // No tokens: DNS rebinding sends a foreign Host header.
  const store = new Store(':memory:');
  const open = createBoardServer({ store });
  await new Promise((r) => open.listen(0, '127.0.0.1', r));
  const port = open.address().port;
  try {
    const { request } = await import('node:http');
    const get = (host, more = {}) =>
      new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/api/p/x/state', headers: { host, ...more } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
    assert.equal(await get(`localhost:${port}`), 200);
    assert.equal(await get(`127.0.0.1:${port}`), 200);
    assert.equal(await get('evil.example'), 403);
    // Nor through a proxy or a tunnel to this machine, which would make it public.
    assert.equal(await get(`localhost:${port}`, { 'x-forwarded-for': '203.0.113.9' }), 403);
    assert.equal(await get(`localhost:${port}`, { 'cf-connecting-ip': '203.0.113.9' }), 403);
    assert.equal(await get(`localhost:${port}`, { via: '1.1 proxy' }), 403);
    assert.equal(await get(`localhost:${port}`, { 'x-forwarded-proto': 'https' }), 403);
  } finally {
    open.close();
  }

  assert.match(startupProblem({ ...envOptions({ HOST: '0.0.0.0' }) }), /BOARD_TOKENS_FILE/);
  assert.equal(startupProblem(envOptions({ HOST: '0.0.0.0', BOARD_TOKENS_FILE: '/x' })), '');
  // A board with no keys runs on this machine only: no override, and not behind a proxy.
  assert.match(startupProblem(envOptions({ HOST: '0.0.0.0', BOARD_ALLOW_OPEN: '1' })), /only runs on this machine/);
  assert.match(startupProblem(envOptions({ BOARD_TRUST_PROXY: '1' })), /only runs on this machine/);
  assert.equal(startupProblem(envOptions({})), '');
});

test('each token gets a per-minute request budget', async () => {
  const b = await boot({ rateLimit: 3 });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 200);
    const r = await b.call('dev', 'GET', '/p/p1/state');
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    assert.equal((await b.call('own', 'GET', '/p/p1/state')).status, 200, 'other tokens have their own budget');
  } finally {
    b.close();
  }
  let now = 0;
  const rl = new RateLimit({ perMinute: 1, now: () => now });
  rl.hit('a');
  assert.throws(() => rl.hit('a'), /Too many/);
  now = 60_000;
  rl.hit('a');
});

test('board-token makes, lists, rotates and removes tokens, and stores only hashes', async () => {
  const t = tokensDir();
  const cli = (...a) => run(process.execPath, [tokenCli, ...a, '--file', t.file]);
  try {
    const owner = (await cli('add', 'john', '--owner')).stdout.trim();
    const agent = (await cli('add', 'my-agents', '--agent', '--projects', 'work')).stdout.trim();
    assert.match(owner, /^brd_[A-Za-z0-9_-]{43}$/);
    const raw = readFileSync(t.file, 'utf8');
    assert.ok(!raw.includes(owner) && !raw.includes(agent), 'no secrets on disk');
    const auth = new Auth({ tokensFile: t.file, recheckMs: 0 });
    assert.deepEqual(auth.identify(agent), { name: 'my-agents', scope: 'agent', projects: ['work'] });
    assert.equal(auth.identify(owner).scope, 'owner');

    const listed = (await cli('list')).stdout;
    assert.match(listed, /my-agents {2}agent {2}boards=work/);
    assert.ok(!listed.includes(agent));

    await assert.rejects(cli('add', 'john', '--owner'), /already a key named john/);
    await assert.rejects(cli('add', 'x'), /--owner or --agent/);

    const rotated = (await cli('rotate', 'my-agents')).stdout.trim();
    const fresh = new Auth({ tokensFile: t.file, recheckMs: 0 });
    assert.equal(fresh.identify(agent), null);
    assert.equal(fresh.identify(rotated).name, 'my-agents');

    await cli('remove', 'my-agents');
    assert.equal(new Auth({ tokensFile: t.file }).identify(rotated), null);
    assert.equal(new Auth({ tokensFile: join(t.dir, 'missing.json') }).identify('anything'), null, 'a missing file lets nobody in');
  } finally {
    t.done();
  }
});

// ---- MCP over HTTP -----------------------------------------------------------

async function mcpClient(url, token, project = 'p1', extra = {}) {
  let session = '';
  let id = 0;
  const post = async (msg, headers = {}) => {
    const res = await fetch(`${url}/api/p/${project}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-11-25' } : {}),
        ...extra,
        ...headers,
      },
      body: typeof msg === 'string' ? msg : JSON.stringify(msg),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
  };
  const rpc = (method, params) => post({ jsonrpc: '2.0', id: ++id, method, params });
  return {
    post,
    rpc,
    get session() {
      return session;
    },
    set session(s) {
      session = s;
    },
    async init() {
      const r = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      assert.equal(r.status, 200);
      session = r.headers.get('mcp-session-id');
      assert.ok(session);
      assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
      return r.data.result;
    },
    async tool(name, args = {}) {
      const r = await rpc('tools/call', { name, arguments: args });
      assert.equal(r.status, 200);
      return { text: r.data.result.content[0].text, isError: !!r.data.result.isError };
    },
  };
}

test('MCP over HTTP is off unless asked for', async () => {
  const b = await boot();
  try {
    const r = await (await mcpClient(b.url, 'dev')).rpc('initialize', {});
    assert.equal(r.status, 404);
    assert.match(r.data.error, /BOARD_MCP=1/);
  } finally {
    b.close();
  }
});

test('MCP over HTTP: sessions, scopes, protocol checks and revocation', async () => {
  const b = await boot({ mcp: true });
  try {
    const dev = await mcpClient(b.url, 'dev');
    const init = await dev.init();
    assert.equal(init.protocolVersion, '2025-11-25');
    assert.equal(init.serverInfo.name, 'agent-board');

    const tools = (await dev.rpc('tools/list')).data.result.tools.map((t) => t.name);
    assert.ok(tools.includes('board_start_run'));
    assert.match((await dev.tool('board_read', { path: 'README.md' })).text, /board_start_run/);

    // Owner-only actions aren't tools at all; an agent key starts runs as any role.
    assert.ok(!tools.some((n) => /column|^board_(ask|tell)/.test(n)));
    let t = await dev.tool('board_start_run', { role: 'dev', name: 'lead' });
    assert.ok(!t.isError, t.text);
    assert.ok(!(await dev.tool('board_move', { path: 'm', title: 'Via MCP', to: 'backlog' })).isError);
    assert.match((await dev.tool('board_read', { path: 'run.md' })).text, /role: dev\n- name: lead/);
    const audit = b.store.auditLog();
    assert.ok(audit.some((a) => a.via === 'mcp' && a.who === 'my-dev' && a.path === '/kanban/move' && a.status === 200 && a.role === 'dev' && a.agent === 'lead'));

    // Two sessions don't share a run.
    const dev2 = await mcpClient(b.url, 'dev');
    await dev2.init();
    assert.match((await dev2.tool('board_read', { path: 'run.md' })).text, /No run|not started|board_start_run/i);

    // Transport rules.
    const bare = await mcpClient(b.url, 'dev');
    let r = await bare.rpc('tools/list');
    assert.equal(r.status, 400);
    assert.match(r.data.error.message, /Mcp-Session-Id/);
    bare.session = 'not-a-session';
    assert.equal((await bare.rpc('tools/list')).status, 404);
    r = await dev.post({ jsonrpc: '2.0', id: 99, method: 'tools/list' }, { 'mcp-protocol-version': '2026-07-28' });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, -32600, 'a generic error, so newer clients fall back to initialize');
    r = await dev.post([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    assert.equal(r.status, 400);
    r = await dev.post('{oops');
    assert.equal(r.data.error.code, -32700);
    const get = await fetch(`${b.url}/api/p/p1/mcp`, { headers: { authorization: 'Bearer dev' } });
    assert.equal(get.status, 405);
    r = await dev.post({ jsonrpc: '2.0', id: 'x', method: 'tools/list' }, { origin: 'https://evil.example' });
    assert.equal(r.status, 403);

    // A session belongs to the token that made it, and to its project.
    const thief = await mcpClient(b.url, 'own');
    thief.session = dev.session;
    assert.equal((await thief.rpc('tools/list')).status, 404);
    assert.equal((await (await mcpClient(b.url, 'dev', 'p2')).rpc('initialize', {})).status, 403);

    // DELETE ends a session.
    const del = await fetch(`${b.url}/api/p/p1/mcp`, { method: 'DELETE', headers: { authorization: 'Bearer dev', 'mcp-session-id': dev2.session } });
    assert.equal(del.status, 204);
    assert.equal((await dev2.rpc('tools/list')).status, 404);

    // Revoking the token ends access mid-session.
    writeTokensFile(b.t.file, [{ name: 'john', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' }]);
    utimesSync(b.t.file, new Date(), new Date(Date.now() + 5000));
    assert.equal((await dev.rpc('tools/list')).status, 401);

    // The owner over MCP may act as any role.
    const own = await mcpClient(b.url, 'own');
    await own.init();
    assert.ok(!(await own.tool('board_start_run', { role: 'qa' })).isError);
  } finally {
    b.close();
  }
});

test('review fixes: bad URLs, guessing, proxies, streams, owner items, reserved names, quiet restores', async () => {
  const b = await boot({ trustProxy: true });
  try {
    // A request line Node can't parse into a URL gets an error, not a crash.
    const net = await import('node:net');
    const port = b.server.address().port;
    const raw = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.end('GET http://a:99999/api/projects HTTP/1.1\r\nHost: x\r\n\r\n'));
      let out = '';
      sock.on('data', (d) => (out += d));
      sock.on('close', () => resolve(out));
    });
    assert.match(raw, /^HTTP\/1\.1 (400|500)/);
    assert.equal((await b.call('own', 'GET', '/p/p1/state')).status, 200, 'still up');

    // Guessing tokens is throttled per IP before it fills the audit log.
    const before = b.store.auditLog({ limit: 1000 }).length;
    let last;
    for (let i = 0; i < 35; i++) last = await b.call(`guess${i}`, 'GET', '/p/p1/state', undefined, { 'x-forwarded-for': '9.9.9.9' });
    assert.equal(last.status, 429);
    assert.equal(b.store.auditLog({ limit: 1000 }).length - before, 30);
    assert.equal((await b.call('dev', 'GET', '/p/p1/state', undefined, { 'x-forwarded-for': '9.9.9.9' })).status, 200, 'real tokens still work');

    // The proxy's own entry is the rightmost; a client can't pick its audit IP.
    await b.call('nope', 'GET', '/p/p1/state', undefined, { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' });
    assert.equal(b.store.auditLog({ limit: 1 })[0].ip, '5.6.7.8');
    assert.equal((await b.call('own', 'GET', '/audit?limit=3')).data.audit.length, 3);

    // Live streams are capped per token.
    // Keep the responses referenced, or the client may drop the sockets early.
    const controllers = [];
    const open = [];
    for (let i = 0; i < 10; i++) {
      const c = new AbortController();
      controllers.push(c);
      const r = await fetch(`${b.url}/api/p/p1/stream`, { headers: { 'x-api-key': 'dev' }, signal: c.signal });
      assert.equal(r.status, 200);
      open.push(r.body.getReader());
    }
    assert.equal((await fetch(`${b.url}/api/p/p1/stream`, { headers: { authorization: 'Bearer dev' } })).status, 429);
    // Keys never come from the URL.
    assert.equal((await fetch(`${b.url}/api/p/p1/stream?token=dev`)).status, 401);
    controllers.forEach((c) => c.abort());

    // Moving a card doesn't retitle it: an agent can't rewrite the owner's words by moving.
    await b.call('own', 'POST', '/p/p1/kanban/move', { path: 'mine', title: 'My words', to: 'todo' });
    const run = (await b.call('dev', 'POST', '/p/p1/runs', { role: 'dev' })).data.run.id;
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run, path: 'mine', title: 'Agent words', to: 'doing' })).status, 200);
    const k = (await b.call('own', 'GET', '/p/p1/kanban')).data;
    assert.equal(k.columns.find((c) => c.name === 'doing').cards[0].title, 'My words');
  } finally {
    b.close();
  }

  // Reserved names, and flags without values.
  const t = tokensDir();
  try {
    assert.throws(() => readTokensFileWith(t.file, 'BOARD_TOKEN'), /reserved/);
    await assert.rejects(run(process.execPath, [tokenCli, 'add', 'x', '--agent', '--projects', '--file', t.file]), /--projects needs a value/);

    // A restore that keeps the mtime still reloads.
    writeTokensFile(t.file, [{ name: 'a', scope: 'owner', projects: '*', hash: hashToken('one'), created: '' }]);
    const auth = new Auth({ tokensFile: t.file, recheckMs: 0 });
    const { statSync } = await import('node:fs');
    const st = statSync(t.file);
    writeTokensFile(t.file, [{ name: 'a', scope: 'owner', projects: '*', hash: hashToken('two'), created: 'later' }]);
    utimesSync(t.file, st.atime, st.mtime);
    assert.equal(auth.identify('one'), null);
    assert.equal(auth.identify('two').name, 'a');
  } finally {
    t.done();
  }
});

function readTokensFileWith(file, name) {
  writeFs(file, JSON.stringify({ tokens: [{ name, scope: 'owner', hash: hashToken('z') }] }));
  return new Auth({ tokensFile: file });
}

test('the page, its font and its icon are served without a key; nothing else outside /api is', async () => {
  const b = await boot();
  try {
    for (const [path, type] of [
      ['/', 'text/html'],
      ['/style.css', 'text/css'],
      ['/favicon.svg', 'image/svg+xml'],
      ['/fonts/fraunces.woff2', 'font/woff2'],
    ]) {
      const res = await fetch(`${b.url}${path}`);
      assert.equal(res.status, 200, path);
      assert.ok(res.headers.get('content-type').startsWith(type), path);
      assert.ok((await res.arrayBuffer()).byteLength > 100, path);
    }
    for (const path of ['/fonts/OFL.txt', '/fonts/', '/package.json', '/favicon.ico']) {
      assert.equal((await fetch(`${b.url}${path}`)).status, 404, path);
    }
  } finally {
    b.close();
  }
});
