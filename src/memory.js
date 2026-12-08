// The work memory, as Store methods.
//
// Work tree: tiers agents create as they go, like lantern > rc-4.2 > LAN-212.
// The tree takes whatever shape the work has; the board doesn't fix the tiers.
//
// Notes: short things worth knowing later, filed under a category and pinned
// to a spot in the tree (or the whole board). Each note has a lifespan:
// "lasting" (how the owner works, tools, gotchas, how things work, decisions)
// or "working" (where an item stands right now). Agents file notes in the
// categories that exist and propose new ones; the owner accepts or declines.
//
// Search: one SQLite FTS5 index over notes, library docs, message board posts
// and work items, kept up to date as they're written.
//
// "Start work on X" returns X's notable context: the notes on X and above it,
// the owner's board-wide notes, earlier sessions' summaries, and related hits.

import { BoardError, runLabel } from './store.js';
import { UNTYPED } from './declared.js';

export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS work_nodes (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  pkey TEXT NOT NULL,
  parent_id INTEGER,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  summary TEXT NOT NULL DEFAULT '',
  record_only INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project, pkey)
);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  node_id INTEGER,
  category TEXT NOT NULL,
  lifespan TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  replaced_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS categories (
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  lifespan TEXT NOT NULL,
  status TEXT NOT NULL,
  proposed_by TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  PRIMARY KEY (project, name)
);
CREATE TABLE IF NOT EXISTS node_runs (
  run_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, node_id)
);
CREATE INDEX IF NOT EXISTS notes_node ON notes(project, node_id, status);
CREATE INDEX IF NOT EXISTS nodes_parent ON work_nodes(project, parent_id);
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
  project UNINDEXED, kind UNINDEXED, ref UNINDEXED, title, body,
  tokenize = 'porter unicode61'
);
`;

export const LIFESPANS = ['lasting', 'working'];
export const NOTE_MAX = 4000;
export const MAX_DEPTH = 6;
export const MAX_CATEGORIES = 40;

/** Categories about the person, not one piece of work: notes in them default to board-wide. */
export const BOARD_WIDE_CATEGORIES = ['how-i-work', 'tools'];

/**
 * The categories a board starts with: a starter set, not a requirement. The
 * owner can switch any of them off while it's empty, and agents propose more.
 */
export const DEFAULT_CATEGORIES = [
  ['how-i-work', 'lasting', "How the owner likes things done: habits, preferences, what they'd want you to know."],
  ['tools', 'lasting', 'Tools, commands and setups in use, and how to use them here.'],
  ['gotcha', 'lasting', 'A problem hit before, what caused it and what fixed it.'],
  ['how-it-works', 'lasting', 'How a system, codebase or process actually works.'],
  ['decision', 'lasting', 'What was decided, and why.'],
  ['context', 'working', 'Background on an item: what it is, who is involved, links, constraints.'],
  ['progress', 'working', 'Where the work stands: what was tried, what is left, the next step.'],
].map(([name, lifespan, description]) => ({ name, lifespan, description, status: 'accepted', builtIn: true }));

const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const short = (s, n = 80) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/**
 * A spot in the work tree: names joined by "/", like lantern/rc-4.2/LAN-212.
 * Each name is letters, numbers, . _ and -, up to 64; at most 6 deep.
 * Matching is case-insensitive; the first spelling used is kept.
 */
export function checkWorkPath(v) {
  if (typeof v !== 'string') throw new BoardError(400, 'path must be a string, like "lantern/rc-4.2/LAN-212"');
  const p = v.trim().replace(/^\/+|\/+$/g, '');
  if (!p) throw new BoardError(400, 'path is required, like "lantern/rc-4.2/LAN-212"');
  const segs = p.split('/');
  if (segs.length > MAX_DEPTH) throw new BoardError(400, `the work tree is at most ${MAX_DEPTH} levels deep`);
  for (const s of segs) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(s) || s.includes('..'))
      throw new BoardError(400, `"${p}" isn't a work path: names of letters, numbers, . _ and - joined by /, like "lantern/rc-4.2/LAN-212"`);
  }
  return p;
}

/** A category name: lowercase letters, numbers and -, up to 32. */
export function checkCategory(v) {
  if (typeof v !== 'string') throw new BoardError(400, 'category must be a string');
  const s = v.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(s)) throw new BoardError(400, 'category names use lowercase letters, numbers and - (up to 32), like "gotcha"');
  return s;
}

function checkLifespan(v) {
  if (v === undefined || v === null || v === '') return '';
  if (!LIFESPANS.includes(v)) throw new BoardError(400, `lifespan is "lasting" or "working"`);
  return v;
}

/** Words to an FTS5 query: every word as a prefix, all required (or any, with `any`). */
export function ftsQuery(q, { any = false } = {}) {
  const words = String(q ?? '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
  const uniq = [...new Set(words)].slice(0, 12);
  return uniq.map((w) => `"${w}"*`).join(any ? ' OR ' : ' ');
}

export const memoryMethods = {
  // ---- search index --------------------------------------------------------

  /** Put one thing in the search index, replacing what was there for it. */
  indexSearch(project, kind, ref, title, body) {
    this.db.prepare('DELETE FROM search WHERE project = ? AND kind = ? AND ref = ?').run(project, kind, String(ref));
    if (title || body) {
      this.db.prepare('INSERT INTO search (project, kind, ref, title, body) VALUES (?, ?, ?, ?, ?)').run(project, kind, String(ref), title || '', body || '');
    }
  },

  unindexSearch(project, kind, ref) {
    this.db.prepare('DELETE FROM search WHERE project = ? AND kind = ? AND ref = ?').run(project, kind, String(ref));
  },

  /** Fill the index from scratch. Runs once on a database written before search existed. */
  rebuildSearch() {
    const n = this.db.prepare('SELECT COUNT(*) AS n FROM search').get().n;
    if (n) return;
    const has = (t) => this.db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get();
    if (!has('docs') && !has('posts') && !has('notes') && !has('work_nodes')) return;
    this.db.exec('BEGIN');
    try {
      for (const d of this.db.prepare('SELECT project, path, title, body FROM docs').all()) this.indexSearch(d.project, 'doc', d.path, d.title, d.body);
      for (const p of this.db.prepare('SELECT p.project, p.id, p.text, t.title FROM posts p JOIN threads t ON t.id = p.thread_id').all())
        this.indexSearch(p.project, 'post', p.id, p.title, p.text);
      for (const n of this.db.prepare(`SELECT * FROM notes WHERE status = 'active'`).all()) this.indexSearch(n.project, 'note', n.id, n.title, n.body);
      for (const w of this.db.prepare('SELECT * FROM work_nodes').all()) this.indexSearch(w.project, 'work', w.id, `${w.path} ${w.title}`, w.summary);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  },

  /**
   * Full-text search over notes, docs, posts and work items.
   * @param {{kinds?: string[], limit?: number}} [opts]
   */
  search(project, q, { kinds, limit = 20 } = {}) {
    limit = Math.max(1, Math.min(50, Number(limit) || 20));
    const want = (kinds || []).filter((k) => ['note', 'doc', 'post', 'work'].includes(k));
    const run = (match) => {
      if (!match) return [];
      const kindSql = want.length ? `AND kind IN (${want.map(() => '?').join(', ')})` : '';
      try {
        return this.db
          .prepare(
            `SELECT kind, ref, title, snippet(search, 4, '[', ']', '…', 16) AS snip, bm25(search, 0, 0, 0, 4.0, 1.0) AS rank
             FROM search WHERE search MATCH ? AND project = ? ${kindSql} ORDER BY rank LIMIT ?`,
          )
          .all(match, project, ...want, limit);
      } catch {
        return [];
      }
    };
    let rows = run(ftsQuery(q));
    let loose = false;
    if (!rows.length) {
      rows = run(ftsQuery(q, { any: true }));
      loose = rows.length > 0;
    }
    return { query: String(q ?? ''), loose, results: rows.map((r) => this.searchHit(project, r)).filter(Boolean) };
  },

  /** Turn an index row into something a person or agent can follow. */
  searchHit(project, r) {
    const base = { kind: r.kind, snippet: r.snip.replace(/\s+/g, ' ').trim() };
    if (r.kind === 'note') {
      const n = this.db.prepare('SELECT * FROM notes WHERE project = ? AND id = ?').get(project, Number(r.ref));
      if (!n || n.status !== 'active') return null;
      return { ...base, ...this.publicNote(n) };
    }
    if (r.kind === 'doc') {
      const d = this.db.prepare('SELECT path, title FROM docs WHERE project = ? AND path = ?').get(project, r.ref);
      return d ? { ...base, path: d.path, title: d.title } : null;
    }
    if (r.kind === 'post') {
      const p = this.db
        .prepare('SELECT p.id, p.thread_id, p.kind, p.role, p.agent, p.created_at, t.title, t.channel FROM posts p JOIN threads t ON t.id = p.thread_id WHERE p.project = ? AND p.id = ?')
        .get(project, Number(r.ref));
      if (!p) return null;
      return { ...base, id: p.id, thread: p.thread_id, channel: p.channel, title: p.title, by: p.kind === 'human' ? this.owner : runLabel(p), at: p.created_at };
    }
    if (r.kind === 'work') {
      const w = this.db.prepare('SELECT * FROM work_nodes WHERE project = ? AND id = ?').get(project, Number(r.ref));
      return w ? { ...base, path: w.path, title: w.title, status: w.status } : null;
    }
    return null;
  },

  // ---- categories ----------------------------------------------------------

  /** Built-in categories, then the board's own: accepted, proposed and declined. */
  categories(project) {
    const rows = this.db.prepare('SELECT * FROM categories WHERE project = ? ORDER BY created_at, name').all(project);
    const counts = new Map(
      this.db
        .prepare(`SELECT category, COUNT(*) AS n FROM notes WHERE project = ? AND status = 'active' GROUP BY category`)
        .all(project)
        .map((r) => [r.category, r.n]),
    );
    const own = rows.map((c) => ({
      name: c.name,
      lifespan: c.lifespan,
      description: c.description,
      status: c.status,
      builtIn: DEFAULT_CATEGORIES.some((d) => d.name === c.name),
      proposedBy: c.proposed_by,
      reason: c.reason,
      createdAt: c.created_at,
      decidedAt: c.decided_at,
    }));
    // A starter category the owner switched off has a row of its own, which wins.
    const starters = DEFAULT_CATEGORIES.filter((d) => !own.some((c) => c.name === d.name)).map((c) => ({ ...c }));
    return [...starters, ...own].map((c) => ({ ...c, notes: counts.get(c.name) || 0 }));
  },

  category(project, name) {
    return this.categories(project).find((c) => c.name === name) || null;
  },

  /**
   * Propose a category (an agent) or add one (the owner, accepted at once).
   * @param {{runId?: string, name: string, description: string, lifespan?: string, reason?: string}} p
   */
  addCategory(project, { runId, name, description, lifespan, reason }) {
    name = checkCategory(name);
    description = clean(description, 300).replace(/\s+/g, ' ');
    if (!description) throw new BoardError(400, 'description is required: one line on what goes in this category');
    lifespan = checkLifespan(lifespan) || 'lasting';
    reason = clean(reason, 300).replace(/\s+/g, ' ');
    return this.tx(project, () => {
      const run = runId ? this.openRun(project, runId) : null;
      const existing = this.category(project, name);
      // The owner adding a category that's switched off or was declined brings it back, with the new wording.
      if (existing && existing.status === 'declined' && !run) {
        if (existing.builtIn) this.db.prepare('DELETE FROM categories WHERE project = ? AND name = ?').run(project, name);
        else this.db.prepare(`UPDATE categories SET status = 'accepted', description = ?, lifespan = ?, decided_at = ? WHERE project = ? AND name = ?`).run(description, lifespan, this.stamp(), project, name);
        this.addEvent(project, {
          actor: this.owner,
          actorKind: 'human',
          kind: 'category.decided',
          text: `${this.owner} ${existing.builtIn ? 'switched on' : 'brought back'} the note category "${name}"`,
          data: { category: name, status: 'accepted' },
        });
        return this.category(project, name);
      }
      if (existing) {
        throw new BoardError(409, existing.status === 'declined'
          ? existing.builtIn
            ? `"${name}" is switched off on this board. Use one of the accepted categories.`
            : `"${name}" was proposed before and ${this.owner} declined it. Use one of the accepted categories.`
          : `"${name}" already exists (${existing.status}). ${existing.status === 'accepted' ? 'File notes in it.' : `It's waiting on ${this.owner}.`}`);
      }
      // Agents can't fill the board with proposals; declined ones don't count, and the owner is never capped.
      if (run && this.db.prepare(`SELECT COUNT(*) AS n FROM categories WHERE project = ? AND status != 'declined'`).get(project).n >= MAX_CATEGORIES) {
        throw new BoardError(409, `This board has ${MAX_CATEGORIES} categories of its own already. Use one of them.`);
      }
      const at = this.stamp();
      this.db
        .prepare('INSERT INTO categories (project, name, description, lifespan, status, proposed_by, reason, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(project, name, description, lifespan, run ? 'proposed' : 'accepted', run ? runLabel(run) : this.owner, reason, at, run ? null : at);
      this.addEvent(project, {
        actor: run ? run.role : this.owner,
        actorKind: run ? 'agent' : 'human',
        runId: run?.id,
        kind: run ? 'category.proposed' : 'category.added',
        text: run
          ? `${runLabel(run)} proposed a note category "${name}": ${short(description, 100)}`
          : `${this.owner} added a note category "${name}"`,
        data: { category: name },
      });
      return this.category(project, name);
    });
  },

  /** The owner accepts or declines a proposed category, or switches a starter off or back on. */
  decideCategory(project, name, accept) {
    name = checkCategory(name);
    return this.tx(project, () => {
      const starter = DEFAULT_CATEGORIES.find((d) => d.name === name);
      const c = this.db.prepare('SELECT * FROM categories WHERE project = ? AND name = ?').get(project, name);
      if (!c && !starter) throw new BoardError(404, `No category "${name}"`);
      const status = accept ? 'accepted' : 'declined';
      if ((c?.status ?? 'accepted') === status) return this.category(project, name);
      if (!c) {
        this.db
          .prepare('INSERT INTO categories (project, name, description, lifespan, status, proposed_by, reason, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(project, name, starter.description, starter.lifespan, 'accepted', '', '', this.stamp(), this.stamp());
      }
      if (!accept && this.db.prepare(`SELECT 1 FROM notes WHERE project = ? AND category = ? AND status = 'active' LIMIT 1`).get(project, name)) {
        throw new BoardError(409, `"${name}" has notes in it. Move or archive them first.`);
      }
      // Notes need somewhere to go, so the last open category stays on.
      if (!accept && c?.status !== 'proposed' && this.categories(project).filter((x) => x.status === 'accepted').length <= 1) {
        throw new BoardError(409, `"${name}" is the last category open for notes. Add or switch on another one first.`);
      }
      if (starter && accept) this.db.prepare('DELETE FROM categories WHERE project = ? AND name = ?').run(project, name);
      else this.db.prepare('UPDATE categories SET status = ?, decided_at = ? WHERE project = ? AND name = ?').run(status, this.stamp(), project, name);
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'category.decided',
        text: `${this.owner} ${accept ? (starter ? 'switched on' : 'accepted') : starter ? 'switched off' : 'declined'} the note category "${name}"`,
        data: { category: name, status },
      });
      return this.category(project, name);
    });
  },

  // ---- the work tree -------------------------------------------------------

  nodeRow(project, path) {
    const p = checkWorkPath(path);
    return this.db.prepare('SELECT * FROM work_nodes WHERE project = ? AND pkey = ?').get(project, p.toLowerCase()) || null;
  },

  /**
   * Create a spot in the work tree, and any tiers above it that don't exist yet.
   * Returns the node row. Call inside a transaction.
   */
  ensureNode(project, path, { title, recordOnly, by }) {
    const segs = checkWorkPath(path).split('/');
    let parent = null;
    let row = null;
    const at = this.stamp();
    for (let i = 0; i < segs.length; i++) {
      const sub = segs.slice(0, i + 1).join('/');
      row = this.db.prepare('SELECT * FROM work_nodes WHERE project = ? AND pkey = ?').get(project, sub.toLowerCase());
      if (!row) {
        const last = i === segs.length - 1;
        // Ancestors keep the spelling of the path that created them.
        const fullPath = parent ? `${parent.path}/${segs[i]}` : segs[i];
        const r = this.db
          .prepare(
            `INSERT INTO work_nodes (id, project, path, pkey, parent_id, name, title, record_only, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(this.freshId('work_nodes'), project, fullPath, fullPath.toLowerCase(), parent?.id ?? null, segs[i], (last && title) || segs[i], last && recordOnly ? 1 : 0, by, at, at);
        row = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(Number(r.lastInsertRowid));
        this.indexSearch(project, 'work', row.id, `${row.path} ${row.title}`, row.summary);
      }
      parent = row;
    }
    return row;
  },

  /**
   * Create or update a spot in the work tree. Agents write as their open run; with no run, it's the owner.
   * kind is a declared item type ("" for none); status and fields are checked against it.
   * @param {{runId?: string, path: string, title?: string, kind?: string, status?: string, fields?: object, summary?: string, recordOnly?: boolean}} p
   */
  putNode(project, { runId, path, title, kind, status, fields, summary, recordOnly }) {
    path = checkWorkPath(path);
    title = clean(title, 200).replace(/\s+/g, ' ');
    summary = summary === undefined ? undefined : clean(summary, 2000);
    return this.tx(project, () => {
      const run = runId ? this.openRun(project, runId) : null;
      const by = run ? runLabel(run) : this.owner;
      const before = this.nodeRow(project, path);
      const typed = this.checkItem(project, before, { kind, status, fields });
      const node = this.ensureNode(project, path, { title, recordOnly, by });
      const changes = [];
      const prev = {};
      const set = (col, v) => {
        if (v === undefined || node[col] === v) return;
        prev[col === 'record_only' ? 'recordOnly' : col] = col === 'fields' ? JSON.parse(node[col] || '{}') : col === 'record_only' ? Boolean(node[col]) : node[col];
        this.db.prepare(`UPDATE work_nodes SET ${col} = ? WHERE id = ?`).run(v, node.id);
        changes.push(col);
      };
      if (before && title) set('title', title);
      set('kind', typed.kind);
      set('status', typed.status);
      set('fields', typed.fields);
      set('summary', summary);
      if (recordOnly !== undefined) set('record_only', recordOnly ? 1 : 0);
      if (changes.length) {
        if (before) this.addRevision(project, `work:${node.id}`, prev, { by, actorKind: run ? 'agent' : 'human', runId: run?.id });
        this.db.prepare('UPDATE work_nodes SET updated_at = ? WHERE id = ?').run(this.stamp(), node.id);
        const n = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(node.id);
        this.indexSearch(project, 'work', n.id, `${n.path} ${n.title}`, n.summary);
      }
      if (!before || changes.length) {
        const n = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(node.id);
        this.addEvent(project, {
          actor: run ? run.role : this.owner,
          actorKind: run ? 'agent' : 'human',
          runId: run?.id,
          kind: before ? 'work.updated' : 'work.created',
          text: before
            ? `${by} updated ${n.path}${changes.includes('status') ? ` (${n.status})` : ''}`
            : `${by} added ${n.path} to the work tree${n.record_only ? ' (record only)' : ''}`,
          data: { path: n.path },
        });
      }
      // A card on the board follows its status to the matching column.
      if (changes.includes('status')) {
        const n = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(node.id);
        this.syncCardToStatus(project, n, { by, actor: run ? run.role : this.owner, actorKind: run ? 'agent' : 'human', runId: run?.id });
      }
      return this.node(project, node.path);
    });
  },

  /** Turns rows into what callers see, reading the item types once. */
  nodeView(project) {
    const specs = new Map(this.types(project, 'item').filter((t) => t.status === 'accepted').map((t) => [t.name, t.spec]));
    return (w) => publicNode(w, w.status === 'archived' || (specs.get(w.kind) || UNTYPED).closed.includes(w.status));
  },

  /** The whole tree, flat, in path order, with counts. */
  workTree(project) {
    const notes = new Map(
      this.db
        .prepare(`SELECT node_id, COUNT(*) AS n FROM notes WHERE project = ? AND status = 'active' AND node_id IS NOT NULL GROUP BY node_id`)
        .all(project)
        .map((r) => [r.node_id, r.n]),
    );
    const sessions = new Map(
      this.db
        .prepare(`SELECT node_id, COUNT(*) AS n, MAX(at) AS last FROM node_runs nr JOIN work_nodes w ON w.id = nr.node_id WHERE w.project = ? GROUP BY node_id`)
        .all(project)
        .map((r) => [r.node_id, r]),
    );
    const view = this.nodeView(project);
    return this.db
      .prepare('SELECT * FROM work_nodes WHERE project = ? ORDER BY pkey')
      .all(project)
      .map((w) => ({ ...view(w), notes: notes.get(w.id) || 0, sessions: sessions.get(w.id)?.n || 0, lastSession: sessions.get(w.id)?.last || null }));
  },

  /** One spot in the tree: its chain, children, notes and sessions. */
  node(project, path) {
    const w = this.nodeRow(project, path);
    if (!w) throw new BoardError(404, `Nothing at ${checkWorkPath(path)} in the work tree yet`);
    const chain = this.chain(w);
    const view = this.nodeView(project);
    const children = this.db.prepare('SELECT * FROM work_nodes WHERE parent_id = ? ORDER BY pkey').all(w.id).map(view);
    const notes = this.db
      .prepare(`SELECT * FROM notes WHERE project = ? AND node_id = ? AND status = 'active' ORDER BY lifespan, updated_at DESC`)
      .all(project, w.id)
      .map((n) => this.publicNote(n));
    return {
      ...view(w),
      spec: this.itemSpec(project, w.kind),
      chain: chain.slice(0, -1).map(view),
      children,
      notes,
      links: this.linksOf(project, `work:${w.id}`),
      sessions: this.nodeSessions(w.id, 20),
      card: w.col == null ? null : { column: w.col, title: this.placeTitle(project, w.col), since: w.col_at },
      moves: this.cardHistory(project, w.path),
    };
  },

  /** A node and every tier above it, top first. */
  chain(w) {
    const out = [w];
    while (out[0].parent_id) {
      const up = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(out[0].parent_id);
      if (!up) break;
      out.unshift(up);
    }
    return out;
  },

  nodeSessions(nodeId, limit = 10) {
    return this.db
      .prepare(
        `SELECT r.*, nr.at AS linked_at FROM node_runs nr JOIN runs r ON r.id = nr.run_id
         WHERE nr.node_id = ? ORDER BY nr.at DESC LIMIT ?`,
      )
      .all(nodeId, limit)
      .map((r) => ({ run: r.id, by: runLabel(r), startedAt: r.started_at, finishedAt: r.finished_at, lastAt: r.last_at || r.finished_at || r.started_at, summary: r.summary }));
  },

  // ---- notes ---------------------------------------------------------------

  /**
   * File a note. Agents write as their open run (on the spot they're working
   * on, unless they name another); with no run, it's the owner.
   * @param {{runId?: string, text: string, category: string, on?: string, lifespan?: string, title?: string, replaces?: number}} p
   */
  remember(project, { runId, text, category, on, lifespan, title, replaces }) {
    const body = clean(text, NOTE_MAX + 1);
    if (!body) throw new BoardError(400, 'text is required');
    if (body.length > NOTE_MAX) throw new BoardError(413, `notes are limited to ${NOTE_MAX} characters. Longer things belong in a library doc; note where it is.`);
    category = checkCategory(category ?? '');
    lifespan = checkLifespan(lifespan);
    title = clean(title, 200).replace(/\s+/g, ' ');
    return this.tx(project, () => {
      const run = runId ? this.openRun(project, runId) : null;
      const cat = this.category(project, category);
      if (!cat || cat.status !== 'accepted') {
        const ok = this.categories(project).filter((c) => c.status === 'accepted').map((c) => c.name);
        throw new BoardError(400, `${cat ? `"${category}" is ${cat.status === 'declined' ? (cat.builtIn ? 'switched off' : 'declined') : cat.status}, not open for notes` : `No category "${category}"`}. Use one of: ${ok.join(', ')}. Or propose a new one.`);
      }
      let nodeId = null;
      let where = null;
      // No place given: a run's note goes on what it last started work on, unless the category is about the person.
      if ((on === undefined || on === null) && (replaces === undefined || replaces === null) && run && !BOARD_WIDE_CATEGORIES.includes(category)) {
        const last = this.db
          .prepare('SELECT w.path FROM node_runs nr JOIN work_nodes w ON w.id = nr.node_id WHERE nr.run_id = ? ORDER BY nr.at DESC, w.id DESC LIMIT 1')
          .get(run.id);
        if (last) on = last.path;
      }
      if (on !== undefined && on !== null && on !== '') {
        const w = this.ensureNode(project, on, { by: run ? runLabel(run) : this.owner });
        nodeId = w.id;
        where = w.path;
      }
      let old = null;
      if (replaces !== undefined && replaces !== null) {
        old = this.db.prepare('SELECT * FROM notes WHERE project = ? AND id = ?').get(project, Number(replaces));
        if (!old) throw new BoardError(404, `No note ${replaces}`);
        if (old.status !== 'active') throw new BoardError(409, `Note ${old.id} was already replaced or archived`);
        if (old.kind === 'human' && run) throw new BoardError(403, `Note ${old.id} is ${this.owner}'s; agents can't replace it. File yours next to it.`);
        if (on === undefined || on === null || on === '') nodeId = old.node_id;
      }
      const at = this.stamp();
      const r = this.db
        .prepare(
          `INSERT INTO notes (id, project, node_id, category, lifespan, title, body, kind, role, agent, run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(this.freshId('notes'), project, nodeId, category, lifespan || cat.lifespan, title, body, run ? 'agent' : 'human', run?.role ?? '', run?.agent ?? '', run?.id ?? null, at, at);
      const id = Number(r.lastInsertRowid);
      if (old) {
        this.db.prepare(`UPDATE notes SET status = 'replaced', replaced_by = ?, updated_at = ? WHERE id = ?`).run(id, at, old.id);
        this.unindexSearch(project, 'note', old.id);
      }
      this.indexSearch(project, 'note', id, title, body);
      if (!where && nodeId) where = this.db.prepare('SELECT path FROM work_nodes WHERE id = ?').get(nodeId).path;
      const name = run ? runLabel(run) : this.owner;
      this.addEvent(project, {
        actor: run ? run.role : this.owner,
        actorKind: run ? 'agent' : 'human',
        runId: run?.id,
        kind: 'note.added',
        text: `${name} noted (${category}${where ? `, ${where}` : ''}): ${short(title || body, 110)}${old ? ` (replaces note ${old.id})` : ''}`,
        data: { noteId: id, category, path: where },
      });
      return this.publicNote(this.db.prepare('SELECT * FROM notes WHERE id = ?').get(id));
    });
  },

  /**
   * Edit a note: move it, change its category or lifespan, rewrite it, or archive it.
   * With no run it's the owner; agents edit agents' notes, not the owner's.
   * What an edit replaced is kept as a revision.
   */
  editNote(project, id, { runId, text, title, category, lifespan, on, status }) {
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const n = this.db.prepare('SELECT * FROM notes WHERE project = ? AND id = ?').get(project, Number(id));
      if (!n) throw new BoardError(404, `No note ${id}`);
      this.notOwners(a, n, `Note ${n.id}`, `note:${n.id}`);
      const set = {};
      if (text !== undefined) {
        const body = clean(text, NOTE_MAX + 1);
        if (!body) throw new BoardError(400, "text can't be empty; archive the note instead");
        if (body.length > NOTE_MAX) throw new BoardError(413, `notes are limited to ${NOTE_MAX} characters`);
        set.body = body;
      }
      if (title !== undefined) set.title = clean(title, 200).replace(/\s+/g, ' ');
      if (category !== undefined) {
        const c = this.category(project, checkCategory(category));
        if (!c || c.status !== 'accepted') throw new BoardError(400, `No accepted category "${category}"`);
        set.category = c.name;
      }
      if (lifespan !== undefined) set.lifespan = checkLifespan(lifespan) || n.lifespan;
      if (on !== undefined) set.node_id = on === null || on === '' ? null : this.ensureNode(project, on, { by: a.by }).id;
      if (status !== undefined) {
        if (!['active', 'archived'].includes(status)) throw new BoardError(400, 'status is "active" or "archived"');
        if (status === 'active' && n.status === 'replaced') throw new BoardError(409, `Note ${n.id} was replaced by ${n.replaced_by}; edit that one instead`);
        if (status === 'active' && n.status !== 'active') {
          const c = this.category(project, set.category ?? n.category);
          if (!c || c.status !== 'accepted') throw new BoardError(409, `"${n.category}" isn't an accepted category any more; restore it with another category`);
        }
        set.status = status;
      }
      const cols = Object.keys(set).filter((k) => set[k] !== n[k]);
      if (!cols.length) return this.publicNote(n);
      const at = this.stamp();
      this.addRevision(project, `note:${n.id}`, Object.fromEntries(cols.map((c) => [c === 'node_id' ? 'on' : c === 'body' ? 'text' : c, c === 'node_id' ? this.pathOf(n.node_id) : n[c]])), a);
      this.db.prepare(`UPDATE notes SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...cols.map((c) => set[c]), at, n.id);
      const now = this.db.prepare('SELECT * FROM notes WHERE id = ?').get(n.id);
      if (now.status === 'active') this.indexSearch(project, 'note', now.id, now.title, now.body);
      else this.unindexSearch(project, 'note', now.id);
      const what = cols.includes('status')
        ? now.status === 'archived' ? 'archived' : 'restored'
        : cols.length === 1 && cols[0] === 'node_id' ? 'moved'
        : cols.includes('lifespan') && now.lifespan === 'lasting' ? 'kept for good' : 'edited';
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'note.edited',
        text: `${a.by} ${what} note ${now.id}: ${short(now.title || now.body, 90)}`,
        data: { noteId: now.id, changed: cols },
      });
      return this.publicNote(now);
    });
  },

  /**
   * Notes, newest first.
   * @param {{category?: string, on?: string, lifespan?: string, status?: string, limit?: number}} [f]
   */
  notes(project, { category, on, lifespan, status = 'active', limit = 200 } = {}) {
    limit = Math.max(1, Math.min(500, Number(limit) || 200));
    const where = ['project = ?'];
    const args = [project];
    if (status !== 'all') {
      where.push('status = ?');
      args.push(status === 'archived' ? 'archived' : 'active');
    }
    if (category) {
      where.push('category = ?');
      args.push(checkCategory(category));
    }
    if (lifespan) {
      where.push('lifespan = ?');
      args.push(checkLifespan(lifespan));
    }
    if (on === '') where.push('node_id IS NULL');
    else if (on) {
      const w = this.nodeRow(project, on);
      if (!w) return [];
      where.push('node_id = ?');
      args.push(w.id);
    }
    return this.db
      .prepare(`SELECT * FROM notes WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`)
      .all(...args, limit)
      .map((n) => this.publicNote(n));
  },

  pathOf(nodeId) {
    return nodeId ? this.db.prepare('SELECT path FROM work_nodes WHERE id = ?').get(nodeId)?.path ?? null : null;
  },

  publicNote(n) {
    const path = n.node_id ? this.db.prepare('SELECT path FROM work_nodes WHERE id = ?').get(n.node_id)?.path ?? null : null;
    return {
      id: n.id,
      on: path,
      category: n.category,
      lifespan: n.lifespan,
      title: n.title,
      text: n.body,
      by: n.kind === 'human' ? this.owner : runLabel({ role: n.role, agent: n.agent }),
      fromOwner: n.kind === 'human',
      status: n.status,
      replacedBy: n.replaced_by ?? null,
      createdAt: n.created_at,
      updatedAt: n.updated_at,
    };
  },

  // ---- starting work -------------------------------------------------------

  /**
   * A run says what it's working on. The spot is created if it's new, the run
   * is recorded as a session on it, and the notable context comes back.
   * @param {{runId: string, path: string, title?: string, kind?: string}} p
   */
  startWork(project, { runId, path, title, kind }) {
    path = checkWorkPath(path);
    title = clean(title, 200).replace(/\s+/g, ' ');
    const node = this.tx(project, () => {
      const run = this.openRun(project, runId);
      const by = runLabel(run);
      const existed = this.nodeRow(project, path);
      // Starting work gives a type only to an item that has none; changing a
      // type is board_work_item's job, so a session can't retype one in passing.
      const typed = this.checkItem(project, existed, { kind: kind === undefined || kind === '' || existed?.kind ? undefined : kind });
      let w = this.ensureNode(project, path, { title, by });
      if (existed && title && existed.title === existed.name) {
        this.db.prepare('UPDATE work_nodes SET title = ? WHERE id = ?').run(title, w.id);
        this.indexSearch(project, 'work', w.id, `${w.path} ${title}`, w.summary);
      }
      for (const col of ['kind', 'status', 'fields']) if (typed[col] !== undefined) this.db.prepare(`UPDATE work_nodes SET ${col} = ? WHERE id = ?`).run(typed[col], w.id);
      w = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(w.id);
      const reopen = existed && this.isClosed(project, w);
      if (reopen) this.db.prepare('UPDATE work_nodes SET status = ?, updated_at = ? WHERE id = ?').run(this.itemSpec(project, w.kind).statuses[0], this.stamp(), w.id);
      if (reopen) this.syncCardToStatus(project, this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(w.id), { by, actor: run.role, actorKind: 'agent', runId: run.id });
      const earlier = this.db.prepare('SELECT COUNT(*) AS n FROM node_runs WHERE node_id = ?').get(w.id).n;
      this.db.prepare('INSERT OR IGNORE INTO node_runs (run_id, node_id, at) VALUES (?, ?, ?)').run(run.id, w.id, this.stamp());
      this.addEvent(project, {
        actor: run.role,
        actorKind: 'agent',
        runId: run.id,
        kind: 'work.started',
        text: `${by} started work on ${w.path}${existed ? (earlier ? ` (session ${earlier + 1})` : '') : ' (new)'}${reopen ? ', reopened' : ''}`,
        data: { path: w.path },
      });
      return this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(w.id);
    });
    return this.workContext(project, node, { runId });
  },

  /** What a session on this spot should know. Reading it changes nothing. */
  workContext(project, w, { runId } = {}) {
    const chain = this.chain(w);
    const ids = chain.map((c) => c.id);
    const marks = ids.map(() => '?').join(', ');
    const active = `status = 'active'`;
    const lasting = this.db
      .prepare(`SELECT * FROM notes WHERE project = ? AND ${active} AND lifespan = 'lasting' AND node_id IN (${marks}) ORDER BY updated_at DESC LIMIT 40`)
      .all(project, ...ids);
    const working = this.db
      .prepare(`SELECT * FROM notes WHERE project = ? AND ${active} AND lifespan = 'working' AND node_id = ? ORDER BY updated_at DESC LIMIT 15`)
      .all(project, w.id);
    const board = this.db
      .prepare(`SELECT * FROM notes WHERE project = ? AND ${active} AND node_id IS NULL AND lifespan = 'lasting' ORDER BY updated_at DESC LIMIT 25`)
      .all(project);
    const children = this.db.prepare('SELECT * FROM work_nodes WHERE parent_id = ? ORDER BY pkey').all(w.id);
    const sessions = this.nodeSessions(w.id, 6).filter((s) => s.run !== runId);
    // Related: things elsewhere that mention this spot by name or title.
    const seen = new Set([...lasting, ...working, ...board].map((n) => `note:${n.id}`));
    seen.add(`work:${w.id}`);
    const terms = [...new Set([w.name, ...w.title.split(/\s+/)].filter((t) => t.length > 2))].slice(0, 8).join(' ');
    const related = this.search(project, terms, { limit: 12 }).results
      .filter((h) => !seen.has(`${h.kind}:${h.kind === 'note' ? h.id : h.kind === 'work' ? this.nodeRow(project, h.path)?.id : ''}`))
      .filter((h) => !(h.kind === 'work' && chain.some((c) => c.path === h.path)))
      .slice(0, 6);
    const view = this.nodeView(project);
    const links = this.linksOf(project, `work:${w.id}`);
    return {
      node: { ...view(w), spec: this.itemSpec(project, w.kind), card: w.col == null ? null : { column: w.col, title: this.placeTitle(project, w.col) } },
      chain: chain.slice(0, -1).map(view),
      blockedBy: links.filter((l) => l.blocking),
      links,
      lasting: lasting.map((n) => this.publicNote(n)),
      working: working.map((n) => this.publicNote(n)),
      board: board.map((n) => this.publicNote(n)),
      children: children.map(view),
      sessions,
      related,
      categories: this.categories(project).filter((c) => c.status === 'accepted').map((c) => ({ name: c.name, lifespan: c.lifespan, description: c.description })),
    };
  },

  /** Everything the Memory page needs. */
  memory(project) {
    return {
      tree: this.workTree(project),
      categories: this.categories(project),
      itemTypes: this.types(project, 'item'),
      linkTypes: this.types(project, 'link'),
      notes: this.notes(project, { limit: 300 }),
    };
  },
};

function publicNode(w, closed) {
  return {
    path: w.path,
    name: w.name,
    title: w.title,
    kind: w.kind,
    status: w.status,
    closed,
    fields: JSON.parse(w.fields || '{}'),
    summary: w.summary,
    recordOnly: !!w.record_only,
    depth: w.path.split('/').length - 1,
    createdBy: w.created_by,
    createdAt: w.created_at,
    updatedAt: w.updated_at,
  };
}
