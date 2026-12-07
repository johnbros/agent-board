import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { seed, Simulator } from '../src/simulate.js';

function clock() {
  let t = Date.parse('2026-12-07T13:00:00Z');
  return () => new Date((t += 60_000));
}

test('an ask reaches only its role, every run, until answered', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  const ask = s.humanMessage('x', 'ask', { text: 'Why is the theme pass low?', role: 'planning' });

  const dev = s.startRun('x', 'dev');
  assert.equal(dev.asks.length, 0);

  const p1 = s.startRun('x', 'planning');
  assert.equal(p1.asks.length, 1);
  assert.match(p1.digest, new RegExp(`\\[${ask.id}\\] \\(to planning\\) Why is the theme pass low\\?`));
  s.finishRun('x', p1.run.id, 'did not answer');

  const p2 = s.startRun('x', 'planning');
  assert.equal(p2.asks.length, 1, 'still open, so it is in the next digest too');
  const answered = s.answer('x', ask.id, { runId: p2.run.id, text: 'Gate work first.' });
  assert.equal(answered.status, 'answered');
  assert.equal(answered.answeredBy, 'planning');
  assert.equal(answered.readBy.length, 2);

  assert.equal(s.startRun('x', 'planning').asks.length, 0);
  assert.throws(() => s.answer('x', ask.id, { role: 'dev', text: 'again' }), /already answered/);
});

test('an ask to every role goes to the first run of any role', () => {
  const s = new Store(':memory:', { now: clock() });
  s.humanMessage('x', 'ask', { text: 'Anyone?' });
  assert.equal(s.startRun('x', 'qa').asks.length, 1);
  assert.equal(s.startRun('x', 'dev').asks.length, 1);
});

test('a tell repeats until handled, and collects acks', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  const tell = s.humanMessage('x', 'tell', { text: 'The server has 16 GB.' });
  const a = s.startRun('x', 'dev');
  assert.match(a.digest, /## Notes from John/);
  s.ack('x', tell.id, { runId: a.run.id, note: 'Noted' });
  const b = s.startRun('x', 'qa');
  assert.equal(b.tells.length, 1);
  const done = s.ack('x', tell.id, { runId: b.run.id, note: 'Updated the deploy doc', handled: true });
  assert.equal(done.status, 'handled');
  assert.deepEqual(done.acks.map((x) => x.role), ['dev', 'qa']);
  assert.equal(s.startRun('x', 'dev').tells.length, 0);
});

test('the owner can close an ask or tell, and kinds are not mixed up', () => {
  const s = new Store(':memory:', { now: clock() });
  const ask = s.humanMessage('x', 'ask', { text: 'Q' });
  const tell = s.humanMessage('x', 'tell', { text: 'T' });
  const r = s.startRun('x', 'dev');
  assert.throws(() => s.ack('x', ask.id, { runId: r.run.id }), /use answer/);
  assert.throws(() => s.answer('x', tell.id, { runId: r.run.id, text: 'a' }), /use ack/);
  assert.equal(s.humanCloseMessage('x', tell.id).status, 'closed');
  assert.equal(s.startRun('x', 'dev').tells.length, 0);
  assert.throws(() => s.humanMessage('x', 'ask', { text: '  ' }), /text is required/);
});

test('ask and tell events are read, but not listed as plan changes', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  s.humanMessage('x', 'tell', { text: 'T' });
  const r = s.startRun('x', 'dev');
  assert.equal(r.changes.length, 0);
  const e = s.state('x').events.find((ev) => ev.kind === 'tell.created');
  assert.equal(e.readBy.length, 1);
});

test('plans past 15 items get a note', () => {
  const s = new Store(':memory:', { now: clock() });
  const items = Array.from({ length: 16 }, (_, i) => ({ key: `k${i}`, title: `T${i}` }));
  const out = s.pushPlan('x', { role: 'planning', items });
  assert.ok(out.notes.some((n) => n.includes('10-15')));
});

test('simulated runs answer, acknowledge, keep pins and move work along', () => {
  const s = new Store(':memory:', { owner: 'You', now: clock() });
  seed(s, 'demo');
  const sim = new Simulator(s, 'demo');
  const last = s.plan('demo').at(-1);
  s.humanMove('demo', last.id, 0);
  const ask = s.humanMessage('demo', 'ask', { text: 'What next?', role: 'planning' });
  const tell = s.humanMessage('demo', 'tell', { text: 'Be careful with memory.' });

  const planning = sim.run('planning');
  assert.match(planning.summary, /answered "What next\?"/);
  assert.match(planning.summary, /kept your 1 pinned item/);
  assert.equal(s.plan('demo')[0].key, last.key, 'pin held');
  assert.equal(s.messages('demo').find((m) => m.id === ask.id).status, 'answered');

  const dev1 = sim.run('dev');
  assert.match(dev1.summary, /finished/);
  const dev2 = sim.run('dev');
  assert.match(dev2.summary, /picked up/);
  // The dev run takes your pinned item at #1 first.
  assert.equal(s.plan('demo')[0].status, 'doing');

  const qa = sim.run('qa');
  assert.match(qa.summary, /checked 1 finished item/);
  assert.equal(s.messages('demo').find((m) => m.id === tell.id).acks.length, 4);

  for (let i = 0; i < 20; i++) sim.next();
  assert.ok(s.plan('demo').length <= 13);
});

test('only the target role can answer or handle a message', () => {
  const s = new Store(':memory:', { now: clock() });
  const ask = s.humanMessage('x', 'ask', { text: 'Q', role: 'qa' });
  const tell = s.humanMessage('x', 'tell', { text: 'T', role: 'qa' });
  const dev = s.startRun('x', 'dev');
  assert.throws(() => s.answer('x', ask.id, { runId: dev.run.id, text: 'a' }), /is for qa/);
  assert.throws(() => s.ack('x', tell.id, { runId: dev.run.id, handled: true }), /is for qa/);
});

test('old messages still come back by id, and open ones stay listed', () => {
  const s = new Store(':memory:', { now: clock() });
  const first = s.humanMessage('x', 'tell', { text: 'first' });
  for (let i = 0; i < 55; i++) s.humanCloseMessage('x', s.humanMessage('x', 'tell', { text: `t${i}` }).id);
  const r = s.startRun('x', 'dev');
  assert.equal(s.ack('x', first.id, { runId: r.run.id, note: 'ok' }).id, first.id);
  assert.ok(s.messages('x').some((m) => m.id === first.id));
});

test('a standing note is counted once, and closing is read like any change', () => {
  const s = new Store(':memory:', { owner: 'John', now: clock() });
  const t = s.humanMessage('x', 'tell', { text: 'T' });
  s.startRun('x', 'dev');
  s.humanCloseMessage('x', t.id);
  const r = s.startRun('x', 'dev');
  const started = s.state('x').events.find((e) => e.kind === 'run.started' && e.runId === r.run.id);
  assert.match(started.text, /read 1 update /);
  const closed = s.state('x').events.find((e) => e.kind === 'tell.closed');
  assert.equal(closed.readBy.length, 1);
});

test('pressing Run Planning repeatedly keeps re-ranking different pairs', () => {
  const s = new Store(':memory:', { now: clock() });
  seed(s, 'demo');
  const sim = new Simulator(s, 'demo');
  const orders = new Set();
  for (let i = 0; i < 4; i++) {
    sim.run('planning');
    orders.add(s.plan('demo').map((it) => it.key).join(','));
  }
  assert.equal(orders.size, 4);
});
