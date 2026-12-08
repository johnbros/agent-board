#!/usr/bin/env node
// The board as a stdio MCP server. An MCP client (Claude Code, Codex, ...) starts
// this process; it talks to the board server over HTTP, like the CLI does.
//
//   BOARD_URL      default http://localhost:4747
//   BOARD_TOKEN    an agent key, if the board is hosted
//   BOARD_PROJECT  optional: one board. Leave it out to reach every board the
//                  token does; with several, every tool then names its board.
//   BOARD_RUN      optional, with BOARD_PROJECT: act for a run that was already started (e.g. by the CLI)
import { boardApi, boardsApi, envSettings, listBoards } from '../src/client.js';
import { createMcpServer, serveStdio } from '../src/mcp.js';

if (process.argv.includes('--help')) {
  console.log('board-mcp: the agent board as a stdio MCP server. See docs/MCP.md.');
  process.exit(0);
}
const env = envSettings();
const server = env.project
  ? createMcpServer({ api: boardApi(env), board: env.project, run: process.env.BOARD_RUN || '' })
  : createMcpServer({ api: boardsApi(env), listBoards: cached(() => listBoards(env), 10_000) });

/** The board list changes rarely; ask the server at most every few seconds. The server still checks every call. */
function cached(fn, ms) {
  let at = 0;
  let last;
  return async () => {
    if (!last || Date.now() - at > ms) {
      last = await fn();
      at = Date.now();
    }
    return last;
  };
}
await serveStdio(server);
