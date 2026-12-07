import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';

function clock() {
  let t = Date.parse('2026-12-07T13:00:00Z');
  return () => new Date((t += 60_000));
}
const items = (...keys) => keys.map((k) => ({ key: k, title: `Item ${k}` }));
const keys = (plan) => plan.map((it) => it.key);

test('a reorder survives the next planning run and gets a receipt', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  const p = 'work';

  let run = s.startRun(p, 'planning');
  s.pushPlan(p, { runId: run.run.id, items: items('a', 'b', 'c', 'd') });
  s.finishRun(p, run.run.id, 'first plan');

  const d = s.plan(p).find((it) => it.key === 'd');
  s.humanMove(p, d.id, 0);
  assert.deepEqual(keys(s.plan(p)), ['d', 'a', 'b', 'c']);

  // Next planning run sees the move in its digest...
  run = s.startRun(p, 'planning');
  assert.equal(run.changes.length, 1);
  assert.match(run.digest, /John moved "Item d" from #4 to #1/);
  assert.match(run.digest, /pinned by John/);

  // ...and reverses its own order, but the pinned item stays put.
  const out = s.pushPlan(p, { runId: run.run.id, items: items('c', 'b', 'a', 'd') });
  assert.deepEqual(keys(out.plan), ['d', 'c', 'b', 'a']);
  assert.ok(out.notes.some((n) => n.includes('stays at #1')));

  // The human sees the receipt on their event.
  const moved = s.state(p).events.find((e) => e.kind === 'item.moved');
  assert.equal(moved.readBy.length, 1);
  assert.equal(moved.readBy[0].role, 'planning');

  // A second planning run does not see the same change again.
  const again = s.startRun(p, 'planning');
  assert.equal(again.changes.length, 0);
  // But a different role sees it once.
  const dev = s.startRun(p, 'dev');
  assert.equal(dev.changes.length, 1);
});

test('items left out of a plan are dropped unless pinned or in progress', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  const p = 'x';
  s.pushPlan(p, { role: 'planning', items: items('a', 'b', 'c', 'd') });
  s.setStatus(p, 'b', 'doing', { role: 'dev' });
  const c = s.plan(p).find((it) => it.key === 'c');
  s.humanMove(p, c.id, 2);
  const out = s.pushPlan(p, { role: 'planning', items: items('e') });
  assert.deepEqual(keys(out.plan).sort(), ['b', 'c', 'e']);
  assert.equal(out.plan.findIndex((it) => it.key === 'c'), 2);
  assert.equal(out.notes.length, 2);
});

test('a dropped item comes back when a later plan includes it', () => {
  const s = new Store(':memory:', { now: clock() });
  s.pushPlan('x', { role: 'planning', items: items('a', 'b') });
  s.pushPlan('x', { role: 'planning', items: items('a') });
  assert.deepEqual(keys(s.plan('x')), ['a']);
  s.pushPlan('x', { role: 'planning', items: items('b', 'a') });
  assert.deepEqual(keys(s.plan('x')), ['b', 'a']);
});

test('human-added items are pinned where they were added', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  s.pushPlan('x', { role: 'planning', items: items('a', 'b') });
  s.humanAdd('x', { title: 'Look into memory use', to: 0 });
  const out = s.pushPlan('x', { role: 'planning', items: items('b', 'a') });
  assert.equal(out.plan[0].title, 'Look into memory use');
  assert.equal(out.plan[0].pinned, true);
});

test('unpin hands the item back to the agents', () => {
  const s = new Store(':memory:', { now: clock() });
  s.pushPlan('x', { role: 'planning', items: items('a', 'b', 'c') });
  const c = s.plan('x').find((it) => it.key === 'c');
  s.humanMove('x', c.id, 0);
  s.humanUnpin('x', c.id);
  const out = s.pushPlan('x', { role: 'planning', items: items('a', 'b', 'c') });
  assert.deepEqual(keys(out.plan), ['a', 'b', 'c']);
});

test('closing a pinned item clears its pin', () => {
  const s = new Store(':memory:', { now: clock() });
  s.pushPlan('x', { role: 'planning', items: items('a', 'b') });
  const b = s.plan('x').find((it) => it.key === 'b');
  s.humanMove('x', b.id, 0);
  s.setStatus('x', 'b', 'done', { role: 'dev' });
  s.setStatus('x', 'b', 'planned', { role: 'qa' });
  assert.equal(s.plan('x').find((it) => it.key === 'b').pinned, false);
  s.pushPlan('x', { role: 'planning', items: items('a', 'b') });
  assert.deepEqual(keys(s.plan('x')), ['a', 'b']);
});

test('bad input is rejected', () => {
  const s = new Store(':memory:', { now: clock() });
  assert.throws(() => s.pushPlan('x', { items: [{ key: 'a' }] }), /needs a key and a title/);
  assert.throws(() => s.pushPlan('x', { items: items('a', 'a') }), /duplicate key/);
  assert.throws(() => s.setStatus('x', 'nope', 'done'), /No item/);
  assert.equal(s.startRun('x', '').run.role, 'session', 'a run with no role is a session');
  s.pushPlan('x', { items: items('a') });
  assert.throws(() => s.setStatus('x', 'a', 'finished'), /status must be/);
});

test('pin notes name where the pinned item really ends up', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  s.pushPlan('x', { role: 'planning', items: items('a', 'b', 'c', 'd') });
  const d = s.plan('x').find((it) => it.key === 'd');
  s.humanMove('x', d.id, 3);
  const out = s.pushPlan('x', { role: 'planning', items: items('d') });
  assert.deepEqual(keys(out.plan), ['d']);
  assert.ok(!out.notes.some((n) => n.includes('#4')), out.notes.join(' | '));
});

test('a plan does not reopen done items', () => {
  const s = new Store(':memory:', { now: clock() });
  s.pushPlan('x', { role: 'planning', items: items('a', 'b') });
  s.setStatus('x', 'b', 'done', { role: 'dev' });
  const out = s.pushPlan('x', { role: 'planning', items: items('a', 'b') });
  assert.deepEqual(keys(out.plan), ['a']);
  assert.ok(out.notes.some((n) => n.includes('already done')));
});

test('a finished run cannot post', () => {
  const s = new Store(':memory:', { now: clock() });
  const r = s.startRun('x', 'planning');
  s.finishRun('x', r.run.id, '');
  assert.throws(() => s.pushPlan('x', { runId: r.run.id, items: items('a') }), /already finished/);
});
