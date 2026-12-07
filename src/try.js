// `npm run try`: a throwaway board with sample data and simulated agent runs.
// Nothing is saved; stop it with Ctrl-C.
import { Store } from './store.js';
import { createBoardServer } from './server.js';
import { seed, Simulator } from './simulate.js';

const project = 'demo';
const port = Number(process.env.PORT || 4747);
const interval = Number(process.env.TRY_INTERVAL ?? 45);
const store = new Store(':memory:', { owner: process.env.BOARD_OWNER || 'You' });
seed(store, project);
const simulator = new Simulator(store, project);
// MCP over HTTP is on here: the board only answers on localhost and has no tokens.
const server = createBoardServer({ store, simulator, mcp: true });

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${port} is busy. Try: PORT=4848 npm run try`);
  else console.error(err);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`\nagent-board (try mode) on http://localhost:${port}/#${project}\n`);
  console.log('Sample data is loaded and nothing is saved.');
  if (interval > 0) {
    console.log(`A simulated agent run (Planning, Dev, QA, Dev, ...) happens every ${interval}s.`);
    setInterval(() => {
      try {
        const run = simulator.next();
        console.log(`${new Date().toLocaleTimeString()}  ${run.role}: ${run.summary}`);
      } catch (err) {
        console.error('Simulated run failed:', err);
      }
    }, interval * 1000);
  }
  console.log('You can also start a run yourself with the buttons on the page.');
  console.log(`Agents can connect over MCP: claude mcp add --transport http board http://localhost:${port}/api/p/${project}/mcp\n`);
});
