#!/usr/bin/env node
// The board as a stdio MCP server. An MCP client (Claude Code, Codex, ...) starts
// this process; it talks to the board server over HTTP, like the CLI does.
//
//   BOARD_URL      default http://localhost:4747
//   BOARD_TOKEN    bearer token, if the server has one
//   BOARD_PROJECT  default "default"
//   BOARD_RUN      optional: act for a run that was already started (e.g. by the CLI)
import { boardApi, envSettings } from '../src/client.js';
import { createMcpServer, serveStdio } from '../src/mcp.js';

if (process.argv.includes('--help')) {
  console.log('board-mcp: the agent board as a stdio MCP server. See docs/MCP.md.');
  process.exit(0);
}
const server = createMcpServer({ api: boardApi(envSettings()), run: process.env.BOARD_RUN || '' });
await serveStdio(server);
