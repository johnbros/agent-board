#!/usr/bin/env node
// Demo agents for any board: they check in over MCP like real agents would.
// The board needs MCP over HTTP on (BOARD_MCP=1; try mode has it on).
//
//   BOARD_URL      default http://localhost:4747
//   BOARD_TOKEN    an agent key, if the board has tokens
//   BOARD_PROJECT  default "default"
//   DEMO_INTERVAL  seconds between runs, default 45; 0 runs one and stops
//
// The launch agent connects once to every board the key reaches. If one is
// named "website", it works there and reads BOARD_PROJECT's board. Give the
// website board a "doing" column and a "review" column for the full story.
import { envSettings } from '../src/client.js';
import { connectMcp } from '../src/mcp-client.js';
import { DemoAgents } from '../src/demo-agents.js';

if (process.argv.includes('--help')) {
  console.log('board-demo-agents: pretend agents that check in to a board over MCP. See src/demo-agents.js.');
  process.exit(0);
}
const settings = envSettings();
const interval = Number(process.env.DEMO_INTERVAL ?? 45);
const agents = new DemoAgents({
  connect: () => connectMcp({ ...settings, project: settings.project || 'default' }),
  connectAll: () => connectMcp({ ...settings, project: '' }),
  appBoard: settings.project || 'default',
});

async function once() {
  try {
    console.log(`${new Date().toLocaleTimeString()}  ${await agents.next()}`);
  } catch (err) {
    console.error(`Demo agent failed: ${err.message}`);
    if (!interval) process.exitCode = 1;
  }
}
await once();
if (interval > 0) {
  for (;;) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    await once();
  }
}
