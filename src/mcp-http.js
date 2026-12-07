// The board's MCP server over Streamable HTTP, for hosting it where agents
// connect by URL (claude mcp add --transport http ...). Same files and tools as
// the stdio server in mcp.js; each MCP session gets its own server instance,
// which holds that session's open runs.
//
// Two doors: /api/mcp reaches every board the key does, and every tool takes a
// board; /api/p/<board>/mcp is one board, for clients set up before boards.
//
// What it speaks: the 2025-11-25 transport with plain JSON responses. POST one
// JSON-RPC message; initialize returns an Mcp-Session-Id to send from then on;
// DELETE ends the session; GET is 405 (no server-initiated stream). Auth, Origin
// checks and rate limits happen before a request gets here, in server.js.

import { randomUUID } from 'node:crypto';
import { createMcpServer, PROTOCOL_VERSIONS } from './mcp.js';

/**
 * @param {{
 *   dispatch: (ctx: object) => Promise<{status: number, data: any}>,
 *   boards?: (who: object) => string[],
 *   audit?: (entry: object) => void,
 *   docsDir?: string, ttlMs?: number, maxPerCaller?: number, busyMs?: number, maxBody?: number, now?: () => number
 * }} opts
 */
export function createMcpHttp({ dispatch, boards = () => [], audit = () => {}, docsDir, ttlMs = 30 * 60_000, maxPerCaller = 50, busyMs = 2 * 60_000, maxBody = 1_000_000, now = () => Date.now() }) {
  /** @type {Map<string, {server: any, owner: string, project: string|null, last: number, caller: any, ip: string, labels: object, queue: Promise<any>}>} */
  const sessions = new Map();

  function sweep() {
    for (const [id, s] of sessions) if (now() - s.last > ttlMs) sessions.delete(id);
  }

  function find(id, project, who) {
    const s = id && sessions.get(id);
    if (!s || s.owner !== who.name || s.project !== project) return null;
    if (now() - s.last > ttlMs) {
      sessions.delete(id);
      return null;
    }
    return s;
  }

  // The session's tools call the board in-process, as the caller of the current
  // HTTP request, so a revoked token stops working mid-session.
  function apiFor(s) {
    return async (method, path, body, board) => {
      const q = path.indexOf('?');
      const rest = q === -1 ? path : path.slice(0, q);
      const query = new URLSearchParams(q === -1 ? '' : path.slice(q + 1));
      const project = s.project ?? board;
      const r = await dispatch({ method, rest, query, project, who: s.caller, ip: s.ip, labels: s.labels, via: 'mcp', body: async () => body ?? {} });
      if (r.status >= 400) throw new Error(`${r.status}: ${r.data?.error || 'error'}`);
      return r.data;
    };
  }

  async function handle(req, res, { project = null, who, ip, labels = {} }) {
    const sid = req.headers['mcp-session-id'];

    if (req.method === 'DELETE') {
      const s = find(sid, project, who);
      if (!s) return rpcError(res, 404, null, -32600, 'No such session');
      sessions.delete(sid);
      audit({ who: who.name, scope: who.scope, ip, via: 'mcp', method: 'DELETE', project, path: '/mcp', status: 204 });
      res.writeHead(204);
      return res.end();
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' });
      return res.end();
    }

    // A client on a newer, session-less protocol probes with its version; a
    // generic 400 tells it to fall back to initialize.
    const version = req.headers['mcp-protocol-version'];
    if (version && !PROTOCOL_VERSIONS.includes(version)) {
      return rpcError(res, 400, null, -32600, `Unsupported MCP-Protocol-Version ${version}. This server speaks ${PROTOCOL_VERSIONS.join(', ')}; start with initialize.`);
    }

    let msg;
    try {
      msg = JSON.parse(await readBody(req, maxBody));
    } catch (err) {
      if (err.tooLarge) return rpcError(res, 413, null, -32600, 'Body too large');
      return rpcError(res, 400, null, -32700, 'Parse error');
    }
    if (Array.isArray(msg)) return rpcError(res, 400, null, -32600, 'Send one JSON-RPC message per request');
    if (!msg || typeof msg !== 'object') return rpcError(res, 400, null, -32600, 'Invalid request');

    const isRequest = typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null;

    if (isRequest && msg.method === 'initialize') {
      sweep();
      // A project's agents share one key, so its cap is shared too. Make room by
      // ending sessions idle for a while; never cut off one that's in use.
      const mine = [...sessions].filter(([, s]) => s.owner === who.name).sort((a, b) => a[1].last - b[1].last);
      while (mine.length >= maxPerCaller && now() - mine[0][1].last > busyMs) sessions.delete(mine.shift()[0]);
      if (mine.length >= maxPerCaller) {
        audit({ who: who.name, scope: who.scope, ip, via: 'mcp', method: 'POST', project, path: '/mcp initialize', status: 429 });
        return rpcError(res, 429, msg.id, -32000, `This key has ${maxPerCaller} MCP sessions in use. End one (DELETE) or try again shortly.`, { 'retry-after': '30' });
      }
      const s = { owner: who.name, project, last: now(), caller: who, ip, labels, queue: Promise.resolve() };
      s.server = project === null
        ? createMcpServer({ api: apiFor(s), listBoards: async () => boards(s.caller), docsDir })
        : createMcpServer({ api: apiFor(s), board: project, docsDir });
      const out = await s.server.handle(msg);
      if (out?.error) return json(res, 200, out);
      // Concurrent initializes can overshoot the cap while awaiting; check again,
      // and turn this one away rather than end someone else's.
      if ([...sessions.values()].filter((x) => x.owner === who.name).length >= maxPerCaller) {
        audit({ who: who.name, scope: who.scope, ip, via: 'mcp', method: 'POST', project, path: '/mcp initialize', status: 429 });
        return rpcError(res, 429, msg.id, -32000, `This key has ${maxPerCaller} MCP sessions in use. End one (DELETE) or try again shortly.`, { 'retry-after': '30' });
      }
      const id = randomUUID();
      sessions.set(id, s);
      audit({ who: who.name, scope: who.scope, ip, via: 'mcp', method: 'POST', project, path: '/mcp initialize', status: 200 });
      return json(res, 200, out, { 'mcp-session-id': id });
    }

    if (!sid) return rpcError(res, 400, isRequest ? msg.id : null, -32600, 'Missing Mcp-Session-Id header. Send initialize first.');
    const s = find(sid, project, who);
    if (!s) return rpcError(res, 404, isRequest ? msg.id : null, -32600, 'Session not found or expired. Send initialize again.');
    s.last = now();
    s.caller = who;
    s.ip = ip;
    s.labels = labels;
    // One message at a time per session, like stdio: the session's run state is shared.
    const turn = s.queue.then(() => s.server.handle(msg));
    s.queue = turn.catch(() => {});
    let out;
    try {
      out = await turn;
    } catch (err) {
      console.error(err);
      out = isRequest ? { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error' } } : null;
    }
    if (out === null || out === undefined) {
      res.writeHead(202);
      return res.end();
    }
    return json(res, 200, out);
  }

  return { handle, sessions };
}

function json(res, status, data, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}

function rpcError(res, status, id, code, message, headers) {
  json(res, status, { jsonrpc: '2.0', id: id ?? null, error: { code, message } }, headers);
}

async function readBody(req, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('too large'), { tooLarge: true });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
