// The board's Kanban view, as Store methods.
//
// Each board declares one workflow: the columns its work moves through, like
// "todo, doing, review, done", and which of them count as done. A backlog
// always sits in front of them. Cards are spots in the work tree: anything in
// the tree can be put on the board, moved across it, and taken off again. The
// owner and agents both move cards, and every move is kept, so a card shows
// where it has been, who moved it and when.
//
// A card's column and its status stay in step:
//   - moving a card into a done column closes it; moving it out reopens it
//   - moving it into a column that shares a name with one of its statuses
//     sets that status
//   - setting a card's status to one a column is named after moves it there;
//     closing it moves it to the first done column; reopening a card that sits
//     in a done column moves it to the first open column; archiving takes it
//     off the board.
//
// A board with no workflow of its own uses the starter: todo, doing, done.

import { BoardError, runLabel } from './store.js';
import { checkSlug } from './declared.js';

export const KANBAN_SCHEMA = `
CREATE TABLE IF NOT EXISTS boards (
  project TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  columns TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const BACKLOG = 'backlog';
export const MAX_COLUMNS = 12;
export const STARTER_COLUMNS = Object.freeze([
  { name: 'todo', title: 'To do', done: false, wip: 0 },
  { name: 'doing', title: 'Doing', done: false, wip: 0 },
  { name: 'done', title: 'Done', done: true, wip: 0 },
]);

const clean = (s, max) => String(s ?? '').trim().slice(0, max).replace(/\s+/g, ' ');
const titleOf = (name) => name.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * Check and tidy a workflow: 1 to 12 columns, each {name, title?, done?, wip?},
 * or just a name. "todo, doing, done" works too; with no column marked done,
 * the last one is.
 */
export function checkColumns(v) {
  if (typeof v === 'string') v = v.split(',');
  if (!Array.isArray(v) || !v.length) throw new BoardError(400, 'columns is a list like ["todo", "doing", {"name": "done", "done": true}]');
  if (v.length > MAX_COLUMNS) throw new BoardError(400, `at most ${MAX_COLUMNS} columns`);
  const cols = v.map((c) => {
    if (typeof c === 'string') c = { name: c };
    if (!c || typeof c !== 'object') throw new BoardError(400, 'each column is a name or {name, title?, done?, wip?}');
    const name = checkSlug(c.name ?? '', 'column');
    if (name === BACKLOG) throw new BoardError(400, 'every board has a backlog already; leave "backlog" out of the columns');
    if (name === 'off') throw new BoardError(400, '"off" means off the board; name the column something else');
    const wip = c.wip === undefined || c.wip === null || c.wip === '' ? 0 : Number(c.wip);
    if (!Number.isInteger(wip) || wip < 0 || wip > 99) throw new BoardError(400, `column "${name}": wip is a whole number from 0 (no limit) to 99`);
    return { name, title: clean(c.title, 40) || titleOf(name), done: c.done === true, wip };
  });
  if (new Set(cols.map((c) => c.name)).size !== cols.length) throw new BoardError(400, 'column names must differ');
  if (!cols.some((c) => c.done)) cols[cols.length - 1].done = true;
  if (cols.every((c) => c.done)) throw new BoardError(400, 'at least one column has to be open');
  return cols;
}

export const kanbanMethods = {
  /** The board's row, made on first write. Call inside a transaction. */
  ensureBoard(project) {
    const at = this.stamp();
    this.db.prepare('INSERT OR IGNORE INTO boards (project, created_at, updated_at) VALUES (?, ?, ?)').run(project, at, at);
  },

  boardRow(project) {
    return this.db.prepare('SELECT * FROM boards WHERE project = ?').get(project) || null;
  },

  /** The workflow's columns, and whether they're the starter set. */
  columns(project) {
    const row = this.boardRow(project);
    if (!row || !row.columns) return { columns: STARTER_COLUMNS.map((c) => ({ ...c })), starter: true };
    return { columns: JSON.parse(row.columns), starter: false };
  },

  column(project, name) {
    return this.columns(project).columns.find((c) => c.name === name) || null;
  },

  /** A column, or the backlog, by the name someone typed. Throws with the choices. */
  placeOf(project, to) {
    const name = String(to ?? '').trim().toLowerCase().replace(/\s+/g, '-');
    if (name === BACKLOG) return { name: BACKLOG, title: 'Backlog', done: false, wip: 0 };
    const { columns } = this.columns(project);
    const c = columns.find((x) => x.name === name || x.title.toLowerCase() === String(to ?? '').trim().toLowerCase());
    if (!c) throw new BoardError(400, `No column "${to}" on this board. Columns: backlog, ${columns.map((x) => x.name).join(', ')}.`);
    return c;
  },

  /**
   * Declare the workflow. Owner only. A column that goes away must be empty,
   * or named in moves: {"review": "doing"} moves its cards first.
   */
  declareColumns(project, { columns, moves = {} }) {
    const cols = checkColumns(columns);
    return this.tx(project, () => {
      this.ensureBoard(project);
      const before = this.columns(project).columns;
      const keep = new Set(cols.map((c) => c.name));
      const moved = [];
      for (const old of before) {
        if (keep.has(old.name)) continue;
        const cards = this.db.prepare('SELECT * FROM work_nodes WHERE project = ? AND col = ?').all(project, old.name);
        if (!cards.length) continue;
        const dest = moves && typeof moves === 'object' && Object.hasOwn(moves, old.name) ? moves[old.name] : undefined;
        if (dest === undefined) {
          throw new BoardError(409, `"${old.name}" still has ${cards.length} card${cards.length === 1 ? '' : 's'}. Say where they go with moves, like {"${old.name}": "${cols[0].name}"}, or move them first.`);
        }
        const said = String(dest).trim().toLowerCase();
        const d = said === BACKLOG ? BACKLOG : cols.find((c) => c.name === said.replace(/\s+/g, '-') || c.title.toLowerCase() === said)?.name;
        if (!d) throw new BoardError(400, `moves: "${dest}" isn't one of the new columns or the backlog`);
        moved.push([old.name, d, cards]);
      }
      this.db.prepare('UPDATE boards SET columns = ?, updated_at = ? WHERE project = ?').run(JSON.stringify(cols), this.stamp(), project);
      // Cards that move because their column went away keep a closed status: finished work stays finished.
      for (const [from, to, cards] of moved) {
        for (const w of cards) this.placeCard(project, w, to, { by: this.owner, actor: this.owner, actorKind: 'human', note: `"${from}" was removed`, keepClosed: true });
      }
      // A kept column that now counts as done, or no longer does, brings its cards' statuses along.
      let restatused = 0;
      for (const old of before) {
        const now = cols.find((c) => c.name === old.name);
        if (!now || !!now.done === !!old.done) continue;
        for (const w of this.cardRows(project, now.name)) {
          const next = this.statusFor(project, w, now.name);
          if (next === w.status) continue;
          this.db.prepare('UPDATE work_nodes SET status = ?, updated_at = ? WHERE id = ?').run(next, this.stamp(), w.id);
          restatused++;
        }
      }
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'board.columns',
        text: `${this.owner} set the board's columns: ${cols.map((c) => c.title + (c.done ? ' (done)' : '') + (c.wip ? ` (limit ${c.wip})` : '')).join(', ')}${restatused ? ` (${restatused} card${restatused === 1 ? '' : 's'} changed status to match)` : ''}`,
        data: { columns: cols.map((c) => c.name) },
      });
      return this.kanban(project);
    });
  },

  /** A place's title: a column's, "Backlog", or "" for off the board. */
  placeTitle(project, col) {
    if (col === null || col === undefined) return '';
    if (col === BACKLOG) return 'Backlog';
    return this.column(project, col)?.title || col;
  },

  /** Cards in one place, top first. */
  cardRows(project, col) {
    return this.db.prepare('SELECT * FROM work_nodes WHERE project = ? AND col = ? ORDER BY rank, id').all(project, col);
  },

  /**
   * Move a spot in the work tree onto the board, across it, or off it.
   * to: a column, "backlog", or "off". before/after: a card's path to sit next
   * to; or position: 0 for the top. Default: the bottom of that column.
   * Agents move as their open run; with no run, it's the owner. A spot that
   * isn't in the tree yet is created, with title.
   */
  moveCard(project, { runId, path, to, before, after, position, title, note }) {
    if (to === undefined || to === null || to === '') throw new BoardError(400, `to is required: a column, "backlog", or "off" to take the card off the board`);
    note = clean(note, 300);
    return this.tx(project, () => {
      this.ensureBoard(project);
      const run = runId ? this.openRun(project, runId) : null;
      const by = run ? runLabel(run) : this.owner;
      const off = String(to).trim().toLowerCase() === 'off';
      const place = off ? null : this.placeOf(project, to);
      let w = this.nodeRow(project, path);
      if (!w) {
        if (off) throw new BoardError(404, `Nothing at ${path} in the work tree`);
        w = this.ensureNode(project, path, { title: clean(title, 200), by });
        this.addEvent(project, {
          actor: run ? run.role : this.owner,
          actorKind: run ? 'agent' : 'human',
          runId: run?.id,
          kind: 'work.created',
          text: `${by} added ${w.path} to the work tree`,
          data: { path: w.path },
        });
      }
      if (w.status === 'archived') throw new BoardError(409, `${w.path} is archived. Set its status back first.`);
      if (off && (w.col === null || w.col === undefined)) return { card: this.card(project, w.id) };
      const result = this.placeCard(project, w, off ? null : place.name, {
        by, actor: run ? run.role : this.owner, actorKind: run ? 'agent' : 'human', runId: run?.id, note, before, after, position,
      });
      return { card: this.card(project, w.id), ...result };
    });
  },

  /**
   * Put a card in a place and keep its status in step. Call inside a
   * transaction. Returns {warning} when a column goes over its limit.
   */
  placeCard(project, w, to, { by, actor, actorKind, runId, note = '', before, after, position, fromStatus = false, keepClosed = false }) {
    const from = w.col;
    const here = to === null ? [] : this.cardRows(project, to).map((c) => c.id);
    const ordered = here.filter((id) => id !== w.id);
    if (to !== null) {
      let at = ordered.length;
      const near = (p) => {
        const r = this.nodeRow(project, p);
        // Next to itself: where it already is.
        if (r && r.id === w.id && here.includes(w.id)) return here.indexOf(w.id) - (before ? 0 : 1);
        const i = r ? ordered.indexOf(r.id) : -1;
        if (i === -1) throw new BoardError(400, `${p} isn't a card in ${to}`);
        return i;
      };
      if (before) at = near(before);
      else if (after) at = near(after) + 1;
      else if (position !== undefined && position !== null && position !== '') {
        const p = Number(position);
        if (!Number.isInteger(p) || p < 0) throw new BoardError(400, 'position is a whole number from 0 (the top)');
        at = Math.min(p, ordered.length);
      }
      ordered.splice(at, 0, w.id);
      const set = this.db.prepare('UPDATE work_nodes SET rank = ? WHERE id = ?');
      ordered.forEach((id, i) => set.run(i, id));
    }
    const stamp = this.stamp();
    if (from !== to) this.db.prepare('UPDATE work_nodes SET col = ?, col_at = ?, updated_at = ? WHERE id = ?').run(to, to === null ? null : stamp, stamp, w.id);

    // Keep the status in step with the column, unless the status is what moved it.
    let statusNote = '';
    if (!fromStatus && to !== null) {
      const next = this.statusFor(project, w, to, { keepClosed });
      if (next !== w.status) {
        this.db.prepare('UPDATE work_nodes SET status = ?, updated_at = ? WHERE id = ?').run(next, stamp, w.id);
        statusNote = ` (now ${next})`;
      }
    }

    const name = (c) => (c === null ? 'off the board' : c === BACKLOG ? 'Backlog' : this.column(project, c)?.title || c);
    const label = w.title && w.title !== w.name ? `${w.name} "${w.title}"` : w.path;
    let kind = 'card.moved';
    let text;
    if (from === to) text = `${by} reordered ${label} in ${name(to)}`;
    else if (from === null) {
      kind = 'card.added';
      text = `${by} put ${label} in ${name(to)}`;
    } else if (to === null) {
      kind = 'card.removed';
      text = `${by} took ${label} off the board (it was in ${name(from)})`;
    } else text = `${by} moved ${label} from ${name(from)} to ${name(to)}`;
    this.addEvent(project, {
      actor,
      actorKind,
      runId,
      kind,
      text: `${text}${statusNote}${note ? `: ${note}` : ''}`,
      data: { node: w.id, path: w.path, from, to, note },
    });

    const col = to && to !== BACKLOG ? this.column(project, to) : null;
    if (col?.wip) {
      const n = this.db.prepare('SELECT COUNT(*) AS n FROM work_nodes WHERE project = ? AND col = ?').get(project, to).n;
      if (n > col.wip) return { warning: `${col.title} has ${n} cards; its limit is ${col.wip}.` };
    }
    return {};
  },

  /** The status a card should have in a place. */
  statusFor(project, w, to, { keepClosed = false } = {}) {
    const spec = this.itemSpec(project, w.kind);
    const col = to === BACKLOG ? null : this.column(project, to);
    const closed = spec.closed.includes(w.status);
    if (col?.done) return closed ? w.status : spec.closed[0];
    // A column named like a status sets it, if the two agree on done.
    if (col && spec.statuses.includes(col.name) && spec.closed.includes(col.name) === !!col.done) return col.name;
    if (closed && !keepClosed) return spec.statuses.find((s) => !spec.closed.includes(s));
    return w.status;
  },

  /**
   * After a card's status changed some other way, move it to match. Call inside
   * a transaction, with the row as it is now.
   */
  syncCardToStatus(project, w, { by, actor, actorKind, runId }) {
    if (w.col === null || w.col === undefined) return;
    const opts = { by, actor, actorKind, runId, fromStatus: true, note: `status ${w.status}` };
    if (w.status === 'archived') return this.placeCard(project, w, null, opts);
    const spec = this.itemSpec(project, w.kind);
    const closed = spec.closed.includes(w.status);
    const { columns } = this.columns(project);
    const here = columns.find((c) => c.name === w.col);
    const named = columns.find((c) => c.name === w.status);
    let to = w.col;
    if (named && (named.done === closed)) to = named.name;
    else if (closed && !here?.done) to = columns.find((c) => c.done).name;
    else if (!closed && here?.done) to = columns.find((c) => !c.done).name;
    if (to !== w.col) this.placeCard(project, w, to, opts);
  },

  /** One card as callers see it. */
  card(project, id) {
    const w = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(id);
    return this.cardView(project)(w);
  },

  cardView(project) {
    const view = this.nodeView(project);
    const notes = this.db.prepare(`SELECT COUNT(*) AS n FROM notes WHERE node_id = ? AND status = 'active'`);
    const sessions = this.db.prepare('SELECT COUNT(*) AS n FROM node_runs WHERE node_id = ?');
    const lastMove = this.db.prepare(
      `SELECT actor, actor_kind, run_id, at FROM events WHERE project = ? AND kind LIKE 'card.%' AND json_extract(data, '$.node') = ? ORDER BY id DESC LIMIT 1`,
    );
    return (w) => {
      const blockers = this.linksOf(project, `work:${w.id}`).filter((l) => l.blocking).map((l) => ({ ref: l.other.ref, title: l.other.title, label: l.label }));
      const m = lastMove.get(project, w.id);
      const run = m?.run_id ? this.db.prepare('SELECT * FROM runs WHERE id = ?').get(m.run_id) : null;
      return {
        ...view(w),
        column: w.col,
        rank: w.rank,
        inColumnSince: w.col_at,
        parent: w.path.includes('/') ? w.path.slice(0, w.path.lastIndexOf('/')) : '',
        notes: notes.get(w.id).n,
        sessions: sessions.get(w.id).n,
        blockedBy: blockers,
        lastMove: m ? { by: run ? runLabel(run) : m.actor, role: run?.role || null, byOwner: m.actor_kind === 'human', at: m.at } : null,
      };
    };
  },

  /** The whole board: the backlog and each column, top first. */
  kanban(project) {
    const { columns, starter } = this.columns(project);
    const view = this.cardView(project);
    const counts = new Map(
      this.db.prepare('SELECT col, COUNT(*) AS n FROM work_nodes WHERE project = ? AND col IS NOT NULL GROUP BY col').all(project).map((r) => [r.col, r.n]),
    );
    // Cards left in a column the workflow no longer has (a database from before a change) show in the backlog.
    const known = new Set([BACKLOG, ...columns.map((c) => c.name)]);
    const strays = [...counts.keys()].filter((c) => !known.has(c));
    const backlog = [...this.cardRows(project, BACKLOG), ...strays.flatMap((c) => this.cardRows(project, c))];
    return {
      starter,
      backlog: { name: BACKLOG, title: 'Backlog', cards: backlog.map(view) },
      columns: columns.map((c) => ({ ...c, count: counts.get(c.name) || 0, over: !!c.wip && (counts.get(c.name) || 0) > c.wip, cards: this.cardRows(project, c.name).map(view) })),
    };
  },

  /** Every move a card has made, oldest first. */
  cardHistory(project, path) {
    const w = this.nodeRow(project, path);
    if (!w) throw new BoardError(404, `Nothing at ${path} in the work tree`);
    const runs = this.db.prepare('SELECT * FROM runs WHERE id = ?');
    return this.db
      .prepare(`SELECT * FROM events WHERE project = ? AND kind LIKE 'card.%' AND json_extract(data, '$.node') = ? ORDER BY id`)
      .all(project, w.id)
      .map((e) => {
        const d = JSON.parse(e.data);
        const run = e.run_id ? runs.get(e.run_id) : null;
        return { at: e.at, by: run ? runLabel(run) : e.actor, role: run?.role || null, byOwner: e.actor_kind === 'human', from: d.from, to: d.to, note: d.note || '', text: e.text };
      });
  },
};
