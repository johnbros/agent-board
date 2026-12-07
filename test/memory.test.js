import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { boardApi } from '../src/client.js';
import { createMcpServer } from '../src/mcp.js';
import { checkWorkPath, ftsQuery } from '../src/memory.js';
import { Auth, hashToken, writeTokensFile } from '../src/auth.js';

const P = 'work';

test('work paths: tiers by /, case-insensitive, nothing that escapes', () => {
  assert.equal(checkWorkPath(' /lantern/rc-4.2/LAN-212/ '), 'lantern/rc-4.2/LAN-212');
  assert.equal(checkWorkPath('work/notes.md'), 'work/notes.md', 'a tier may be called work, and a name may end in .md');
  for (const bad of ['', '/', 'a/../b', 'a//b', 'a b', '.hidden', 'a/b/c/d/e/f/g', 'x'.repeat(65)]) {
    assert.throws(() => checkWorkPath(bad), /path|levels|deep/, bad);
  }
  assert.equal(ftsQuery('Sync "token" rot*'), '"sync"* "token"* "rot"*');
  assert.equal(ftsQuery('a b', { any: true }), '"a"* OR "b"*');
  assert.equal(ftsQuery('!!!'), '');
});

test('start work creates the tiers, records the session, and brings back what was noted', () => {
  const s = new Store(':memory:', { owner: 'John' });
  s.declareType(P, { family: 'item', name: 'ticket', description: 'A tracker ticket.', statuses: ['todo', 'doing', 'done'] });
  const r1 = s.startRun(P, 'session').run.id;
  const first = s.startWork(P, { runId: r1, path: 'lantern/rc-4.2/LAN-212', title: 'Copy keeps sharing', kind: 'ticket' });
  assert.equal(first.node.path, 'lantern/rc-4.2/LAN-212');
  assert.deepEqual(first.chain.map((c) => c.path), ['lantern', 'lantern/rc-4.2']);
  assert.equal(first.node.kind, 'ticket');
  assert.equal(first.lasting.length + first.working.length + first.board.length, 0);

  s.remember(P, { text: 'Keep PRs to one concern.', category: 'how-i-work' }); // the owner, board-wide
  s.remember(P, { runId: r1, text: 'Sync tokens are cached 10 minutes; restart the worker after rotating.', category: 'gotcha', on: 'lantern' });
  s.remember(P, { runId: r1, text: 'Repro: a shared notebook with two members.', category: 'progress', on: 'lantern/rc-4.2/LAN-212' });
  s.remember(P, { runId: r1, text: 'Unrelated progress elsewhere.', category: 'progress', on: 'lantern/rc-4.2/LAN-219' });
  s.finishRun(P, r1, 'Found the repro');

  const r2 = s.startRun(P, 'session').run.id;
  const again = s.startWork(P, { runId: r2, path: 'LANTERN/RC-4.2/lan-212' });
  assert.equal(again.node.path, 'lantern/rc-4.2/LAN-212', 'the first spelling is kept');
  assert.deepEqual(again.board.map((n) => n.text), ['Keep PRs to one concern.']);
  assert.deepEqual(again.lasting.map((n) => n.on), ['lantern'], 'lasting notes from the tiers above');
  assert.deepEqual(again.working.map((n) => n.text), ['Repro: a shared notebook with two members.'], "only this spot's working notes");
  assert.deepEqual(again.sessions.map((x) => x.summary), ['Found the repro']);
  // With no place given, a run's note lands on what it is working on; notes about the person stay board-wide.
  assert.equal(s.remember(P, { runId: r2, text: 'Tried a fresh token.', category: 'progress' }).on, 'lantern/rc-4.2/LAN-212');
  assert.equal(s.remember(P, { runId: r2, text: 'Uses fish shell.', category: 'tools' }).on, null);
  assert.equal(s.node(P, 'lantern/rc-4.2').children.length, 2);
  assert.equal(s.workTree(P).find((n) => n.path === 'lantern/rc-4.2/LAN-212').sessions, 2);
  // Memory edits aren't plan changes, so they don't pad a run's digest.
  assert.equal(s.startRun(P, 'planning').changes.length, 0);
});

test('categories: agents file in accepted ones and propose new ones; the owner decides', () => {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P, 'session').run.id;
  assert.throws(() => s.remember(P, { runId: run, text: 'x', category: 'runbook' }), /No category "runbook".*gotcha/);
  const c = s.addCategory(P, { runId: run, name: 'Runbook', description: 'Steps to recover a service.', reason: 'keeps coming up' });
  assert.equal(c.status, 'proposed');
  assert.throws(() => s.remember(P, { runId: run, text: 'x', category: 'runbook' }), /proposed, not open/);
  assert.throws(() => s.addCategory(P, { runId: run, name: 'runbook', description: 'again' }), /already exists/);
  assert.throws(() => s.addCategory(P, { runId: run, name: 'gotcha', description: 'dup' }), /already exists/);
  assert.equal(s.decideCategory(P, 'runbook', true).status, 'accepted');
  assert.equal(s.remember(P, { runId: run, text: 'Restart sync with `make sync-restart`.', category: 'runbook' }).lifespan, 'lasting');
  assert.throws(() => s.decideCategory(P, 'runbook', false), /has notes/);
  s.addCategory(P, { runId: run, name: 'vibes', description: 'Feelings.' });
  s.decideCategory(P, 'vibes', false);
  assert.throws(() => s.addCategory(P, { runId: run, name: 'vibes', description: 'again' }), /declined/);
  // Starter categories are a starting point: the owner can switch an empty one off, and back on.
  assert.equal(s.decideCategory(P, 'how-it-works', false).status, 'declined');
  assert.throws(() => s.remember(P, { runId: run, text: 'x', category: 'how-it-works' }), /switched off, not open/);
  assert.equal(s.decideCategory(P, 'how-it-works', true).status, 'accepted');
  assert.equal(s.categories(P).filter((c) => c.name === 'how-it-works').length, 1);
  // A starter with notes in it stays on, and leaves nothing behind.
  s.remember(P, { runId: run, text: 'Sync retries three times.', category: 'how-it-works' });
  assert.throws(() => s.decideCategory(P, 'how-it-works', false), /has notes/);
  assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM categories WHERE project = ? AND name = 'how-it-works'`).get(P).n, 0);
  // The owner adding a switched-off or declined category brings it back; agents still can't.
  s.decideCategory(P, 'tools', false);
  assert.throws(() => s.addCategory(P, { runId: run, name: 'tools', description: 'x' }), /switched off/);
  assert.equal(s.addCategory(P, { name: 'tools', description: 'ignored for a starter' }).status, 'accepted');
  assert.equal(s.addCategory(P, { name: 'vibes', description: 'How a release felt.' }).description, 'How a release felt.');
  // The last open category stays on, so notes always have somewhere to go.
  const t = new Store(':memory:', { owner: 'John' });
  const open = t.categories(P).filter((c) => c.status === 'accepted').map((c) => c.name);
  for (const name of open.slice(1)) t.decideCategory(P, name, false);
  assert.throws(() => t.decideCategory(P, open[0], false), /last category/);
  // Agents can't fill the board with proposals, but the owner is never locked out.
  for (let i = 0; i < 45; i++) try { s.addCategory(P, { runId: run, name: `spam-${i}`, description: 'x' }); } catch {}
  assert.throws(() => s.addCategory(P, { runId: run, name: 'one-more', description: 'x' }), /already/);
  assert.equal(s.addCategory(P, { name: 'owners-own', description: 'Mine.' }).status, 'accepted');
});

test("notes: replacing retires the old one, agents can't replace the owner's, the owner edits and archives", () => {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P, 'session').run.id;
  const a = s.remember(P, { runId: run, text: 'Deploys go out Tuesdays.', category: 'how-it-works', on: 'lantern' });
  const b = s.remember(P, { runId: run, text: 'Deploys go out Tuesdays and Thursdays now.', category: 'how-it-works', replaces: a.id });
  assert.equal(b.on, 'lantern', 'a replacement stays where the old note was');
  assert.equal(s.notes(P, { status: 'all' }).find((n) => n.id === a.id).replacedBy, b.id);
  assert.deepEqual(s.search(P, 'deploys').results.map((h) => h.id), [b.id], 'the retired note leaves search');
  assert.throws(() => s.remember(P, { runId: run, text: 'again', category: 'how-it-works', replaces: a.id }), /already replaced/);

  const owners = s.remember(P, { text: 'Never force-push shared branches.', category: 'how-i-work' });
  assert.throws(() => s.remember(P, { runId: run, text: 'x', category: 'how-i-work', replaces: owners.id }), /John's/);

  const w = s.remember(P, { runId: run, text: 'Halfway through the migration.', category: 'progress', on: 'lantern/LAN-1' });
  assert.equal(w.lifespan, 'working');
  assert.equal(s.editNote(P, w.id, { lifespan: 'lasting', category: 'how-it-works' }).lifespan, 'lasting');
  assert.equal(s.editNote(P, w.id, { status: 'archived' }).status, 'archived');
  assert.equal(s.search(P, 'migration').results.length, 0);
  assert.equal(s.editNote(P, w.id, { status: 'active', on: '' }).on, null);
  assert.equal(s.search(P, 'migration').results.length, 1);
  assert.throws(() => s.remember(P, { runId: run, text: 'x'.repeat(4001), category: 'gotcha' }), /library doc/);
  // A replaced note stays replaced: only its newest version is live.
  const v1 = s.remember(P, { runId: run, text: 'v1', category: 'gotcha' });
  s.remember(P, { runId: run, text: 'v2', category: 'gotcha', replaces: v1.id });
  assert.throws(() => s.editNote(P, v1.id, { status: 'active' }), /replaced by/);
});

test('search covers notes, docs, posts and the work tree, and falls back to any word', () => {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P, 'dev').run.id;
  s.writeDoc(P, { runId: run, path: 'design/offline.md', body: '# Offline mode\n\nQueue edits in IndexedDB while offline.' });
  s.post(P, { runId: run, channel: 'dev', title: 'Offline queue', text: 'The queue drops edits after 500 items.' });
  s.remember(P, { runId: run, text: 'IndexedDB quota is 50 MB on Safari.', category: 'gotcha' });
  s.putNode(P, { runId: run, path: 'lantern/LAN-237', title: 'Offline mode PR', summary: 'Waiting on review.' });
  const kinds = (q, o) => s.search(P, q, o).results.map((h) => h.kind).sort();
  // A match in the title ranks above one in the body.
  s.remember(P, { runId: run, text: 'Body mentions zebra once.', category: 'gotcha' });
  s.remember(P, { runId: run, text: 'Nothing here.', category: 'gotcha', title: 'Zebra' });
  assert.equal(s.search(P, 'zebra').results[0].title, 'Zebra');
  assert.deepEqual(kinds('indexeddb'), ['doc', 'note']);
  assert.deepEqual(kinds('offline'), ['doc', 'post', 'work']);
  assert.deepEqual(kinds('offline', { kinds: ['post'] }), ['post']);
  const loose = s.search(P, 'safari banana');
  assert.equal(loose.loose, true);
  assert.equal(loose.results[0].kind, 'note');
  assert.match(loose.results[0].snippet, /\[Safari\]/);
  assert.ok(Array.isArray(s.search(P, '"); DROP TABLE notes; -- NEAR(* AND').results), 'odd input is just words');
  assert.equal(s.search(P, '').results.length, 0);
  assert.equal(s.search('other', 'offline').results.length, 0, 'one project never sees another');
});

test('an existing database gets a search index built on first open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-mem-'));
  const file = join(dir, 'b.db');
  try {
    let s = new Store(file, { owner: 'John' });
    const run = s.startRun(P, 'dev').run.id;
    s.writeDoc(P, { runId: run, path: 'notes/a.md', body: '# A\n\nPelican crossing.' });
    s.db.exec('DELETE FROM search');
    s.close();
    s = new Store(file, { owner: 'John' });
    assert.equal(s.search(P, 'pelican').results.length, 1);
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('over HTTP: agents write as their run, only the owner edits notes and decides categories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-mem-'));
  const file = join(dir, 'tokens.json');
  writeTokensFile(file, [
    { name: 'john', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' },
    { name: 'agents', scope: 'agent', projects: ['p1'], hash: hashToken('ag'), created: '' },
  ]);
  const store = new Store(':memory:', { owner: 'John' });
  const server = createBoardServer({ store, auth: new Auth({ tokensFile: file, recheckMs: 0 }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/api/p/p1`;
  const call = async (token, method, path, body) => {
    const res = await fetch(url + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try {
    assert.equal((await call('ag', 'POST', '/notes', { text: 'x', category: 'gotcha' })).status, 403, 'no run means the owner');
    assert.equal((await call('ag', 'POST', '/work/start', { path: 'a/b' })).status, 400);
    const run = (await call('ag', 'POST', '/runs', { role: 'session' })).data.run.id;
    const started = await call('ag', 'POST', '/work/start', { run, path: 'lantern/LAN-9', title: 'Fix it' });
    assert.equal(started.status, 200);
    assert.match(started.data.text, /# Working on lantern\/LAN-9: Fix it/);
    const note = (await call('ag', 'POST', '/notes', { run, text: 'Cache is per tab.', category: 'how-it-works', on: 'lantern' })).data.note;
    assert.equal(note.by, 'Session');
    assert.equal((await call('ag', 'POST', `/notes/${note.id}`, { status: 'archived' })).status, 403);
    assert.equal((await call('own', 'POST', `/notes/${note.id}`, { status: 'archived' })).data.note.status, 'archived');
    assert.equal((await call('ag', 'POST', '/categories', { run, name: 'runbook', description: 'Recovery steps.', reason: 'ops' })).status, 201);
    assert.equal((await call('ag', 'POST', '/categories/runbook/accept')).status, 403);
    assert.equal((await call('own', 'POST', '/categories/runbook/accept')).data.category.status, 'accepted');
    assert.equal((await call('own', 'POST', '/categories', { name: 'people', description: 'Who owns what.' })).data.category.status, 'accepted');
    assert.equal((await call('ag', 'POST', '/categories/tools/decline')).status, 403);
    const put = await call('ag', 'PUT', '/work/lantern/LAN-10', { run, title: "Dana's ticket", record_only: true });
    assert.equal(put.data.node.recordOnly, true);
    assert.equal((await call('ag', 'GET', '/work/lantern')).data.node.children.length, 2);
    assert.equal((await call('ag', 'GET', '/search?q=dana')).data.results[0].path, 'lantern/LAN-10');
    const st = (await call('own', 'GET', '/state')).data;
    assert.ok(st.memory.tree.length === 3 && st.memory.categories.some((c) => c.name === 'people'));
    assert.equal((await call('ag', 'GET', '/work/nope')).status, 404);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP: start work in one call, remember where you are, recall, and read the memory as files', async () => {
  const store = new Store(':memory:', { owner: 'John' });
  const http = createBoardServer({ store, token: 'secret' });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  const api = boardApi({ url: `http://127.0.0.1:${http.address().port}`, token: 'secret', project: P });
  let id = 0;
  const session = () => {
    const mcp = createMcpServer({ api });
    const call = async (name, args = {}) => {
      const r = (await mcp.handle({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })).result;
      return { text: r.content[0].text, isError: !!r.isError };
    };
    return { mcp, call, read: async (path) => (await call('board_read', { path })).text };
  };
  try {
    const a = session();
    assert.match((await a.call('board_remember', { text: 'x', category: 'gotcha' })).text, /board_start_work/);
    const first = await a.call('board_start_work', { on: 'lantern/rc-4.2/LAN-212', title: 'Copy keeps sharing' });
    assert.match(first.text, /You are the first session on it/);
    assert.match(first.text, /You started run r_\w+ as session/);
    assert.match(first.text, /# Board digest for session/);
    assert.match((await a.call('board_remember', { text: 'Repro needs two members.', category: 'progress' })).text, /on lantern\/rc-4.2\/LAN-212/);
    assert.match((await a.call('board_remember', { text: 'John runs tests with `npm t -- --watch`.', category: 'tools' })).text, /board-wide/);
    assert.match((await a.call('board_remember', { text: 'Sharing lives in share.ts.', category: 'how-it-works', on: 'lantern' })).text, /on lantern\./);
    assert.match((await a.call('board_work_item', { path: 'lantern/rc-4.2/LAN-219', title: "Dana's sync ticket", record_only: true })).text, /record only/);
    assert.match((await a.call('board_propose', { what: 'category', name: 'runbook', description: 'Recovery steps.', reason: 'ops steps' })).text, /waiting on the owner/);
    const second = await a.call('board_start_work', { on: 'lantern/rc-4.2/LAN-219' });
    assert.ok(!second.isError && !/You started run/.test(second.text), 'a second spot in the same run reuses it');
    await a.call('board_finish_run', { summary: 'Found the repro' });

    const b = session();
    const back = await b.call('board_start_work', { on: 'lantern/rc-4.2/LAN-212', role: 'dev' });
    assert.match(back.text, /What John wants every session to know[\s\S]*npm t -- --watch/);
    assert.match(back.text, /Lasting notes on LAN-212 and above[\s\S]*share\.ts/);
    assert.match(back.text, /Repro needs two members/);
    assert.match(back.text, /Earlier sessions on it\n- .* Session: Found the repro/);
    assert.match(back.text, /as dev/);

    assert.match((await b.call('board_recall', { query: 'share' })).text, /note \[\d+\] \(how-it-works, on lantern/);
    assert.match((await b.call('board_recall', { query: 'zebra' })).text, /Nothing on the board matches/);
    assert.match(await b.read('work.md'), /- lantern \(1 note\)\n  - rc-4.2\n    - LAN-212: Copy keeps sharing \(1 note, 2 sessions\)\n    - LAN-219: Dana's sync ticket \(record only, 1 session\)/);
    assert.match(await b.read('work/lantern/rc-4.2/LAN-212.md'), /## Working notes\n- \[\d+\] progress, working; Session.*\n  > Repro needs two members\./);
    assert.match(await b.read('categories.md'), /## Waiting on the owner\n- runbook/);
    assert.match(await b.read('memory/tools.md'), /npm t -- --watch/);
    assert.match(await b.read('work'), /- lantern\.md/);
    assert.match(await b.read(''), /- work\.md[\s\S]*- categories\.md[\s\S]*- memory\//);
    assert.match(await b.read('docs/memory.md'), /# Work memory/);
  } finally {
    http.close();
  }
});
