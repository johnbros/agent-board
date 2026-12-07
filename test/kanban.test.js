// The Kanban board: columns the owner declares, a backlog, cards moved by
// agents and the owner, status kept in step, and a history of moves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';

function clock() {
  let t = Date.parse('2026-12-07T13:00:00Z');
  return () => new Date((t += 60_000));
}
const names = (col) => col.cards.map((c) => c.path);
const place = (s, p, name) => (name === 'backlog' ? s.kanban(p).backlog : s.kanban(p).columns.find((c) => c.name === name));

test('a new board has the starter columns and an empty backlog', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  const k = s.kanban('x');
  assert.equal(k.starter, true);
  assert.deepEqual(k.columns.map((c) => [c.name, c.done]), [['todo', false], ['doing', false], ['done', true]]);
  assert.deepEqual(k.backlog.cards, []);
});

test('agents move cards as their run, and the owner sees every move with who made it', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  const dev = s.startRun('x', 'dev', { agent: 'gate' });
  const out = s.moveCard('x', { runId: dev.run.id, path: 'app/LAN-1', title: 'Gate', to: 'backlog' });
  assert.equal(out.card.column, 'backlog');
  assert.equal(out.card.title, 'Gate');
  s.moveCard('x', { runId: dev.run.id, path: 'app/LAN-2', title: 'Theme', to: 'backlog' });
  s.moveCard('x', { runId: dev.run.id, path: 'app/LAN-2', to: 'backlog', position: 0 });
  assert.deepEqual(names(place(s, 'x', 'backlog')), ['app/LAN-2', 'app/LAN-1']);
  s.moveCard('x', { runId: dev.run.id, path: 'app/LAN-1', to: 'doing', note: 'starting' });

  // The owner moves one back. It's a change the next run hears about.
  s.moveCard('x', { path: 'app/LAN-1', to: 'todo', note: 'wait for the design' });
  s.finishRun('x', dev.run.id, 'ok');
  const next = s.startRun('x', 'dev', { agent: 'gate' });
  assert.match(next.digest, /John moved LAN-1 "Gate" from Doing to To do: wait for the design/);
  assert.match(next.digest, /## The board/);

  const h = s.cardHistory('x', 'app/LAN-1');
  assert.deepEqual(h.map((m) => [m.by, m.from, m.to]), [['Dev (gate)', null, 'backlog'], ['Dev (gate)', 'backlog', 'doing'], ['John', 'doing', 'todo']]);
  assert.equal(h[2].byOwner, true);
  assert.equal(h[1].note, 'starting');
  assert.equal(s.card('x', s.nodeRow('x', 'app/LAN-1').id).lastMove.by, 'John');
  // The card's page lists its moves too.
  assert.equal(s.node('x', 'app/LAN-1').moves.length, 3);
});

test('a done column closes a card, moving out reopens it, and status moves the card', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  s.declareType('x', { family: 'item', name: 'ticket', description: 'A ticket.', statuses: ['todo', 'doing', 'in-review', 'done', 'wont-do'], closed: ['done', 'wont-do'] });
  s.declareColumns('x', { columns: ['todo', 'doing', 'in-review', { name: 'done', done: true }] });
  s.putNode('x', { path: 'app/T-1', title: 'One', kind: 'ticket' });
  const r = s.startRun('x', 'dev');
  // A column named like a status sets it.
  assert.equal(s.moveCard('x', { runId: r.run.id, path: 'app/T-1', to: 'in-review' }).card.status, 'in-review');
  assert.equal(s.moveCard('x', { runId: r.run.id, path: 'app/T-1', to: 'done' }).card.status, 'done');
  // Out of done: reopened to the column's status.
  assert.equal(s.moveCard('x', { runId: r.run.id, path: 'app/T-1', to: 'doing' }).card.status, 'doing');
  // And the other way: setting the status moves the card.
  s.putNode('x', { path: 'app/T-1', status: 'wont-do' });
  assert.equal(s.nodeRow('x', 'app/T-1').col, 'done');
  s.putNode('x', { path: 'app/T-1', status: 'todo' });
  assert.equal(s.nodeRow('x', 'app/T-1').col, 'todo');
  // Untyped cards: open and done.
  s.moveCard('x', { runId: r.run.id, path: 'app/plain', to: 'done' });
  assert.equal(s.nodeRow('x', 'app/plain').status, 'done');
  // Archiving takes it off the board; an archived card can't be moved.
  s.putNode('x', { path: 'app/plain', status: 'archived' });
  assert.equal(s.nodeRow('x', 'app/plain').col, null);
  assert.throws(() => s.moveCard('x', { path: 'app/plain', to: 'todo' }), /archived/);
});

test('columns: wip limits warn, removed columns need their cards moved, bad names are refused', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  s.declareColumns('x', { columns: [{ name: 'todo' }, { name: 'doing', wip: 1 }, { name: 'review' }, { name: 'done', done: true }] });
  s.moveCard('x', { path: 'a', to: 'doing' });
  assert.match(s.moveCard('x', { path: 'b', to: 'doing' }).warning, /Doing has 2 cards; its limit is 1/);
  assert.equal(place(s, 'x', 'doing').over, true);
  s.moveCard('x', { path: 'c', to: 'review' });
  assert.throws(() => s.declareColumns('x', { columns: ['todo', 'doing', 'done'] }), /"review" still has 1 card/);
  s.declareColumns('x', { columns: ['todo', 'doing', 'done'], moves: { review: 'doing' } });
  assert.deepEqual(names(place(s, 'x', 'doing')), ['a', 'b', 'c']);
  assert.equal(s.cardHistory('x', 'c').at(-1).note, '"review" was removed');
  assert.equal(s.kanban('x').columns.at(-1).done, true, 'the last column is done when none is marked');

  assert.throws(() => s.declareColumns('x', { columns: ['backlog', 'done'] }), /backlog already/);
  assert.throws(() => s.declareColumns('x', { columns: ['off', 'done'] }), /off the board/);
  assert.throws(() => s.declareColumns('x', { columns: ['a', 'a'] }), /must differ/);
  assert.throws(() => s.declareColumns('x', { columns: [{ name: 'a', done: true }] }), /one column has to be open/);
  assert.throws(() => s.declareColumns('x', { columns: [] }), /columns is a list/);
  assert.throws(() => s.moveCard('x', { path: 'a', to: 'nowhere' }), /todo, doing, done/);
  assert.throws(() => s.moveCard('x', { path: 'a', to: '' }), /to is required/);
  assert.throws(() => s.moveCard('x', { path: 'a', to: 'todo', before: 'zz' }), /isn't a card in todo/);
  assert.throws(() => s.moveCard('x', { path: 'nope', to: 'off' }), /Nothing at nope/);
});

test('a finished run cannot move cards, and taking a card off keeps it in the tree', () => {
  const s = new Store(':memory:', { now: clock() });
  const r = s.startRun('x', 'planning');
  s.moveCard('x', { runId: r.run.id, path: 'a', to: 'todo' });
  s.finishRun('x', r.run.id, '');
  assert.throws(() => s.moveCard('x', { runId: r.run.id, path: 'a', to: 'doing' }), /already finished/);
  s.moveCard('x', { path: 'a', to: 'off' });
  assert.equal(s.kanban('x').columns[0].cards.length, 0);
  assert.ok(s.nodeRow('x', 'a'));
});

test('a card shows what blocks it, its notes and its sessions', () => {
  const s = new Store(':memory:', { now: clock() });
  const r = s.startRun('x', 'dev');
  s.startWork('x', { runId: r.run.id, path: 'app/b', title: 'B' });
  s.remember('x', { runId: r.run.id, text: 'Something to know', category: 'context' });
  s.moveCard('x', { runId: r.run.id, path: 'app/b', to: 'todo' });
  s.moveCard('x', { runId: r.run.id, path: 'app/a', title: 'A', to: 'todo' });
  s.addLink('x', { runId: r.run.id, from: 'app/b', type: 'depends-on', to: 'app/a' });
  const b = place(s, 'x', 'todo').cards.find((c) => c.path === 'app/b');
  assert.deepEqual(b.blockedBy.map((x) => x.title), ['A']);
  assert.equal(b.notes, 1);
  assert.equal(b.sessions, 1);
  assert.equal(b.parent, 'app');
});

test('changing the columns keeps finished work finished and statuses in step', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  s.moveCard('x', { path: 'a', to: 'done' });
  s.moveCard('x', { path: 'b', to: 'doing' });
  assert.equal(s.card('x', s.nodeRow('x', 'a').id).status, 'done');
  // Renaming the done column on the page sends its cards to the new done column; the server keeps them closed either way.
  s.declareColumns('x', { columns: [{ name: 'todo' }, { name: 'doing' }, { name: 'shipped', done: true }], moves: { done: 'Shipped' } });
  assert.deepEqual(names(place(s, 'x', 'shipped')), ['a']);
  assert.equal(s.nodeRow('x', 'a').status, 'done');
  // Sent to the backlog by a removed column, a done card stays done.
  s.declareColumns('x', { columns: [{ name: 'todo' }, { name: 'end', done: true }], moves: { doing: 'backlog', shipped: 'backlog' } });
  assert.deepEqual(names(place(s, 'x', 'backlog')), ['b', 'a']);
  assert.equal(s.nodeRow('x', 'a').status, 'done', 'a done card in the backlog stays done');
  assert.equal(s.nodeRow('x', 'b').status, 'open');
  // A kept column whose done flag flips brings its cards along.
  s.moveCard('x', { path: 'c', to: 'todo' });
  s.declareColumns('x', { columns: [{ name: 'todo', done: true }, { name: 'end' }] });
  assert.equal(s.nodeRow('x', 'c').status, 'done');
  // A column named "constructor" with a moves object still asks where its cards go.
  s.declareColumns('x', { columns: [{ name: 'constructor' }, { name: 'end', done: true }], moves: { todo: 'end' } });
  s.moveCard('x', { path: 'd', to: 'constructor' });
  assert.throws(() => s.declareColumns('x', { columns: [{ name: 'next' }, { name: 'end', done: true }], moves: {} }), /still has 1 card/);
});

test('small move edges: off twice, next to itself, and a column named like a closed status', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  s.moveCard('x', { path: 'a', to: 'todo' });
  s.moveCard('x', { path: 'b', to: 'todo' });
  s.moveCard('x', { path: 'a', to: 'todo', before: 'a' });
  s.moveCard('x', { path: 'a', to: 'todo', after: 'a' });
  assert.deepEqual(names(place(s, 'x', 'todo')), ['a', 'b']);
  s.moveCard('x', { path: 'b', to: 'off' });
  const n = s.cardHistory('x', 'b').length;
  s.moveCard('x', { path: 'b', to: 'off' });
  assert.equal(s.cardHistory('x', 'b').length, n, 'taking off a card that is already off records nothing');

  s.declareColumns('x', { columns: [{ name: 'todo' }, { name: 'done' }, { name: 'archive', done: true }], moves: {} });
  s.moveCard('x', { path: 'a', to: 'done' });
  assert.equal(s.nodeRow('x', 'a').status, 'open', 'an open column named "done" does not close the card');
});
