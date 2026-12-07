import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { boardApi } from '../src/client.js';
import { createMcpServer } from '../src/mcp.js';
import { Auth, hashToken, writeTokensFile } from '../src/auth.js';
import { CallbackSender, callbackHosts, checkCallbackUrl, checkCallbackBody, fillBody } from '../src/callbacks.js';

const P = 'work';
const LOOP = ['localhost', '127.0.0.1', '::1'];

test('callback hosts: loopback by default, nothing for a board others can reach, or the owner list', () => {
  assert.deepEqual(callbackHosts(undefined, { host: '127.0.0.1' }), LOOP);
  assert.deepEqual(callbackHosts(undefined, { host: '0.0.0.0' }), []);
  // Behind a proxy, or with keys set up, the board is meant to be reached from elsewhere.
  assert.deepEqual(callbackHosts(undefined, { host: '127.0.0.1', tokensFile: 'tokens.json' }), []);
  assert.deepEqual(callbackHosts(undefined, { host: '127.0.0.1', trustProxy: true }), []);
  assert.deepEqual(callbackHosts('localhost', { host: '0.0.0.0', tokensFile: 'x' }), ['localhost']);
  assert.deepEqual(callbackHosts('none'), []);
  assert.deepEqual(callbackHosts('agents.internal, *.example.com,[::1]'), ['agents.internal', '*.example.com', '::1']);
  assert.equal(checkCallbackUrl('http://127.0.0.1:4096/session/a/prompt', LOOP), 'http://127.0.0.1:4096/session/a/prompt');
  assert.equal(checkCallbackUrl('http://127.8.0.1/x', LOOP), 'http://127.8.0.1/x');
  assert.equal(checkCallbackUrl('http://[::1]:9/x', LOOP), 'http://[::1]:9/x');
  assert.throws(() => checkCallbackUrl('http://example.com/x', LOOP), /only sends callbacks to localhost/);
  assert.throws(() => checkCallbackUrl('http://127.0.0.1.evil.test/x', LOOP), /only sends/);
  assert.throws(() => checkCallbackUrl('http://u:p@127.0.0.1/x', LOOP), /user name or password/);
  assert.throws(() => checkCallbackUrl('file:///etc/passwd', LOOP), /http or https/);
  assert.throws(() => checkCallbackUrl('http://127.0.0.1/x', []), /doesn't send callbacks/);
  assert.equal(checkCallbackUrl('https://a.example.com/x', ['*.example.com']), 'https://a.example.com/x');
  assert.throws(() => checkCallbackUrl('https://example.com.evil/x', ['*.example.com']), /only sends/);
  assert.throws(() => checkCallbackUrl('https://badexample.com/x', ['*.example.com']), /only sends/);
});

test('body templates: known placeholders, JSON once filled, values escaped', () => {
  assert.throws(() => checkCallbackBody('{"t": "{{secret}}"}'), /unknown placeholder/);
  assert.throws(() => checkCallbackBody('{"t": {{message}}}'), /must be JSON/);
  const tpl = checkCallbackBody('{"parts":[{"type":"text","text":"{{message}}"}]}');
  const out = JSON.parse(fillBody(tpl, { message: 'say "hi"\nand {{answer}}', answer: 'x' }));
  assert.equal(out.parts[0].text, 'say "hi"\nand {{answer}}', 'a value is never filled in again');
});

test('asks: urgency and a callback, queued only on the owner answering or setting aside', async () => {
  const s = new Store(':memory:', { owner: 'John', callbackHosts: LOOP });
  const run = s.startRun(P, 'qa').run.id;
  assert.throws(() => s.post(P, { runId: run, channel: 'qa', title: 'x', text: 'x', callbackUrl: 'http://127.0.0.1/x' }), /only go with needs_you/);
  const bare = new Store(':memory:'); // a Store sends no callbacks unless told which hosts
  assert.throws(() => bare.post(P, { runId: bare.startRun(P).run.id, channel: 'x', title: 'x', text: 'x', needsYou: 'q', callbackUrl: 'http://127.0.0.1/x' }), /doesn't send callbacks/);
  assert.throws(() => s.post(P, { runId: run, channel: 'qa', title: 'x', text: 'x', needsYou: 'q', urgency: 'soon' }), /blocking or later/);
  const t = s.post(P, {
    runId: run, channel: 'qa', title: 'Copies', text: 'Asking.', needsYou: 'Who sees a copy?', urgency: 'blocking',
    callbackUrl: 'http://127.0.0.1:9/inbox', callbackBody: '{"text": "{{message}}", "answer": "{{answer}}"}',
  });
  assert.deepEqual([t.needs.urgency, t.needs.callback], ['blocking', '127.0.0.1:9']);
  // Asking again keeps the callback, and can't send it elsewhere.
  const run2 = s.startRun(P, 'qa', { agent: 'two' }).run.id;
  assert.equal(s.post(P, { runId: run2, thread: t.id, text: 'Also this.', needsYou: 'Who sees a copy, and can they edit?' }).needs.callback, '127.0.0.1:9');
  assert.throws(() => s.post(P, { runId: run2, thread: t.id, text: 'x', needsYou: 'q', callbackUrl: 'http://127.0.0.1:10/mine' }), /waiting with its answer going to 127\.0\.0\.1:9/);
  s.post(P, { runId: run, thread: t.id, text: 'Back to the first question.', needsYou: 'Who sees a copy?', urgency: 'blocking' });
  const later = s.post(P, { runId: run, channel: 'qa', title: 'Later', text: 'x', needsYou: 'No rush' });
  assert.deepEqual(s.needs(P).map((x) => x.id), [t.id, later.id], 'blocking first');
  // An agent's reply sends nothing; the owner's answer queues one delivery.
  s.post(P, { runId: run, thread: t.id, text: 'More detail.' });
  assert.equal(s.dueCallbacks().length, 0);
  s.post(P, { thread: t.id, text: 'Private by default.' });
  s.post(P, { thread: t.id, text: 'And a follow-up.' });
  const [c] = s.dueCallbacks();
  assert.equal(s.dueCallbacks().length, 1);
  assert.deepEqual(JSON.parse(c.body), { text: 'Your question on the board ("Who sees a copy?") was answered by John: Private by default.', answer: 'Private by default.' });
  // Setting aside the other one sends the board's own payload.
  s.post(P, { runId: run, thread: later.id, text: 'x', needsYou: 'No rush', callbackUrl: 'http://localhost:9/x' });
  s.clearNeeds(P, later.id);
  const body = JSON.parse(s.dueCallbacks()[1].body);
  assert.equal(body.event, 'ask.set-aside');
  assert.equal(body.answer, null);
  assert.match(body.message, /was set aside by John without an answer/);
});

test('the sender: retries, gives up, never follows a redirect, and rechecks the host', async () => {
  let clock = new Date('2026-12-07T12:00:00Z');
  const s = new Store(':memory:', { owner: 'John', now: () => clock, callbackHosts: LOOP });
  const run = s.startRun(P, 'qa').run.id;
  const ask = (url) => {
    const t = s.post(P, { runId: run, channel: 'qa', title: url, text: 'x', needsYou: 'q', callbackUrl: url });
    s.post(P, { thread: t.id, text: 'yes' });
    return t.id;
  };
  const seen = [];
  const answers = { ok: 200, flaky: 500, moved: 302 };
  const fetchImpl = async (url, o) => {
    seen.push({ url, redirect: o.redirect, event: o.headers['x-board-event'] });
    return new Response('', { status: answers[new URL(url).pathname.slice(1)] ?? 404 });
  };
  const sender = new CallbackSender(s, { fetchImpl });
  const ok = ask('http://127.0.0.1:1/ok');
  const flaky = ask('http://127.0.0.1:1/flaky');
  const moved = ask('http://127.0.0.1:1/moved');
  await sender.kick();
  clearTimeout(sender.timer);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((x) => x.redirect === 'manual' && x.event === 'ask.answered'));
  assert.equal(s.thread(P, ok).callbacks[0].status, 'sent');
  assert.match(s.thread(P, moved).callbacks[0].error, /redirect/);
  for (let i = 0; i < 4; i++) {
    clock = new Date(clock.getTime() + 200_000);
    await sender.kick();
    clearTimeout(sender.timer);
  }
  const f = s.thread(P, flaky).callbacks[0];
  assert.deepEqual([f.status, f.attempts, f.error], ['failed', 4, 'HTTP 500']);
  assert.equal(seen.length, 9, 'two asks tried four times each, one sent once');
  assert.ok(s.state(P).events.some((e) => e.kind === 'callback.failed'));
  // A host the owner has since taken off the list isn't called.
  const later = ask('http://127.0.0.1:1/ok');
  sender.hosts = ['agents.internal'];
  await sender.kick();
  clearTimeout(sender.timer);
  assert.equal(seen.length, 9);
  assert.match(s.thread(P, later).callbacks[0].error, /only sends callbacks/);
  // Once stopped, nothing more goes out, and a closed database doesn't crash it.
  await sender.stop();
  ask('http://127.0.0.1:1/ok');
  s.db.close();
  await sender.kick();
  sender.schedule();
  assert.equal(seen.length, 9);
});

test('end to end over HTTP and MCP: the owner answers and the agent server gets the POST', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-cb-'));
  const file = join(dir, 'tokens.json');
  writeTokensFile(file, [
    { name: 'john', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' },
    { name: 'agents', scope: 'agent', projects: [P], hash: hashToken('ag'), created: '' },
  ]);
  let got;
  const arrived = new Promise((resolve) => (got = resolve));
  const agentServer = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.end('{}');
      got({ path: req.url, type: req.headers['content-type'], body: JSON.parse(body) });
    });
  });
  await new Promise((r) => agentServer.listen(0, '127.0.0.1', r));
  const store = new Store(':memory:', { owner: 'John', callbackHosts: LOOP });
  const server = createBoardServer({ store, auth: new Auth({ tokensFile: file, recheckMs: 0 }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const mcp = createMcpServer({ api: boardApi({ url: base, token: 'ag', project: P }) });
  let id = 0;
  const tool = async (name, args = {}) => {
    const r = (await mcp.handle({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })).result;
    return { text: r.content[0].text, isError: !!r.isError };
  };
  try {
    await tool('board_start_run');
    const cb = `http://127.0.0.1:${agentServer.address().port}/session/abc/prompt`;
    const posted = await tool('board_post', {
      channel: 'dev', title: 'Which port?', text: 'Need a call.', needs_you: 'Which port should staging use?', urgency: 'blocking',
      callback_url: cb, callback_body: '{"parts":[{"type":"text","text":"{{message}}"}]}',
    });
    assert.match(posted.text, /marked blocking.*POSTed to 127\.0\.0\.1/);
    assert.equal((await tool('board_post', { channel: 'dev', title: 'x', text: 'x', needs_you: 'y', callback_url: 'http://example.com/x' })).isError, true);
    const threadId = store.needs(P)[0].id;
    const res = await fetch(`${base}/api/p/${P}/threads/${threadId}/posts`, {
      method: 'POST', headers: { authorization: 'Bearer own', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Use 8443.' }),
    });
    assert.equal(res.status, 201);
    const hit = await arrived;
    assert.equal(hit.path, '/session/abc/prompt');
    assert.equal(hit.type, 'application/json');
    assert.match(hit.body.parts[0].text, /Your question on the board \("Which port should staging use\?"\) was answered by John: Use 8443\./);
    await server.callbacks.running;
    const text = (await tool('board_read', { path: `threads/${threadId}.md` })).text;
    assert.match(text, /callback to 127\.0\.0\.1:\d+: sent/);
  } finally {
    server.close();
    agentServer.close();
  }
});

test('the server module loads on its own (import order)', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/server.js'); await import('./src/callbacks.js');"], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});
