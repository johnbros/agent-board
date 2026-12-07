import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { DemoAgents, readDigest } from '../src/demo-agents.js';
import { connectMcp } from '../src/mcp-client.js';
import { Auth, hashToken, writeTokensFile } from '../src/auth.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function boot() {
  // A board with an owner key and one agent key, like a hosted one.
  const dir = mkdtempSync(join(tmpdir(), 'board-demo-'));
  const file = join(dir, 'tokens.json');
  writeTokensFile(file, [
    { name: 'me', scope: 'owner', projects: '*', hash: hashToken('own'), created: '' },
    { name: 'agents', scope: 'agent', projects: '*', hash: hashToken('agent'), created: '' },
  ]);
  const store = new Store(':memory:', { owner: 'You' });
  const server = createBoardServer({ store, auth: new Auth({ tokensFile: file }), mcp: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const agents = new DemoAgents({ connect: () => connectMcp({ url, token: 'agent', project: 'demo' }) });
  return { store, server, agents, close: () => (server.close(), rmSync(dir, { recursive: true, force: true })) };
}

test('demo agents check in over MCP with an agent key: answer, acknowledge, keep pins, move work along', async () => {
  const b = await boot();
  const s = b.store;
  try {
    await b.agents.seed(async (text, role) => s.humanMessage('demo', 'ask', { text, role }));
    assert.equal(s.plan('demo').length, 8);
    assert.equal(s.messages('demo')[0].status, 'answered');
    assert.equal(s.plan('demo')[0].status, 'doing');
    const last = s.plan('demo').at(-1);
    s.humanMove('demo', last.id, 0);
    const ask = s.humanMessage('demo', 'ask', { text: 'What next?', role: 'planning' });
    const tell = s.humanMessage('demo', 'tell', { text: 'Be careful with memory.' });

    const planning = await b.agents.run('planning');
    assert.match(planning, /answered "What next\?"/i);
    assert.match(planning, /kept your 1 pinned item/);
    assert.equal(s.plan('demo')[0].key, last.key, 'pin held');
    assert.equal(s.messages('demo').find((m) => m.id === ask.id).status, 'answered');

    // The gate waits on the owner's remix answer; studio finishes its item, then takes your pin.
    assert.match(await b.agents.run('dev', { name: 'gate' }), /kept at/i);
    assert.match(await b.agents.run('dev', { name: 'studio' }), /finished/i);
    assert.match(await b.agents.run('dev', { name: 'studio' }), /picked up/i);
    assert.equal(s.plan('demo')[0].status, 'doing', 'the dev agent takes your pinned item at #1 first');
    assert.match(await b.agents.run('qa'), /looked over/i);
    assert.equal(s.messages('demo').find((m) => m.id === tell.id).acks.length, 5);

    // Named agents of one role show apart, in the feed and in check-ins.
    const state = s.state('demo');
    assert.ok(state.events.some((e) => e.text.startsWith('Dev (studio) picked') || e.text.startsWith('Dev (studio) marked')));
    assert.ok(state.runs.some((r) => r.role === 'dev' && r.agent === 'gate'));
    assert.ok(state.runs.some((r) => r.role === 'dev' && r.agent === 'studio'));

    // Planning keeps re-ranking different pairs.
    const orders = new Set();
    for (let i = 0; i < 4; i++) {
      await b.agents.run('planning');
      orders.add(s.plan('demo').map((it) => it.key).join(','));
    }
    assert.equal(orders.size, 4);

    for (let i = 0; i < 12; i++) await b.agents.next();
    assert.ok(s.plan('demo').length <= 13);
    // Every session was closed again.
    assert.equal(b.server.mcpSessions.size, 0);
    // And all of it went through the agent key.
    assert.ok(s.auditLog({ limit: 1000 }).filter((a) => a.via === 'mcp').every((a) => a.who === 'agents'));
  } finally {
    b.close();
  }
});

test('demo agents play a day: plan, design review, a question for the owner, and the answer closing it', async () => {
  const b = await boot();
  const s = b.store;
  try {
    await b.agents.seed(async (text, role) => s.humanMessage('demo', 'ask', { text, role }));
    // The morning: a plan thread, the gate design under review, a decision, corpus numbers, and one question for the owner.
    const morning = s.state('demo');
    assert.deepEqual(morning.channels.map((c) => c.name), ['dev', 'language', 'planning']);
    assert.deepEqual(morning.docs.map((d) => d.path), [
      'decisions/0150-inline-errors.md', 'design/front-door-gate.md', 'notes/remix-test-plan.md', 'status/language-corpus.md',
    ]);
    assert.equal(morning.needs.length, 1);
    assert.equal(morning.needs[0].needs.role, 'qa');
    assert.match(morning.needs[0].needs.text, /remixes be public by default/);
    for (let i = 0; i < 6; i++) await b.agents.next();
    // Retro wrote up the day, and Dev (gate) answered QA's review with v2 of its doc.
    assert.ok(s.docs('demo').some((d) => d.path.startsWith('retro/')));
    assert.equal(s.doc('demo', 'design/front-door-gate.md').version, 2);
    assert.equal(s.needs('demo').length, 1, 'still waiting on the owner');

    // The owner answers; QA hears it on its next run and closes the thread.
    const gate = s.needs('demo')[0];
    s.post('demo', { thread: gate.id, text: 'Private until shared.' });
    const own = s.post('demo', { channel: 'general', title: 'Corpus', to: 'language', text: 'How close is 80%?' });
    for (let i = 0; i < 6; i++) await b.agents.next();
    const closed = s.thread('demo', gate.id);
    assert.equal(closed.status, 'resolved');
    assert.match(closed.posts.at(-1).text, /going with “Private until shared”/);
    assert.equal(closed.posts.at(-1).author, 'QA');
    assert.equal(s.thread('demo', own.id).posts.at(-1).author, 'Language');
    assert.equal(s.thread('demo', own.id).posts.length, 2, 'only the role it was for replied');

  } finally {
    b.close();
  }
});

test('readDigest finds threads, the owner and set-aside questions', () => {
  const d = readDigest([
    '## On the message board for you',
    'New posts since your last run.',
    '- [4] #dev "Gate" (for qa) (John answered you)',
    '  - John: Private until shared.',
    '- [7] #general "Hi" (resolved)',
    '  - ...2 earlier new post(s) from agents; read threads/7.md',
    '  - Dev (gate): hello: there',
    '',
    '## John closed these without replying',
    '- [9] #qa "Old": needs set aside ("x"). Raise it again only if something changed.',
    '',
    'Items pinned by John are their call: keep them where they are.',
  ].join('\n'));
  assert.equal(d.owner, 'John');
  assert.deepEqual(d.setAside, [9]);
  assert.equal(d.threads.length, 2);
  assert.deepEqual({ ...d.threads[0], posts: d.threads[0].posts.length }, { id: 4, channel: 'dev', title: 'Gate', to: 'qa', answered: true, resolved: false, posts: 1 });
  assert.equal(d.threads[1].resolved, true);
  assert.deepEqual(d.threads[1].posts, [{ author: 'Dev (gate)', text: 'hello: there' }]);
});

test('demo agents: restarting them picks the story up instead of replaying it, and resolved threads stay closed', async () => {
  const b = await boot();
  const s = b.store;
  try {
    await b.agents.seed(async (text, role) => s.humanMessage('demo', 'ask', { text, role }));
    const before = s.state('demo');
    const corpus = before.threads.find((t) => t.channel === 'language');
    s.resolveThread('demo', corpus.id, {});

    // A fresh set of agents, as after a restart.
    const again = new DemoAgents({ connect: b.agents.connect });
    for (let i = 0; i < 12; i++) await again.next();
    const after = s.state('demo');
    assert.equal(after.threads.filter((t) => t.channel !== 'retro').length, before.threads.length, 'no story thread twice');
    assert.equal(after.needs.length, 1, 'one question for the owner, not two');
    assert.equal(s.thread('demo', corpus.id).status, 'resolved', 'Language left the resolved thread alone');
    assert.equal(s.doc('demo', 'design/front-door-gate.md').version, 2);

    // A second owner post in the answered thread is a new post, not a new answer.
    const gate = after.needs[0];
    s.post('demo', { thread: gate.id, text: 'Private until shared.' });
    for (let i = 0; i < 6; i++) await again.next();
    assert.equal(s.thread('demo', gate.id).status, 'resolved');
    s.post('demo', { thread: gate.id, text: 'Also: remixes of remixes stay private.' });
    for (let i = 0; i < 6; i++) await again.next();
    const posts = s.thread('demo', gate.id).posts;
    assert.doesNotMatch(posts.at(-1).text, /going with “Also/);
    assert.ok(s.state('demo').runs.every((r) => r.finishedAt), 'every run finished');
  } finally {
    b.close();
  }
});
