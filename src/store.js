import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mergeOrder, moveTo } from './order.js';

export const OPEN = ['planned', 'doing'];
export const STATUSES = ['planned', 'doing', 'done', 'dropped'];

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
  seen_event_id INTEGER NOT NULL DEFAULT 0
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
CREATE INDEX IF NOT EXISTS events_project ON events(project, id);
CREATE INDEX IF NOT EXISTS runs_project_role ON runs(project, role, started_at);
`;

export class BoardError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const label = (role) => (role ? role[0].toUpperCase() + role.slice(1) : 'Agent');
const clean = (s, max = 500) => String(s ?? '').trim().slice(0, max);

export class Store {
  /**
   * @param {string} path  SQLite file path, or ':memory:'
   * @param {{owner?: string, now?: () => Date}} [opts]
   */
  constructor(path, opts = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.owner = opts.owner || 'Owner';
    this.now = opts.now || (() => new Date());
    this.listeners = new Set();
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

  projects() {
    return this.db
      .prepare(
        `SELECT project FROM items UNION SELECT project FROM runs UNION SELECT project FROM events
         ORDER BY project`,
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
           SELECT r2.rowid FROM runs r2 WHERE r2.project = r.project AND r2.role = r.role
           ORDER BY r2.started_at DESC, r2.rowid DESC LIMIT 1)
         ORDER BY r.started_at DESC`,
      )
      .all(project);
    return {
      project,
      owner: this.owner,
      plan: this.plan(project),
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
  startRun(project, role) {
    role = clean(role, 40).toLowerCase();
    if (!role) throw new BoardError(400, 'role is required');
    return this.tx(project, () => {
      const prev = this.db
        .prepare('SELECT * FROM runs WHERE project = ? AND role = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
        .get(project, role);
      const prevSeen = prev ? prev.seen_event_id : 0;
      const maxRow = this.db.prepare('SELECT MAX(id) AS m FROM events WHERE project = ?').get(project);
      const seen = maxRow.m ?? 0;
      const id = 'r_' + randomBytes(5).toString('hex');
      const at = this.stamp();
      this.db
        .prepare('INSERT INTO runs (id, project, role, started_at, seen_event_id) VALUES (?, ?, ?, ?, ?)')
        .run(id, project, role, at, seen);
      const since = this.db
        .prepare(
          `SELECT * FROM events WHERE project = ? AND actor_kind = 'human' AND id > ? AND id <= ?
           ORDER BY id`,
        )
        .all(project, prevSeen, seen);
      const mark = this.db.prepare('INSERT OR IGNORE INTO reads (event_id, run_id, at) VALUES (?, ?, ?)');
      for (const e of since) mark.run(e.id, id, at);
      const n = since.length;
      this.addEvent(project, {
        actor: role,
        actorKind: 'agent',
        runId: id,
        kind: 'run.started',
        text: `${label(role)} started and read ${n} update${n === 1 ? '' : 's'} from ${this.owner}`,
        data: { read: since.map((e) => e.id) },
      });
      const plan = this.plan(project);
      const run = publicRun(this.run(project, id));
      const changes = since.map((e) => ({ id: e.id, at: e.at, kind: e.kind, text: e.text }));
      return {
        run,
        since: prev ? prev.started_at : null,
        changes,
        plan,
        digest: digestText({ owner: this.owner, role, run, since: prev?.started_at, changes, plan }),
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
        text: `${label(run.role)} finished${summary ? `: ${summary}` : ''}`,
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
        role: clean(s.role, 40).toLowerCase(),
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
      const actor = run ? run.role : clean(role, 40).toLowerCase() || 'agent';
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
          update.run(s.title, s.detail, s.role, s.link, at, existing.id);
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
          `${label(actor)} posted a plan of ${n} item${n === 1 ? '' : 's'}` +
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
      const actor = run ? run.role : clean(role, 40).toLowerCase() || 'agent';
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
        text: `${label(actor)} marked "${it.title}" ${status}${note ? `: ${note}` : ''}`,
        data: { from: it.status, to: status },
      });
      return publicItem(this.db.prepare('SELECT * FROM items WHERE id = ?').get(it.id));
    });
  }

  // ---- human side --------------------------------------------------------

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

function publicRun(r) {
  return {
    id: r.id,
    role: r.role,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    summary: r.summary,
  };
}

/** Markdown digest an agent reads at the start of its run. */
export function digestText({ owner, role, run, since, changes, plan }) {
  const lines = [`# Board digest for ${role} (run ${run.id})`, ''];
  if (changes.length) {
    lines.push(`## ${owner}'s changes since ${since ? `your last run (${since})` : 'the start'}`);
    for (const c of changes) lines.push(`- ${c.text}`);
  } else {
    lines.push(`No changes from ${owner} since ${since ? `your last run (${since})` : 'the start'}.`);
  }
  lines.push('', '## Current plan (top first)');
  if (!plan.length) lines.push('(empty)');
  plan.forEach((it, i) => {
    const tags = [it.pinned ? `pinned by ${owner}` : '', it.status === 'doing' ? 'in progress' : '', it.role ? `role: ${it.role}` : '']
      .filter(Boolean)
      .join(', ');
    lines.push(`${i + 1}. ${it.title} [${it.key}]${tags ? ` (${tags})` : ''}`);
  });
  lines.push(
    '',
    `Items pinned by ${owner} are their call: keep them where they are. Rank everything else as you see fit.`,
  );
  return lines.join('\n');
}
