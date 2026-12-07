import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { boardApi } from '../src/client.js';
import { createMcpServer } from '../src/mcp.js';
import { checkItemSpec, parseRef } from '../src/declared.js';
import { Auth, hashToken, writeTokensFile } from '../src/auth.js';

const P = 'work';
const TICKET = {
  family: 'item', name: 'ticket', description: 'A tracker ticket.',
  statuses: ['todo', 'doing', 'done', 'wont-do'], closed: ['done', 'wont-do'],
  fields: ['size: choice small|large', { name: 'pr', type: 'url' }, 'due: date', 'points: number'],
};

test('item specs: statuses, closed ones and fields are checked', () => {
  assert.deepEqual(checkItemSpec({ statuses: 'open, parked, Closed' }), { statuses: ['open', 'parked', 'closed'], closed: ['closed'], fields: [] });
  assert.throws(() => checkItemSpec({}), /statuses are required/);
  assert.throws(() => checkItemSpec({ statuses: ['a', 'archived'] }), /archived/);
  assert.throws(() => checkItemSpec({ statuses: ['a'], closed: ['a'] }), /open/);
  assert.throws(() => checkItemSpec({ statuses: ['a', 'b'], closed: ['c'] }), /isn't one of/);
  assert.throws(() => checkItemSpec({ statuses: ['a', 'b'], fields: ['x: colour'] }), /type is one of/);
  assert.deepEqual(parseRef('ask:5'), { kind: 'thread', id: '5' });
  assert.deepEqual(parseRef('lantern/LAN-1'), { kind: 'work', id: 'lantern/LAN-1' });
  assert.deepEqual(parseRef('doc:library/a.md'), { kind: 'doc', id: 'a.md' });
  assert.throws(() => parseRef('note:x'), /number/);
});

test('item types: the owner declares, agents propose, and the board enforces them', () => {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P).run.id;
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-1', kind: 'ticket' }), /No item type "ticket". None are declared yet/);
  // With no type, an item is open, done or archived.
  assert.equal(s.putNode(P, { runId: run, path: 'lantern/LAN-1', status: 'done' }).status, 'done');
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-1', status: 'doing' }), /open, done, archived/);
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-1', fields: { size: 'small' } }), /no fields/);

  s.declareType(P, TICKET);
  const t = s.putNode(P, { runId: run, path: 'lantern/LAN-1', kind: 'ticket' });
  assert.equal(t.status, 'done', 'a closed item stays closed when it gets a type');
  assert.equal(t.closed, true);
  const n = s.putNode(P, { runId: run, path: 'lantern/LAN-2', kind: 'ticket', fields: { size: 'large', pr: 'https://example.test/pr/1', points: '3' } });
  assert.equal(n.status, 'todo', 'a new item starts at its first status');
  assert.deepEqual(n.fields, { size: 'large', pr: 'https://example.test/pr/1', points: 3 });
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-2', status: 'blocked' }), /todo, doing, done, wont-do, archived/);
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-2', fields: { size: 'huge' } }), /small, large/);
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-2', fields: { pr: 'javascript:alert(1)' } }), /web address/);
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-2', fields: { due: 'friday' } }), /date/);
  assert.throws(() => s.putNode(P, { runId: run, path: 'lantern/LAN-2', fields: { colour: 'red' } }), /isn't a field/);
  assert.deepEqual(s.putNode(P, { runId: run, path: 'lantern/LAN-2', fields: { size: null } }).fields, { pr: 'https://example.test/pr/1', points: 3 });
  assert.equal(s.putNode(P, { runId: run, path: 'lantern/LAN-2', status: 'archived' }).closed, true);

  // Start work keeps the type and reopens at the first status.
  s.putNode(P, { runId: run, path: 'lantern/LAN-2', status: 'done' });
  assert.equal(s.startWork(P, { runId: run, path: 'lantern/LAN-2' }).node.status, 'todo');

  // Agents propose; nothing is enforced from a proposal until the owner accepts.
  const spike = s.declareType(P, { runId: run, family: 'item', name: 'spike', description: 'Time-boxed digging.', statuses: ['open', 'closed'], reason: 'keeps coming up' });
  assert.equal(spike.status, 'proposed');
  assert.throws(() => s.putNode(P, { runId: run, path: 'x', kind: 'spike' }), /waiting on John/);
  assert.throws(() => s.declareType(P, { runId: run, family: 'item', name: 'ticket', description: 'mine', statuses: ['a', 'b'] }), /already exists/);
  s.decideType(P, 'item', 'spike', true);
  assert.equal(s.putNode(P, { runId: run, path: 'x', kind: 'spike' }).kind, 'spike');
  assert.throws(() => s.decideType(P, 'item', 'spike', false), /in use/);
  // The owner can re-declare a type, but not drop a status an item is in.
  assert.throws(() => s.declareType(P, { ...TICKET, statuses: ['doing', 'done'], closed: ['done'] }), /status this leaves out/);
  assert.equal(s.declareType(P, { ...TICKET, statuses: [...TICKET.statuses, 'in-review'] }).spec.statuses.length, 5);
  // Changing type carries the status across by whether it's closed.
  assert.equal(s.putNode(P, { runId: run, path: 'lantern/LAN-1', kind: 'spike' }).status, 'closed');
  assert.equal(s.putNode(P, { runId: run, path: 'lantern/LAN-1', kind: '' }).status, 'done');
});

test('links: starter types, both ends, what holds an item up, and who can remove them', () => {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P).run.id;
  s.putNode(P, { runId: run, path: 'lantern/LAN-219', title: 'Sync conflicts' });
  s.putNode(P, { runId: run, path: 'lantern/LAN-237', title: 'Offline mode' });
  const ask = s.post(P, { runId: run, channel: 'dev', title: 'Copies', text: 'Private or shared?', needsYou: 'Should copies be private?' });
  const askId = ask.thread?.id ?? ask.id;
  s.writeDoc(P, { runId: run, path: 'design/offline.md', body: '# Offline\n\nQueue edits.' });
  const decision = s.remember(P, { runId: run, text: 'Queue in IndexedDB.', category: 'decision' });

  assert.deepEqual(s.types(P, 'link').map((t) => t.name), ['blocks', 'depends-on', 'relates-to', 'decided-in']);
  const l1 = s.addLink(P, { runId: run, from: 'lantern/LAN-237', type: 'depends-on', to: 'LANTERN/lan-219', note: 'needs the conflict list' });
  assert.equal(l1.to.ref, 'lantern/LAN-219');
  s.addLink(P, { runId: run, from: 'lantern/LAN-237', type: 'depends-on', to: `ask:${askId}` });
  s.addLink(P, { from: `note:${decision.id}`, type: 'decided-in', to: 'doc:design/offline.md' }); // the owner's
  s.addLink(P, { runId: run, from: 'lantern/LAN-237', type: 'relates-to', to: 'doc:design/offline.md' });
  assert.equal(s.addLink(P, { runId: run, from: 'doc:design/offline.md', type: 'relates-to', to: 'lantern/LAN-237' }).id, 4, 'relates-to reads the same both ways, so no duplicate');
  assert.throws(() => s.addLink(P, { runId: run, from: 'lantern/LAN-237', type: 'blocks', to: 'lantern/LAN-237' }), /itself/);
  assert.throws(() => s.addLink(P, { runId: run, from: 'lantern/LAN-237', type: 'duplicates', to: 'lantern/LAN-219' }), /No link type/);
  assert.throws(() => s.addLink(P, { runId: run, from: 'lantern/LAN-237', type: 'blocks', to: 'note:99' }), /No note 99/);

  const ctx = s.startWork(P, { runId: run, path: 'lantern/LAN-237' });
  assert.deepEqual(ctx.blockedBy.map((l) => [l.label, l.other.ref]), [['depends on', 'lantern/LAN-219'], ['depends on', `thread:${askId}`]]);
  const back = s.node(P, 'lantern/LAN-219').links;
  assert.deepEqual(back.map((l) => [l.label, l.other.ref, l.holdsItUp]), [['needed by', 'lantern/LAN-237', true]]);
  assert.deepEqual(s.linksFor(P, 'doc:design/offline.md').map((l) => l.label).sort(), ['decides', 'relates to']);

  // Closing the blocker, or answering the ask, frees the item.
  s.putNode(P, { runId: run, path: 'lantern/LAN-219', status: 'done' });
  s.post(P, { thread: askId, text: 'Private.' }); // the owner's answer
  assert.equal(s.startWork(P, { runId: run, path: 'lantern/LAN-237' }).blockedBy.length, 0);

  // Agents remove their own links, never the owner's; the owner can switch a starter off once unused.
  const owners = s.linksFor(P, `note:${decision.id}`)[0];
  assert.throws(() => s.removeLink(P, owners.id, { runId: run }), /John's/);
  assert.ok(s.removeLink(P, l1.id, { runId: run }).removedAt);
  assert.throws(() => s.decideType(P, 'link', 'decided-in', false), /in use/);
  s.decideType(P, 'link', 'blocks', false);
  assert.throws(() => s.addLink(P, { runId: run, from: 'lantern/LAN-237', type: 'blocks', to: 'lantern/LAN-219' }), /declined/);
  s.decideType(P, 'link', 'blocks', true);
  assert.equal(s.type(P, 'link', 'blocks').starter, true);
  // Agents can propose new link types.
  const dup = s.declareType(P, { runId: run, family: 'link', name: 'duplicates', description: 'Same thing twice.', inverse: 'duplicated by', reason: 'x' });
  assert.equal(dup.status, 'proposed');
  assert.throws(() => s.declareType(P, { family: 'link', name: 'x', description: 'y' }), /inverse is required/);
});

test('docs keep every earlier version', () => {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P).run.id;
  s.writeDoc(P, { runId: run, path: 'notes/a.md', body: '# A\n\none' });
  s.writeDoc(P, { runId: run, path: 'notes/a.md', body: '# A\n\ntwo' });
  s.writeDoc(P, { path: 'notes/a.md', body: '# A\n\nthree' });
  const d = s.doc(P, 'notes/a.md');
  assert.equal(d.version, 3);
  assert.deepEqual(d.versions.map((v) => [v.version, v.by]), [[2, 'Session'], [1, 'Session']]);
  assert.match(s.docVersion(P, 'notes/a.md', 1).body, /one/);
  assert.throws(() => s.docVersion(P, 'notes/a.md', 3), /No version/);
});

test('over HTTP and MCP: only the owner decides types; agents link, propose and read types.md', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-types-'));
  const file = join(dir, 'tokens.json');
  writeTokensFile(file, [
    { name: 'john', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' },
    { name: 'agents', scope: 'agent', projects: [P], hash: hashToken('ag'), created: '' },
  ]);
  const store = new Store(':memory:', { owner: 'John' });
  const server = createBoardServer({ store, auth: new Auth({ tokensFile: file, recheckMs: 0 }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body) => {
    const res = await fetch(`${base}/api/p/${P}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  let id = 0;
  const mcp = createMcpServer({ api: boardApi({ url: base, token: 'ag', project: P }) });
  const tool = async (name, args = {}) => {
    const r = (await mcp.handle({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })).result;
    return { text: r.content[0].text, isError: !!r.isError };
  };
  try {
    assert.equal((await call('ag', 'POST', '/types', TICKET)).status, 403, 'no run means the owner');
    assert.equal((await call('own', 'POST', '/types', TICKET)).data.type.status, 'accepted');
    // A run with no role is a session.
    assert.match((await tool('board_start_run')).text, /session/);
    await tool('board_finish_run', { summary: 'x' });
    assert.match((await tool('board_start_work', { on: 'lantern/LAN-1', kind: 'ticket' })).text, /type: ticket, status: todo/);
    assert.match((await tool('board_work_item', { path: 'lantern/LAN-1', status: 'doing', fields: { size: 'small' } })).text, /ticket, doing/);
    assert.equal((await tool('board_work_item', { path: 'lantern/LAN-1', status: 'nope' })).isError, true);
    await tool('board_work_item', { path: 'lantern/LAN-2', title: 'Other' });
    assert.match((await tool('board_link', { type: 'depends-on', to: 'lantern/LAN-2' })).text, /lantern\/LAN-1 depends on lantern\/LAN-2/);
    const ctx = (await tool('board_start_work', { on: 'lantern/LAN-1' })).text;
    assert.match(ctx, /## Held up by\n- depends on work\/lantern\/LAN-2.md "Other" \(open\) \[link 1\]/);
    assert.match(await (await tool('board_read', { path: 'work/lantern/LAN-2.md' })).text, /needed by work\/lantern\/LAN-1.md/);
    assert.match((await tool('board_propose', { what: 'link-type', name: 'duplicates', description: 'Same thing.', reason: 'dupes', inverse: 'duplicated by' })).text, /waiting on the owner/);
    assert.match((await tool('board_propose', { what: 'item-type', name: 'spike', description: 'Digging.', reason: 'x', statuses: ['open', 'closed'] })).text, /waiting on the owner/);
    const types = (await tool('board_read', { path: 'types.md' })).text;
    assert.match(types, /\*\*ticket\*\*: A tracker ticket\. Statuses: todo > doing > done > wont-do \(closed: done, wont-do\); fields: size \(choice: small\|large\)/);
    assert.match(types, /\*\*blocks\*\* \/ blocked by/);
    assert.match(types, /Waiting on the owner: duplicates/);
    assert.equal((await call('ag', 'POST', '/types/link/duplicates/accept')).status, 403);
    assert.equal((await call('own', 'POST', '/types/link/duplicates/accept')).data.type.status, 'accepted');
    assert.equal((await tool('board_unlink', { id: 1 })).isError, false);
    assert.equal((await call('ag', 'GET', '/links?ref=lantern/LAN-1')).data.links.length, 0);
    // Doc versions over HTTP.
    await tool('board_write_doc', { path: 'a.md', body: '# A\n\none' });
    await tool('board_write_doc', { path: 'a.md', body: '# A\n\ntwo' });
    assert.match((await call('ag', 'GET', '/docs/a.md?version=1')).data.doc.body, /one/);
  } finally {
    server.close();
  }
});

test('review fixes: older kinds, redeclaring, cycles, starters and kept versions', () => {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P).run.id;
  // A board from before types: kind was any word.
  s.putNode(P, { runId: run, path: 'lan/LAN-1', status: 'done' });
  s.putNode(P, { runId: run, path: 'lan/LAN-2' });
  s.db.prepare("UPDATE work_nodes SET kind = 'ticket' WHERE path LIKE 'lan/LAN-%'").run();
  // An agent proposes "ticket"; the owner can still decline it.
  s.declareType(P, { ...TICKET, runId: run, statuses: ['todo', 'doing', 'finished'], closed: ['finished'], fields: [] });
  assert.equal(s.decideType(P, 'item', 'ticket', false).status, 'declined');
  // The owner declares it (over a declined or proposed one), and old items move onto its statuses.
  s.declareType(P, { ...TICKET, statuses: ['todo', 'doing', 'finished'], closed: ['finished'] });
  assert.equal(s.node(P, 'lan/LAN-1').status, 'finished');
  assert.equal(s.node(P, 'lan/LAN-1').closed, true);
  assert.equal(s.node(P, 'lan/LAN-2').status, 'todo');
  // Redeclaring can't strand a stored field value.
  s.putNode(P, { runId: run, path: 'lan/LAN-2', fields: { size: 'large' } });
  assert.throws(() => s.declareType(P, { ...TICKET, statuses: ['todo', 'doing', 'finished'], closed: ['finished'], fields: ['size: number'] }), /LAN-2 has a size/);
  // Starting work doesn't retype an item.
  s.declareType(P, { family: 'item', name: 'bug', description: 'A bug.', statuses: ['open', 'fixed'] });
  assert.equal(s.startWork(P, { runId: run, path: 'lan/LAN-2', kind: 'bug' }).node.kind, 'ticket');
  // Two things can't hold each other up, and a doc or note never holds anything up.
  s.addLink(P, { runId: run, from: 'lan/LAN-1', type: 'blocks', to: 'lan/LAN-2' });
  assert.throws(() => s.addLink(P, { runId: run, from: 'lan/LAN-2', type: 'blocks', to: 'lan/LAN-1' }), /can't hold each other up/);
  s.writeDoc(P, { path: 'plan.md', title: 'Plan', body: 'x' });
  s.addLink(P, { runId: run, from: 'doc:plan.md', type: 'blocks', to: 'lan/LAN-2' });
  assert.deepEqual(s.linksFor(P, 'lan/LAN-2').filter((l) => l.blocking).map((l) => l.other.ref), []);
  // Switching a starter off and on keeps the owner's version of it.
  s.declareType(P, { family: 'link', name: 'relates-to', description: 'Loosely related.', inverse: 'is related to' });
  s.decideType(P, 'link', 'relates-to', false);
  assert.equal(s.decideType(P, 'link', 'relates-to', true).spec.inverse, 'is related to');
  // A doc keeps its last 50 versions.
  for (let i = 0; i < 60; i++) s.writeDoc(P, { path: 'plan.md', title: 'Plan', body: `v${i}` });
  const versions = s.doc(P, 'plan.md').versions;
  assert.equal(versions.length, 50);
  assert.equal(versions.at(-1).version, 11);
});
