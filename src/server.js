import { CallbackSender, callbackHosts } from './callbacks.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, BoardError, checkName } from './store.js';
import { Auth, AuthError, RateLimit, addKey, boardsFor, canProject, needKeyAdmin, needOwner, normRole, presentedKey, removeKey, rotateKey } from './auth.js';
import { createMcpHttp } from './mcp-http.js';
import { workContextText } from './memory-text.js';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/md.js': ['md.js', 'text/javascript; charset=utf-8'],
  '/export.js': ['export.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  // Fraunces (SIL Open Font License, public/fonts/OFL.txt), Latin, for headings and the wordmark.
  '/fonts/fraunces.woff2': ['fonts/fraunces.woff2', 'font/woff2'],
};
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_BODY = 1_000_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const REALM = 'Bearer realm="agent-board"';
// Headers a proxy or tunnel adds. An open board refuses anything that came through one.
// Headers a proxy, CDN or tunnel adds. A keyless board refuses any request that
// carries one. A plain TCP forward (ssh -R, socat) adds none and can't be told
// apart from this machine, which is why the docs say to make keys before sharing.
const PROXY_HEADERS = [
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-server', 'forwarded', 'via',
  'x-real-ip', 'x-client-ip', 'x-original-forwarded-for', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'fly-client-ip', 'cdn-loop',
];
const FAILED_AUTH_PER_MINUTE = 30;
const STREAMS_PER_TOKEN = 10;

/**
 * Build the HTTP server. Exported so tests can run it on a random port.
 * See docs/SECURITY.md for what each option guards.
 * @param {{
 *   store: Store,
 *   token?: string,            one owner token for everything (the original setup)
 *   auth?: Auth,               owner and agent keys; built from `token` when absent
 *   mcp?: boolean | object,    serve MCP over HTTP at /api/mcp (every board the key reaches) and
 *                              /api/p/<board>/mcp (one board); an object passes options to it
 *   origins?: string[],        extra browser origins allowed to call the API
 *   rateLimit?: number,        requests per minute per token; 0 turns it off
 *   trustProxy?: boolean,      take the client IP from X-Forwarded-For
 * }} opts
 */
export function createBoardServer({ store, token, auth, callbackFetch = fetch, mcp = false, origins = [], rateLimit = 600, trustProxy = false }) {
  auth ??= new Auth({ token });
  const limiter = new RateLimit({ perMinute: rateLimit });
  // Wrong tokens are counted per client IP, so guessing can't flood the audit log.
  const failLimiter = new RateLimit({ perMinute: FAILED_AUTH_PER_MINUTE });
  const streams = new Map();
  const allowedOrigins = new Set(origins.map((o) => o.replace(/\/$/, '')));
  // Asks can carry a callback URL; the owner's answer is POSTed there (src/callbacks.js).
  const callbacks = new CallbackSender(store, { fetchImpl: callbackFetch });
  callbacks.kick();

  /** One API call, from HTTP or from an MCP session. Never throws. */
  async function dispatch(ctx) {
    let status, data, headers;
    try {
      ({ status, data } = await route(ctx, ctx));
    } catch (err) {
      ({ status, data, headers } = failure(err));
    }
    if (store.callbacksQueued) {
      store.callbacksQueued = false;
      callbacks.kick();
    }
    if (ctx.method !== 'GET' || status === 401 || status === 403) {
      safeAudit({
        who: ctx.who?.name, scope: ctx.who?.scope, ip: ctx.ip, via: ctx.via, method: ctx.method,
        project: ctx.project, path: ctx.rest, status, role: ctx.role, agent: ctx.agent, source: ctx.labels?.source,
      });
    }
    return { status, data, headers };
  }

  // Note which role (and agent name) a call acts as, for the audit log: its
  // run's, or the role it names. Agents declare their role; there's no per-role key.
  function acting(ctx, project, b) {
    if (b.run !== undefined && b.run !== null && b.run !== '') {
      const run = store.run(project, String(b.run));
      ctx.role = run.role;
      ctx.agent = run.agent;
    } else ctx.role = normRole(b.role) || 'agent';
  }

  // Who a post or doc is from: the run it names (an agent), or with no run the owner.
  function author(ctx, project, b, who) {
    if (b.run !== undefined && b.run !== null && b.run !== '') acting(ctx, project, b);
    else needOwner(who);
  }

  async function route({ method, rest, project, who, body, query }, ctx) {
    const r = `${method} ${rest}`;
    let x;

    if (project === null) {
      if (r === 'GET /projects') return ok({ projects: boardsFor(who, store.projects()) });
      // Keys, for the page's Keys view. Only an owner key for every board, and only with a tokens file.
      if (rest === '/keys' || rest.startsWith('/keys/')) {
        needKeyAdmin(who);
        const file = auth.tokensFile;
        if (r === 'GET /keys') {
          if (file) auth.reload(true);
          return ok({ managed: !!file, you: who.name, keys: auth.entries.map(({ name, scope, projects, created }) => ({ name, scope, boards: projects, created })) });
        }
        if (!file) throw new BoardError(409, 'Keys live in a tokens file. Start the server with BOARD_TOKENS_FILE to manage them here (see docs/SECURITY.md).');
        const done = (out) => {
          auth.reload(true);
          return out;
        };
        if (r === 'POST /keys') {
          const b = await body();
          const boards = b.boards === undefined || b.boards === '*' || (Array.isArray(b.boards) && !b.boards.length) ? '*' : b.boards;
          if (boards !== '*' && (!Array.isArray(boards) || boards.some((x) => typeof x !== 'string' || !PROJECT.test(x)))) throw new BoardError(400, 'boards is "*" or a list of board names');
          const scope = b.scope ?? 'agent';
          if (scope !== 'owner' && scope !== 'agent') throw new BoardError(400, 'scope is "owner" or "agent"');
          const { entry, token: key } = addKey(file, { name: String(b.name ?? '').trim(), scope, projects: boards });
          return done(reply(201, { key: { name: entry.name, scope: entry.scope, boards: entry.projects, created: entry.created }, token: key }));
        }
        if ((x = rest.match(/^\/keys\/([^/]+)(\/rotate)?$/))) {
          const name = decodeURIComponent(x[1]);
          if (name === who.name) throw new BoardError(409, "That's the key you're using. Rotate or remove it with board-token, or from another owner key.");
          if (method === 'POST' && x[2]) return done(ok({ token: rotateKey(file, name).token }));
          if (method === 'DELETE' && !x[2]) {
            removeKey(file, name);
            return done(ok({ removed: name }));
          }
        }
      }
      if (r === 'GET /audit') {
        needOwner(who);
        return ok({ audit: store.auditLog({ projects: who.projects, limit: query?.get('limit') }) });
      }
      return reply(404, { error: 'Not found' });
    }

    if (!canProject(who, project)) throw new AuthError(403, `This token isn't for project ${project}`, { scope: `project:${project}` });

    if (r === 'GET /state') return ok(store.state(project));
    if (r === 'GET /kanban') return ok(store.kanban(project));
    if (r === 'GET /kanban/history') return ok({ moves: store.cardHistory(project, query?.get('path') || '') });

    // Agent side: any agent key (or the owner) acts as the role it declares.
    if (r === 'POST /runs') {
      const b = await body();
      // X-Board-Role is the connection's default role; a role in the call wins.
      const role = b.role || ctx.labels?.role || '';
      ctx.role = normRole(role) || 'session';
      ctx.agent = String(b.name ?? '').trim().slice(0, 40);
      return reply(201, store.startRun(project, role, { agent: b.name, source: ctx.labels?.source || '' }));
    }
    if ((x = rest.match(/^\/runs\/([^/]+)\/finish$/)) && method === 'POST') {
      const id = decodeURIComponent(x[1]);
      acting(ctx, project, { run: id });
      const b = await body();
      return ok({ run: store.finishRun(project, id, b.summary) });
    }
    // The Kanban board. Agents move cards as their open run; with no run it's the owner.
    // Only the owner sets the columns.
    if (r === 'POST /kanban/move') {
      const b = await body();
      author(ctx, project, b, who);
      return ok(store.moveCard(project, { runId: b.run || undefined, path: b.path, to: b.to, before: b.before, after: b.after, position: b.position, title: b.title, note: b.note }));
    }
    if (r === 'PUT /kanban/columns') {
      needOwner(who);
      const b = await body();
      return ok(store.declareColumns(project, { columns: b.columns, moves: b.moves }));
    }
    if ((x = rest.match(/^\/asks\/(\d+)\/answer$/)) && method === 'POST') {
      const b = await body();
      acting(ctx, project, b);
      return ok({ message: store.answer(project, Number(x[1]), { runId: b.run, role: b.role, text: b.text }) });
    }
    if ((x = rest.match(/^\/tells\/(\d+)\/ack$/)) && method === 'POST') {
      const b = await body();
      acting(ctx, project, b);
      return ok({ message: store.ack(project, Number(x[1]), { runId: b.run, role: b.role, note: b.note, handled: !!b.handled }) });
    }

    // Message board and library. Reads are open to any key on the project.
    // Writes: an agent posts and writes as its open run; with no run, it's the
    // owner speaking, which only the owner key may do.
    if (r === 'GET /channels') return ok({ channels: store.channels(project) });
    if (r === 'GET /threads') return ok({ threads: store.threads(project, { channel: query?.get('channel') || undefined, limit: query?.get('limit') }) });
    if ((x = rest.match(/^\/threads\/(\d+)$/)) && method === 'GET') return ok({ thread: store.thread(project, Number(x[1])) });
    if (r === 'GET /needs') return ok({ needs: store.needs(project) });
    if (r === 'GET /docs') return ok({ docs: store.docs(project) });
    if ((x = rest.match(/^\/docs\/(.+)$/)) && method === 'GET') {
      const v = query?.get('version');
      if (v) return ok({ doc: store.docVersion(project, decodeURIComponent(x[1]), v) });
      return ok({ doc: store.doc(project, decodeURIComponent(x[1])) });
    }
    if (r === 'POST /threads') {
      const b = await body();
      author(ctx, project, b, who);
      const thread = store.post(project, {
        runId: b.run || undefined, channel: b.channel, title: b.title, to: b.to, doc: b.doc, text: b.text, needsYou: b.needs_you ?? b.needsYou, urgency: b.urgency, callbackUrl: b.callback_url ?? b.callbackUrl, callbackBody: b.callback_body ?? b.callbackBody,
      });
      return reply(201, { thread });
    }
    if ((x = rest.match(/^\/threads\/(\d+)\/posts$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      const thread = store.post(project, {
        runId: b.run || undefined, thread: Number(x[1]), text: b.text, needsYou: b.needs_you ?? b.needsYou, urgency: b.urgency, callbackUrl: b.callback_url ?? b.callbackUrl, callbackBody: b.callback_body ?? b.callbackBody, resolve: b.resolve === true,
      });
      return reply(201, { thread });
    }
    if ((x = rest.match(/^\/threads\/(\d+)\/resolve$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ thread: store.resolveThread(project, Number(x[1]), { runId: b.run || undefined }) });
    }
    if ((x = rest.match(/^\/threads\/(\d+)\/clear-needs$/)) && method === 'POST') {
      needOwner(who);
      return ok({ thread: store.clearNeeds(project, Number(x[1])) });
    }
    if ((x = rest.match(/^\/docs\/(.+)$/)) && method === 'PUT') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ doc: store.writeDoc(project, { runId: b.run || undefined, path: decodeURIComponent(x[1]), title: b.title, body: b.body }) });
    }

    // Work memory. Reads are open to any key on the project. Agents write as
    // their open run; with no run, it's the owner. Only the owner edits notes,
    // and accepts or declines the categories agents propose.
    if (r === 'GET /memory') return ok(store.memory(project));
    if (r === 'GET /work') return ok({ tree: store.workTree(project) });
    if (r === 'POST /work/start') {
      const b = await body();
      if (b.run === undefined || b.run === null || b.run === '') throw new BoardError(400, 'run is required: start a run first (POST /runs), then say what it works on');
      acting(ctx, project, b);
      const context = store.startWork(project, { runId: String(b.run), path: b.path ?? b.on, title: b.title, kind: b.kind });
      return ok({ context, text: workContextText(context, { owner: store.owner, via: b.via === 'cli' ? 'cli' : 'mcp' }) });
    }
    if ((x = rest.match(/^\/work\/(.+)$/)) && method === 'GET') return ok({ node: store.node(project, decodeURIComponent(x[1])) });
    if ((x = rest.match(/^\/work\/(.+)$/)) && method === 'PUT') {
      const b = await body();
      author(ctx, project, b, who);
      const recordOnly = b.record_only ?? b.recordOnly;
      return ok({
        node: store.putNode(project, {
          runId: b.run || undefined, path: decodeURIComponent(x[1]), title: b.title, kind: b.kind, status: b.status, fields: b.fields, summary: b.summary,
          recordOnly: recordOnly === undefined ? undefined : recordOnly === true,
        }),
      });
    }
    if (r === 'GET /notes') {
      const q = (k) => query?.get(k) ?? undefined;
      return ok({ notes: store.notes(project, { category: q('category'), on: q('on'), lifespan: q('lifespan'), status: q('status'), limit: q('limit') }) });
    }
    if (r === 'POST /notes') {
      const b = await body();
      author(ctx, project, b, who);
      const note = store.remember(project, {
        runId: b.run || undefined, text: b.text, category: b.category, on: b.on, lifespan: b.lifespan, title: b.title, replaces: b.replaces,
      });
      return reply(201, { note });
    }
    if ((x = rest.match(/^\/notes\/(\d+)$/)) && method === 'POST') {
      needOwner(who);
      const b = await body();
      return ok({ note: store.editNote(project, Number(x[1]), { text: b.text, title: b.title, category: b.category, lifespan: b.lifespan, on: b.on, status: b.status }) });
    }
    if (r === 'GET /categories') return ok({ categories: store.categories(project) });
    if (r === 'POST /categories') {
      const b = await body();
      author(ctx, project, b, who);
      return reply(201, { category: store.addCategory(project, { runId: b.run || undefined, name: b.name, description: b.description, lifespan: b.lifespan, reason: b.reason }) });
    }
    if ((x = rest.match(/^\/categories\/([^/]+)\/(accept|decline)$/)) && method === 'POST') {
      needOwner(who);
      return ok({ category: store.decideCategory(project, decodeURIComponent(x[1]), x[2] === 'accept') });
    }
    // Declared types and links. Agents propose types; the owner declares,
    // accepts and declines them. Anyone links; agents can't remove the owner's links.
    if (r === 'GET /types') return ok({ item: store.types(project, 'item'), link: store.types(project, 'link') });
    if (r === 'POST /types') {
      const b = await body();
      author(ctx, project, b, who);
      return reply(201, { type: store.declareType(project, { ...b, runId: b.run || undefined }) });
    }
    if ((x = rest.match(/^\/types\/([^/]+)\/([^/]+)\/(accept|decline)$/)) && method === 'POST') {
      needOwner(who);
      return ok({ type: store.decideType(project, decodeURIComponent(x[1]), decodeURIComponent(x[2]), x[3] === 'accept') });
    }
    if (r === 'GET /links') {
      const ref = query?.get('ref');
      if (!ref) throw new BoardError(400, 'ref is required, like ?ref=lantern/LAN-1 or ?ref=thread:5');
      return ok({ links: store.linksFor(project, ref) });
    }
    if (r === 'POST /links') {
      const b = await body();
      author(ctx, project, b, who);
      return reply(201, { link: store.addLink(project, { runId: b.run || undefined, from: b.from, type: b.type, to: b.to, note: b.note }) });
    }
    if ((x = rest.match(/^\/links\/(\d+)\/remove$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ link: store.removeLink(project, Number(x[1]), { runId: b.run || undefined }) });
    }
    if (r === 'GET /search') {
      const kinds = String(query?.get('kinds') || '').split(',').map((k) => k.trim()).filter(Boolean);
      return ok(store.search(project, query?.get('q') || '', { kinds, limit: query?.get('limit') }));
    }

    // Human side: only the owner asks and tells.
    if (r === 'POST /asks' || r === 'POST /tells') {
      needOwner(who);
      const b = await body();
      const kind = rest === '/asks' ? 'ask' : 'tell';
      return reply(201, { message: store.humanMessage(project, kind, { text: b.text, role: b.role }) });
    }
    if ((x = rest.match(/^\/messages\/(\d+)\/close$/)) && method === 'POST') {
      needOwner(who);
      return ok({ message: store.humanCloseMessage(project, Number(x[1])) });
    }
    return reply(404, { error: 'Not found' });
  }

  const mcpHttp = mcp
    ? createMcpHttp({ dispatch, boards: (who) => boardsFor(who, store.projects()), audit: (e) => safeAudit(e), maxBody: MAX_BODY, ...(typeof mcp === 'object' ? mcp : {}) })
    : null;

  function clientIp(req) {
    if (trustProxy) {
      // The proxy appends the address it saw; anything before that came from the client.
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
      if (fwd) return fwd;
    }
    return req.socket.remoteAddress || '';
  }

  // Browsers send Origin on cross-site calls. Only the board's own page (or an
  // origin the self-hoster lists) may call the API from a browser.
  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (allowedOrigins.has(origin)) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  // With no keys, the board trusts whoever connects, so it only answers this
  // machine: a localhost name (which also stops DNS rebinding from another
  // site), from a loopback address, and not through a proxy or tunnel, which
  // would make a local port public.
  function openAllowed(req) {
    if (!auth.open) return true;
    const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    const from = String(req.socket.remoteAddress || '');
    const loopback = from === '::1' || from.startsWith('127.') || from.startsWith('::ffff:127.');
    const proxied = PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
    return LOOPBACK.has(host) && loopback && !proxied;
  }

  // Labels a connection may send with every call. Anyone holding the key can set
  // them to anything, so they name things; they never grant anything.
  function labelsOf(req) {
    const one = (h) => {
      const v = req.headers[h];
      if (v === undefined) return '';
      // Header values are bytes, not text, so labels are plain ASCII.
      if (!/^[\x20-\x7e]*$/.test(String(v))) throw new BoardError(400, `${h}: use plain ASCII letters, numbers, spaces, _ . and -`);
      try {
        return checkName(String(v), h);
      } catch (err) {
        throw new BoardError(400, `${h}: ${err.message}`);
      }
    };
    return { role: one('x-board-role'), source: one('x-board-source') };
  }

  const refuse = (req, res, ip, path, status, error, headers) => {
    safeAudit({ who: '-', ip, method: req.method, path, status });
    return send(res, status, { error }, headers);
  };

  function safeAudit(entry) {
    try {
      store.audit(entry);
    } catch (err) {
      console.error('audit failed', err);
    }
  }

  async function handle(req, res) {
    const ip = clientIp(req);
    let who = null;
    let url = null;
    try {
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        return send(res, 400, { error: 'Bad URL' });
      }
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
        res.end(await readFile(join(publicDir, file)));
        return;
      }
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      if (!openAllowed(req)) return refuse(req, res, ip, url.pathname, 403, 'This board has no keys, so it only answers on this machine, not through a proxy or tunnel. Set up keys (docs/SECURITY.md) to reach it from anywhere else.');
      if (!originAllowed(req)) return refuse(req, res, ip, url.pathname, 403, 'Origin not allowed');

      who = auth.identify(presentedKey(req.headers));
      if (!who) {
        failLimiter.hit(`ip:${ip}`); // over the limit: 429, and no audit row
        return refuse(req, res, ip, url.pathname, 401, 'Missing or wrong token', { 'www-authenticate': REALM });
      }
      if (!auth.open) limiter.hit(who.name);
      const labels = labelsOf(req);

      let project = null;
      let rest = url.pathname.slice(4); // after /api
      const m = url.pathname.match(/^\/api\/p\/([^/]+)(\/.*)?$/);
      if (m) {
        project = decodeURIComponent(m[1]);
        if (!PROJECT.test(project)) return send(res, 400, { error: 'Bad project name' });
        rest = m[2] || '/';
      } else if (url.pathname.startsWith('/api/p/')) {
        return send(res, 404, { error: 'Not found' });
      }

      if (rest === '/mcp') {
        if (!mcpHttp) return send(res, 404, { error: 'MCP over HTTP is off. Start the server with BOARD_MCP=1.' });
        if (project !== null && !canProject(who, project)) throw new AuthError(403, `This key isn't for board ${project}`, { scope: `project:${project}` });
        return await mcpHttp.handle(req, res, { project, who, ip, labels });
      }
      if (project !== null && req.method === 'GET' && rest === '/stream') {
        if (!canProject(who, project)) throw new AuthError(403, `This token isn't for project ${project}`, { scope: `project:${project}` });
        const open = streams.get(who.name) || 0;
        if (open >= STREAMS_PER_TOKEN) throw new AuthError(429, 'Too many open live streams for this token', { retryAfter: 30 });
        streams.set(who.name, open + 1);
        req.on('close', () => {
          const n = (streams.get(who.name) || 1) - 1;
          if (n) streams.set(who.name, n);
          else streams.delete(who.name);
        });
        return stream(req, res, store, project);
      }

      const out = await dispatch({ method: req.method, rest, project, who, ip, labels, via: 'http', query: url.searchParams, body: () => body(req) });
      return send(res, out.status, out.data, out.headers);
    } catch (err) {
      const out = failure(err);
      if (err instanceof AuthError && err.status !== 429) {
        safeAudit({ who: who?.name, scope: who?.scope, ip, method: req.method, path: url?.pathname || '?', status: out.status });
      }
      if (res.headersSent) return res.end();
      return send(res, out.status, out.data, out.headers);
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) send(res, 500, { error: 'Server error' });
      else res.end();
    });
  });
  server.mcpSessions = mcpHttp?.sessions;
  server.callbacks = callbacks;
  server.on('close', () => callbacks.stop());
  return server;
}

const ok = (data) => ({ status: 200, data });
const reply = (status, data) => ({ status, data });

function failure(err) {
  if (err instanceof AuthError) {
    const headers = {};
    if (err.status === 403) headers['www-authenticate'] = `Bearer error="insufficient_scope", scope="${err.scope}"`;
    if (err.status === 429) headers['retry-after'] = String(err.retryAfter);
    return { status: err.status, data: { error: err.message }, headers };
  }
  if (err instanceof BoardError) return { status: err.status, data: { error: err.message } };
  if (err instanceof SyntaxError) return { status: 400, data: { error: 'Body must be JSON' } };
  if (err instanceof URIError) return { status: 400, data: { error: 'Bad URL encoding' } };
  console.error(err);
  return { status: 500, data: { error: 'Server error' } };
}

function send(res, status, data, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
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

/** Settings for `node src/server.js`, from the environment. Exported for tests. */
export function envOptions(env = process.env) {
  const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 4747),
    token: env.BOARD_TOKEN || '',
    tokensFile: env.BOARD_TOKENS_FILE || '',
    mcp: env.BOARD_MCP === '1',
    origins: list(env.BOARD_ALLOWED_ORIGINS),
    rateLimit: env.BOARD_RATE_LIMIT === undefined ? 600 : Number(env.BOARD_RATE_LIMIT),
    trustProxy: env.BOARD_TRUST_PROXY === '1',
  };
}

/** Refuse to start an open board that the network can reach. Returns an error message or ''. */
export function startupProblem(opts) {
  const open = !opts.token && !opts.tokensFile;
  if (open && !LOOPBACK.has(opts.host)) {
    return `HOST=${opts.host} would let anyone on the network use this board, and no keys are set. ` +
      'A board with no keys only runs on this machine. Set BOARD_TOKENS_FILE (see docs/SECURITY.md) to reach it from anywhere else.';
  }
  if (open && opts.trustProxy) {
    return 'BOARD_TRUST_PROXY=1 means a proxy or tunnel is in front, and no keys are set. ' +
      'A board with no keys only runs on this machine. Set BOARD_TOKENS_FILE (see docs/SECURITY.md).';
  }
  return '';
}

// Run directly: `node src/server.js`
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
  const opts = envOptions();
  const problem = startupProblem(opts);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  const dbPath = process.env.BOARD_DB || join(here, '..', 'data', 'board.db');
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const store = new Store(dbPath, { owner: process.env.BOARD_OWNER || 'Owner', callbackHosts: callbackHosts(process.env.BOARD_CALLBACK_HOSTS, opts) });
  const auth = new Auth({ token: opts.token, tokensFile: opts.tokensFile });
  const server = createBoardServer({ store, auth, ...opts });
  server.listen(opts.port, opts.host, () => {
    console.log(`agent-board on http://${opts.host}:${opts.port}  (db: ${dbPath})`);
    if (auth.open) console.log('No tokens set: anyone who can reach this port can use it.');
    else console.log(`Tokens: ${[opts.token && 'BOARD_TOKEN', opts.tokensFile].filter(Boolean).join(' + ')}`);
    if (opts.mcp) console.log('MCP over HTTP at /api/mcp (every board the key reaches) and /api/p/<board>/mcp (one board)');
    console.log(store.callbackHosts.length ? `Ask callbacks go to: ${store.callbackHosts.join(', ')}` : 'Ask callbacks are off (BOARD_CALLBACK_HOSTS).');
  });
}
