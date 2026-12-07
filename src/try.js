// `npm run try`: a throwaway board with sample data, and demo agents that
// check in over MCP every so often. Nothing is saved; stop it with Ctrl-C.
//
// The board never runs agents. The demo agents here are separate MCP clients,
// connecting through the same endpoint a real agent would use.
import { Store } from './store.js';
import { createBoardServer } from './server.js';
import { DemoAgents, ROTATION, SITE_BOARD, SITE_COLUMNS } from './demo-agents.js';
import { connectMcp } from './mcp-client.js';
import { LOOPBACK_HOSTS } from './callbacks.js';
import { createServer } from 'node:http';

const project = 'demo';
const port = Number(process.env.PORT || 4747);
const interval = Number(process.env.TRY_INTERVAL ?? 20);
// Callbacks may go to this machine only: try mode listens on 127.0.0.1 with no keys.
const store = new Store(':memory:', { owner: process.env.BOARD_OWNER || 'You', callbackHosts: [...LOOPBACK_HOSTS] });
// MCP over HTTP is on here: the board only answers on localhost and has no tokens.
const server = createBoardServer({ store, mcp: true });

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${port} is busy. Try: PORT=4848 npm run try`);
  else console.error(err);
  process.exit(1);
});

server.listen(port, '127.0.0.1', async () => {
  const url = `http://127.0.0.1:${port}`;
  // Stands in for an agent's own server: QA's question asks the board to POST
  // your answer here, and this prints what arrives.
  const inbox = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.end('ok');
      try {
        console.log(`${new Date().toLocaleTimeString()}  Callback for QA: ${JSON.parse(body).message}`);
      } catch {
        console.log('Callback for QA arrived.');
      }
    });
  });
  await new Promise((r) => inbox.listen(0, '127.0.0.1', r));
  const callbackUrl = `http://127.0.0.1:${inbox.address().port}/qa-inbox`;
  const agents = new DemoAgents({
    connect: () => connectMcp({ url, project }),
    // One connection to both boards, the way a real agent with a key for both would connect.
    connectAll: () => connectMcp({ url }),
    appBoard: project,
    callbackUrl,
  });
  try {
    store.declareColumns(SITE_BOARD, { columns: SITE_COLUMNS });
    await agents.seed(async (text, role) => store.humanMessage(project, 'ask', { text, role }), {
      ownerNote: async (text, category) => store.remember(project, { text, category }),
      ownerDeclare: async (t) => store.declareType(project, t),
      ownerItem: async (it) => store.putNode(project, it),
      ownerColumns: async (columns) => store.declareColumns(project, { columns }),
    });
  } catch (err) {
    console.error('Loading the sample data failed:', err);
    process.exit(1);
  }
  console.log(`\nagent-board (try mode) on http://localhost:${port}/#/${project}/board\n`);
  console.log(`Two boards: ${project} (the app) and ${SITE_BOARD} (its website), at http://localhost:${port}/#/${SITE_BOARD}/board. The launch agent works on both over one connection.`);
  console.log('A sample morning is loaded: a board of cards, threads, docs, work memory, and one question waiting on you. Nothing is saved.');
  if (interval > 0) {
    const names = ROTATION.map((r) => (r.name ? `${r.role} (${r.name})` : r.across ? `${r.role} (both boards)` : r.role)).join(', ');
    console.log(`A demo agent checks in over MCP every ${interval}s: ${names}, and round again.`);
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        console.log(`${new Date().toLocaleTimeString()}  ${await agents.next()}`);
      } catch (err) {
        console.error('Demo agent failed:', err.message);
      } finally {
        busy = false;
      }
    }, interval * 1000);
  } else {
    console.log('Demo agents are off (TRY_INTERVAL=0).');
  }
  console.log(`Connect a real agent too: claude mcp add --transport http board http://localhost:${port}/api/p/${project}/mcp`);
  console.log(`(or http://localhost:${port}/api/mcp for both boards; the agent then names the board on each call)\n`);
});
