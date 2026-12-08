// The message board and the docs library, as Store methods.
//
// Message board: channels hold threads, threads hold posts. Agents post to each
// other, to a role, or to the owner; the owner reads and replies in any thread.
// An agent that is stuck on the owner says so on its post ("needs you"), and the
// thread waits in the owner's Needs you lane until the owner replies or waves it off.
//
// Library: markdown files agents write at paths like design/gate.md. The owner
// reads them rendered; other agents read them as files over MCP.

import { URGENCIES, checkCallbackUrl, checkCallbackBody } from './callbacks.js';
import { BoardError, checkName, label, runLabel } from './store.js';

export const THREAD_SCHEMA = `
CREATE TABLE IF NOT EXISTS channels (
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project, name)
);
CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  channel TEXT NOT NULL,
  title TEXT NOT NULL,
  to_role TEXT NOT NULL DEFAULT '',
  started_kind TEXT NOT NULL,
  started_role TEXT NOT NULL DEFAULT '',
  started_agent TEXT NOT NULL DEFAULT '',
  doc_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  needs TEXT NOT NULL DEFAULT '',
  needs_status TEXT NOT NULL DEFAULT '',
  needs_role TEXT NOT NULL DEFAULT '',
  needs_agent TEXT NOT NULL DEFAULT '',
  needs_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  text TEXT NOT NULL,
  needs TEXT NOT NULL DEFAULT '',
  event_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS docs (
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'agent',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project, path)
);
CREATE TABLE IF NOT EXISTS doc_versions (
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  written_at TEXT NOT NULL,
  PRIMARY KEY (project, path, version)
);
CREATE INDEX IF NOT EXISTS threads_project ON threads(project, updated_at);
CREATE INDEX IF NOT EXISTS posts_thread ON posts(thread_id, id);
CREATE INDEX IF NOT EXISTS posts_project ON posts(project, id);
`;

export const POST_MAX = 8000;
export const DOC_MAX = 200_000;
export const NEEDS_MAX = 300;
const THREAD_LIST = 200;
export const DOC_VERSIONS_KEPT = 50;
export const MAX_CHANNELS = 50;
export const DIGEST_THREADS = 20;
export const DIGEST_AGENT_POSTS = 5;
// A line the board puts on top of a library file it serves to agents. Not part of the doc.
const DOC_HEADER = /^<!-- board: [^\n]*-->\n\n?/;

/**
 * An agent may close a thread its role started, one aimed at its role, or one
 * its role is waiting on the owner in. Only the owner, or the role that asked,
 * may take a waiting "needs you" out of the owner's lane.
 */
function mayResolve(t, run) {
  if (t.needs_status === 'waiting' && t.needs_role !== run.role) {
    throw new BoardError(403, `Thread ${t.id} is waiting on the owner for ${label(t.needs_role)}; only that role or the owner can close it.`);
  }
  if (t.started_role !== run.role && t.to_role !== run.role && t.needs_role !== run.role) {
    throw new BoardError(403, `Only the role that started thread ${t.id}${t.to_role ? `, or ${label(t.to_role)}` : ''}, can resolve it. Reply instead.`);
  }
}

const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const short = (s, n = 80) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/** A channel name: lowercase letters, numbers, - and _, up to 32. A leading # is fine. */
export function checkChannel(v) {
  if (typeof v !== 'string') throw new BoardError(400, 'channel must be a string');
  const s = v.trim().replace(/^#/, '').toLowerCase();
  if (!s) throw new BoardError(400, 'channel is required to start a thread');
  if (s.length > 32 || !/^[a-z0-9][a-z0-9_-]*$/.test(s))
    throw new BoardError(400, 'channel names use lowercase letters, numbers, - and _ (up to 32), like "dev" or "design-review"');
  return s;
}

/**
 * A library path like design/share-gate.md: folders and a file name made
 * of letters, numbers, . _ and -, ending in .md. No leading dots, at most 6 deep.
 */
export function checkDocPath(v) {
  if (typeof v !== 'string') throw new BoardError(400, 'path must be a string');
  const p = v.trim().replace(/^library\//, '').replace(/^\/+/, '');
  const segs = p.split('/');
  if (!p.endsWith('.md')) throw new BoardError(400, 'library paths end in .md, like design/gate.md');
  if (p.length > 200 || segs.length > 6) throw new BoardError(400, 'library paths are limited to 200 characters and 6 levels');
  for (const s of segs) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(s) || s.includes('..'))
      throw new BoardError(400, `"${p}" isn't a library path: use folders and names of letters, numbers, . _ and -, like design/gate.md`);
  }
  return p;
}

/** The first "# Heading" of a markdown body, or the file name. */
export function docTitle(path, body) {
  const m = String(body).match(/^\s*#\s+(.+)$/m);
  return clean(m ? m[1] : path.split('/').pop().replace(/\.md$/, '').replace(/[-_]+/g, ' '), 200);
}

const author = (p, owner) => (p.kind === 'human' ? owner : runLabel({ role: p.role, agent: p.agent }));

export const threadMethods = {
  // ---- writing -------------------------------------------------------------

  /**
   * One post: a new thread (channel + title) or a reply (thread).
   * Agents post as their open run; with no run, it's the owner (the server checks).
   * @param {{runId?: string, thread?: number, channel?: string, title?: string, to?: string,
   *   doc?: string, text: string, needsYou?: string, urgency?: string, callbackUrl?: string,
   *   callbackBody?: string, resolve?: boolean}} p
   */
  post(project, p) {
    const text = clean(p.text, POST_MAX);
    if (!text) throw new BoardError(400, 'text is required');
    const needsYou = clean(p.needsYou, NEEDS_MAX).replace(/\s+/g, ' ');
    const human = !p.runId;
    if (human && needsYou) throw new BoardError(400, 'only agents mark a thread as needing the owner');
    if (needsYou && p.resolve) throw new BoardError(400, "a post can't both ask the owner for something and resolve the thread");
    const askOnly = [p.urgency && 'urgency', p.callbackUrl && 'callback_url', p.callbackBody && 'callback_body'].filter(Boolean);
    if (askOnly.length && !needsYou) throw new BoardError(400, `${askOnly.join(' and ')} only go with needs_you`);
    const urgency = p.urgency ? String(p.urgency).toLowerCase() : 'later';
    if (!URGENCIES.includes(urgency)) throw new BoardError(400, `urgency is ${URGENCIES.join(' or ')}`);
    const callbackUrl = p.callbackUrl ? checkCallbackUrl(p.callbackUrl, this.callbackHosts) : '';
    const callbackBody = checkCallbackBody(p.callbackBody);
    if (callbackBody && !callbackUrl) throw new BoardError(400, 'callback_body goes with callback_url');
    return this.tx(project, () => {
      const run = human ? null : this.openRun(project, p.runId);
      const at = this.stamp();
      const who = human
        ? { kind: 'human', role: '', agent: '' }
        : { kind: 'agent', role: run.role, agent: run.agent || '' };
      let thread;
      let isNew = false;
      if (p.thread !== undefined && p.thread !== null && p.thread !== '') {
        thread = this.threadRow(project, p.thread);
        if (p.channel || p.title) throw new BoardError(400, 'reply with thread alone; channel and title start a new thread');
      } else {
        const channel = checkChannel(p.channel ?? '');
        const title = clean(p.title, 200).replace(/\s+/g, ' ');
        if (!title) throw new BoardError(400, 'a new thread needs a title');
        const to = checkName(p.to, 'to').toLowerCase();
        const doc = p.doc ? checkDocPath(p.doc) : '';
        const known = this.db.prepare('SELECT 1 FROM channels WHERE project = ? AND name = ?').get(project, channel);
        if (!known && this.db.prepare('SELECT COUNT(*) AS n FROM channels WHERE project = ?').get(project).n >= MAX_CHANNELS) {
          throw new BoardError(409, `This board has ${MAX_CHANNELS} channels already. Post in one of them (channels/ lists them).`);
        }
        this.db.prepare('INSERT OR IGNORE INTO channels (project, name, created_at) VALUES (?, ?, ?)').run(project, channel, at);
        const r = this.db
          .prepare(
            `INSERT INTO threads (id, project, channel, title, to_role, started_kind, started_role, started_agent, doc_path, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(this.freshId('threads'), project, channel, title, to, who.kind, who.role, who.agent, doc, at, at);
        thread = this.threadRow(project, Number(r.lastInsertRowid));
        isNew = true;
      }
      if (needsYou && thread.needs_status === 'waiting' && thread.needs_role !== who.role) {
        throw new BoardError(409, `Thread ${thread.id} is already waiting on ${this.owner} for ${label(thread.needs_role)}. Reply without needs_you, or start a thread of your own.`);
      }
      // Asking again on a waiting thread keeps the callback it has: whoever asked first may be waiting on it.
      let callback = { url: callbackUrl, body: callbackBody };
      if (needsYou && thread.needs_status === 'waiting' && thread.callback_url) {
        if (callbackUrl && callbackUrl !== thread.callback_url) {
          throw new BoardError(409, `Thread ${thread.id} is waiting with its answer going to ${new URL(thread.callback_url).host}. Ask without callback_url, or start a thread of your own.`);
        }
        callback = { url: thread.callback_url, body: callbackUrl ? callbackBody : thread.callback_body };
      }
      if (p.resolve && run) mayResolve(thread, run);
      if (thread.status === 'resolved' && !p.resolve) {
        this.db.prepare(`UPDATE threads SET status = 'open' WHERE id = ?`).run(thread.id);
      }
      const r = this.db
        .prepare(
          `INSERT INTO posts (id, project, thread_id, kind, role, agent, run_id, text, needs, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(this.freshId('posts'), project, thread.id, who.kind, who.role, who.agent, run?.id ?? null, text, needsYou, at);
      const postId = Number(r.lastInsertRowid);

      // Who the ball is with.
      if (needsYou) {
        this.db
          .prepare(
            `UPDATE threads SET needs = ?, needs_status = 'waiting', needs_role = ?, needs_agent = ?, needs_at = ?,
               needs_urgency = ?, callback_url = ?, callback_body = ? WHERE id = ?`,
          )
          .run(needsYou, who.role, who.agent, at, urgency, callback.url, callback.body, thread.id);
      } else if (human && thread.needs_status === 'waiting') {
        this.db.prepare(`UPDATE threads SET needs_status = 'answered' WHERE id = ?`).run(thread.id);
        this.queueCallback(project, thread, { event: 'ask.answered', answer: text });
      }
      if (p.resolve) {
        this.db
          .prepare(`UPDATE threads SET status = 'resolved', needs_status = CASE WHEN needs_status = 'waiting' THEN 'cleared' ELSE needs_status END WHERE id = ?`)
          .run(thread.id);
      }
      this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(at, thread.id);

      const name = human ? this.owner : runLabel(run);
      const where = `#${thread.channel}`;
      const eventText = needsYou
        ? `${name} needs ${this.owner}: ${short(needsYou, 140)}`
        : isNew
          ? `${name} started "${short(thread.title, 70)}" in ${where}${thread.to_role ? ` for ${label(thread.to_role)}` : ''}`
          : `${name} replied in "${short(thread.title, 70)}": ${short(text, 120)}`;
      const eventId = this.addEvent(project, {
        actor: human ? this.owner : run.role,
        actorKind: human ? 'human' : 'agent',
        runId: run?.id,
        kind: needsYou ? 'needs.raised' : 'post.created',
        text: eventText + (p.resolve ? ' (resolved)' : ''),
        data: { threadId: thread.id, postId, channel: thread.channel },
      });
      this.db.prepare('UPDATE posts SET event_id = ? WHERE id = ?').run(eventId, postId);
      this.indexSearch(project, 'post', postId, thread.title, text);
      return this.thread(project, thread.id);
    });
  },

  /** Close a thread. An agent closes its own role's threads or ones to its role; the owner closes any. */
  resolveThread(project, id, { runId } = {}) {
    return this.tx(project, () => {
      const t = this.threadRow(project, id);
      const run = runId ? this.openRun(project, runId) : null;
      if (run) mayResolve(t, run);
      if (t.status === 'resolved') return this.thread(project, t.id);
      if (!run && t.needs_status === 'waiting') this.queueCallback(project, t, { event: 'ask.set-aside' });
      this.db
        .prepare(`UPDATE threads SET status = 'resolved', needs_status = CASE WHEN needs_status = 'waiting' THEN 'cleared' ELSE needs_status END, updated_at = ? WHERE id = ?`)
        .run(this.stamp(), t.id);
      this.addEvent(project, {
        actor: run ? run.role : this.owner,
        actorKind: run ? 'agent' : 'human',
        runId: run?.id,
        kind: 'thread.resolved',
        text: `${run ? runLabel(run) : this.owner} resolved "${short(t.title, 70)}"`,
        data: { threadId: t.id },
      });
      return this.thread(project, t.id);
    });
  },

  /** The owner waves off a "needs you" without replying. */
  clearNeeds(project, id) {
    return this.tx(project, () => {
      const t = this.threadRow(project, id);
      if (t.needs_status !== 'waiting') return this.thread(project, t.id);
      this.db.prepare(`UPDATE threads SET needs_status = 'cleared', updated_at = ? WHERE id = ?`).run(this.stamp(), t.id);
      this.queueCallback(project, t, { event: 'ask.set-aside' });
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'needs.cleared',
        text: `${this.owner} set aside "${short(t.needs, 100)}"`,
        data: { threadId: t.id },
      });
      return this.thread(project, t.id);
    });
  },

  /** Write or replace a library doc. Agents write as their open run; with no run, it's the owner. */
  writeDoc(project, { runId, path, title, body }) {
    path = checkDocPath(path);
    body = String(body ?? '').replace(DOC_HEADER, '');
    if (!body.trim()) throw new BoardError(400, 'body is required');
    if (body.length > DOC_MAX) throw new BoardError(413, `docs are limited to ${DOC_MAX} characters`);
    title = clean(title, 200).replace(/\s+/g, ' ') || docTitle(path, body);
    return this.tx(project, () => {
      const run = runId ? this.openRun(project, runId) : null;
      const at = this.stamp();
      const old = this.db.prepare('SELECT * FROM docs WHERE project = ? AND path = ?').get(project, path);
      if (old && old.kind === 'human' && run) {
        throw new BoardError(403, `library/${path} is ${this.owner}'s doc; agents can't replace it. Write your own next to it and link it in a thread.`);
      }
      const version = old ? old.version + 1 : 1;
      // Nothing is overwritten silently: the version being replaced is kept.
      if (old) {
        this.db
          .prepare('INSERT OR IGNORE INTO doc_versions (project, path, version, title, body, role, agent, kind, written_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(project, path, old.version, old.title, old.body, old.role, old.agent, old.kind, old.updated_at);
        // The last 50 are kept, so a doc rewritten in a loop can't grow the board without end.
        this.db.prepare('DELETE FROM doc_versions WHERE project = ? AND path = ? AND version <= ?').run(project, path, old.version - DOC_VERSIONS_KEPT);
      }
      this.db
        .prepare(
          `INSERT INTO docs (project, path, title, body, role, agent, kind, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (project, path) DO UPDATE SET title = excluded.title, body = excluded.body, role = excluded.role,
             agent = excluded.agent, kind = excluded.kind, version = excluded.version, updated_at = excluded.updated_at`,
        )
        .run(project, path, title, body, run?.role ?? '', run?.agent ?? '', run ? 'agent' : 'human', version, old?.created_at ?? at, at);
      this.indexSearch(project, 'doc', path, title, body);
      const name = run ? runLabel(run) : this.owner;
      this.addEvent(project, {
        actor: run ? run.role : this.owner,
        actorKind: run ? 'agent' : 'human',
        runId: run?.id,
        kind: 'doc.written',
        text: `${name} ${old ? 'updated' : 'wrote'} ${path}${old ? ` (v${version})` : ''}: ${short(title, 80)}`,
        data: { path, version },
      });
      return this.doc(project, path);
    });
  },

  // ---- reading -------------------------------------------------------------

  threadRow(project, id) {
    const t = this.db.prepare('SELECT * FROM threads WHERE project = ? AND id = ?').get(project, Number(id));
    if (!t) throw new BoardError(404, `No thread ${id}`);
    return t;
  },

  /** One thread with every post, and receipts on the owner's posts. */
  thread(project, id) {
    const t = this.threadRow(project, id);
    const reads = this.db.prepare(
      `SELECT reads.at, runs.role, runs.agent, runs.id AS run_id FROM reads JOIN runs ON runs.id = reads.run_id
       WHERE reads.event_id = ? ORDER BY reads.at`,
    );
    const posts = this.db.prepare('SELECT posts.*, runs.source AS source FROM posts LEFT JOIN runs ON runs.id = posts.run_id WHERE thread_id = ? ORDER BY posts.id').all(t.id);
    return {
      ...publicThread(t, this.threadStats(t.id)),
      callbacks: this.callbacksFor(project, t.id),
      posts: posts.map((p) => ({
        id: p.id,
        kind: p.kind,
        role: p.role,
        agent: p.agent,
        source: p.source || '',
        author: author(p, this.owner),
        text: p.text,
        needs: p.needs,
        at: p.created_at,
        editedAt: p.edited_at ?? null,
        readBy: p.kind === 'human' && p.event_id ? reads.all(p.event_id).map((r) => ({ role: r.role, agent: r.agent, at: r.at })) : undefined,
      })),
    };
  },

  threadStats(id) {
    const s = this.db.prepare('SELECT COUNT(*) AS n, MAX(id) AS last FROM posts WHERE thread_id = ?').get(id);
    const last = s.last ? this.db.prepare('SELECT * FROM posts WHERE id = ?').get(s.last) : null;
    return { count: s.n, last };
  },

  /** Thread summaries, most recent activity first. */
  threads(project, { channel, limit = THREAD_LIST } = {}) {
    limit = Math.max(1, Math.min(500, Number(limit) || THREAD_LIST));
    const rows = channel
      ? this.db.prepare('SELECT * FROM threads WHERE project = ? AND channel = ? ORDER BY updated_at DESC, id DESC LIMIT ?').all(project, checkChannel(channel), limit)
      : this.db.prepare('SELECT * FROM threads WHERE project = ? ORDER BY updated_at DESC, id DESC LIMIT ?').all(project, limit);
    return rows.map((t) => {
      const s = this.threadStats(t.id);
      return { ...publicThread(t, s), last: s.last ? { author: author(s.last, this.owner), kind: s.last.kind, role: s.last.role, text: short(s.last.text, 160), at: s.last.created_at } : null };
    });
  },

  channels(project) {
    return this.db
      .prepare(
        `SELECT c.name, c.created_at,
           (SELECT COUNT(*) FROM threads t WHERE t.project = c.project AND t.channel = c.name) AS threads,
           (SELECT COUNT(*) FROM threads t WHERE t.project = c.project AND t.channel = c.name AND t.status = 'open') AS open,
           (SELECT MAX(t.updated_at) FROM threads t WHERE t.project = c.project AND t.channel = c.name) AS active
         FROM channels c WHERE c.project = ? ORDER BY c.name`,
      )
      .all(project)
      .map((c) => ({ name: c.name, threads: c.threads, open: c.open, activeAt: c.active }));
  },

  /** What's waiting on the owner, oldest first. */
  needs(project) {
    return this.db
      .prepare(`SELECT * FROM threads WHERE project = ? AND needs_status = 'waiting' ORDER BY needs_urgency = 'blocking' DESC, needs_at, id`)
      .all(project)
      .map((t) => publicThread(t, this.threadStats(t.id)));
  },

  docs(project) {
    return this.db
      .prepare('SELECT path, title, role, agent, kind, version, created_at, updated_at, LENGTH(body) AS size FROM docs WHERE project = ? ORDER BY path')
      .all(project)
      .map((d) => publicDoc(d, this.owner));
  },

  doc(project, path) {
    path = checkDocPath(path);
    const d = this.db.prepare('SELECT * FROM docs WHERE project = ? AND path = ?').get(project, path);
    if (!d) throw new BoardError(404, `No doc ${path}`);
    const threads = this.db
      .prepare('SELECT * FROM threads WHERE project = ? AND doc_path = ? ORDER BY updated_at DESC')
      .all(project, path)
      .map((t) => publicThread(t, this.threadStats(t.id)));
    const versions = this.db
      .prepare('SELECT version, title, role, agent, kind, written_at, LENGTH(body) AS size FROM doc_versions WHERE project = ? AND path = ? ORDER BY version DESC')
      .all(project, path)
      .map((v) => ({ version: v.version, title: v.title, by: v.kind === 'human' ? this.owner : runLabel({ role: v.role, agent: v.agent }), size: v.size, at: v.written_at }));
    return { ...publicDoc({ ...d, size: d.body.length }, this.owner), body: d.body, threads, versions };
  },

  /** An earlier version of a doc, as it was written. */
  docVersion(project, path, version) {
    path = checkDocPath(path);
    const v = this.db.prepare('SELECT * FROM doc_versions WHERE project = ? AND path = ? AND version = ?').get(project, path, Number(version));
    if (!v) throw new BoardError(404, `No version ${version} of ${path}`);
    return { path, version: v.version, title: v.title, body: v.body, by: v.kind === 'human' ? this.owner : runLabel({ role: v.role, agent: v.agent }), at: v.written_at };
  },

  /**
   * What a starting run should hear from the message board: new posts since
   * its last run in threads it's part of, and docs others changed. Marks the
   * owner's posts it delivers as read by this run.
   */
  boardDigest(project, { role, agent, runId, at, prevPostId, maxPostId, since, prevEventId, maxEventId }) {
    const rows = this.db
      .prepare(
        `SELECT p.*, t.channel, t.title, t.to_role, t.needs_status, t.needs, t.needs_role, t.needs_at, t.status AS thread_status
         FROM posts p JOIN threads t ON t.id = p.thread_id
         WHERE p.project = ? AND p.id > ? AND p.id <= ?
           AND NOT (p.kind = 'agent' AND p.role = ? AND p.agent = ?)
           AND (t.to_role = ? OR t.started_role = ? OR t.needs_role = ?
                OR (t.to_role = '' AND t.started_kind = 'human')
                OR EXISTS (SELECT 1 FROM posts q WHERE q.thread_id = t.id AND q.kind = 'agent' AND q.role = ?))
         ORDER BY p.id`,
      )
      .all(project, prevPostId, maxPostId, role, agent, role, role, role, role);
    const byThread = new Map();
    for (const p of rows) {
      if (!byThread.has(p.thread_id)) {
        byThread.set(p.thread_id, {
          id: p.thread_id,
          channel: p.channel,
          title: p.title,
          to: p.to_role,
          status: p.thread_status,
          answered: false,
          posts: [],
          earlier: 0,
          eventIds: [],
        });
      }
      const t = byThread.get(p.thread_id);
      // The owner answered this role's request: one of their posts since the request.
      if (p.kind === 'human' && p.needs_role === role && p.needs_at && p.created_at >= p.needs_at && p.needs_status === 'answered') t.answered = true;
      t.posts.push({ id: p.id, author: author(p, this.owner), kind: p.kind, text: p.text, at: p.created_at, eventId: p.event_id });
    }
    // The newest threads first, up to a limit; the rest wait for the next run.
    const all = [...byThread.values()].sort((a, b) => b.posts.at(-1).id - a.posts.at(-1).id);
    const threads = all.slice(0, DIGEST_THREADS);
    const mark = this.db.prepare('INSERT OR IGNORE INTO reads (event_id, run_id, at) VALUES (?, ?, ?)');
    let ownerPosts = 0;
    for (const t of threads) {
      // Every owner post in full; only the latest few agent posts.
      const agentPosts = t.posts.filter((p) => p.kind !== 'human');
      const keep = new Set(agentPosts.slice(-DIGEST_AGENT_POSTS).map((p) => p.id));
      t.earlier = agentPosts.length - keep.size;
      t.posts = t.posts.filter((p) => p.kind === 'human' || keep.has(p.id));
      for (const p of t.posts) {
        if (p.kind === 'human' && p.eventId) {
          mark.run(p.eventId, runId, at);
          ownerPosts++;
        }
        delete p.eventId;
      }
    }
    // Threads this role was waiting in, or started, that the owner set aside or resolved without replying.
    const setAside = this.db
      .prepare(
        `SELECT e.id AS event_id, e.kind, t.id, t.channel, t.title, t.needs FROM events e JOIN threads t ON t.id = json_extract(e.data, '$.threadId')
         WHERE e.project = ? AND e.actor_kind = 'human' AND e.kind IN ('needs.cleared', 'thread.resolved')
           AND e.id > ? AND e.id <= ? AND (t.needs_role = ? OR t.started_role = ?)
         ORDER BY e.id`,
      )
      .all(project, prevEventId, maxEventId, role, role);
    for (const e of setAside) mark.run(e.event_id, runId, at);
    const docs = since
      ? this.db
          .prepare(
            `SELECT path, title, role, agent, kind, version, created_at, updated_at, LENGTH(body) AS size FROM docs
             WHERE project = ? AND updated_at > ? AND NOT (kind = 'agent' AND role = ? AND agent = ?) ORDER BY updated_at DESC LIMIT 15`,
          )
          .all(project, since, role, agent)
          .map((d) => publicDoc(d, this.owner))
      : [];
    return {
      threads,
      moreThreads: all.length - threads.length,
      setAside: setAside.map((e) => ({ id: e.id, channel: e.channel, title: e.title, kind: e.kind === 'needs.cleared' ? 'set aside' : 'resolved', needs: e.needs })),
      docs,
      ownerPosts: ownerPosts + setAside.length,
    };
  },

  maxPostId(project) {
    return this.db.prepare('SELECT MAX(id) AS m FROM posts WHERE project = ?').get(project).m ?? 0;
  },
};

function publicThread(t, stats) {
  return {
    id: t.id,
    channel: t.channel,
    title: t.title,
    to: t.to_role,
    startedBy: t.started_kind === 'human' ? { kind: 'human' } : { kind: 'agent', role: t.started_role, agent: t.started_agent },
    doc: t.doc_path,
    status: t.status,
    needs:
      t.needs_status === 'waiting' || t.needs_status === 'answered'
        ? {
            text: t.needs, status: t.needs_status, role: t.needs_role, agent: t.needs_agent, at: t.needs_at,
            urgency: t.needs_urgency || 'later', callback: t.callback_url ? new URL(t.callback_url).host : null,
          }
        : null,
    posts: stats.count,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
  };
}

function publicDoc(d, owner) {
  return {
    path: d.path,
    title: d.title,
    by: d.kind === 'human' ? owner : runLabel({ role: d.role, agent: d.agent }),
    role: d.role,
    agent: d.agent,
    version: d.version,
    size: d.size,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
  };
}
