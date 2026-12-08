import { CallbackSender, callbackHosts } from './callbacks.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { accessSync, constants as fsConstants, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, BoardError, checkName } from './store.js';
import { AuthError, OPEN, RateLimit, boardsFor, canProject, needKeyAdmin, needOwner, normRole, presentedKey } from './auth.js';
import { importTokensFile } from './access.js';
import { createMcpHttp } from './mcp-http.js';
import { workContextText } from './memory-text.js';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  // A sign-in link opens the page, which sends the code after the # to /api/signin.
  '/signin': ['index.html', 'text/html; charset=utf-8'],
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
// Headers a proxy, CDN or tunnel adds. A board on your own machine (no BOARD_URL)
// refuses any request that carries one. A plain TCP forward (ssh -R, socat) adds
// none and can't be told apart from this machine, which is why sharing a board in
// any way starts with setting BOARD_URL.
const PROXY_HEADERS = [
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-server', 'forwarded', 'via',
  'x-real-ip', 'x-client-ip', 'x-original-forwarded-for', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'fly-client-ip', 'cdn-loop',
];
// Wrong keys, cookies and sign-in codes, per address, so guessing can't fill the
// audit log. A right one still works: secrets are 256 bits, so guessing isn't a way in.
const FAILED_AUTH_PER_MINUTE = 30;
const STREAMS_PER_TOKEN = 10;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SESSION_SECONDS = 30 * 86_400;

/**
 * Where a board lives, from BOARD_URL. No URL, or an address on this machine,
 * is a board on your own machine: no sign-in, no keys, loopback only. Any
 * other address is hosted: people sign in, agents use keys. Throws on a bad URL.
 */
export function boardSite(url = '') {
  if (!url) return { hosted: false, origin: '', secure: false };
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`BOARD_URL isn't a URL: ${url}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`BOARD_URL must start with https:// (or http://): ${url}`);
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password)
    throw new Error(`BOARD_URL is the board's address alone, like https://board.example.com, with no path: ${url}`);
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || /^127\./.test(host)) return { hosted: false, origin: '', secure: false };
  return { hosted: true, origin: u.origin, secure: u.protocol === 'https:' };
}

/**
 * Build the HTTP server. Exported so tests can run it on a random port.
 * See docs/ACCESS.md for who gets in and docs/SECURITY.md for what guards what.
 * @param {{
 *   store: Store,
 *   publicUrl?: string,        BOARD_URL: set to an address other than this machine for a hosted board
 *   mcp?: object,              options for MCP over HTTP at /mcp (tests)
 *   rateLimit?: number,        requests per minute per key or person; 0 turns it off
 * }} opts
 */
export function createBoardServer({ store, publicUrl = '', callbackFetch = fetch, mcp = {}, rateLimit = 600 }) {
  const site = boardSite(publicUrl);
  const cookieName = site.secure ? '__Host-board_session' : 'board_session';
  const limiter = new RateLimit({ perMinute: rateLimit });
  // Wrong keys, sessions and sign-in links are counted per client IP, so guessing can't flood the audit log.
  const failLimiter = new RateLimit({ perMinute: FAILED_AUTH_PER_MINUTE });
  const streams = new Map();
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
    // A run's "still here" ping from the MCP server changes nothing worth auditing.
    const ping = ctx.method === 'POST' && /^\/runs\/[^/]+\/seen$/.test(ctx.rest) && status < 400;
    if ((ctx.method !== 'GET' && !ping) || status === 401 || status === 403) {
      safeAudit({
        who: ctx.who?.name, scope: auditScope(ctx.who), ip: ctx.ip, via: ctx.via, method: ctx.method,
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

  // A move answers with what moved, whatever kind it was.
  function moved(v) {
    if (v?.node) return { node: v.node, moved: v.moved };
    if (v?.posts) return { thread: v };
    if (v?.path && 'body' in v) return { doc: v };
    return { note: v };
  }

  async function route({ method, rest, project, who, body, query }, ctx) {
    const r = `${method} ${rest}`;
    let x;

    if (project === null) {
      if (r === 'GET /projects') return ok({ projects: boardsFor(who, store.projects()) });
      // You: who this page is signed in as, and the name the board calls you.
      if (r === 'GET /me') return ok(meOf(who));
      if (r === 'PUT /me') {
        needOwner(who);
        const b = await body();
        const name = String(b.name ?? '').trim();
        if (!name || name.length > 40 || /[\x00-\x1f\x7f]/.test(name)) throw new BoardError(400, 'Your name is 1 to 40 characters');
        store.setSetting('owner_name', name);
        return ok(meOf(who));
      }
      // Signed-in browsers, and a link to sign in another one. People only.
      if (r === 'GET /sessions') {
        const person = needPerson(who);
        return ok({ sessions: store.sessions(person.personId).map((x) => ({ ...x, current: x.id === person.session })) });
      }
      if ((x = rest.match(/^\/sessions\/([^/]+)$/)) && method === 'DELETE') {
        const person = needPerson(who);
        store.endSession(person.personId, decodeURIComponent(x[1]));
        return ok({ ended: decodeURIComponent(x[1]) });
      }
      if (r === 'POST /signin-links') {
        const person = needPerson(who);
        // The new browser is signed in no longer than this one is.
        const link = store.makeSignInLink(person.name, { until: person.until });
        return reply(201, { url: `${site.origin}/signin#${link.code}`, expires: link.expires, until: person.until });
      }
      // Keys, for the page's Keys view. Agents only; a signed-in admin manages them.
      if (rest === '/keys' || rest.startsWith('/keys/')) {
        if (!site.hosted) {
          if (r === 'GET /keys') return ok({ hosted: false, keys: [] });
          throw new BoardError(409, "This board runs on your machine, so agents need no key. Keys come in once it's hosted with BOARD_URL (docs/ACCESS.md).");
        }
        needKeyAdmin(who);
        if (r === 'GET /keys') return ok({ hosted: true, keys: store.keys() });
        if (r === 'POST /keys') {
          const b = await body();
          if (b.scope !== undefined && b.scope !== 'agent') throw new BoardError(400, 'Keys are for agents. People sign in instead (docs/ACCESS.md).');
          const made = store.addKey({ name: b.name, boards: b.boards });
          return reply(201, made);
        }
        if ((x = rest.match(/^\/keys\/([^/]+)(\/rotate)?$/))) {
          const name = decodeURIComponent(x[1]);
          if (method === 'POST' && x[2]) return ok(store.rotateKey(name));
          if (method === 'DELETE' && !x[2]) {
            store.removeKey(name);
            return ok({ removed: name });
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
    // A tool call that wrote nothing: the run is still active. The MCP server sends this at most once a minute.
    if ((x = rest.match(/^\/runs\/([^/]+)\/seen$/)) && method === 'POST') {
      const id = decodeURIComponent(x[1]);
      acting(ctx, project, { run: id });
      return ok({ run: store.seenRun(project, id) });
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
    // owner speaking, which only a person may do.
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
    // Editing: with a run, an agent edits what agents wrote; without one, it's the owner.
    if ((x = rest.match(/^\/notes\/(\d+)$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ note: store.editNote(project, Number(x[1]), { runId: b.run || undefined, text: b.text, title: b.title, category: b.category, lifespan: b.lifespan, on: b.on, status: b.status }) });
    }
    if ((x = rest.match(/^\/posts\/(\d+)$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ thread: store.editPost(project, Number(x[1]), { runId: b.run || undefined, text: b.text }) });
    }
    if ((x = rest.match(/^\/threads\/(\d+)$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      if (b.channel === undefined && b.title === undefined) throw new BoardError(400, 'say what changes: title, channel, or both');
      // Both or neither.
      const thread = store.tx(project, () => {
        let t;
        if (b.channel !== undefined) t = store.moveThread(project, { runId: b.run || undefined, id: Number(x[1]), channel: b.channel });
        if (b.title !== undefined) t = store.editThread(project, Number(x[1]), { runId: b.run || undefined, title: b.title });
        return t;
      });
      return ok({ thread });
    }
    if ((x = rest.match(/^\/messages\/(\d+)$/)) && method === 'POST') {
      needOwner(who);
      const b = await body();
      return ok({ message: store.editMessage(project, Number(x[1]), { text: b.text, role: b.role }) });
    }
    if ((x = rest.match(/^\/categories\/([^/]+)$/)) && method === 'POST') {
      needOwner(who);
      const b = await body();
      return ok({ category: store.editCategory(project, decodeURIComponent(x[1]), { description: b.description, lifespan: b.lifespan }) });
    }
    if (r === 'POST /move') {
      const b = await body();
      author(ctx, project, b, who);
      return ok(moved(store.moveItem(project, { runId: b.run || undefined, ref: b.ref, to: b.to })));
    }
    if (r === 'GET /revisions') {
      const ref = query?.get('ref');
      if (!ref) throw new BoardError(400, 'ref is required, like ?ref=note:12 or ?ref=lantern/LAN-1');
      return ok({ revisions: store.revisions(project, ref) });
    }
    // The trash: deleting moves a thing there; it comes back with restore, and
    // only people empty it. Agents restore what agents deleted.
    if (r === 'GET /trash') return ok({ trash: store.trash(project, { limit: query?.get('limit') }) });
    if (r === 'POST /trash') {
      const b = await body();
      author(ctx, project, b, who);
      return reply(201, { deleted: store.trashItem(project, { runId: b.run || undefined, ref: b.ref, reason: b.reason }) });
    }
    if ((x = rest.match(/^\/trash\/(\d+)$/)) && method === 'GET') return ok({ entry: store.trashEntry(project, Number(x[1])) });
    if ((x = rest.match(/^\/trash\/(\d+)\/restore$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ restored: store.restoreItem(project, Number(x[1]), { runId: b.run || undefined }) });
    }
    if ((x = rest.match(/^\/trash\/(\d+)$/)) && method === 'DELETE') {
      needOwner(who);
      return ok(store.purgeItem(project, Number(x[1])));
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
    if ((x = rest.match(/^\/links\/(\d+)$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ link: store.editLink(project, Number(x[1]), { runId: b.run || undefined, from: b.from, to: b.to, type: b.type, note: b.note }) });
    }
    if ((x = rest.match(/^\/links\/(\d+)\/remove$/)) && method === 'POST') {
      const b = await body();
      author(ctx, project, b, who);
      return ok({ link: store.removeLink(project, Number(x[1]), { runId: b.run || undefined, reason: b.reason }) });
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

  const mcpHttp = createMcpHttp({ dispatch, boards: (who) => boardsFor(who, store.projects()), audit: (e) => safeAudit(e), maxBody: MAX_BODY, ...(typeof mcp === 'object' ? mcp : {}) });

  function clientIp(req) {
    // A hosted board sits behind one proxy or tunnel on this machine. The proxy
    // appends the address it saw; anything before that came from the client.
    if (site.hosted && isLoopback(req.socket.remoteAddress)) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
      if (fwd) return fwd;
    }
    return req.socket.remoteAddress || '';
  }

  // Browsers send Origin on cross-site calls (and on same-site writes). Only the
  // board's own page may call it from a browser: on a hosted board, BOARD_URL;
  // on your own machine, the address the page was loaded from.
  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (site.hosted) return origin === site.origin;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  // A board on your own machine trusts whoever connects, so it only answers
  // this machine: a localhost name (which also stops DNS rebinding from another
  // site), from a loopback address, and not through a proxy or tunnel, which
  // would make a local port public.
  function localAllowed(req) {
    if (site.hosted) return true;
    const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    const proxied = PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
    return LOOPBACK.has(host) && isLoopback(req.socket.remoteAddress) && !proxied;
  }

  /**
   * Who's calling. On your own machine, you. On a hosted board: an agent by its
   * key, or a person by their session cookie. A presented key is never passed
   * over for a cookie, and /mcp takes keys only.
   */
  function identify(req, { keysOnly = false } = {}) {
    if (!site.hosted) return OPEN;
    const key = presentedKey(req.headers);
    if (key) {
      const k = store.keyFor(key);
      return k && { kind: 'key', name: k.name, scope: 'agent', projects: k.boards, admin: false };
    }
    if (keysOnly) return null;
    const s = store.sessionFor(cookieOf(req));
    return s && { kind: 'person', name: s.person.name, scope: 'owner', projects: s.person.boards, admin: s.person.admin, personId: s.person.id, session: s.session, until: s.expires };
  }

  function cookieOf(req) {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === cookieName) return part.slice(i + 1).trim();
    }
    return '';
  }

  const sessionCookie = (value, maxAge) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${site.secure ? '; Secure' : ''}`;

  function meOf(who) {
    return {
      hosted: site.hosted,
      name: store.owner,
      named: !!store.setting('owner_name'),
      person: who.kind === 'person' ? { name: who.name, admin: who.admin, boards: who.projects } : null,
      key: who.kind === 'key' ? { name: who.name, boards: who.projects } : null,
    };
  }

  function needPerson(who) {
    if (!site.hosted) throw new BoardError(409, 'This board runs on your machine, so there is no sign-in.');
    if (who.kind !== 'person') throw new AuthError(403, 'Only a signed-in person can do this, not an agent key', { scope: 'owner' });
    return who;
  }

  // POST /api/signin {code}: a sign-in link's code becomes a session cookie.
  async function signIn(req, res, ip) {
    if (!site.hosted) return send(res, 409, { error: 'This board runs on your machine, so there is no sign-in. Just open it.' });
    // A cross-site form can't sign you in as someone else: the page itself must send it.
    if (req.headers.origin !== site.origin) return refuse(req, res, ip, '/api/signin', 403, 'Origin not allowed');
    const b = await body(req);
    const out = store.redeemSignInLink(b.code, { label: browserLabel(req.headers['user-agent']) });
    if (!out) {
      failLimiter.hit(`ip:${ip}`);
      return refuse(req, res, ip, '/api/signin', 401, 'That sign-in link has expired or was already used. Make a new one.');
    }
    safeAudit({ who: out.person.name, scope: 'person', ip, method: 'POST', path: '/signin', status: 200 });
    // The cookie lasts as long as the session: 30 days, or less for a link made from another browser.
    const maxAge = Math.min(SESSION_SECONDS, Math.max(0, Math.round((Date.parse(out.expires) - store.now().getTime()) / 1000)));
    return send(res, 200, { name: out.person.name }, { 'set-cookie': sessionCookie(out.value, maxAge) });
  }

  function signOut(res, who, ip) {
    const person = needPerson(who);
    store.endSession(person.personId, person.session);
    safeAudit({ who: person.name, scope: 'person', ip, method: 'POST', path: '/signout', status: 200 });
    return send(res, 200, { signedOut: true }, { 'set-cookie': sessionCookie('', 0) });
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
      const path = url.pathname;
      // MCP used to have two addresses. One now: /mcp, where the key decides the boards.
      if (path === '/api/mcp' || /^\/api\/p\/[^/]+\/mcp$/.test(path))
        return send(res, 410, { error: `MCP moved to ${site.origin || ''}/mcp. Point your agent there: one URL reaches every board its key does (docs/ACCESS.md).` });
      const isMcp = path === '/mcp';
      if (!isMcp && !path.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      if (!localAllowed(req)) return refuse(req, res, ip, path, 403, 'This board runs on your machine, so it only answers this machine, not a proxy or tunnel. Set BOARD_URL to host it (docs/ACCESS.md).');
      if (!originAllowed(req)) return refuse(req, res, ip, path, 403, 'Origin not allowed');
      if (path === '/api/signin' && req.method === 'POST') return await signIn(req, res, ip);

      who = identify(req, { keysOnly: isMcp });
      if (!who) {
        failLimiter.hit(`ip:${ip}`); // over the limit: 429, and no audit row
        const keyed = isMcp || presentedKey(req.headers);
        return refuse(req, res, ip, path, 401, keyed ? 'Missing or wrong key' : 'Sign in first', { 'www-authenticate': REALM });
      }
      // A signed-in browser's writes must come from the board's own page.
      if (who.kind === 'person' && !SAFE_METHODS.has(req.method) && req.headers.origin !== site.origin)
        return refuse(req, res, ip, path, 403, 'Origin not allowed');
      if (who.kind !== 'local') limiter.hit(`${who.kind}:${who.name}`);
      const labels = labelsOf(req);

      if (isMcp) {
        // X-Board narrows a connection to one of the key's boards; it never widens one.
        let project = null;
        if (req.headers['x-board'] !== undefined) {
          project = String(req.headers['x-board']).trim();
          if (!PROJECT.test(project)) return send(res, 400, { error: 'X-Board: a board name (letters, numbers, - and _)' });
          if (!canProject(who, project)) throw new AuthError(403, `This key isn't for board ${project}`, { scope: `project:${project}` });
        }
        return await mcpHttp.handle(req, res, { project, who, ip, labels });
      }
      if (path === '/api/signout' && req.method === 'POST') return signOut(res, who, ip);

      let project = null;
      let rest = path.slice(4); // after /api
      const m = path.match(/^\/api\/p\/([^/]+)(\/.*)?$/);
      if (m) {
        project = decodeURIComponent(m[1]);
        if (!PROJECT.test(project)) return send(res, 400, { error: 'Bad project name' });
        rest = m[2] || '/';
      } else if (path.startsWith('/api/p/')) {
        return send(res, 404, { error: 'Not found' });
      }

      if (project !== null && req.method === 'GET' && rest === '/stream') {
        if (!canProject(who, project)) throw new AuthError(403, `This key isn't for board ${project}`, { scope: `project:${project}` });
        const id = `${who.kind}:${who.name}`;
        const open = streams.get(id) || 0;
        if (open >= STREAMS_PER_TOKEN) throw new AuthError(429, 'Too many open live streams for this key or person', { retryAfter: 30 });
        streams.set(id, open + 1);
        req.on('close', () => {
          const n = (streams.get(id) || 1) - 1;
          if (n) streams.set(id, n);
          else streams.delete(id);
        });
        return stream(req, res, store, project);
      }

      const out = await dispatch({ method: req.method, rest, project, who, ip, labels, via: 'http', query: url.searchParams, body: () => body(req) });
      return send(res, out.status, out.data, out.headers);
    } catch (err) {
      const out = failure(err);
      if (err instanceof AuthError && err.status !== 429) {
        safeAudit({ who: who?.name, scope: auditScope(who), ip, method: req.method, path: url?.pathname || '?', status: out.status });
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
const isLoopback = (a = '') => a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
const auditScope = (who) => (who?.kind === 'person' ? 'person' : who?.scope || '');

/** "Firefox on macOS", for the list of signed-in browsers. A label, never a check. */
export function browserLabel(ua = '') {
  ua = String(ua);
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return [browser || 'A browser', os && `on ${os}`].filter(Boolean).join(' ');
}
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
  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 4747),
    publicUrl: env.BOARD_URL || '',
    dataDir: env.BOARD_DATA || '',
    db: env.BOARD_DB || '',
    rateLimit: env.BOARD_RATE_LIMIT === undefined ? 600 : Number(env.BOARD_RATE_LIMIT),
    callbackHosts: env.BOARD_CALLBACK_HOSTS,
    // Settings from before sign-in, to say what replaced them.
    legacy: {
      token: !!env.BOARD_TOKEN,
      tokensFile: env.BOARD_TOKENS_FILE || '',
      trustProxy: env.BOARD_TRUST_PROXY !== undefined,
      mcp: env.BOARD_MCP !== undefined,
      origins: env.BOARD_ALLOWED_ORIGINS !== undefined,
      owner: env.BOARD_OWNER || '',
    },
  };
}

/** Why the board shouldn't start with these settings, or ''. */
export function startupProblem(opts) {
  let site;
  try {
    site = boardSite(opts.publicUrl);
  } catch (err) {
    return err.message;
  }
  const legacy = opts.legacy || {};
  if (legacy.token)
    return 'BOARD_TOKEN was the owner key from before sign-in, and owner keys are gone. Unset it, set BOARD_URL to the board\'s address, ' +
      'and run `npm run signin -- <your name>` to sign in (docs/ACCESS.md).';
  if (!site.hosted && !LOOPBACK.has(opts.host))
    return `HOST=${opts.host} would let anyone on the network use this board with no sign-in. ` +
      'To reach it from anywhere else, set BOARD_URL to its address (docs/ACCESS.md).';
  if (!site.hosted && (legacy.tokensFile || legacy.trustProxy))
    return `${legacy.tokensFile ? 'BOARD_TOKENS_FILE' : 'BOARD_TRUST_PROXY'} is for a board others reach. Set BOARD_URL to its address instead; ` +
      'keys in the tokens file are brought over on first start (docs/ACCESS.md).';
  return '';
}

/** Settings that no longer do anything, to mention at startup. */
export function startupNotes(opts) {
  const legacy = opts.legacy || {};
  return [
    legacy.mcp && 'BOARD_MCP is no longer needed: MCP is always at /mcp.',
    legacy.trustProxy && 'BOARD_TRUST_PROXY is no longer needed: a hosted board trusts the one proxy in front of it.',
    legacy.origins && 'BOARD_ALLOWED_ORIGINS is no longer used: the page is allowed at BOARD_URL only.',
    legacy.owner && 'BOARD_OWNER is no longer needed: set your name on the page (You, in the rail).',
  ].filter(Boolean);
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
  const site = boardSite(opts.publicUrl);
  const dataDir = opts.dataDir || join(here, '..', 'data');
  const dbPath = opts.db || join(dataDir, 'board.db');
  const inDocker = process.env.BOARD_CONTAINER === 'docker';
  if (dbPath !== ':memory:') {
    // The folder and any database files must be the board's to write; say so plainly rather than crash in SQLite.
    const notOurs = [];
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
      accessSync(dirname(dbPath), fsConstants.W_OK);
    } catch {
      notOurs.push(dirname(dbPath));
    }
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        accessSync(f, fsConstants.W_OK);
      } catch (err) {
        if (err.code !== 'ENOENT') notOurs.push(f);
      }
    }
    if (notOurs.length) {
      console.error(`The board can't write to ${notOurs.join(', ')}. Its data folder and database must belong to the user the board runs as` +
        (inDocker ? ' (uid 1000 in Docker: run `sudo chown -R 1000:1000 data` next to docker-compose.yml).' : '.'));
      process.exit(1);
    }
  }
  const store = new Store(dbPath, { callbackHosts: callbackHosts(opts.callbackHosts, { host: opts.host, hosted: site.hosted }) });
  if (opts.legacy.owner && !store.setting('owner_name')) store.setSetting('owner_name', opts.legacy.owner);
  // The command line reads this to print sign-in links.
  store.setSetting('public_url', site.origin);
  for (const note of startupNotes(opts)) console.log(note);
  let imported;
  const tokensFile = opts.legacy.tokensFile || join(dataDir, 'tokens.json');
  try {
    imported = importTokensFile(store, tokensFile);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (imported) {
    const n = imported.imported.length;
    console.log(`Brought ${n} agent key${n === 1 ? '' : 's'} over from the tokens file into the database, and renamed the file to ${basename(tokensFile)}.imported.`);
    const left = (list, why) => list.length && console.log(`Not brought over: ${list.join(', ')} (${why}).`);
    left(imported.there, 'a key by that name is already in the database');
    left(imported.unreadable, "the entry isn't a valid key");
    left(imported.roleLimited, 'limited to some roles, which keys no longer are; make a new key with `npm run key -- add`');
    left(imported.owners, 'owner keys are gone: people sign in with `npm run signin -- <your name>`');
  }
  const server = createBoardServer({ store, publicUrl: opts.publicUrl, rateLimit: opts.rateLimit });
  // Close the database on stop, so SQLite folds its WAL back in and the data folder is one clean file.
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      server.close();
      server.closeAllConnections?.();
      try {
        store.close();
      } catch (err) {
        console.error('closing the database failed', err);
      }
      process.exit(0);
    });
  }
  server.listen(opts.port, opts.host, () => {
    console.log(`agent-board on http://${opts.host}:${opts.port}  (db: ${dbPath})`);
    if (site.hosted) {
      console.log(`Hosted at ${site.origin}: people sign in, agents use keys.`);
      if (!store.people().length)
        console.log(`No one can sign in yet. Run \`${inDocker ? 'docker compose exec board ' : ''}npm run signin -- <your name>\` here and open the link it prints.`);
    } else console.log('On this machine only: no sign-in and no keys. Set BOARD_URL to host it.');
    console.log('MCP for agents at /mcp');
    console.log(store.callbackHosts.length ? `Ask callbacks go to: ${store.callbackHosts.join(', ')}` : 'Ask callbacks are off (BOARD_CALLBACK_HOSTS).');
  });
}
