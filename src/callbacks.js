// Callbacks: when an agent asks the owner something, it can leave a URL for
// the answer. When the owner answers (or sets the question aside), the board
// POSTs to that URL, so an agent session that's waiting can carry on without
// polling. The board only ever calls the URL the agent gave, only on the
// owner's action, and only on hosts it allows: loopback by default.
import { BoardError } from './errors.js';

export const CALLBACK_SCHEMA = `
CREATE TABLE IF NOT EXISTS callbacks (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  body TEXT NOT NULL,
  event TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  next_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX IF NOT EXISTS callbacks_pending ON callbacks (status, next_at);
CREATE INDEX IF NOT EXISTS callbacks_thread ON callbacks (project, thread_id);
`;

export const URGENCIES = ['blocking', 'later'];
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];
const URL_MAX = 2000;
const BODY_MAX = 4000;
/** Seconds to wait before each retry. Four tries in all. */
export const RETRY_AFTER = [5, 30, 120];
const TIMEOUT_MS = 5000;

/** The placeholders a body template can use. Each is filled in as JSON string content. */
export const PLACEHOLDERS = ['message', 'answer', 'ask', 'event', 'thread', 'channel', 'title', 'project'];

/**
 * Which hosts callbacks may go to. `env` is BOARD_CALLBACK_HOSTS. Unset means
 * loopback for a board on your own machine (listening on loopback, no keys,
 * no proxy), and none for anything set up to be reached from elsewhere: there
 * "localhost" is the server, not the agent's machine. "none" turns callbacks
 * off. A list replaces the default: exact host names, or "*.example.com" for
 * any subdomain.
 * @param {string|undefined} env
 * @param {{host?: string, token?: string, tokensFile?: string, trustProxy?: boolean, origins?: string[], allowOpen?: boolean}} [board]
 */
export function callbackHosts(env, board = {}) {
  if (env === undefined || env === '') {
    const local = LOOPBACK_HOSTS.includes(board.host ?? '127.0.0.1') && !board.token && !board.tokensFile && !board.trustProxy && !board.origins?.length && !board.allowOpen;
    return local ? [...LOOPBACK_HOSTS] : [];
  }
  if (env.trim().toLowerCase() === 'none') return [];
  return env.split(',').map((h) => h.trim().toLowerCase().replace(/^\[|\]$/g, '')).filter(Boolean);
}

function hostAllowed(host, allowed) {
  host = host.toLowerCase().replace(/^\[|\]$/g, '');
  const loop = allowed.includes('127.0.0.1') && /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  return loop || allowed.some((a) => (a.startsWith('*.') ? host.endsWith(a.slice(1)) && host.length > a.length - 1 : host === a));
}

/** Check a callback URL against the allowed hosts. Returns the URL as text. */
export function checkCallbackUrl(v, allowed) {
  if (typeof v !== 'string' || !v.trim()) throw new BoardError(400, 'callback_url must be a URL');
  const s = v.trim();
  if (s.length > URL_MAX) throw new BoardError(400, `callback_url is limited to ${URL_MAX} characters`);
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new BoardError(400, `callback_url isn't a URL: ${s.slice(0, 80)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BoardError(400, 'callback_url must be http or https');
  if (u.username || u.password) throw new BoardError(400, "callback_url can't carry a user name or password");
  if (!allowed.length) throw new BoardError(400, "This board doesn't send callbacks (BOARD_CALLBACK_HOSTS). Leave callback_url out; the answer comes in your next digest.");
  if (!hostAllowed(u.hostname, allowed)) {
    throw new BoardError(400, `This board only sends callbacks to ${allowed.join(', ')}. The owner can allow more hosts with BOARD_CALLBACK_HOSTS.`);
  }
  return u.href;
}

const jsonText = (v) => JSON.stringify(String(v ?? '')).slice(1, -1);

/** Fill a body template. Values go in as JSON string content, so put placeholders inside quotes. */
export function fillBody(template, vars) {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k) => (PLACEHOLDERS.includes(k) ? jsonText(vars[k]) : m));
}

/** Check a body template: known placeholders only, and valid JSON once filled. */
export function checkCallbackBody(v) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string') throw new BoardError(400, 'callback_body is a JSON template, as a string');
  if (v.length > BODY_MAX) throw new BoardError(400, `callback_body is limited to ${BODY_MAX} characters`);
  for (const [, k] of v.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
    if (!PLACEHOLDERS.includes(k)) throw new BoardError(400, `callback_body has an unknown placeholder {{${k}}}. It can use: ${PLACEHOLDERS.map((p) => `{{${p}}}`).join(', ')}`);
  }
  const sample = Object.fromEntries(PLACEHOLDERS.map((k) => [k, 'a "quoted"\nline']));
  try {
    JSON.parse(fillBody(v, sample));
  } catch {
    throw new BoardError(400, 'callback_body must be JSON once filled in. Put placeholders inside quotes: {"text": "{{message}}"}');
  }
  return v;
}

/** What goes to the callback: the template filled in, or the board's own payload. */
export function callbackPayload({ template, event, project, thread, ask, answer, owner, at }) {
  const message =
    event === 'ask.answered'
      ? `Your question on the board ("${ask}") was answered by ${owner}: ${answer}`
      : `Your question on the board ("${ask}") was set aside by ${owner} without an answer.`;
  const vars = { message, answer: answer ?? '', ask, event, thread: thread.id, channel: thread.channel, title: thread.title, project };
  if (template) return fillBody(template, vars);
  return JSON.stringify({
    event,
    project,
    thread: { id: thread.id, channel: thread.channel, title: thread.title },
    ask,
    answer: answer ?? null,
    by: owner,
    at,
    message: `${message} (thread ${thread.id} in #${thread.channel})`,
  });
}

/** Store methods for callbacks. Mixed into Store. */
export const callbackMethods = {
  /** Queue the callback for a thread's ask, if it has one. Called inside the owner's transaction. */
  queueCallback(project, t, { event, answer }) {
    if (!t.callback_url) return;
    const at = this.stamp();
    const body = callbackPayload({ template: t.callback_body, event, project, thread: t, ask: t.needs, answer, owner: this.owner, at });
    this.db
      .prepare('INSERT INTO callbacks (project, thread_id, url, body, event, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(project, t.id, t.callback_url, body, event, at, at);
    this.callbacksQueued = true;
  },

  /** The deliveries for one thread, newest first. */
  callbacksFor(project, threadId) {
    return this.db
      .prepare('SELECT id, url, event, status, attempts, last_error, created_at, done_at FROM callbacks WHERE project = ? AND thread_id = ? ORDER BY id DESC LIMIT 10')
      .all(project, threadId)
      .map((c) => ({ id: c.id, host: new URL(c.url).host, event: c.event, status: c.status, attempts: c.attempts, error: c.last_error, at: c.created_at, doneAt: c.done_at }));
  },

  dueCallbacks(limit = 10) {
    return this.db.prepare(`SELECT * FROM callbacks WHERE status = 'pending' AND next_at <= ? ORDER BY next_at, id LIMIT ?`).all(this.stamp(), limit);
  },

  nextCallbackAt() {
    return this.db.prepare(`SELECT MIN(next_at) AS t FROM callbacks WHERE status = 'pending'`).get().t;
  },

  /** Record one delivery attempt. */
  callbackTried(c, error) {
    const attempts = c.attempts + 1;
    const at = this.stamp();
    let status = 'pending';
    let next = at;
    if (!error) status = 'sent';
    else if (attempts > RETRY_AFTER.length) status = 'failed';
    else next = new Date(this.now().getTime() + RETRY_AFTER[attempts - 1] * 1000).toISOString();
    this.tx(c.project, () => {
      this.db
        .prepare('UPDATE callbacks SET status = ?, attempts = ?, last_error = ?, next_at = ?, done_at = ? WHERE id = ?')
        .run(status, attempts, error || '', next, status === 'pending' ? null : at, c.id);
      if (status === 'pending') return;
      const host = new URL(c.url).host;
      this.addEvent(c.project, {
          actor: 'Board',
          actorKind: 'system',
          kind: status === 'sent' ? 'callback.sent' : 'callback.failed',
          text: status === 'sent' ? `The answer was sent to ${host}` : `Sending the answer to ${host} failed after ${attempts} tries: ${error}`,
          data: { threadId: c.thread_id, callback: c.id },
      });
    });
    return status;
  },
};

/**
 * Sends queued callbacks. One at a time, with a timeout, never following a
 * redirect, and checking the host again at send time.
 */
export class CallbackSender {
  constructor(store, { fetchImpl = fetch, hosts = store.callbackHosts } = {}) {
    this.store = store;
    this.fetch = fetchImpl;
    this.hosts = hosts;
    this.running = null;
    this.timer = null;
    this.stopped = false;
  }

  /** Send whatever is due now, and set a timer for the next retry. Never throws. */
  kick() {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          // A batch goes out together, so one host that never answers holds up the others by one timeout at most.
          await Promise.all(this.store.dueCallbacks().map((c) => this.send(c)));
        } while (!this.stopped && (this.again || this.store.dueCallbacks(1).length));
      } catch (err) {
        if (!this.stopped) console.error('Sending callbacks failed:', err?.message || err);
      } finally {
        this.running = null;
        this.schedule();
      }
    })();
    return this.running;
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    let next;
    try {
      next = this.store.nextCallbackAt();
    } catch {
      return;
    }
    if (!next) return;
    const wait = Math.max(0, new Date(next).getTime() - this.store.now().getTime());
    this.timer = setTimeout(() => this.kick(), wait);
    this.timer.unref?.();
  }

  async send(c) {
    let error = '';
    try {
      checkCallbackUrl(c.url, this.hosts);
      const res = await this.fetch(c.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'agent-board', 'x-board-event': c.event },
        body: c.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel?.().catch(() => {});
      if (res.status < 200 || res.status >= 300) error = res.status >= 300 && res.status < 400 ? `redirected (${res.status}); callbacks don't follow redirects` : `HTTP ${res.status}`;
    } catch (err) {
      error = err?.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000}s` : String(err?.cause?.code || err?.message || err).slice(0, 200);
    }
    this.store.callbackTried(c, error);
  }

  /** Stop sending. Resolves once a send under way has finished. */
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    return this.running || Promise.resolve();
  }
}
