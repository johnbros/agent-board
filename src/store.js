import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { digestText } from './digest.js';
import { THREAD_SCHEMA, threadMethods } from './threads.js';
import { MEMORY_SCHEMA, memoryMethods } from './memory.js';
import { DECLARED_SCHEMA, declaredMethods } from './declared.js';
import { CALLBACK_SCHEMA, callbackMethods } from './callbacks.js';
import { KANBAN_SCHEMA, kanbanMethods } from './kanban.js';
import { ACCESS_SCHEMA, accessMethods } from './access.js';
import { EDITS_SCHEMA, editMethods } from './edits.js';

export { digestText };

export const AUDIT_KEEP = 50_000;

const SCHEMA = `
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

// Owner events that aren't board changes: each reaches only the runs it's for.
// The owner's work-memory edits aren't either; notes reach runs through start_work and recall.
// What's left (card moves, the board's columns) is in every run's digest, with a receipt.
const NOT_PLAN_CHANGES = [
  'ask.created', 'tell.created', 'post.created', 'thread.resolved', 'needs.cleared', 'doc.written',
  'note.added', 'note.edited', 'category.added', 'category.decided', 'work.created', 'work.updated',
  'type.declared', 'type.decided', 'link.added', 'link.removed',
  'post.edited', 'thread.edited', 'message.edited', 'category.edited', 'link.edited', 'item.purged',
]
  .map((k) => `'${k}'`)
  .join(', ');

import { BoardError } from './errors.js';
export { BoardError };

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
    // busy_timeout: `npm run signin` and `npm run key` write to the same file while the board runs.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.db.exec(THREAD_SCHEMA);
    this.db.exec(MEMORY_SCHEMA);
    this.db.exec(DECLARED_SCHEMA);
    this.db.exec(CALLBACK_SCHEMA);
    this.db.exec(KANBAN_SCHEMA);
    this.db.exec(ACCESS_SCHEMA);
    this.db.exec(EDITS_SCHEMA);
    this.addColumn('work_nodes', 'fields', "TEXT NOT NULL DEFAULT '{}'");
    // Where a spot sits on the board: a column, "backlog", or NULL for off the board.
    this.addColumn('work_nodes', 'col', 'TEXT');
    this.addColumn('work_nodes', 'rank', 'REAL NOT NULL DEFAULT 0');
    this.addColumn('work_nodes', 'col_at', 'TEXT');
    this.db.exec(`CREATE INDEX IF NOT EXISTS nodes_board ON work_nodes(project, col, rank);
      CREATE INDEX IF NOT EXISTS events_card ON events(project, json_extract(data, '$.node'));`);
    // Columns added after a database may already exist.
    this.addColumn('runs', 'agent', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('runs', 'seen_post_id', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('audit', 'role', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('audit', 'agent', "TEXT NOT NULL DEFAULT ''");
    // Where a run or a call came from, as its connection says (X-Board-Source): a label, not a check.
    this.addColumn('runs', 'source', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('audit', 'source', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('threads', 'needs_urgency', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('threads', 'callback_url', "TEXT NOT NULL DEFAULT ''");
    this.addColumn('threads', 'callback_body', "TEXT NOT NULL DEFAULT ''");
    // When a post or an ask was last edited (what it said before is in revisions).
    this.addColumn('posts', 'edited_at', 'TEXT');
    this.addColumn('messages', 'edited_at', 'TEXT');
    // When a run last did anything: its start, a write, a tool call. Runs from
    // before this column take their last event, or when they finished.
    if (this.addColumn('runs', 'last_at', 'TEXT'))
      this.db.exec(`UPDATE runs SET last_at = e.m FROM (SELECT run_id, MAX(at) AS m FROM events WHERE run_id IS NOT NULL GROUP BY run_id) AS e
          WHERE e.run_id = runs.id;
        UPDATE runs SET last_at = COALESCE(finished_at, started_at) WHERE last_at IS NULL;`);
    // The name the board calls you: set on the page, or the first person to sign in.
    this.ownerDefault = opts.owner || 'Owner';
    // Hosts an ask's callback may go to (see callbacks.js). None unless told.
    this.callbackHosts = opts.callbackHosts ?? [];
    this.now = opts.now || (() => new Date());
    this.listeners = new Set();
    this.rebuildSearch();
  }

  /** The name the board and its agents call you. */
  get owner() {
    return this.setting('owner_name') || this.ownerDefault;
  }

  addColumn(table, column, def) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (cols.includes(column)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    return true;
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
    // One write can be made of others (a thread retitled and moved at once): they share it.
    if (this.inTx) return fn();
    this.inTx = true;
    try {
      return this.txOnce(project, fn);
    } finally {
      this.inTx = false;
    }
  }

  txOnce(project, fn) {
    this.db.exec('BEGIN IMMEDIATE');
    let out;
    try {
      this.ensureBoard(project);
      out = fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const l of this.listeners) l(project);
    return out;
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

  run(project, runId) {
    const r = this.db.prepare('SELECT * FROM runs WHERE project = ? AND id = ?').get(project, runId);
    if (!r) throw new BoardError(404, `No run ${runId}`);
    return r;
  }

  openRun(project, runId) {
    const r = this.run(project, runId);
    if (r.finished_at) throw new BoardError(409, `Run ${runId} already finished`);
    this.touchRun(runId);
    return r;
  }

  /** Mark a run as active now. Every write it makes does this; so does any tool call (see seenRun). */
  touchRun(runId, at = this.stamp()) {
    this.db.prepare('UPDATE runs SET last_at = ? WHERE id = ?').run(at, runId);
  }

  /** An agent's tool call that wrote nothing still shows it's active. */
  seenRun(project, runId) {
    return this.tx(project, () => {
      // A finished run stays as it was left.
      if (!this.run(project, runId).finished_at) this.touchRun(runId);
      return publicRun(this.run(project, runId));
    });
  }

  // ---- reads -------------------------------------------------------------

  /** Append one line to the audit log. Keeps the newest AUDIT_KEEP lines. */
  audit({ who, scope = '', ip = '', via = 'http', method, project = null, path, status, role = '', agent = '', source = '' }) {
    const r = this.db
      .prepare('INSERT INTO audit (at, who, scope, ip, via, method, project, path, status, role, agent, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(this.stamp(), who || '-', scope, ip, via, method, project, String(path).slice(0, 300), status, clean(role, 40), clean(agent, 40), clean(source, 40));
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
        `SELECT project FROM boards UNION SELECT project FROM runs UNION SELECT project FROM events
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
        `SELECT DISTINCT role FROM runs WHERE project = ? ORDER BY role`,
      )
      .all(project)
      .map((r) => r.role);
    return {
      project,
      owner: this.owner,
      kanban: this.kanban(project),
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
   * Start a run for a role. Returns the digest: the board as it stands plus
   * every change the human made since this role's last run. Those changes are
   * marked as read by this run, which is what the human sees as a receipt.
   */
  /** @param {{agent?: string}} [opts] agent: an optional name, so several agents of one role can tell themselves apart */
  startRun(project, role, { agent = '', source = '' } = {}) {
    // A run is a session unless it says otherwise; a role is just a label.
    role = roleOf(role ?? '') || 'session';
    agent = checkName(agent, 'name');
    source = checkName(source, 'source');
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
        .prepare('INSERT INTO runs (id, project, role, started_at, seen_event_id, agent, seen_post_id, source, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, project, role, at, seen, agent, maxPostId, source, at);
      // Board changes since this role's last run. Asks, tells and the owner's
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
        text: `${runLabel({ role, agent })} started${source ? ` (via ${source})` : ''} and read ${n} update${n === 1 ? '' : 's'} from ${this.owner}`,
        data: { read: since.map((e) => e.id) },
      });
      const kanban = this.kanban(project);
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
        kanban,
        owner: this.owner,
        digest: digestText({ owner: this.owner, role, run, since: prev?.started_at, changes, kanban, asks, tells, threads, docs, setAside, moreThreads }),
      };
    });
  }

  finishRun(project, runId, summary) {
    return this.tx(project, () => {
      const run = this.run(project, runId);
      if (run.finished_at) throw new BoardError(409, `Run ${runId} already finished`);
      const at = this.stamp();
      summary = clean(summary, 2000);
      this.db.prepare('UPDATE runs SET finished_at = ?, summary = ?, last_at = ? WHERE id = ?').run(at, summary, at, runId);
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
      editedAt: m.edited_at ?? null,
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
        .prepare('INSERT INTO messages (id, project, kind, text, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.freshId('messages'), project, kind, text, role, at);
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
    source: r.source || '',
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    summary: r.summary,
    lastAt: r.last_at || r.finished_at || r.started_at,
  };
}

Object.assign(Store.prototype, threadMethods, memoryMethods, declaredMethods, callbackMethods, kanbanMethods, accessMethods, editMethods);
