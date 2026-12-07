import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mergeOrder, moveTo } from './order.js';
import { digestText } from './digest.js';
import { THREAD_SCHEMA, threadMethods } from './threads.js';
import { MEMORY_SCHEMA, memoryMethods } from './memory.js';
import { DECLARED_SCHEMA, declaredMethods } from './declared.js';
import { CALLBACK_SCHEMA, callbackMethods, LOOPBACK_HOSTS } from './callbacks.js';

export { digestText };

export const OPEN = ['planned', 'doing'];
export const STATUSES = ['planned', 'doing', 'done', 'dropped'];
export const PLAN_SOFT_LIMIT = 15;
export const AUDIT_KEEP = 50_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned',
  position INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  added_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project, key)
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  role TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary TEXT NOT NULL DEFAULT '',
  seen_event_id INTEGER NOT NULL DEFAULT 0,
  agent TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL,
  item_id INTEGER,
  text TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS reads (
  event_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (event_id, run_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  event_id INTEGER,
  created_at TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '',
  answered_by TEXT,
  answered_at TEXT,
  closed_at TEXT
);
CREATE TABLE IF NOT EXISTS acks (
  message_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  PRIMARY KEY (message_id, run_id)
);
CREATE INDEX IF NOT EXISTS events_project ON events(project, id);
CREATE INDEX IF NOT EXISTS messages_project ON messages(project, status);
CREATE INDEX IF NOT EXISTS runs_project_role ON runs(project, role, started_at);
-- Who called the API, append-only: every write, and every refused call.
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  who TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  via TEXT NOT NULL DEFAULT 'http',
  method TEXT NOT NULL,
  project TEXT,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT ''
);
`;

// Owner events that aren't plan changes: each reaches only the runs it's for.
// The owner's work-memory edits aren't plan changes either; notes reach runs through start_work and recall.
const NOT_PLAN_CHANGES = [
  'ask.created', 'tell.created', 'post.created', 'thread.resolved', 'needs.cleared', 'doc.written',
  'note.added', 'note.edited', 'category.added', 'category.decided', 'work.created', 'work.updated',
  'type.declared', 'type.decided', 'link.added', 'link.removed',
]
  .map((k) => `'${k}'`)
  .join(', ');

export class BoardError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// "planning" -> "Planning"; short roles like "qa" -> "QA".
export const label = (role) =>
  !role ? 'Agent' : role.length <= 2 ? role.toUpperCase() : role[0].toUpperCase() + role.slice(1);
/** "Dev work", or "Dev work (tester)" when the agent gave a name. */
export const runLabel = (run) => (run?.agent ? `${label(run.role)} (${run.agent})` : label(run?.role));
const clean = (s, max = 500) => String(s ?? '').trim().slice(0, max);

/**
 * A role or an agent name: what an agent declares about itself. These land in
 * files and digests other agents read, so keep them to one plain line:
 * letters, numbers, spaces, _ . and -, at most 40 characters. Runs of
 * whitespace (newlines included) collapse to one space.
 */
export function checkName(v, what = 'role') {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new BoardError(400, `${what} must be a string`);
  const s = v.replace(/\s+/g, ' ').trim();
  if (s.length > 40) throw new BoardError(400, `${what} is limited to 40 characters`);
  if (!/^[\p{L}\p{N} _.\-]*$/u.test(s)) throw new BoardError(400, `${what} can use letters, numbers, spaces, _ . and - only`);
  return s;
}
const roleOf = (v, what = 'role') => checkName(v, what).toLowerCase();

export class Store {
  /**
   * @param {string} path  SQLite file path, or ':memory:'
   * @param {{owner?: string, now?: () => Date, callbackHosts?: string[]}} [opts]
   */
  constructor(path, opts = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.db.exec(THREAD_SCHEMA);
    this.db.exec(MEMORY_SCHEMA);
    this.db.exec(DECLARED_SCHEMA);
    this.db.exec(CALLBACK_SCHEMA);
    this.addColumn('work_nodes', 'fields', "TEXT NOT NULL DEFAULT '{}'");
    // Columns added after a database may already exist.
    this.addColumn('runs', 'agent', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('runs', 'seen_post_id', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('audit', 'role', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('audit', 'agent', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('threads', 'needs_urgency', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('threads', 'callback_url', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('threads', 'callback_body', "TEXT NOT NULL DEFAULT ''");
    this.owner = opts.owner || 'Owner';
    // Hosts an ask's callback may go to (see callbacks.js). Loopback unless told otherwise.
    this.callbackHosts = opts.callbackHosts ?? [...LOOPBACK_HOSTS];
    this.now = opts.now || (() => new Date());
    this.listeners = new Set();
    this.rebuildSearch();
  }

  addColumn(table, column, def) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    this.db.close();
  }

  // ---- helpers -----------------------------------------------------------

  stamp() {
    return this.now().toISOString();
  }

  tx(project, fn) {
    this.db.exec('BEGIN IMMEDIATE');
    let out;
    try {
      out = fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const l of this.listeners) l(project);
    return out;
  }

  openItems(project) {
    return this.db
      .prepare(
        `SELECT * FROM items WHERE project = ? AND status IN ('planned','doing')
         ORDER BY position, id`,
      )
      .all(project);
  }

  reindex(ids) {
    const stmt = this.db.prepare('UPDATE items SET position = ? WHERE id = ?');
    ids.forEach((id, i) => stmt.run(i, id));
  }

  addEvent(project, e) {
    const r = this.db
      .prepare(
        `INSERT INTO events (project, at, actor, actor_kind, run_id, kind, item_id, text, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project,
        this.stamp(),
        e.actor,
        e.actorKind,
        e.runId ?? null,
        e.kind,
        e.itemId ?? null,
        e.text,
        JSON.stringify(e.data ?? {}),
      );
    return Number(r.lastInsertRowid);
  }

  item(project, id) {
    const it = this.db.prepare('SELECT * FROM items WHERE project = ? AND id = ?').get(project, id);
    if (!it) throw new BoardError(404, `No item ${id}`);
    return it;
  }

  run(project, runId) {
    const r = this.db.prepare('SELECT * FROM runs WHERE project = ? AND id = ?').get(project, runId);
    if (!r) throw new BoardError(404, `No run ${runId}`);
    return r;
  }

  openRun(project, runId) {
    const r = this.run(project, runId);
    if (r.finished_at) throw new BoardError(409, `Run ${runId} already finished`);
    return r;
  }

  // ---- reads -------------------------------------------------------------

  plan(project) {
    return this.openItems(project).map(publicItem);
  }

  /** Append one line to the audit log. Keeps the newest AUDIT_KEEP lines. */
  audit({ who, scope = '', ip = '', via = 'http', method, project = null, path, status, role = '', agent = '' }) {
    const r = this.db
      .prepare('INSERT INTO audit (at, who, scope, ip, via, method, project, path, status, role, agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(this.stamp(), who || '-', scope, ip, via, method, project, String(path).slice(0, 300), status, clean(role, 40), clean(agent, 40));
    if (Number(r.lastInsertRowid) % 1000 === 0) {
      this.db.prepare('DELETE FROM audit WHERE id <= ?').run(Number(r.lastInsertRowid) - AUDIT_KEEP);
    }
  }

  /** Newest first. projects: "*" for all, including refused calls with no project; else a list. */
  auditLog({ projects = '*', limit = 100 } = {}) {
    limit = Math.max(1, Math.min(1000, Number(limit) || 100));
    if (projects === '*') return this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit);
    const marks = projects.map(() => '?').join(', ');
    return this.db.prepare(`SELECT * FROM audit WHERE project IN (${marks}) ORDER BY id DESC LIMIT ?`).all(...projects, limit);
  }

  projects() {
    return this.db
      .prepare(
        `SELECT project FROM items UNION SELECT project FROM runs UNION SELECT project FROM events
         UNION SELECT project FROM threads UNION SELECT project FROM docs
         UNION SELECT project FROM notes UNION SELECT project FROM work_nodes ORDER BY project`,
      )
      .all()
      .map((r) => r.project);
  }

  /** Everything the human page needs in one call. */
  state(project, { limit = 100 } = {}) {
    const events = this.db
      .prepare('SELECT * FROM events WHERE project = ? ORDER BY id DESC LIMIT ?')
      .all(project, limit);
    const reads = this.db.prepare(
      `SELECT reads.at, runs.role, runs.id AS run_id FROM reads JOIN runs ON runs.id = reads.run_id
       WHERE reads.event_id = ? ORDER BY reads.at`,
    );
    const runs = this.db
      .prepare(
        `SELECT r.* FROM runs r
         WHERE r.project = ? AND r.rowid = (
           SELECT r2.rowid FROM runs r2 WHERE r2.project = r.project AND r2.role = r.role AND r2.agent = r.agent
           ORDER BY r2.started_at DESC, r2.rowid DESC LIMIT 1)
         ORDER BY r.started_at DESC`,
      )
      .all(project);
    const roles = this.db
      .prepare(
        `SELECT role FROM runs WHERE project = ? UNION SELECT role FROM items WHERE project = ? AND role != ''
         ORDER BY role`,
      )
      .all(project, project)
      .map((r) => r.role);
    return {
      project,
      owner: this.owner,
      plan: this.plan(project),
      roles,
      messages: this.messages(project),
      channels: this.channels(project),
      threads: this.threads(project, { limit: 100 }),
      needs: this.needs(project),
      docs: this.docs(project),
      memory: this.memory(project),
      runs: runs.map(publicRun),
      events: events.map((e) => ({
        id: e.id,
        at: e.at,
        actor: e.actor,
        actorKind: e.actor_kind,
        runId: e.run_id,
        kind: e.kind,
        itemId: e.item_id,
        text: e.text,
        data: JSON.parse(e.data),
        readBy: e.actor_kind === 'human' ? reads.all(e.id).map((r) => ({ role: r.role, at: r.at, runId: r.run_id })) : [],
      })),
    };
  }

  // ---- agent side --------------------------------------------------------

  /**
   * Start a run for a role. Returns the digest: the current plan plus every
   * change the human made since this role's last run. Those changes are
   * marked as read by this run, which is what the human sees as a receipt.
   */
  /** @param {{agent?: string}} [opts] agent: an optional name, so several agents of one role can tell themselves apart */
  startRun(project, role, { agent = '' } = {}) {
    // A run is a session unless it says otherwise; a role is just a label.
    role = roleOf(role ?? '') || 'session';
    agent = checkName(agent, 'name');
    return this.tx(project, () => {
      // Where this agent's digest picks up: its own last run, so every named
      // agent of a role gets the owner's changes; an unnamed run, or a named
      // agent's first, picks up from the role's last run.
      const last = (sql, ...args) => this.db.prepare(`SELECT * FROM runs WHERE ${sql} ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(...args);
      const prev =
        (agent && last('project = ? AND role = ? AND agent = ?', project, role, agent)) ||
        last('project = ? AND role = ?', project, role);
      const prevSeen = prev ? prev.seen_event_id : 0;
      const prevPostId = prev ? prev.seen_post_id : 0;
      const maxRow = this.db.prepare('SELECT MAX(id) AS m FROM events WHERE project = ?').get(project);
      const seen = maxRow.m ?? 0;
      const maxPostId = this.maxPostId(project);
      const id = 'r_' + randomBytes(5).toString('hex');
      const at = this.stamp();
      this.db
        .prepare('INSERT INTO runs (id, project, role, started_at, seen_event_id, agent, seen_post_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, project, role, at, seen, agent, maxPostId);
      // Plan changes since this role's last run. Asks, tells and the owner's
      // posts are delivered separately, only to the roles they are for.
      const since = this.db
        .prepare(
          `SELECT * FROM events WHERE project = ? AND actor_kind = 'human' AND id > ? AND id <= ?
             AND kind NOT IN (${NOT_PLAN_CHANGES})
           ORDER BY id`,
        )
        .all(project, prevSeen, seen);
      const mark = this.db.prepare('INSERT OR IGNORE INTO reads (event_id, run_id, at) VALUES (?, ?, ?)');
      for (const e of since) mark.run(e.id, id, at);
      // Open asks and tells for this role are in every digest until handled.
      const open = this.openMessagesFor(project, role);
      const seenBefore = this.db.prepare(
        `SELECT 1 FROM reads JOIN runs ON runs.id = reads.run_id WHERE reads.event_id = ? AND runs.role = ? LIMIT 1`,
      );
      let fresh = 0;
      for (const m of open) {
        if (!m.event_id) continue;
        if (!seenBefore.get(m.event_id, role)) fresh++;
        mark.run(m.event_id, id, at);
      }
      const asks = open.filter((m) => m.kind === 'ask').map(publicMessageBrief);
      const tells = open.filter((m) => m.kind === 'tell').map(publicMessageBrief);
      const board = this.boardDigest(project, {
        role, agent, runId: id, at, prevPostId, maxPostId, since: prev?.started_at, prevEventId: prevSeen, maxEventId: seen,
      });
      const n = since.length + fresh + board.ownerPosts;
      this.addEvent(project, {
        actor: role,
        actorKind: 'agent',
        runId: id,
        kind: 'run.started',
        text: `${runLabel({ role, agent })} started and read ${n} update${n === 1 ? '' : 's'} from ${this.owner}`,
        data: { read: since.map((e) => e.id) },
      });
      const plan = this.plan(project);
      const run = publicRun(this.run(project, id));
      const changes = since.map((e) => ({ id: e.id, at: e.at, kind: e.kind, text: e.text }));
      const { threads, docs, setAside, moreThreads } = board;
      return {
        run,
        since: prev ? prev.started_at : null,
        changes,
        asks,
        tells,
        threads,
        setAside,
        docs,
        plan,
        owner: this.owner,
        digest: digestText({ owner: this.owner, role, run, since: prev?.started_at, changes, plan, asks, tells, threads, docs, setAside, moreThreads }),
      };
    });
  }

  finishRun(project, runId, summary) {
    return this.tx(project, () => {
      const run = this.run(project, runId);
      if (run.finished_at) throw new BoardError(409, `Run ${runId} already finished`);
      const at = this.stamp();
      summary = clean(summary, 2000);
      this.db.prepare('UPDATE runs SET finished_at = ?, summary = ? WHERE id = ?').run(at, summary, runId);
      const counts = this.db
        .prepare(`SELECT kind, COUNT(*) AS n FROM events WHERE run_id = ? GROUP BY kind`)
        .all(runId);
      this.addEvent(project, {
        actor: run.role,
        actorKind: 'agent',
        runId,
        kind: 'run.finished',
        text: `${runLabel(run)} finished${summary ? `: ${summary}` : ''}`,
        data: { counts: Object.fromEntries(counts.map((c) => [c.kind, c.n])) },
      });
      return publicRun(this.run(project, runId));
    });
  }

  /**
   * Post the agent's ranked plan. Items are matched by `key`.
   * - Items the human pinned keep their place; the agent's order fills the rest.
   * - Open items missing from the plan are dropped, unless pinned or in progress.
   */
  pushPlan(project, { runId, role, items }) {
    if (!Array.isArray(items)) throw new BoardError(400, 'items must be an array');
    const specs = items.map((s, i) => {
      const key = clean(s?.key, 200);
      const title = clean(s?.title, 300);
      if (!key || !title) throw new BoardError(400, `item ${i + 1} needs a key and a title`);
      return {
        key,
        title,
        detail: clean(s.detail, 4000),
        role: roleOf(s.role, `item ${i + 1}'s role`),
        link: clean(s.link, 500),
      };
    });
    const keys = new Set();
    for (const s of specs) {
      if (keys.has(s.key)) throw new BoardError(400, `duplicate key ${s.key}`);
      keys.add(s.key);
    }
    return this.tx(project, () => {
      const run = runId ? this.openRun(project, runId) : null;
      const actor = run ? run.role : roleOf(role) || 'agent';
      const at = this.stamp();
      const before = this.openItems(project);
      const beforeIndex = new Map(before.map((it, i) => [it.id, i]));
      const byKey = this.db.prepare('SELECT * FROM items WHERE project = ? AND key = ?');
      const insert = this.db.prepare(
        `INSERT INTO items (project, key, title, detail, role, link, status, position, pinned, added_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'planned', 0, 0, ?, ?, ?)`,
      );
      const update = this.db.prepare(
        `UPDATE items SET title = ?, detail = ?, role = ?, link = ?,
           status = CASE WHEN status = 'dropped' THEN 'planned' ELSE status END,
           updated_at = ? WHERE id = ?`,
      );
      const ordered = [];
      const notes = [];
      let added = 0;
      for (const s of specs) {
        const existing = byKey.get(project, s.key);
        if (existing) {
          // The owner's own items keep the owner's words; agents may set role and link.
          const mine = existing.key.startsWith('owner-');
          update.run(mine ? existing.title : s.title, mine ? existing.detail : s.detail, s.role, s.link, at, existing.id);
          if (existing.status === 'done') {
            notes.push(`Left out "${existing.title}": it is already done. Set it to planned if it needs more work.`);
            continue;
          }
          ordered.push(existing.id);
        } else {
          const r = insert.run(project, s.key, s.title, s.detail, s.role, s.link, actor, at, at);
          ordered.push(Number(r.lastInsertRowid));
          added++;
        }
      }
      const inPlan = new Set(ordered);
      const dropped = [];
      const keptDoing = [];
      const keptPinned = [];
      for (const it of before) {
        if (inPlan.has(it.id)) continue;
        if (it.pinned) keptPinned.push(it);
        else if (it.status === 'doing') {
          keptDoing.push(it.id);
          notes.push(`Kept "${it.title}": it is in progress.`);
        } else dropped.push(it);
      }
      const drop = this.db.prepare(`UPDATE items SET status = 'dropped', updated_at = ? WHERE id = ?`);
      for (const it of dropped) drop.run(at, it.id);

      const pinnedRows = this.openItems(project).filter((it) => it.pinned);
      const pinnedIds = new Set(pinnedRows.map((it) => it.id));
      const pinned = pinnedRows.map((it) => ({ id: it.id, index: beforeIndex.get(it.id) ?? 0 }));
      const others = [...ordered.filter((id) => !pinnedIds.has(id)), ...keptDoing];
      const final = mergeOrder(pinned, others);
      this.reindex(final);

      if (final.length > PLAN_SOFT_LIMIT) {
        notes.push(`The board now holds ${final.length} open items. It works best with the next 10-15; leave the rest in your backlog.`);
      }
      // Notes use where pinned items actually ended up.
      for (const it of keptPinned) {
        notes.push(`Kept "${it.title}" at #${final.indexOf(it.id) + 1}: ${this.owner} placed it there.`);
      }
      for (const it of pinnedRows) {
        const agentIndex = ordered.indexOf(it.id);
        const finalIndex = final.indexOf(it.id);
        if (agentIndex !== -1 && agentIndex !== finalIndex) {
          notes.push(`"${it.title}" stays at #${finalIndex + 1} (you ranked it #${agentIndex + 1}): ${this.owner} placed it.`);
        }
      }

      const n = specs.length;
      this.addEvent(project, {
        actor,
        actorKind: 'agent',
        runId: run?.id,
        kind: 'plan.updated',
        text:
          `${run ? runLabel(run) : label(actor)} posted a plan of ${n} item${n === 1 ? '' : 's'}` +
          (added ? `, ${added} new` : '') +
          (dropped.length ? `, dropped ${dropped.length}` : ''),
        data: { added, dropped: dropped.map((d) => d.title), notes },
      });
      return { plan: this.plan(project), notes };
    });
  }

  setStatus(project, key, status, { runId, role, note } = {}) {
    if (!STATUSES.includes(status)) throw new BoardError(400, `status must be one of ${STATUSES.join(', ')}`);
    return this.tx(project, () => {
      const it = this.db.prepare('SELECT * FROM items WHERE project = ? AND key = ?').get(project, key);
      if (!it) throw new BoardError(404, `No item with key ${key}`);
      const run = runId ? this.openRun(project, runId) : null;
      const actor = run ? run.role : roleOf(role) || 'agent';
      // A closed item loses its pin, so reopening it later doesn't jump it to the top.
      this.db
        .prepare('UPDATE items SET status = ?, pinned = CASE WHEN ? THEN pinned ELSE 0 END, updated_at = ? WHERE id = ?')
        .run(status, OPEN.includes(status) ? 1 : 0, this.stamp(), it.id);
      if (OPEN.includes(status) && !OPEN.includes(it.status)) {
        // Reopened: put it at the bottom of the open list.
        const ids = this.openItems(project).map((x) => x.id).filter((id) => id !== it.id);
        this.reindex([...ids, it.id]);
      } else if (OPEN.includes(status)) {
        this.reindex(this.openItems(project).map((x) => x.id));
      }
      note = clean(note, 1000);
      this.addEvent(project, {
        actor,
        actorKind: 'agent',
        runId: run?.id,
        kind: 'item.status',
        itemId: it.id,
        text: `${run ? runLabel(run) : label(actor)} marked "${it.title}" ${status}${note ? `: ${note}` : ''}`,
        data: { from: it.status, to: status },
      });
      return publicItem(this.db.prepare('SELECT * FROM items WHERE id = ?').get(it.id));
    });
  }

  openMessagesFor(project, role) {
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE project = ? AND status = 'open' AND (role = '' OR role = ?)
         ORDER BY id`,
      )
      .all(project, role);
  }

  message(project, id) {
    const m = this.db.prepare('SELECT * FROM messages WHERE project = ? AND id = ?').get(project, Number(id));
    if (!m) throw new BoardError(404, `No ask or tell ${id}`);
    return m;
  }

  /** Recent asks and tells with their receipts, newest first. */
  messages(project, { limit = 50 } = {}) {
    // Open ones always show; closed ones fill up to the limit.
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE project = ? AND (status = 'open' OR id IN (
           SELECT id FROM messages WHERE project = ? ORDER BY id DESC LIMIT ?))
         ORDER BY id DESC`,
      )
      .all(project, project, limit);
    return rows.map((m) => this.publicMessage(m));
  }

  messageById(project, id) {
    return this.publicMessage(this.message(project, id));
  }

  publicMessage(m) {
    const reads = this.db.prepare(
      `SELECT reads.at, runs.role, runs.id AS run_id FROM reads JOIN runs ON runs.id = reads.run_id
       WHERE reads.event_id = ? ORDER BY reads.at`,
    );
    const acks = this.db.prepare(
      `SELECT acks.at, acks.note, runs.role, runs.id AS run_id FROM acks JOIN runs ON runs.id = acks.run_id
       WHERE acks.message_id = ? ORDER BY acks.at`,
    );
    const runRole = this.db.prepare('SELECT role FROM runs WHERE id = ?');
    return {
      ...publicMessageBrief(m),
      status: m.status,
      createdAt: m.created_at,
      answer: m.answer,
      answeredAt: m.answered_at,
      answeredBy: m.answered_by ? runRole.get(m.answered_by)?.role ?? m.answered_by : null,
      readBy: m.event_id ? reads.all(m.event_id).map((r) => ({ role: r.role, at: r.at, runId: r.run_id })) : [],
      acks: acks.all(m.id).map((a) => ({ role: a.role, at: a.at, note: a.note, runId: a.run_id })),
    };
  }

  /** An agent answers an open ask. */
  answer(project, id, { runId, role, text }) {
    text = clean(text, 4000);
    if (!text) throw new BoardError(400, 'answer text is required');
    return this.tx(project, () => {
      const m = this.message(project, id);
      if (m.kind !== 'ask') throw new BoardError(400, `${id} is a tell; use ack`);
      if (m.status !== 'open') throw new BoardError(409, `Ask ${id} is already ${m.status}`);
      const run = runId ? this.openRun(project, runId) : null;
      const actor = run ? run.role : roleOf(role) || 'agent';
      if (m.role && actor !== m.role) throw new BoardError(403, `Ask ${id} is for ${m.role}, not ${actor}`);
      const at = this.stamp();
      this.db
        .prepare(`UPDATE messages SET status = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ?`)
        .run(text, run?.id ?? actor, at, m.id);
      this.addEvent(project, {
        actor,
        actorKind: 'agent',
        runId: run?.id,
        kind: 'ask.answered',
        text: `${run ? runLabel(run) : label(actor)} answered "${short(m.text)}": ${short(text, 160)}`,
        data: { messageId: m.id },
      });
      return this.messageById(project, m.id);
    });
  }

  /** An agent acknowledges a tell; `handled` takes it out of future digests. */
  ack(project, id, { runId, role, note, handled = false }) {
    return this.tx(project, () => {
      const m = this.message(project, id);
      if (m.kind !== 'tell') throw new BoardError(400, `${id} is an ask; use answer`);
      if (m.status !== 'open') throw new BoardError(409, `Tell ${id} is already ${m.status}`);
      if (!runId) throw new BoardError(400, 'ack needs a run');
      const run = this.openRun(project, runId);
      if (m.role && run.role !== m.role) throw new BoardError(403, `Tell ${id} is for ${m.role}, not ${run.role}`);
      const at = this.stamp();
      note = clean(note, 1000);
      this.db
        .prepare('INSERT OR REPLACE INTO acks (message_id, run_id, note, at) VALUES (?, ?, ?, ?)')
        .run(m.id, run.id, note, at);
      if (handled) this.db.prepare(`UPDATE messages SET status = 'handled', closed_at = ? WHERE id = ?`).run(at, m.id);
      this.addEvent(project, {
        actor: run.role,
        actorKind: 'agent',
        runId: run.id,
        kind: handled ? 'tell.handled' : 'tell.acked',
        text:
          `${runLabel(run)} ${handled ? 'handled' : 'acknowledged'} "${short(m.text)}"` + (note ? `: ${short(note, 160)}` : ''),
        data: { messageId: m.id },
      });
      return this.messageById(project, m.id);
    });
  }

  // ---- human side --------------------------------------------------------

  /** The owner asks a role a question, or tells runs a fact. role '' = every role. */
  humanMessage(project, kind, { text, role = '' }) {
    if (kind !== 'ask' && kind !== 'tell') throw new BoardError(400, 'kind must be ask or tell');
    text = clean(text, 2000);
    role = roleOf(role);
    if (!text) throw new BoardError(400, 'text is required');
    return this.tx(project, () => {
      const at = this.stamp();
      const r = this.db
        .prepare('INSERT INTO messages (project, kind, text, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(project, kind, text, role, at);
      const id = Number(r.lastInsertRowid);
      const who = role ? label(role) : 'every role';
      const eventId = this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: `${kind}.created`,
        text: kind === 'ask' ? `${this.owner} asked ${who}: "${short(text)}"` : `${this.owner} told ${who}: "${short(text)}"`,
        data: { messageId: id },
      });
      this.db.prepare('UPDATE messages SET event_id = ? WHERE id = ?').run(eventId, id);
      return this.messageById(project, id);
    });
  }

  humanCloseMessage(project, id) {
    return this.tx(project, () => {
      const m = this.message(project, id);
      if (m.status === 'closed') return this.messageById(project, m.id);
      this.db.prepare(`UPDATE messages SET status = 'closed', closed_at = ? WHERE id = ?`).run(this.stamp(), m.id);
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: `${m.kind}.closed`,
        text: `${this.owner} closed "${short(m.text)}"`,
        data: { messageId: m.id },
      });
      return this.messageById(project, m.id);
    });
  }

  humanMove(project, itemId, to) {
    to = Number(to);
    if (!Number.isInteger(to) || to < 0) throw new BoardError(400, 'to must be a position from 0');
    return this.tx(project, () => {
      const it = this.item(project, itemId);
      if (!OPEN.includes(it.status)) throw new BoardError(409, 'Only open items can be moved');
      const ids = this.openItems(project).map((x) => x.id);
      const from = ids.indexOf(it.id);
      const next = moveTo(ids, it.id, to);
      this.reindex(next);
      this.db.prepare('UPDATE items SET pinned = 1, updated_at = ? WHERE id = ?').run(this.stamp(), it.id);
      const at = next.indexOf(it.id);
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'item.moved',
        itemId: it.id,
        text: `${this.owner} moved "${it.title}" from #${from + 1} to #${at + 1}`,
        data: { from, to: at, key: it.key },
      });
      return this.plan(project);
    });
  }

  humanUnpin(project, itemId) {
    return this.tx(project, () => {
      const it = this.item(project, itemId);
      this.db.prepare('UPDATE items SET pinned = 0, updated_at = ? WHERE id = ?').run(this.stamp(), it.id);
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'item.unpinned',
        itemId: it.id,
        text: `${this.owner} let the agents rank "${it.title}" again`,
        data: { key: it.key },
      });
      return this.plan(project);
    });
  }

  humanAdd(project, { title, detail, to = 0 }) {
    title = clean(title, 300);
    if (!title) throw new BoardError(400, 'title is required');
    return this.tx(project, () => {
      const at = this.stamp();
      const key = 'owner-' + randomBytes(4).toString('hex');
      const r = this.db
        .prepare(
          `INSERT INTO items (project, key, title, detail, role, link, status, position, pinned, added_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', '', 'planned', 0, 1, ?, ?, ?)`,
        )
        .run(project, key, title, clean(detail, 4000), this.owner, at, at);
      const id = Number(r.lastInsertRowid);
      const ids = this.openItems(project).map((x) => x.id);
      const next = moveTo(ids, id, Number(to) || 0);
      this.reindex(next);
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'item.added',
        itemId: id,
        text: `${this.owner} added "${title}" at #${next.indexOf(id) + 1}`,
        data: { key },
      });
      return this.plan(project);
    });
  }
}

function publicItem(it) {
  return {
    id: it.id,
    key: it.key,
    title: it.title,
    detail: it.detail,
    role: it.role,
    link: it.link,
    status: it.status,
    position: it.position,
    pinned: !!it.pinned,
    addedBy: it.added_by,
    updatedAt: it.updated_at,
  };
}

function short(s, n = 80) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function publicMessageBrief(m) {
  return { id: m.id, kind: m.kind, text: m.text, role: m.role };
}

function publicRun(r) {
  return {
    id: r.id,
    role: r.role,
    agent: r.agent || '',
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    summary: r.summary,
  };
}

Object.assign(Store.prototype, threadMethods, memoryMethods, declaredMethods, callbackMethods);
