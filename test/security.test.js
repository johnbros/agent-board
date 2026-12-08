// Access: a board on your own machine asks for nothing and answers only this
// machine; a hosted board (BOARD_URL) signs people in with a cookie and lets
// agents in with keys. See docs/ACCESS.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { createBoardServer, startupProblem, startupNotes, envOptions, boardSite, browserLabel } from '../src/server.js';
import { RateLimit, hashToken } from '../src/auth.js';
import { hostedBoard, SITE, COOKIE } from './hosted.js';

const run = promisify(execFile);
const adminCli = fileURLToPath(new URL('../bin/board-admin.js', import.meta.url));

// John signed in, and an agent key for board "p1".
const boot = (opts = {}) =>
  hostedBoard({ store: new Store(':memory:', { owner: 'John' }), people: { own: 'John' }, keys: { dev: { name: 'my-dev', boards: ['p1'] } }, ...opts });

async function localBoard() {
  const store = new Store(':memory:');
  const server = createBoardServer({ store });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { store, server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}

/** A raw request, so a test can set Host and proxy headers as a tunnel would. */
async function rawGet(port, path, headers) {
  const { request } = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('BOARD_URL picks the mode: none or this machine is local, any other address is hosted', () => {
  assert.deepEqual(boardSite(''), { hosted: false, origin: '', secure: false });
  for (const local of ['http://localhost:4747', 'http://127.0.0.1:4747', 'http://[::1]:4747']) assert.equal(boardSite(local).hosted, false, local);
  assert.deepEqual(boardSite('https://board.example.com'), { hosted: true, origin: 'https://board.example.com', secure: true });
  assert.deepEqual(boardSite('https://board.example.com/'), { hosted: true, origin: 'https://board.example.com', secure: true });
  assert.deepEqual(boardSite('http://board.lan:4747'), { hosted: true, origin: 'http://board.lan:4747', secure: false });
  assert.throws(() => boardSite('https://example.com/board'), /path/);
  assert.throws(() => boardSite('board.example.com'), /BOARD_URL/);

  // Starting up.
  assert.equal(startupProblem(envOptions({})), '');
  assert.equal(startupProblem(envOptions({ BOARD_URL: 'https://board.example.com' })), '');
  assert.equal(startupProblem(envOptions({ BOARD_URL: 'https://board.example.com', HOST: '0.0.0.0' })), '', 'a hosted board may listen wider, as in a container');
  assert.match(startupProblem(envOptions({ HOST: '0.0.0.0' })), /anyone on the network.*BOARD_URL/);
  assert.match(startupProblem(envOptions({ BOARD_URL: 'https://example.com/board' })), /path/);
  assert.match(startupProblem(envOptions({ BOARD_URL: 'https://board.example.com', BOARD_TOKEN: 'x' })), /BOARD_TOKEN.*owner keys are gone/);
  assert.match(startupProblem(envOptions({ BOARD_TOKENS_FILE: '/x' })), /BOARD_TOKENS_FILE is for a board others reach/);
  assert.match(startupProblem(envOptions({ BOARD_TRUST_PROXY: '1' })), /BOARD_TRUST_PROXY/);
  assert.equal(startupProblem(envOptions({ BOARD_URL: 'https://b.example', BOARD_TOKENS_FILE: '/x' })), '');
  const notes = startupNotes(envOptions({ BOARD_URL: 'https://b.example', BOARD_MCP: '1', BOARD_OWNER: 'J', BOARD_ALLOWED_ORIGINS: 'x', BOARD_TRUST_PROXY: '1' }));
  assert.equal(notes.length, 4);
});

test('on your own machine: no keys or sign-in, and only this machine gets an answer', async () => {
  const b = await localBoard();
  try {
    const me = await (await fetch(`${b.url}/api/me`)).json();
    assert.equal(me.hosted, false);
    assert.equal((await fetch(`${b.url}/api/p/x/state`)).status, 200);
    const keys = await (await fetch(`${b.url}/api/keys`)).json();
    assert.deepEqual(keys, { hosted: false, keys: [] });
    const post = (path, body) => fetch(`${b.url}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('/keys', { name: 'x' })).status, 409, 'agents need no key here');
    assert.equal((await post('/signin', { code: 'x' })).status, 409);
    assert.equal((await post('/signin-links', {})).status, 409);

    // DNS rebinding sends a foreign Host; a proxy or tunnel to this port would make it public.
    const at = `localhost:${b.port}`;
    assert.equal((await rawGet(b.port, '/api/p/x/state', { host: at })).status, 200);
    assert.equal((await rawGet(b.port, '/api/p/x/state', { host: `127.0.0.1:${b.port}` })).status, 200);
    assert.equal((await rawGet(b.port, '/api/p/x/state', { host: 'evil.example' })).status, 403);
    for (const h of [{ 'x-forwarded-for': '203.0.113.9' }, { 'cf-connecting-ip': '203.0.113.9' }, { via: '1.1 proxy' }, { 'x-forwarded-proto': 'https' }]) {
      const r = await rawGet(b.port, '/mcp', { host: at, ...h });
      assert.equal(r.status, 403, JSON.stringify(h));
      assert.match(r.body, /Set BOARD_URL/);
    }
    assert.equal((await rawGet(b.port, '/api/p/x/state', { host: at, 'x-forwarded-for': '203.0.113.9' })).status, 403);
    // Another site's page in your browser can't use it either.
    assert.equal((await rawGet(b.port, '/api/p/x/state', { host: at, origin: 'https://evil.example' })).status, 403);
    assert.equal((await rawGet(b.port, '/api/p/x/state', { host: at, origin: `http://${at}` })).status, 200);
  } finally {
    b.server.close();
  }
});

test('a hosted board asks for a key or a sign-in, even from this machine', async () => {
  // A Cloudflare tunnel or a proxy connects from 127.0.0.1, so where a call comes from proves nothing.
  const b = await boot();
  try {
    let r = await b.call('', 'GET', '/p/p1/state');
    assert.equal(r.status, 401);
    assert.match(r.data.error, /Sign in first/);
    assert.match(r.headers.get('www-authenticate'), /^Bearer realm=/);
    r = await b.call('nope', 'GET', '/p/p1/state');
    assert.equal(r.status, 401);
    assert.match(r.data.error, /wrong key/);
    assert.equal((await b.call('', 'GET', '/p/p1/state', undefined, { cookie: `${COOKIE}=ses_forged` })).status, 401);
    assert.equal((await b.call('', 'GET', '/p/p1/state?token=dev')).status, 401, 'keys never come from the URL');
    assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 200);
    assert.equal((await b.call('', 'GET', '/p/p1/state', undefined, { 'x-api-key': 'dev' })).status, 200);
    assert.equal((await b.call('own', 'GET', '/p/p1/state')).status, 200);
    // A key is never passed over for a cookie: a wrong key with a good cookie is refused.
    assert.equal((await b.call('nope', 'GET', '/p/p1/state', undefined, { cookie: b.cookies.own })).status, 401);
    assert.equal((await b.call('dev', 'PUT', '/p/p1/kanban/columns', { columns: ['a'] }, { cookie: b.cookies.own, origin: SITE })).status, 403, 'with both, the key decides');
    // The page and its files need nothing.
    assert.equal((await fetch(`${b.url}/`)).status, 200);
    assert.equal((await fetch(`${b.url}/signin`)).status, 200);
    assert.equal((await fetch(`${b.url}/healthz`)).status, 200);
  } finally {
    b.close();
  }
});

test('one agent key acts as whatever role it declares; a signed-in person keeps columns, asks and tells', async () => {
  const b = await boot();
  try {
    assert.equal((await b.call('nope', 'GET', '/p/p1/state')).status, 401);
    let r = await b.call('dev', 'POST', '/p/p1/runs', { role: 'dev' });
    assert.equal(r.status, 201);
    const devRun = r.data.run.id;
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run: devRun, path: 'a', title: 'A', to: 'todo' })).status, 200);
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run: devRun, path: 'b', title: 'B', to: 'todo' })).status, 200);

    // The same key works for any role, new ones included, with optional names.
    r = await b.call('dev', 'POST', '/p/p1/runs', { role: 'Dev Work', name: 'tests' });
    assert.equal(r.data.run.role, 'dev work');
    assert.equal(r.data.run.agent, 'tests');
    const subRun = r.data.run.id;
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run: subRun, path: 'b', to: 'doing' })).status, 200);
    const feed = (await b.call('dev', 'GET', '/p/p1/state')).data.events.map((e) => e.text);
    assert.ok(feed.some((t) => t.startsWith('Dev work (tests) moved b "B" from To do to Doing')), feed.join('\n'));

    // Human-only actions stay with people: moving with no run is a person moving.
    r = await b.call('dev', 'POST', '/p/p1/kanban/move', { path: 'b', to: 'todo' });
    assert.equal(r.status, 403);
    assert.match(r.data.error, /signed-in person/);
    for (const [m, path, body] of [
      ['PUT', '/p/p1/kanban/columns', { columns: ['a', 'b'] }],
      ['POST', '/p/p1/asks', { text: 'Why?' }],
      ['POST', '/p/p1/tells', { text: 'Do X' }],
      ['POST', '/p/p1/messages/1/close', {}],
      ['GET', '/audit'],
      ['PUT', '/me', { name: 'Agent' }],
      ['GET', '/keys'],
      ['POST', '/signin-links', {}],
      ['GET', '/sessions'],
      ['POST', '/signout', {}],
    ]) {
      assert.equal((await b.call('dev', m, path, body)).status, 403, `${m} ${path}`);
    }
    assert.equal((await b.call('own', 'POST', '/p/p1/kanban/move', { path: 'b', to: 'todo' })).status, 200);
    assert.equal((await b.call('own', 'POST', '/p/p1/asks', { text: 'Why?' })).status, 201);

    // Boards: the dev key is for p1 only.
    assert.equal((await b.call('dev', 'GET', '/p/p2/state')).status, 403);
    await b.call('own', 'POST', '/p/p2/kanban/move', { path: 'x', title: 'Elsewhere', to: 'todo' });
    assert.deepEqual((await b.call('dev', 'GET', '/projects')).data.projects, ['p1']);
    assert.deepEqual((await b.call('own', 'GET', '/projects')).data.projects, ['p1', 'p2']);

    // The audit log names who did what, people and keys apart, refusals included.
    const audit = (await b.call('own', 'GET', '/audit')).data.audit;
    assert.ok(audit.some((a) => a.who === 'my-dev' && a.path === '/runs' && a.role === 'dev work' && a.agent === 'tests'));
    assert.ok(audit.some((a) => a.who === 'my-dev' && a.path.endsWith('/move') && a.status === 403));
    assert.ok(audit.some((a) => a.who === '-' && a.status === 401));
    assert.ok(audit.some((a) => a.who === 'John' && a.scope === 'person' && a.method === 'POST' && a.path === '/kanban/move'));
  } finally {
    b.close();
  }
});

test('a signed-in browser writes only from the board\'s own page', async () => {
  const b = await boot();
  try {
    const cookie = b.cookies.own;
    // A form or script on another site would send the cookie with no Origin, or its own.
    assert.equal((await b.call('', 'POST', '/p/p1/asks', { text: 'x' }, { cookie })).status, 403);
    assert.equal((await b.call('', 'POST', '/p/p1/asks', { text: 'x' }, { cookie, origin: 'https://evil.example' })).status, 403);
    assert.equal((await b.call('', 'GET', '/p/p1/state', undefined, { cookie, origin: 'https://evil.example' })).status, 403);
    assert.equal((await b.call('', 'GET', '/p/p1/state', undefined, { cookie })).status, 200, 'a plain read needs no Origin');
    assert.equal((await b.call('', 'POST', '/p/p1/asks', { text: 'x' }, { cookie, origin: SITE })).status, 201);
    // A key sent from another site's page is refused too.
    assert.equal((await b.call('dev', 'GET', '/p/p1/state', undefined, { origin: 'https://evil.example' })).status, 403);
  } finally {
    b.close();
  }
});

test('signing in: a one-time link becomes an HttpOnly cookie for this address', async () => {
  let now = Date.parse('2026-12-08T12:00:00Z');
  const store = new Store(':memory:', { now: () => new Date(now) });
  const b = await hostedBoard({ store });
  const signIn = (code, headers = { origin: SITE }) =>
    fetch(`${b.url}/api/signin`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Firefox/133.0', ...headers }, body: JSON.stringify({ code }) });
  try {
    store.ensurePerson('John');
    assert.equal(store.owner, 'John', 'the first person names the board\'s owner');
    let link = store.makeSignInLink('John');
    assert.match(link.code, /^sgn_[A-Za-z0-9_-]{43}$/);
    // Only the board's own page may sign you in, so another site can't sign you in as someone else.
    assert.equal((await signIn(link.code, {})).status, 403);
    assert.equal((await signIn(link.code, { origin: 'https://evil.example' })).status, 403);

    let res = await signIn(link.code);
    assert.equal(res.status, 200);
    const set = res.headers.get('set-cookie');
    assert.match(set, new RegExp(`^${COOKIE}=ses_[A-Za-z0-9_-]{43}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$`));
    const cookie = set.split(';')[0];
    assert.equal((await signIn(link.code)).status, 401, 'a link works once');

    // Who you are, and the browsers you're signed in on.
    const me = (await b.call('', 'GET', '/me', undefined, { cookie })).data;
    assert.deepEqual(me.person, { name: 'John', admin: true, boards: '*' });
    assert.equal(me.hosted, true);
    let sessions = (await b.call('', 'GET', '/sessions', undefined, { cookie })).data.sessions;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].label, 'Firefox on macOS');
    assert.equal(sessions[0].current, true);

    // A link for another device, made from a signed-in browser.
    now += 10 * 86_400_000;
    res = await b.call('', 'POST', '/signin-links', {}, { cookie, origin: SITE });
    assert.equal(res.status, 201);
    assert.match(res.data.url, /^https:\/\/board\.test\/signin#sgn_/);
    // That device is signed in no longer than this one, so a stolen cookie can't renew itself.
    const secondSet = (await signIn(res.data.url.split('#')[1])).headers.get('set-cookie');
    assert.match(secondSet, /Max-Age=1728000;/, '20 days, what this browser has left');
    const second = secondSet.split(';')[0];
    sessions = (await b.call('', 'GET', '/sessions', undefined, { cookie })).data.sessions;
    assert.equal(sessions.length, 2);
    const other = sessions.find((s) => !s.current);
    // Sign the other browser out from this one.
    assert.equal((await b.call('', 'DELETE', `/sessions/${other.id}`, undefined, { cookie, origin: SITE })).status, 200);
    assert.equal((await b.call('', 'GET', '/me', undefined, { cookie: second })).status, 401);

    // A link runs out after 15 minutes.
    link = store.makeSignInLink('John');
    now += 16 * 60_000;
    assert.equal((await signIn(link.code)).status, 401);

    // Signing out ends this browser's session and clears the cookie.
    res = await b.call('', 'POST', '/signout', {}, { cookie, origin: SITE });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie'), new RegExp(`^${COOKIE}=; .*Max-Age=0`));
    assert.equal((await b.call('', 'GET', '/me', undefined, { cookie })).status, 401);

    // A session lasts 30 days.
    const fresh = (await signIn(store.makeSignInLink('John').code)).headers.get('set-cookie').split(';')[0];
    now += 29 * 86_400_000;
    assert.equal((await b.call('', 'GET', '/me', undefined, { cookie: fresh })).status, 200);
    now += 2 * 86_400_000;
    assert.equal((await b.call('', 'GET', '/me', undefined, { cookie: fresh })).status, 401);
    assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM sessions').all()).includes(fresh.split('=')[1]), 'only hashes are stored');
  } finally {
    b.close();
  }

  // Over plain http (a board on a LAN name), the cookie can't be marked Secure, or __Host-.
  const lan = new Store(':memory:');
  const h = await hostedBoard({ store: lan, publicUrl: 'http://board.lan:4747' });
  try {
    lan.ensurePerson('John');
    const res = await fetch(`${h.url}/api/signin`, { method: 'POST', headers: { origin: 'http://board.lan:4747' }, body: JSON.stringify({ code: lan.makeSignInLink('John').code }) });
    assert.match(res.headers.get('set-cookie'), /^board_session=ses_.*SameSite=Strict; Max-Age=2592000$/);
  } finally {
    h.close();
  }
});

test('your name: the board calls you what you set, on either kind of board', async () => {
  const local = await localBoard();
  try {
    const put = (name) => fetch(`${local.url}/api/me`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    assert.equal((await (await fetch(`${local.url}/api/me`)).json()).named, false);
    assert.equal((await put('')).status, 400);
    const me = await (await put('Sam')).json();
    assert.deepEqual([me.name, me.named], ['Sam', true]);
    assert.equal(local.store.owner, 'Sam');
  } finally {
    local.server.close();
  }
});

test('keys: a signed-in admin manages them; removing or rotating one stops it at once', async () => {
  const b = await boot();
  try {
    assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 200);
    const made = (await b.call('own', 'POST', '/keys', { name: 'ci', boards: ['p1'] })).data;
    assert.match(made.token, /^brd_/);
    assert.equal((await b.call(made.token, 'GET', '/p/p1/state')).status, 200);
    // An empty list is a mistake, never every board.
    assert.equal((await b.call('own', 'POST', '/keys', { name: 'oops', boards: [] })).status, 400);
    b.store.removeKey('my-dev');
    assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 401);
    const { token } = (await b.call('own', 'POST', '/keys/ci/rotate')).data;
    assert.equal((await b.call(made.token, 'GET', '/p/p1/state')).status, 401);
    assert.equal((await b.call(token, 'GET', '/p/p1/state')).status, 200);
    assert.ok(!JSON.stringify(b.store.db.prepare('SELECT * FROM keys').all()).includes(token), 'only hashes are stored');
  } finally {
    b.close();
  }
});

test('each key and person gets a per-minute request budget', async () => {
  const b = await boot({ rateLimit: 3 });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await b.call('dev', 'GET', '/p/p1/state')).status, 200);
    const r = await b.call('dev', 'GET', '/p/p1/state');
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    assert.equal((await b.call('own', 'GET', '/p/p1/state')).status, 200, 'others have their own budget');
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

test('board-admin: sign-in links and keys from the board\'s machine, while the board runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-admin-'));
  const db = join(dir, 'board.db');
  const store = new Store(db);
  store.setSetting('public_url', 'https://board.example.com');
  const env = { ...process.env, BOARD_DATA: '', BOARD_DB: '', BOARD_URL: '' };
  const cli = (...a) => run(process.execPath, ['--disable-warning=ExperimentalWarning', adminCli, ...a, '--db', db], { env });
  try {
    // The link alone on stdout, so it can be piped or copied.
    let out = await cli('signin', 'John');
    assert.match(out.stdout.trim(), /^https:\/\/board\.example\.com\/signin#sgn_[A-Za-z0-9_-]{43}$/);
    assert.match(out.stderr, /15 minutes/);
    const code = out.stdout.trim().split('#')[1];
    // The running board sees what the command wrote.
    assert.equal(store.redeemSignInLink(code).person.name, 'John');
    assert.match((await cli('people')).stdout, /^John {2}admin {2}boards=every board/);

    const key = (await cli('key', 'add', 'laptop-claude', '--boards', 'work,cards')).stdout.trim();
    assert.match(key, /^brd_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(store.keyFor(key).boards, ['work', 'cards']);
    const listed = (await cli('key', 'list')).stdout;
    assert.match(listed, /laptop-claude {2}boards=work,cards/);
    assert.ok(!listed.includes(key));
    await assert.rejects(cli('key', 'add', 'laptop-claude'), /already a key named laptop-claude/);
    await assert.rejects(cli('key', 'add', 'boss', '--owner'), /Keys are for agents/);
    await assert.rejects(cli('key', 'add', 'x', '--boards'), /--boards needs a value/);
    await assert.rejects(cli('key', 'add', 'x', '--boards', ''), /at least one board/);
    await assert.rejects(cli('key', 'add', 'x', '--boards', ','), /at least one board/);
    const rotated = (await cli('key', 'rotate', 'laptop-claude')).stdout.trim();
    assert.equal(store.keyFor(key), null);
    assert.equal(store.keyFor(rotated).name, 'laptop-claude');
    await cli('key', 'remove', 'laptop-claude');
    assert.equal(store.keyFor(rotated), null);

    out = await cli('signout', 'John');
    assert.match(out.stderr, /Signed John out of 1 browser\./);

    // A wrong path doesn't quietly make an empty board.
    await assert.rejects(run(process.execPath, ['--disable-warning=ExperimentalWarning', adminCli, 'people', '--db', join(dir, 'nope.db')], { env }), /No board database/);
    assert.equal(existsSync(join(dir, 'nope.db')), false);
    // A board on your own machine has no sign-in to make a link for.
    store.setSetting('public_url', '');
    await assert.rejects(cli('signin', 'John'), /no sign-in: just open it/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- MCP over HTTP -----------------------------------------------------------

function mcpClient(url, headers = {}) {
  let session = '';
  let id = 0;
  const post = async (msg, more = {}) => {
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
        ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': '2025-11-25' } : {}),
        ...more,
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
      assert.equal(r.status, 200, JSON.stringify(r.data));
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

test('MCP is one address, /mcp; the old ones say where it went', async () => {
  const b = await boot();
  try {
    for (const old of ['/api/mcp', '/api/p/p1/mcp']) {
      const r = await fetch(`${b.url}${old}`, { method: 'POST', headers: { authorization: 'Bearer dev' } });
      assert.equal(r.status, 410, old);
      assert.match((await r.json()).error, /https:\/\/board\.test\/mcp/);
    }
    // Keys only: a signed-in browser's cookie is no way in.
    const r = await mcpClient(b.url, { cookie: b.cookies.own }).rpc('initialize', {});
    assert.equal(r.status, 401);
  } finally {
    b.close();
  }
  // On your own machine, MCP needs nothing.
  const local = await localBoard();
  try {
    const c = mcpClient(local.url);
    await c.init();
    assert.ok(!(await c.tool('board_start_run', { role: 'dev' })).isError);
  } finally {
    local.server.close();
  }
});

test('MCP over HTTP: sessions, X-Board, protocol checks and revocation', async () => {
  const b = await boot({ keys: { dev: { name: 'my-dev', boards: ['p1'] }, all: { name: 'all-boards' } } });
  try {
    const dev = mcpClient(b.url, { authorization: 'Bearer dev' });
    const init = await dev.init();
    assert.equal(init.protocolVersion, '2025-11-25');
    assert.equal(init.serverInfo.name, 'agent-board');
    const tools = (await dev.rpc('tools/list')).data.result.tools.map((t) => t.name);
    assert.ok(tools.includes('board_start_run'));
    // Person-only actions aren't tools at all; an agent key starts runs as any role.
    assert.ok(!tools.some((n) => /column|^board_(ask|tell)/.test(n)));
    assert.ok(!(await dev.tool('board_start_run', { role: 'dev', name: 'lead' })).isError);
    assert.ok(!(await dev.tool('board_move', { path: 'm', title: 'Via MCP', to: 'backlog' })).isError);
    assert.match((await dev.tool('board_read', { path: 'run.md' })).text, /role: dev\n- name: lead/);
    assert.ok(b.store.auditLog().some((a) => a.via === 'mcp' && a.who === 'my-dev' && a.path === '/kanban/move' && a.status === 200 && a.role === 'dev'));

    // Two sessions don't share a run.
    const dev2 = mcpClient(b.url, { authorization: 'Bearer dev' });
    await dev2.init();
    assert.match((await dev2.tool('board_read', { path: 'run.md' })).text, /No run|not started|board_start_run/i);

    // X-Board keeps a connection on one of the key's boards, and never widens it.
    const one = mcpClient(b.url, { authorization: 'Bearer all', 'x-board': 'p2' });
    assert.match((await one.init()).instructions, /one board, "p2"/);
    assert.ok(!(await one.tool('board_start_run', { role: 'dev' })).isError);
    const other = await one.tool('board_move', { board: 'p1', path: 'kept', title: 'Kept off p1', to: 'backlog' });
    assert.ok(other.isError && /No board "p1" on this connection/.test(other.text), 'a board named in a call is not another way out');
    assert.ok(!JSON.stringify(b.store.kanban('p1')).includes('kept'));
    assert.equal((await mcpClient(b.url, { authorization: 'Bearer dev', 'x-board': 'p2' }).rpc('initialize', {})).status, 403);
    assert.equal((await mcpClient(b.url, { authorization: 'Bearer dev', 'x-board': '../x' }).rpc('initialize', {})).status, 400);

    // Transport rules.
    const bare = mcpClient(b.url, { authorization: 'Bearer dev' });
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
    assert.equal((await fetch(`${b.url}/mcp`, { headers: { authorization: 'Bearer dev' } })).status, 405);
    r = await dev.post({ jsonrpc: '2.0', id: 'x', method: 'tools/list' }, { origin: 'https://evil.example' });
    assert.equal(r.status, 403);

    // A session belongs to the key that made it.
    const thief = mcpClient(b.url, { authorization: 'Bearer all' });
    thief.session = dev.session;
    assert.equal((await thief.rpc('tools/list')).status, 404);

    // DELETE ends a session.
    const del = await fetch(`${b.url}/mcp`, { method: 'DELETE', headers: { authorization: 'Bearer dev', 'mcp-session-id': dev2.session } });
    assert.equal(del.status, 204);
    assert.equal((await dev2.rpc('tools/list')).status, 404);

    // Removing the key ends access mid-session.
    b.store.removeKey('my-dev');
    assert.equal((await dev.rpc('tools/list')).status, 401);
  } finally {
    b.close();
  }
});

test('review fixes: bad URLs, guessing, the proxy\'s address, streams, owner items', async () => {
  const b = await boot();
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

    // Wrong keys, cookies and codes are capped per address, so guessing can't fill the audit
    // log. A right secret still works: at 256 bits, guessing is no way in.
    const before = b.store.auditLog({ limit: 1000 }).length;
    let last;
    for (let i = 0; i < 35; i++) last = await b.call(`guess${i}`, 'GET', '/p/p1/state', undefined, { 'x-forwarded-for': '9.9.9.9' });
    assert.equal(last.status, 429);
    assert.equal(b.store.auditLog({ limit: 1000 }).length - before, 30);
    assert.equal((await b.call('', 'POST', '/signin', { code: 'sgn_x' }, { origin: SITE, 'x-forwarded-for': '9.9.9.9' })).status, 429, 'sign-in codes too');
    assert.equal((await b.call('dev', 'GET', '/p/p1/state', undefined, { 'x-forwarded-for': '9.9.9.9' })).status, 200, 'real keys still work');

    // The proxy's own entry is the rightmost; a client can't pick its audit address.
    await b.call('nope', 'GET', '/p/p1/state', undefined, { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' });
    assert.equal(b.store.auditLog({ limit: 1 })[0].ip, '5.6.7.8');
    assert.equal((await b.call('own', 'GET', '/audit?limit=3')).data.audit.length, 3);

    // Live streams are capped per key. Keep the readers referenced, or the sockets may drop early.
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
    const mine = new AbortController();
    assert.equal((await fetch(`${b.url}/api/p/p1/stream`, { headers: { cookie: b.cookies.own }, signal: mine.signal })).status, 200, 'a person has their own');
    mine.abort();
    controllers.forEach((c) => c.abort());

    // Moving a card doesn't retitle it: an agent can't rewrite a person's words by moving.
    await b.call('own', 'POST', '/p/p1/kanban/move', { path: 'mine', title: 'My words', to: 'todo' });
    const runId = (await b.call('dev', 'POST', '/p/p1/runs', { role: 'dev' })).data.run.id;
    assert.equal((await b.call('dev', 'POST', '/p/p1/kanban/move', { run: runId, path: 'mine', title: 'Agent words', to: 'doing' })).status, 200);
    const k = (await b.call('own', 'GET', '/p/p1/kanban')).data;
    assert.equal(k.columns.find((c) => c.name === 'doing').cards[0].title, 'My words');
  } finally {
    b.close();
  }
  assert.equal(hashToken('x').length, 64);
});

test('the page, its font and its icon are served with nothing asked; nothing else outside /api and /mcp is', async () => {
  const b = await boot();
  try {
    for (const [path, type] of [
      ['/', 'text/html'],
      ['/signin', 'text/html'],
      ['/style.css', 'text/css'],
      ['/favicon.svg', 'image/svg+xml'],
      ['/fonts/fraunces.woff2', 'font/woff2'],
    ]) {
      const res = await fetch(`${b.url}${path}`);
      assert.equal(res.status, 200, path);
      assert.ok(res.headers.get('content-type').startsWith(type), path);
      assert.ok((await res.arrayBuffer()).byteLength > 100, path);
    }
    for (const path of ['/fonts/OFL.txt', '/fonts/', '/package.json', '/favicon.ico', '/data/board.db']) {
      assert.equal((await fetch(`${b.url}${path}`)).status, 404, path);
    }
  } finally {
    b.close();
  }
});

test('browser labels for the signed-in list', () => {
  assert.equal(browserLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'), 'Safari on iPhone');
  assert.equal(browserLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge on Windows');
  assert.equal(browserLabel('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'), 'Chrome on Linux');
  assert.equal(browserLabel(''), 'A browser');
});
