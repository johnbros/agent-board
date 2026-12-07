import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { DemoAgents, readDigest, SITE_BOARD, SITE_COLUMNS } from '../src/demo-agents.js';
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

test('demo agents check in over MCP with an agent key: answer, acknowledge, leave your moves, move cards along', async () => {
  const b = await boot();
  const s = b.store;
  try {
    await b.agents.seed(async (text, role) => s.humanMessage('demo', 'ask', { text, role }), {
      ownerNote: async (text, category) => s.remember('demo', { text, category }),
      ownerDeclare: async (t) => s.declareType('demo', t),
      ownerItem: async (it) => s.putNode('demo', it),
      ownerColumns: async (columns) => s.declareColumns('demo', { columns }),
    });
    const col = (name) => (name === 'backlog' ? s.kanban('demo').backlog : s.kanban('demo').columns.find((c) => c.name === name)).cards.map((c) => c.path);
    assert.deepEqual(s.kanban('demo').columns.map((c) => c.name), ['todo', 'doing', 'in-review', 'done']);
    assert.deepEqual(col('doing'), ['lantern/rc-4.2/LAN-212', 'lantern/rc-4.2/LAN-219'], 'both dev agents picked up a card');
    assert.deepEqual(col('todo'), ['lantern/search-recall']);
    assert.equal(col('backlog').length, 5);
    // The morning leaves a work tree and notes behind, the way real sessions would.
    const tree = s.workTree('demo').map((n) => n.path);
    for (const p of ['lantern', 'lantern/rc-4.2', 'lantern/rc-4.2/LAN-212', 'lantern/rc-4.2/LAN-219', 'lantern/rc-4.2/LAN-230', 'lantern/search-recall']) assert.ok(tree.includes(p), p);
    assert.equal(s.node('demo', 'lantern/rc-4.2/LAN-230').recordOnly, true);
    const cats = (on) => s.notes('demo', { on }).map((n) => n.category).sort();
    assert.deepEqual(cats(''), ['how-i-work', 'tools'], 'board-wide: the owner’s and the search tool');
    assert.deepEqual(cats('lantern'), ['gotcha']);
    assert.deepEqual(cats('lantern/rc-4.2/LAN-212'), ['context']);
    assert.deepEqual(cats('lantern/rc-4.2/LAN-219'), ['decision']);
    assert.equal(s.category('demo', 'test-data').status, 'proposed');
    const ctx = s.workContext('demo', s.nodeRow('demo', 'lantern/rc-4.2/LAN-212'));
    assert.ok(ctx.board.length === 2 && ctx.lasting.length === 1 && ctx.working.length === 1);
    // An example of declared types and links: the ticket waits on the owner's answer to QA.
    assert.deepEqual(s.types('demo', 'item').map((t) => t.name), ['release', 'ticket', 'investigation']);
    assert.equal(s.node('demo', 'lantern/rc-4.2').kind, 'release');
    assert.equal(s.node('demo', 'lantern/rc-4.2/LAN-212').status, 'doing');
    assert.equal(s.node('demo', 'lantern/search-recall').kind, 'investigation');
    assert.deepEqual(ctx.blockedBy.map((l) => l.label), ['depends on']);
    assert.ok(s.linksOf('demo', `work:${s.nodeRow('demo', 'lantern/rc-4.2/LAN-212').id}`).length === 1);
    assert.equal(s.types('demo', 'link').find((t) => t.name === 'decided-in').uses, 1);
    assert.equal(s.messages('demo')[0].status, 'answered');
    // You move the last backlog card to the top of To do.
    const last = col('backlog').at(-1);
    s.moveCard('demo', { path: last, to: 'todo', position: 0 });
    const ask = s.humanMessage('demo', 'ask', { text: 'What next?', role: 'planning' });
    const tell = s.humanMessage('demo', 'tell', { text: 'Be careful with memory.' });

    const planning = await b.agents.run('planning');
    assert.match(planning, /answered "What next\?"/i);
    assert.match(planning, /left the 1 card you moved where you put it/);
    assert.match(planning, /from the backlog to To do/);
    assert.equal(col('todo')[0], last, 'your move held');
    assert.equal(s.messages('demo').find((m) => m.id === ask.id).status, 'answered');

    // The gate waits on the owner's answer on copies; editor moves its card to review, then takes yours.
    assert.match(await b.agents.run('dev', { name: 'gate' }), /kept at/i);
    assert.match(await b.agents.run('dev', { name: 'editor' }), /to In review/i);
    assert.equal(s.node('demo', 'lantern/rc-4.2/LAN-219').status, 'in-review', 'the ticket status followed the column');
    assert.match(await b.agents.run('dev', { name: 'editor' }), /picked up/i);
    assert.ok(col('doing').includes(last), 'the dev agent takes the card you put at the top first');
    assert.match(await b.agents.run('qa'), /moved it to Done/i);
    assert.equal(s.node('demo', 'lantern/rc-4.2/LAN-219').status, 'done');
    assert.equal(s.messages('demo').find((m) => m.id === tell.id).acks.length, 5);

    // Named agents of one role show apart, in the feed and in check-ins.
    const state = s.state('demo');
    assert.ok(state.events.some((e) => e.text.startsWith('Dev (editor) moved')));
    assert.ok(s.cardHistory('demo', 'lantern/rc-4.2/LAN-219').some((m) => m.by === 'QA' && m.to === 'done'));
    assert.ok(state.runs.some((r) => r.role === 'dev' && r.agent === 'gate'));
    assert.ok(state.runs.some((r) => r.role === 'dev' && r.agent === 'editor'));

    // Planning keeps the backlog going with new ideas.
    const before = col('backlog').length + col('todo').length;
    await b.agents.run('planning');
    assert.equal(col('backlog').length + col('todo').length, before + 1);

    for (let i = 0; i < 12; i++) await b.agents.next();
    assert.ok(col('done').length >= 2, 'work keeps moving to Done');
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
    // The morning: a plan thread, the gate design under review, a decision, recall numbers, and one question for the owner.
    const morning = s.state('demo');
    assert.deepEqual(morning.channels.map((c) => c.name), ['dev', 'planning', 'search']);
    assert.deepEqual(morning.docs.map((d) => d.path), [
      'decisions/0012-sync-conflicts.md', 'design/share-gate.md', 'notes/copy-test-plan.md', 'status/search-recall.md',
    ]);
    assert.equal(morning.needs.length, 1);
    assert.equal(morning.needs[0].needs.role, 'qa');
    assert.match(morning.needs[0].needs.text, /copied notebook start private/);
    for (let i = 0; i < 6; i++) await b.agents.next();
    // Retro wrote up the day, and Dev (gate) answered QA's review with v2 of its doc.
    assert.ok(s.docs('demo').some((d) => d.path.startsWith('retro/')));
    assert.equal(s.doc('demo', 'design/share-gate.md').version, 2);
    assert.equal(s.needs('demo').length, 1, 'still waiting on the owner');

    // The owner answers; QA hears it on its next run and closes the thread.
    const gate = s.needs('demo')[0];
    s.post('demo', { thread: gate.id, text: 'Private until shared.' });
    const own = s.post('demo', { channel: 'general', title: 'Recall', to: 'search', text: 'How close is 80%?' });
    for (let i = 0; i < 6; i++) await b.agents.next();
    const closed = s.thread('demo', gate.id);
    assert.equal(closed.status, 'resolved');
    assert.match(closed.posts.at(-1).text, /going with “Private until shared”/);
    assert.equal(closed.posts.at(-1).author, 'QA');
    assert.equal(s.thread('demo', own.id).posts.at(-1).author, 'Search');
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
    "## John's changes since your last run",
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
    const corpus = before.threads.find((t) => t.channel === 'search');
    s.resolveThread('demo', corpus.id, {});

    // A fresh set of agents, as after a restart.
    const again = new DemoAgents({ connect: b.agents.connect });
    for (let i = 0; i < 12; i++) await again.next();
    const after = s.state('demo');
    assert.equal(after.threads.filter((t) => t.channel !== 'retro').length, before.threads.length, 'no story thread twice');
    assert.equal(after.needs.length, 1, 'one question for the owner, not two');
    assert.equal(s.thread('demo', corpus.id).status, 'resolved', 'Search left the resolved thread alone');
    assert.equal(s.doc('demo', 'design/share-gate.md').version, 2);

    // A second owner post in the answered thread is a new post, not a new answer.
    const gate = after.needs[0];
    s.post('demo', { thread: gate.id, text: 'Private until shared.' });
    for (let i = 0; i < 6; i++) await again.next();
    assert.equal(s.thread('demo', gate.id).status, 'resolved');
    s.post('demo', { thread: gate.id, text: 'Also: copies of copies stay private.' });
    for (let i = 0; i < 6; i++) await again.next();
    const posts = s.thread('demo', gate.id).posts;
    assert.doesNotMatch(posts.at(-1).text, /going with “Also/);
    assert.ok(s.state('demo').runs.every((r) => r.finishedAt), 'every run finished');
  } finally {
    b.close();
  }
});

test('the launch agent works on two boards over one connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-launch-'));
  const file = join(dir, 'tokens.json');
  // A key for exactly the two boards, as you'd give an agent that works across them.
  writeTokensFile(file, [
    { name: 'launch', scope: 'agent', projects: ['demo', SITE_BOARD], hash: hashToken('both'), created: '' },
    { name: 'site', scope: 'agent', projects: [SITE_BOARD], hash: hashToken('site'), created: '' },
  ]);
  const s = new Store(':memory:', { owner: 'You' });
  const server = createBoardServer({ store: s, auth: new Auth({ tokensFile: file }), mcp: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    s.declareColumns(SITE_BOARD, { columns: SITE_COLUMNS });
    const agents = new DemoAgents({ connect: () => connectMcp({ url, token: 'both', project: 'demo' }), connectAll: () => connectMcp({ url, token: 'both' }), appBoard: 'demo' });
    await agents.seed(async (text, role) => s.humanMessage('demo', 'ask', { text, role }), {
      ownerColumns: async (columns) => s.declareColumns('demo', { columns }),
    });
    const site = s.kanban(SITE_BOARD);
    const at = (k, name) => k.columns.find((c) => c.name === name).cards.map((c) => c.path);
    assert.deepEqual(at(site, 'doing'), ['site/launch-4.2']);
    assert.deepEqual(at(site, 'todo'), ['site/pricing']);
    assert.match(s.doc(SITE_BOARD, 'launch/lantern-4.2.md').body, /Finish the share gate/);
    // It told the app board, on the app board, what the launch waits on.
    const release = s.threads('demo', { channel: 'release' });
    assert.equal(release.length, 1);
    assert.match(release[0].title, /waits on the share gate/);
    assert.ok(s.state(SITE_BOARD).runs.some((r) => r.role === 'launch'));
    assert.ok(s.state('demo').runs.some((r) => r.role === 'launch'));

    // When the gate is done on the app board, the post moves to Review on the website board.
    s.moveCard('demo', { path: 'lantern/rc-4.2/LAN-212', to: 'done' });
    assert.match(await agents.launch(), /Review/);
    assert.deepEqual(at(s.kanban(SITE_BOARD), 'review'), ['site/launch-4.2']);
    assert.match(s.doc(SITE_BOARD, 'launch/lantern-4.2.md').body, /## Done\n\n- Finish the share gate/);
    assert.match(await agents.launch(), /ready for review/);

    // Restarted against the same boards, it picks its thread up instead of posting another.
    const restarted = new DemoAgents({ connect: agents.connect, connectAll: agents.connectAll, appBoard: 'demo' });
    await restarted.launch();
    assert.equal(s.threads('demo', { channel: 'release' }).length, 1);
    assert.equal(s.threads('demo', { channel: 'release' })[0].posts, 2);

    // A card you moved stays where you put it.
    s.moveCard(SITE_BOARD, { path: 'site/launch-4.2', to: 'backlog' });
    assert.match(await restarted.launch(), /where you put it/);
    assert.ok(s.kanban(SITE_BOARD).backlog.cards.some((c) => c.path === 'site/launch-4.2'));

    // A key for the website board alone: it works there and reads nothing else.
    const alone = new DemoAgents({ connect: agents.connect, connectAll: () => connectMcp({ url, token: 'site' }), appBoard: 'demo' });
    assert.match(await alone.launch(), /Nothing new/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
