import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { DemoAgents } from '../src/demo-agents.js';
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

    assert.match(await b.agents.run('dev', { name: 'gate' }), /finished/i);
    assert.match(await b.agents.run('dev', { name: 'studio' }), /picked up/i);
    assert.equal(s.plan('demo')[0].status, 'doing', 'the dev agent takes your pinned item at #1 first');
    assert.match(await b.agents.run('qa'), /looked over/i);
    assert.equal(s.messages('demo').find((m) => m.id === tell.id).acks.length, 4);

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
