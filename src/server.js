import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { Store, BoardError } from './store.js';
import { ROTATION } from './simulate.js';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_BODY = 1_000_000;

/**
 * Build the HTTP server. Exported so tests can run it on a random port.
 * @param {{store: Store, token?: string, simulator?: import('./simulate.js').Simulator}} opts
 */
export function createBoardServer({ store, token, simulator }) {
  const tokenBuf = token ? Buffer.from(token) : null;

  function authorized(req, url) {
    if (!tokenBuf) return true;
    const header = req.headers.authorization || '';
    // EventSource can't send headers, so the live stream alone may pass the token in the URL.
    const fromQuery = req.method === 'GET' && url.pathname.endsWith('/stream') ? url.searchParams.get('token') : '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : fromQuery || '';
    const buf = Buffer.from(given);
    return buf.length === tokenBuf.length && timingSafeEqual(buf, tokenBuf);
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
        res.end(await readFile(join(publicDir, file)));
        return;
      }
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      if (!authorized(req, url)) return send(res, 401, { error: 'Missing or wrong token' });

      if (req.method === 'GET' && url.pathname === '/api/projects') {
        return send(res, 200, { projects: store.projects() });
      }

      const m = url.pathname.match(/^\/api\/p\/([^/]+)(\/.*)?$/);
      if (!m) return send(res, 404, { error: 'Not found' });
      const project = decodeURIComponent(m[1]);
      if (!PROJECT.test(project)) return send(res, 400, { error: 'Bad project name' });
      const rest = m[2] || '/';
      const route = `${req.method} ${rest}`;
      let x;

      if (route === 'GET /state') {
        const state = store.state(project);
        if (simulator?.project !== project) return send(res, 200, { ...state, simulated: false });
        // Only offer roles that actually run in try mode.
        return send(res, 200, { ...state, simulated: true, roles: [...new Set(ROTATION)] });
      }
      if (route === 'POST /simulate') {
        if (simulator?.project !== project) return send(res, 404, { error: 'No simulated agents here' });
        const b = await body(req);
        try {
          return send(res, 200, { run: b.role ? simulator.run(b.role) : simulator.next() });
        } catch (err) {
          if (err instanceof BoardError) throw err;
          return send(res, 400, { error: err.message });
        }
      }
      if (route === 'GET /plan') return send(res, 200, { plan: store.plan(project) });
      if (route === 'GET /stream') return stream(req, res, store, project);

      // Agent side
      if (route === 'POST /runs') {
        const b = await body(req);
        return send(res, 201, store.startRun(project, b.role));
      }
      if ((x = rest.match(/^\/runs\/([^/]+)\/finish$/)) && req.method === 'POST') {
        const b = await body(req);
        return send(res, 200, { run: store.finishRun(project, decodeURIComponent(x[1]), b.summary) });
      }
      if (route === 'PUT /plan') {
        const b = await body(req);
        return send(res, 200, store.pushPlan(project, { runId: b.run, role: b.role, items: b.items }));
      }
      if ((x = rest.match(/^\/items\/by-key\/(.+)\/status$/)) && req.method === 'POST') {
        const b = await body(req);
        const item = store.setStatus(project, decodeURIComponent(x[1]), b.status, {
          runId: b.run,
          role: b.role,
          note: b.note,
        });
        return send(res, 200, { item });
      }

      if ((x = rest.match(/^\/asks\/(\d+)\/answer$/)) && req.method === 'POST') {
        const b = await body(req);
        return send(res, 200, { message: store.answer(project, Number(x[1]), { runId: b.run, role: b.role, text: b.text }) });
      }
      if ((x = rest.match(/^\/tells\/(\d+)\/ack$/)) && req.method === 'POST') {
        const b = await body(req);
        const message = store.ack(project, Number(x[1]), { runId: b.run, role: b.role, note: b.note, handled: !!b.handled });
        return send(res, 200, { message });
      }

      // Human side
      if (route === 'POST /asks' || route === 'POST /tells') {
        const b = await body(req);
        const kind = rest === '/asks' ? 'ask' : 'tell';
        return send(res, 201, { message: store.humanMessage(project, kind, { text: b.text, role: b.role }) });
      }
      if ((x = rest.match(/^\/messages\/(\d+)\/close$/)) && req.method === 'POST') {
        return send(res, 200, { message: store.humanCloseMessage(project, Number(x[1])) });
      }
      if (route === 'POST /items') {
        const b = await body(req);
        return send(res, 201, { plan: store.humanAdd(project, b) });
      }
      if ((x = rest.match(/^\/items\/(\d+)\/move$/)) && req.method === 'POST') {
        const b = await body(req);
        return send(res, 200, { plan: store.humanMove(project, Number(x[1]), b.to) });
      }
      if ((x = rest.match(/^\/items\/(\d+)\/unpin$/)) && req.method === 'POST') {
        return send(res, 200, { plan: store.humanUnpin(project, Number(x[1])) });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof BoardError) return send(res, err.status, { error: err.message });
      if (err instanceof SyntaxError) return send(res, 400, { error: 'Body must be JSON' });
      if (err instanceof URIError) return send(res, 400, { error: 'Bad URL encoding' });
      console.error(err);
      return send(res, 500, { error: 'Server error' });
    }
  });
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BoardError(413, 'Body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const data = text ? JSON.parse(text) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BoardError(400, 'Body must be a JSON object');
  return data;
}

// Server-sent events: the page gets a "change" ping and refetches /state.
function stream(req, res, store, project) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write('retry: 3000\n\n');
  const off = store.onChange((p) => {
    if (p === project) res.write('event: change\ndata: {}\n\n');
  });
  const beat = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    off();
    clearInterval(beat);
  });
}

// Run directly: `node src/server.js`
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dbPath = process.env.BOARD_DB || join(here, '..', 'data', 'board.db');
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const store = new Store(dbPath, { owner: process.env.BOARD_OWNER || 'Owner' });
  const port = Number(process.env.PORT || 4747);
  const host = process.env.HOST || '127.0.0.1';
  const server = createBoardServer({ store, token: process.env.BOARD_TOKEN || '' });
  server.listen(port, host, () => {
    console.log(`agent-board on http://${host}:${port}  (db: ${dbPath})`);
    if (!process.env.BOARD_TOKEN) console.log('No BOARD_TOKEN set: anyone who can reach this port can use it.');
  });
}
