// Editing, moving and deleting anything on the board, as Store methods.
//
// The board isn't append-only: people and agents revise what's there as they
// learn more. Three rules keep that safe:
//
// - Every edit keeps what it replaced. Notes, posts, threads, the owner's asks
//   and tells, and work items get a revision per edit (the last 50 of each);
//   docs already keep their versions.
// - Nothing is deleted outright. A delete moves the thing, and everything that
//   belongs to it, into the trash, where people (and agents, for what agents
//   deleted) can restore it. Only a person empties the trash.
// - The owner's things are the owner's. Agents edit, move and delete what
//   agents wrote, any session's, not what the owner wrote or asked.
//
// Links to something in the trash stay where they are and lie dormant: they
// don't show and don't hold anything up, and come back with it on restore.
// Ids of trashed rows are never handed out again, so a restore gets them back.

import { BoardError, checkName, label, runLabel } from './store.js';
import { checkWorkPath, checkCategory, MAX_DEPTH } from './memory.js';
import { checkDocPath, checkChannel, POST_MAX, MAX_CHANNELS } from './threads.js';

export const EDITS_SCHEMA = `
CREATE TABLE IF NOT EXISTS revisions (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  ref TEXT NOT NULL,
  data TEXT NOT NULL,
  by TEXT NOT NULL,
  by_kind TEXT NOT NULL,
  run_id TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_ref ON revisions(project, ref, id);
CREATE TABLE IF NOT EXISTS trash (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  rows TEXT NOT NULL,
  by TEXT NOT NULL,
  by_kind TEXT NOT NULL,
  run_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  deleted_at TEXT NOT NULL,
  restored_at TEXT,
  restored_by TEXT
);
CREATE INDEX IF NOT EXISTS trash_project ON trash(project, restored_at, id);
CREATE TABLE IF NOT EXISTS trash_ids (
  tbl TEXT NOT NULL,
  row_id INTEGER NOT NULL,
  PRIMARY KEY (tbl, row_id)
);
`;

export const REVISIONS_KEPT = 50;
export const TRASH_KINDS = ['work', 'note', 'doc', 'thread', 'post', 'message', 'link'];
// Tables whose rows keep their ids through the trash: other things point at them.
const KEEP_IDS = new Set(['work_nodes', 'notes', 'threads', 'posts', 'messages']);

const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const oneLine = (s, max) => clean(s, max).replace(/\s+/g, ' ');
const short = (s, n = 80) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const given = (v) => v !== undefined && v !== null;
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/**
 * What to edit, move or delete: a work path (or work:<path>), note:N, post:N,
 * thread:N (ask:N too), doc:<path>, message:N (tell:N too: the owner's asks
 * and tells), or link:N.
 */
export function parseItemRef(v) {
  if (typeof v !== 'string' || !v.trim())
    throw new BoardError(400, 'say which thing: a work path like "lantern/LAN-1", or note:12, post:40, thread:5, doc:design/gate.md, message:3, link:8');
  const s = v.trim();
  const m = s.match(/^(work|note|post|thread|ask|doc|message|tell|link):(.+)$/i);
  if (!m) return { kind: 'work', id: s.replace(/^work\//, '').replace(/\.md$/, '') };
  let kind = m[1].toLowerCase();
  if (kind === 'ask') kind = 'thread';
  if (kind === 'tell') kind = 'message';
  let id = m[2].trim();
  if (kind === 'doc') return { kind, id: id.replace(/^library\//, '') };
  if (kind === 'work') return { kind, id: id.replace(/^work\//, '').replace(/\.md$/, '') };
  id = id.replace(/^#/, '');
  if (!/^\d+$/.test(id)) throw new BoardError(400, `${kind}:${id} needs a number, like ${kind}:12`);
  return { kind, id: Number(id) };
}

export const editMethods = {
  // ---- who and ids ---------------------------------------------------------

  /** Who is acting: an agent's open run, or with no run the owner. */
  actorOf(project, runId) {
    const run = runId ? this.openRun(project, runId) : null;
    return {
      run,
      runId: run?.id,
      by: run ? runLabel(run) : this.owner,
      actor: run ? run.role : this.owner,
      actorKind: run ? 'agent' : 'human',
    };
  },

  /**
   * An agent can't change the owner's things, or what the owner has edited
   * (pass the revision ref to check that).
   */
  notOwners(a, row, what, ref) {
    if (!a.run) return;
    if (row.kind === 'human') throw new BoardError(403, `${what} is ${this.owner}'s; agents can't change it. Post in a thread or file yours next to it.`);
    if (ref && this.ownerEdited(row.project, ref)) throw new BoardError(403, `${this.owner} edited ${what}, so it's theirs now; agents can't change it. Post in a thread or file yours next to it.`);
  },

  /** Whether the owner has ever edited this thing. */
  ownerEdited(project, ref) {
    return Boolean(this.db.prepare("SELECT 1 FROM revisions WHERE project = ? AND ref = ? AND by_kind = 'human' LIMIT 1").get(project, ref));
  },

  /**
   * An id for a new row that no trashed row has held, or null to let SQLite
   * pick (when nothing of that table is in the trash).
   */
  freshId(table) {
    const held = this.db.prepare('SELECT MAX(row_id) AS m FROM trash_ids WHERE tbl = ?').get(table).m;
    if (held === null || held === undefined) return null;
    const live = this.db.prepare(`SELECT MAX(id) AS m FROM ${table}`).get().m ?? 0;
    return Math.max(live, held) + 1;
  },

  // ---- revisions -----------------------------------------------------------

  /** Keep what an edit replaced: the old values of the fields it changed. */
  addRevision(project, ref, before, a) {
    this.db
      .prepare('INSERT INTO revisions (project, ref, data, by, by_kind, run_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(project, ref, JSON.stringify(before), a.by, a.actorKind, a.runId ?? null, this.stamp());
    this.db
      .prepare(
        `DELETE FROM revisions WHERE project = ? AND ref = ? AND id NOT IN (
           SELECT id FROM revisions WHERE project = ? AND ref = ? ORDER BY id DESC LIMIT ?)`,
      )
      .run(project, ref, project, ref, REVISIONS_KEPT);
  },

  /** Earlier versions of one thing, newest first: what each edit replaced, who made it and when. */
  revisions(project, ref) {
    const r = parseItemRef(ref);
    const key = this.revisionKey(project, r);
    const rows = this.db.prepare('SELECT * FROM revisions WHERE project = ? AND ref = ? ORDER BY id DESC').all(project, key);
    return rows.map((x) => ({ at: x.at, by: x.by, byOwner: x.by_kind === 'human', before: JSON.parse(x.data) }));
  },

  /** The key revisions are kept under: work items by id, so a move keeps their history. */
  revisionKey(project, r) {
    if (r.kind === 'work') {
      const w = this.nodeRow(project, r.id);
      if (!w) throw new BoardError(404, `Nothing at ${checkWorkPath(r.id)} in the work tree`);
      return `work:${w.id}`;
    }
    if (r.kind === 'doc') throw new BoardError(400, 'Docs keep versions of their own: GET /docs/<path> lists them.');
    return `${r.kind}:${r.id}`;
  },

  // ---- edits ---------------------------------------------------------------

  /** Edit a post's text. Agents edit agents' posts, not the owner's. */
  editPost(project, id, { runId, text }) {
    const body = clean(text, POST_MAX + 1);
    if (!body) throw new BoardError(400, "text can't be empty; delete the post instead");
    if (body.length > POST_MAX) throw new BoardError(413, `posts are limited to ${POST_MAX} characters`);
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const p = this.postRow(project, id);
      this.notOwners(a, p, `Post ${p.id}`, `post:${p.id}`);
      if (p.text === body) return this.thread(project, p.thread_id);
      const at = this.stamp();
      this.addRevision(project, `post:${p.id}`, { text: p.text }, a);
      this.db.prepare('UPDATE posts SET text = ?, edited_at = ? WHERE id = ?').run(body, at, p.id);
      const t = this.threadRow(project, p.thread_id);
      this.indexSearch(project, 'post', p.id, t.title, body);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'post.edited',
        text: `${a.by} edited a post in "${short(t.title, 70)}": ${short(body, 110)}`,
        data: { threadId: t.id, postId: p.id },
      });
      return this.thread(project, t.id);
    });
  },

  /** Retitle a thread. Agents retitle threads agents started. */
  editThread(project, id, { runId, title }) {
    title = oneLine(title, 200);
    if (!title) throw new BoardError(400, 'title is required');
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const t = this.threadRow(project, id);
      if (a.run && t.started_kind === 'human') throw new BoardError(403, `Thread ${t.id} is ${this.owner}'s; agents can't retitle it.`);
      if (a.run && this.ownerEdited(project, `thread:${t.id}`)) throw new BoardError(403, `${this.owner} edited thread ${t.id}, so it's theirs now; agents can't retitle it.`);
      if (t.title === title) return this.thread(project, t.id);
      this.addRevision(project, `thread:${t.id}`, { title: t.title }, a);
      this.db.prepare('UPDATE threads SET title = ? WHERE id = ?').run(title, t.id);
      for (const p of this.db.prepare('SELECT id, text FROM posts WHERE thread_id = ?').all(t.id)) this.indexSearch(project, 'post', p.id, title, p.text);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'thread.edited',
        text: `${a.by} renamed "${short(t.title, 60)}" to "${short(title, 60)}"`,
        data: { threadId: t.id },
      });
      return this.thread(project, t.id);
    });
  },

  /** The owner rewrites one of their asks or tells, or changes which role it's for. */
  editMessage(project, id, { text, role }) {
    return this.tx(project, () => {
      const a = this.actorOf(project, null);
      const m = this.message(project, id);
      const set = {};
      if (given(text)) {
        const t = clean(text, 2000);
        if (!t) throw new BoardError(400, "text can't be empty; delete it instead");
        set.text = t;
      }
      if (given(role)) set.role = checkName(role).toLowerCase();
      const cols = Object.keys(set).filter((k) => set[k] !== m[k]);
      if (!cols.length) return this.messageById(project, m.id);
      this.addRevision(project, `message:${m.id}`, Object.fromEntries(cols.map((c) => [c, m[c]])), a);
      this.db.prepare(`UPDATE messages SET ${cols.map((c) => `${c} = ?`).join(', ')}, edited_at = ? WHERE id = ?`).run(...cols.map((c) => set[c]), this.stamp(), m.id);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: 'human',
        kind: 'message.edited',
        text: `${a.by} edited their ${m.kind}: "${short(set.text ?? m.text)}"${cols.includes('role') ? ` (now for ${set.role ? label(set.role) : 'every role'})` : ''}`,
        data: { messageId: m.id },
      });
      return this.messageById(project, m.id);
    });
  },

  /** The owner changes a note category's description or lifespan. */
  editCategory(project, name, { description, lifespan }) {
    name = checkCategory(name);
    return this.tx(project, () => {
      const c = this.category(project, name);
      if (!c) throw new BoardError(404, `No category "${name}"`);
      const set = {};
      if (given(description)) {
        set.description = oneLine(description, 300);
        if (!set.description) throw new BoardError(400, "description can't be empty");
      }
      if (given(lifespan)) {
        if (!['lasting', 'working'].includes(lifespan)) throw new BoardError(400, 'lifespan is "lasting" or "working"');
        set.lifespan = lifespan;
      }
      const cols = Object.keys(set).filter((k) => set[k] !== c[k]);
      if (!cols.length) return c;
      const row = this.db.prepare('SELECT * FROM categories WHERE project = ? AND name = ?').get(project, name);
      // A starter category gets a row of its own the first time it's changed.
      if (!row) {
        this.db
          .prepare('INSERT INTO categories (project, name, description, lifespan, status, proposed_by, reason, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(project, name, c.description, c.lifespan, 'accepted', '', '', this.stamp(), this.stamp());
      }
      this.db.prepare(`UPDATE categories SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE project = ? AND name = ?`).run(...cols.map((k) => set[k]), project, name);
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'category.edited',
        text: `${this.owner} edited the note category "${name}"`,
        data: { category: name, changed: cols },
      });
      return this.category(project, name);
    });
  },

  /**
   * Change a link: repoint either end, change its type, or its note. Agents
   * change agents' links. What it was is kept as a revision.
   */
  editLink(project, id, { runId, from, to, type, note }) {
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const l = this.db.prepare('SELECT * FROM links WHERE project = ? AND id = ?').get(project, Number(id));
      if (!l) throw new BoardError(404, `No link ${id}`);
      if (l.removed_at) throw new BoardError(409, `Link ${l.id} was removed. Restore it from the trash first.`);
      if (a.run && l.kind === 'human') throw new BoardError(403, `Link ${l.id} is ${this.owner}'s; agents can't change it.`);
      if (a.run && this.ownerEdited(project, `link:${l.id}`)) throw new BoardError(403, `${this.owner} edited link ${l.id}, so it's theirs now; agents can't change it.`);
      const set = {};
      if (given(from)) set.from_ref = this.resolveRef(project, from).key;
      if (given(to)) set.to_ref = this.resolveRef(project, to).key;
      if (given(type)) set.type = this.acceptedType(project, 'link', String(type).trim().toLowerCase()).name;
      if (given(note)) set.note = oneLine(note, 300);
      const next = { ...l, ...set };
      if (next.from_ref === next.to_ref) throw new BoardError(400, "A thing can't be linked to itself");
      const t = this.acceptedType(project, 'link', next.type);
      if (t.spec.blocking && this.db.prepare('SELECT 1 FROM links WHERE project = ? AND type = ? AND removed_at IS NULL AND from_ref = ? AND to_ref = ? AND id != ?').get(project, next.type, next.to_ref, next.from_ref, l.id)) {
        throw new BoardError(409, `The other end already ${next.type.replace(/-/g, ' ')} this one; the two can't hold each other up.`);
      }
      const dup = this.db.prepare('SELECT id FROM links WHERE project = ? AND type = ? AND removed_at IS NULL AND from_ref = ? AND to_ref = ? AND id != ?').get(project, next.type, next.from_ref, next.to_ref, l.id);
      if (dup) throw new BoardError(409, `That link is there already (link ${dup.id}). Remove this one instead.`);
      const cols = Object.keys(set).filter((k) => set[k] !== l[k]);
      if (!cols.length) return this.link(project, l.id);
      const shown = (k, v) => (k === 'from_ref' || k === 'to_ref' ? this.refView(project, v).ref : v);
      const names = { from_ref: 'from', to_ref: 'to', type: 'type', note: 'note' };
      this.addRevision(project, `link:${l.id}`, Object.fromEntries(cols.map((k) => [names[k], shown(k, l[k])])), a);
      this.db.prepare(`UPDATE links SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => set[k]), l.id);
      const v = this.link(project, l.id);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'link.edited',
        text: `${a.by} changed a link to ${v.from.ref} ${v.type.replace(/-/g, ' ')} ${v.to.ref}`,
        data: { link: l.id },
      });
      return v;
    });
  },

  // ---- moves ---------------------------------------------------------------

  /**
   * Move something to a new place: a work item to a new path (everything under
   * it follows), a doc to a new library path, a thread to another channel, or
   * a note to another spot ("" for board-wide).
   */
  moveItem(project, { runId, ref, to }) {
    const r = parseItemRef(ref);
    if (r.kind === 'note') {
      if (typeof to !== 'string') throw new BoardError(400, 'to is required: the spot the note goes on, or "" for board-wide');
      return this.editNote(project, r.id, { runId, on: to });
    }
    if (typeof to !== 'string' || (!to.trim() && r.kind !== 'note')) throw new BoardError(400, 'to is required: where it goes');
    if (r.kind === 'work') return this.moveWork(project, { runId, path: r.id, to });
    if (r.kind === 'doc') return this.moveDoc(project, { runId, path: r.id, to });
    if (r.kind === 'thread') return this.moveThread(project, { runId, id: r.id, channel: to });
    throw new BoardError(400, `${r.kind}s don't move; edit or delete them instead`);
  },

  /** Rename or move a spot in the work tree, and everything under it. */
  moveWork(project, { runId, path, to }) {
    const next = checkWorkPath(to);
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const w = this.nodeRow(project, path);
      if (!w) throw new BoardError(404, `Nothing at ${checkWorkPath(path)} in the work tree`);
      if (next === w.path) return { node: this.node(project, w.path), moved: 0 };
      const nkey = next.toLowerCase();
      if (nkey.startsWith(w.pkey + '/')) throw new BoardError(400, `Can't move ${w.path} under itself`);
      const taken = this.db.prepare('SELECT id, path FROM work_nodes WHERE project = ? AND pkey = ?').get(project, nkey);
      if (taken && taken.id !== w.id) throw new BoardError(409, `${taken.path} is already in the work tree. Move or delete it first, or move this somewhere else.`);
      const tree = this.subtreeRows(project, w);
      const deepest = Math.max(...tree.map((n) => n.path.split('/').length - w.path.split('/').length));
      if (next.split('/').length + deepest > MAX_DEPTH) throw new BoardError(400, `That would put things under ${next} more than ${MAX_DEPTH} levels deep`);
      const segs = next.split('/');
      const parentPath = segs.slice(0, -1).join('/');
      const parent = parentPath ? this.ensureNode(project, parentPath, { by: a.by }) : null;
      const at = this.stamp();
      const up = this.db.prepare('UPDATE work_nodes SET path = ?, pkey = ?, name = ?, parent_id = ?, title = ?, updated_at = ? WHERE id = ?');
      // Ancestors that came with the move keep the spelling of the new path.
      const base = parent ? `${parent.path}/${segs.at(-1)}` : segs.at(-1);
      for (const n of tree) {
        const p = base + n.path.slice(w.path.length);
        const top = n.id === w.id;
        const name = top ? segs.at(-1) : n.name;
        // A title that was only the old name follows the new one.
        const title = top && n.title === n.name ? name : n.title;
        up.run(p, p.toLowerCase(), name, top ? parent?.id ?? null : n.parent_id, title, top ? at : n.updated_at, n.id);
        this.indexSearch(project, 'work', n.id, `${p} ${title}`, n.summary);
      }
      this.addRevision(project, `work:${w.id}`, { path: w.path }, a);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'work.moved',
        text: `${a.by} moved ${w.path} to ${base}${tree.length > 1 ? ` (and ${plural(tree.length - 1, 'item')} under it)` : ''}`,
        data: { path: base, from: w.path, node: w.id },
      });
      return { node: this.node(project, base), moved: tree.length };
    });
  },

  /** Rename a library doc; its versions, threads and links follow. Agents can't move the owner's docs. */
  moveDoc(project, { runId, path, to }) {
    path = checkDocPath(path);
    const next = checkDocPath(to);
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const d = this.db.prepare('SELECT * FROM docs WHERE project = ? AND path = ?').get(project, path);
      if (!d) throw new BoardError(404, `No doc ${path}`);
      this.notOwners(a, d, `library/${path}`);
      if (next === path) return this.doc(project, path);
      if (this.db.prepare('SELECT 1 FROM docs WHERE project = ? AND path = ?').get(project, next)) throw new BoardError(409, `library/${next} already exists. Move or delete it first.`);
      if (this.db.prepare('SELECT 1 FROM doc_versions WHERE project = ? AND path = ?').get(project, next)) {
        this.db.prepare('DELETE FROM doc_versions WHERE project = ? AND path = ?').run(project, next);
      }
      this.db.prepare('UPDATE docs SET path = ? WHERE project = ? AND path = ?').run(next, project, path);
      this.db.prepare('UPDATE doc_versions SET path = ? WHERE project = ? AND path = ?').run(next, project, path);
      this.db.prepare('UPDATE threads SET doc_path = ? WHERE project = ? AND doc_path = ?').run(next, project, path);
      this.db.prepare('UPDATE links SET from_ref = ? WHERE project = ? AND from_ref = ?').run(`doc:${next}`, project, `doc:${path}`);
      this.db.prepare('UPDATE links SET to_ref = ? WHERE project = ? AND to_ref = ?').run(`doc:${next}`, project, `doc:${path}`);
      this.unindexSearch(project, 'doc', path);
      this.indexSearch(project, 'doc', next, d.title, d.body);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'doc.moved',
        text: `${a.by} moved library/${path} to library/${next}`,
        data: { path: next, from: path },
      });
      return this.doc(project, next);
    });
  },

  /** Move a thread to another channel. Agents move threads agents started. */
  moveThread(project, { runId, id, channel }) {
    channel = checkChannel(channel);
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const t = this.threadRow(project, id);
      if (a.run && t.started_kind === 'human') throw new BoardError(403, `Thread ${t.id} is ${this.owner}'s; agents can't move it.`);
      if (t.channel === channel) return this.thread(project, t.id);
      const known = this.db.prepare('SELECT 1 FROM channels WHERE project = ? AND name = ?').get(project, channel);
      if (!known && this.db.prepare('SELECT COUNT(*) AS n FROM channels WHERE project = ?').get(project).n >= MAX_CHANNELS) {
        throw new BoardError(409, `This board has ${MAX_CHANNELS} channels already. Move it to one of them.`);
      }
      this.db.prepare('INSERT OR IGNORE INTO channels (project, name, created_at) VALUES (?, ?, ?)').run(project, channel, this.stamp());
      this.addRevision(project, `thread:${t.id}`, { channel: t.channel }, a);
      this.db.prepare('UPDATE threads SET channel = ? WHERE id = ?').run(channel, t.id);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'thread.moved',
        text: `${a.by} moved "${short(t.title, 70)}" from #${t.channel} to #${channel}`,
        data: { threadId: t.id, channel, from: t.channel },
      });
      return this.thread(project, t.id);
    });
  },

  // ---- the trash -----------------------------------------------------------

  postRow(project, id) {
    const p = this.db.prepare('SELECT * FROM posts WHERE project = ? AND id = ?').get(project, Number(id));
    if (!p) throw new BoardError(404, `No post ${id}`);
    return p;
  },

  /** A spot and every spot under it, top first. */
  subtreeRows(project, w) {
    return this.db
      .prepare('SELECT * FROM work_nodes WHERE project = ? AND (id = ? OR substr(pkey, 1, ?) = ?) ORDER BY length(pkey), pkey')
      .all(project, w.id, w.pkey.length + 1, w.pkey + '/');
  },

  /**
   * Move something, and everything that belongs to it, into the trash.
   * Agents delete what agents wrote; the owner deletes anything.
   * @param {{runId?: string, ref: string, reason?: string}} p
   */
  trashItem(project, { runId, ref, reason }) {
    const r = parseItemRef(ref);
    reason = oneLine(reason, 300);
    if (r.kind === 'link') {
      // Links are removed in place, and the removal goes in the trash.
      const l = this.db.prepare('SELECT removed_at FROM links WHERE project = ? AND id = ?').get(project, r.id);
      if (!l) throw new BoardError(404, `No link ${r.id}`);
      if (l.removed_at) throw new BoardError(409, `Link ${r.id} was removed already`);
      this.removeLink(project, r.id, { runId, reason });
      return this.trashEntry(project, this.db.prepare(`SELECT id FROM trash WHERE project = ? AND ref = ? ORDER BY id DESC LIMIT 1`).get(project, `link:${r.id}`).id);
    }
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const item = this.collect(project, r, a);
      const at = this.stamp();
      const t = this.db
        .prepare('INSERT INTO trash (project, kind, ref, title, summary, rows, by, by_kind, run_id, reason, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(project, r.kind, item.ref, item.title, item.summary, JSON.stringify(item.rows), a.by, a.actorKind, a.runId ?? null, reason, at);
      const trashId = Number(t.lastInsertRowid);
      const reserve = this.db.prepare('INSERT OR IGNORE INTO trash_ids (tbl, row_id) VALUES (?, ?)');
      for (const [table, rows] of Object.entries(item.rows)) {
        if (KEEP_IDS.has(table)) for (const row of rows) reserve.run(table, row.id);
      }
      item.remove(trashId);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'item.deleted',
        text: `${a.by} deleted ${item.what}${item.summary ? ` (${item.summary})` : ''}${reason ? `: ${short(reason, 100)}` : ''}`,
        data: { trash: trashId, kind: r.kind, ref: item.ref },
      });
      return this.trashEntry(project, trashId);
    });
  },

  /**
   * What a delete takes: the rows to keep in the trash, a way to remove them
   * from the board, and words for the feed. Checks who may delete it.
   */
  collect(project, r, a) {
    const del = (table, col, ids) => {
      if (!ids.length) return;
      this.db.prepare(`DELETE FROM ${table} WHERE ${col} IN (${ids.map(() => '?').join(', ')})`).run(...ids);
    };
    if (r.kind === 'note') {
      const n = this.db.prepare('SELECT * FROM notes WHERE project = ? AND id = ?').get(project, r.id);
      if (!n) throw new BoardError(404, `No note ${r.id}`);
      this.notOwners(a, n, `Note ${n.id}`, `note:${n.id}`);
      return {
        ref: `note:${n.id}`,
        what: `note ${n.id}`,
        title: short(n.title || n.body, 120),
        summary: '',
        // Where it lived, in case that spot is gone for good when it comes back.
        rows: { notes: [n], _on: n.node_id ? this.pathOf(n.node_id) : null },
        remove: () => {
          del('notes', 'id', [n.id]);
          this.unindexSearch(project, 'note', n.id);
        },
      };
    }
    if (r.kind === 'post') {
      const p = this.postRow(project, r.id);
      this.notOwners(a, p, `Post ${p.id}`, `post:${p.id}`);
      const t = this.threadRow(project, p.thread_id);
      if (this.db.prepare('SELECT COUNT(*) AS n FROM posts WHERE thread_id = ?').get(t.id).n <= 1) {
        throw new BoardError(409, `Post ${p.id} is the only post in thread ${t.id}. Delete the thread instead (thread:${t.id}).`);
      }
      return {
        ref: `post:${p.id}`,
        what: `a post in "${short(t.title, 60)}"`,
        title: short(p.text, 120),
        summary: '',
        rows: { posts: [p] },
        remove: () => {
          del('posts', 'id', [p.id]);
          this.unindexSearch(project, 'post', p.id);
        },
      };
    }
    if (r.kind === 'thread') {
      const t = this.threadRow(project, r.id);
      const posts = this.db.prepare('SELECT * FROM posts WHERE thread_id = ? ORDER BY id').all(t.id);
      if (a.run && (t.started_kind === 'human' || posts.some((p) => p.kind === 'human'))) {
        throw new BoardError(403, `Thread ${t.id} has ${this.owner}'s posts in it; agents can't delete it. Resolve it instead.`);
      }
      return {
        ref: `thread:${t.id}`,
        what: `"${short(t.title, 70)}" in #${t.channel}`,
        title: t.title,
        summary: plural(posts.length, 'post'),
        rows: { threads: [t], posts },
        remove: () => {
          // Whoever asked hears it was set aside, as when the owner closes it.
          if (!a.run && t.needs_status === 'waiting') this.queueCallback(project, t, { event: 'ask.set-aside' });
          del('posts', 'id', posts.map((p) => p.id));
          del('threads', 'id', [t.id]);
          for (const p of posts) this.unindexSearch(project, 'post', p.id);
        },
      };
    }
    if (r.kind === 'doc') {
      const path = checkDocPath(r.id);
      const d = this.db.prepare('SELECT * FROM docs WHERE project = ? AND path = ?').get(project, path);
      if (!d) throw new BoardError(404, `No doc ${path}`);
      this.notOwners(a, d, `library/${path}`);
      const versions = this.db.prepare('SELECT * FROM doc_versions WHERE project = ? AND path = ? ORDER BY version').all(project, path);
      return {
        ref: `doc:${path}`,
        what: `library/${path}`,
        title: d.title,
        summary: versions.length ? plural(versions.length + 1, 'version') : '',
        rows: {
          docs: [d],
          doc_versions: versions,
          _threads: this.db.prepare('SELECT id FROM threads WHERE project = ? AND doc_path = ?').all(project, path).map((t) => t.id),
        },
        remove: (trashId) => {
          // Its links and threads wait for it under the trash entry, so a new doc
          // written at this path doesn't pick them up.
          this.swapDocRef(project, `doc:${path}`, `trashed:${trashId}:doc:${path}`);
          this.db.prepare("UPDATE threads SET doc_path = '' WHERE project = ? AND doc_path = ?").run(project, path);
          this.db.prepare('DELETE FROM doc_versions WHERE project = ? AND path = ?').run(project, path);
          this.db.prepare('DELETE FROM docs WHERE project = ? AND path = ?').run(project, path);
          this.unindexSearch(project, 'doc', path);
        },
      };
    }
    if (r.kind === 'message') {
      if (a.run) throw new BoardError(403, `Asks and tells are ${this.owner}'s; agents answer or acknowledge them instead.`);
      const m = this.message(project, r.id);
      const acks = this.db.prepare('SELECT * FROM acks WHERE message_id = ?').all(m.id);
      return {
        ref: `message:${m.id}`,
        what: `their ${m.kind} "${short(m.text, 70)}"`,
        title: m.text,
        summary: '',
        rows: { messages: [m], acks },
        remove: () => {
          del('acks', 'message_id', [m.id]);
          del('messages', 'id', [m.id]);
        },
      };
    }
    // A spot in the work tree goes with everything under it, and their notes.
    const w = this.nodeRow(project, r.id);
    if (!w) throw new BoardError(404, `Nothing at ${checkWorkPath(r.id)} in the work tree`);
    const tree = this.subtreeRows(project, w);
    const ids = tree.map((n) => n.id);
    const marks = ids.map(() => '?').join(', ');
    const notes = this.db.prepare(`SELECT * FROM notes WHERE project = ? AND node_id IN (${marks}) ORDER BY id`).all(project, ...ids);
    const owners = notes.filter((n) => n.kind === 'human');
    if (a.run && owners.length) {
      throw new BoardError(403, `${w.path} has ${this.owner}'s notes on it (${owners.map((n) => `note:${n.id}`).join(', ')}); agents can't delete them. Ask ${this.owner}, or move those notes first.`);
    }
    const made = tree.filter((n) => n.created_by === this.owner);
    if (a.run && made.length) {
      throw new BoardError(403, `${this.owner} made ${made.map((n) => n.path).join(', ')}; agents can't delete it. Ask ${this.owner}, or move what's yours out from under it.`);
    }
    const nodeRuns = this.db.prepare(`SELECT * FROM node_runs WHERE node_id IN (${marks})`).all(...ids);
    const under = tree.length - 1;
    const live = notes.filter((n) => n.status === 'active').length;
    return {
      ref: `work:${w.path}`,
      what: w.path,
      title: w.title === w.name ? w.path : `${w.path}: ${w.title}`,
      summary: [under && `${plural(under, 'item')} under it`, live && plural(live, 'note'), w.col !== null && 'its card'].filter(Boolean).join(', '),
      rows: { work_nodes: tree, notes, node_runs: nodeRuns },
      remove: () => {
        del('node_runs', 'node_id', ids);
        del('notes', 'id', notes.map((n) => n.id));
        // Deepest first, so no row is left pointing at a parent that's gone.
        for (const n of [...tree].reverse()) del('work_nodes', 'id', [n.id]);
        for (const n of notes) this.unindexSearch(project, 'note', n.id);
        for (const n of tree) this.unindexSearch(project, 'work', n.id);
      },
    };
  },

  /** Record a link's removal in the trash, so the page can bring it back. Call inside a transaction. */
  trashLink(project, l, a, reason = '') {
    const v = this.link(project, l.id);
    const t = this.db
      .prepare('INSERT INTO trash (project, kind, ref, title, summary, rows, by, by_kind, run_id, reason, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(project, 'link', `link:${l.id}`, `${v.from.ref} ${l.type.replace(/-/g, ' ')} ${v.to.ref}`, '', JSON.stringify({ links: [l] }), a.by, a.actorKind, a.runId ?? null, oneLine(reason, 300), this.stamp());
    return Number(t.lastInsertRowid);
  },

  /** Repoint every link from one ref to another. */
  swapDocRef(project, from, to) {
    this.db.prepare('UPDATE links SET from_ref = ? WHERE project = ? AND from_ref = ?').run(to, project, from);
    this.db.prepare('UPDATE links SET to_ref = ? WHERE project = ? AND to_ref = ?').run(to, project, from);
  },

  /** The trash entry (not restored) that holds a work spot, by its id. */
  trashHoldingWork(project, nodeId) {
    for (const t of this.db.prepare("SELECT id, ref, rows FROM trash WHERE project = ? AND kind = 'work' AND restored_at IS NULL ORDER BY id DESC").all(project)) {
      const w = (JSON.parse(t.rows).work_nodes || []).find((n) => n.id === nodeId);
      if (w) return { id: t.id, ref: t.ref, path: w.path };
    }
    return null;
  },

  /**
   * The spot a restored thing goes back under: the one it was on if it's
   * still there (wherever it has moved), made again if it's gone for good.
   * Refused while that spot is itself in the trash, so restoring that later
   * doesn't collide with a stand-in.
   */
  spotForRestore(project, nodeId, path, a) {
    if (!nodeId) return null;
    const live = this.db.prepare('SELECT * FROM work_nodes WHERE project = ? AND id = ?').get(project, nodeId);
    if (live) return live;
    const held = this.trashHoldingWork(project, nodeId);
    if (held) throw new BoardError(409, `It was on ${held.path}, which is in the trash too (entry ${held.id}). Restore that first.`);
    if (!path) throw new BoardError(409, "The spot it was on is gone for good, and the trash doesn't say where it was.");
    return this.ensureNode(project, path, { by: a.by });
  },

  /** What's in the trash, newest first. */
  trash(project, { limit = 200 } = {}) {
    limit = Math.max(1, Math.min(500, Number(limit) || 200));
    return this.db
      .prepare('SELECT * FROM trash WHERE project = ? AND restored_at IS NULL ORDER BY id DESC LIMIT ?')
      .all(project, limit)
      .map((t) => publicTrash(t));
  },

  /** One trash entry, with what it holds, to look at before restoring. */
  trashEntry(project, id) {
    const t = this.db.prepare('SELECT * FROM trash WHERE project = ? AND id = ?').get(project, Number(id));
    if (!t) throw new BoardError(404, `Nothing in the trash with id ${id}`);
    return { ...publicTrash(t), contents: trashContents(t, this.owner) };
  },

  /**
   * Put something back where it was. Agents restore what agents deleted.
   * Notes whose category was switched off since come back archived.
   */
  restoreItem(project, id, { runId } = {}) {
    return this.tx(project, () => {
      const a = this.actorOf(project, runId);
      const t = this.db.prepare('SELECT * FROM trash WHERE project = ? AND id = ?').get(project, Number(id));
      if (!t) throw new BoardError(404, `Nothing in the trash with id ${id}`);
      if (t.restored_at) throw new BoardError(409, `That was restored already (${t.ref})`);
      if (a.run && t.by_kind === 'human') throw new BoardError(403, `${this.owner} deleted ${t.ref}; only they can bring it back.`);
      const rows = JSON.parse(t.rows);
      const notes = [];
      if (t.kind === 'link') this.restoreLink(project, rows.links[0]);
      else if (t.kind === 'work') notes.push(...this.restoreWork(project, rows, a));
      else {
        if (t.kind === 'post' && !this.db.prepare('SELECT 1 FROM threads WHERE project = ? AND id = ?').get(project, rows.posts[0].thread_id)) {
          const held = this.db.prepare("SELECT id FROM trash WHERE project = ? AND ref = ? AND restored_at IS NULL").get(project, `thread:${rows.posts[0].thread_id}`);
          throw new BoardError(409, held ? `The thread this post was in is in the trash too (entry ${held.id}). Restore that first.` : 'The thread this post was in is gone for good, so it has nowhere to go back to.');
        }
        if (t.kind === 'note') {
          const n = rows.notes[0];
          n.node_id = this.spotForRestore(project, n.node_id, rows._on, a)?.id ?? null;
        }
        if (t.kind === 'thread') {
          const channel = rows.threads[0].channel;
          const known = this.db.prepare('SELECT 1 FROM channels WHERE project = ? AND name = ?').get(project, channel);
          if (!known && this.db.prepare('SELECT COUNT(*) AS n FROM channels WHERE project = ?').get(project).n >= MAX_CHANNELS) {
            throw new BoardError(409, `#${channel} is gone and this board has ${MAX_CHANNELS} channels already. Remove one first.`);
          }
        }
        if (t.kind === 'doc' && this.db.prepare('SELECT 1 FROM docs WHERE project = ? AND path = ?').get(project, rows.docs[0].path)) {
          throw new BoardError(409, `library/${rows.docs[0].path} has been written again since. Move or delete that one first.`);
        }
        if (t.kind === 'note') notes.push(...this.fitNotes(project, rows.notes));
        for (const [table, list] of Object.entries(rows)) if (!table.startsWith('_')) for (const row of list) this.putRow(table, row);
        if (t.kind === 'doc') {
          const path = rows.docs[0].path;
          this.swapDocRef(project, `trashed:${t.id}:doc:${path}`, `doc:${path}`);
          const back = this.db.prepare("UPDATE threads SET doc_path = ? WHERE project = ? AND id = ? AND doc_path = ''");
          for (const id of rows._threads || []) back.run(path, project, id);
        }
        if (t.kind === 'thread') {
          const channel = rows.threads[0].channel;
          this.db.prepare('INSERT OR IGNORE INTO channels (project, name, created_at) VALUES (?, ?, ?)').run(project, channel, this.stamp());
        }
      }
      this.reindex(project, rows);
      this.db.prepare('UPDATE trash SET restored_at = ?, restored_by = ? WHERE id = ?').run(this.stamp(), a.by, t.id);
      this.addEvent(project, {
        actor: a.actor,
        actorKind: a.actorKind,
        runId: a.runId,
        kind: 'item.restored',
        text: `${a.by} restored ${t.ref.replace(/^work:/, '')} from the trash${notes.length ? ` (${plural(notes.length, 'note')} came back archived: ${plural(new Set(notes.map((n) => n.category)).size, 'category', 'categories')} switched off)` : ''}`,
        data: { trash: t.id, kind: t.kind, ref: t.ref },
      });
      return { ...publicTrash(this.db.prepare('SELECT * FROM trash WHERE id = ?').get(t.id)), archived: notes.map((n) => n.id) };
    });
  },

  /** Notes whose category is no longer open come back archived. Returns those. */
  fitNotes(project, notes) {
    const open = new Set(this.categories(project).filter((c) => c.status === 'accepted').map((c) => c.name));
    const out = [];
    for (const n of notes) {
      if (n.status === 'active' && !open.has(n.category)) {
        n.status = 'archived';
        out.push(n);
      }
    }
    return out;
  },

  /** Put a work subtree back, under its parent's path as it is now. */
  restoreWork(project, rows, a) {
    const tree = rows.work_nodes;
    const top = tree[0];
    const parentPath = top.path.includes('/') ? top.path.slice(0, top.path.lastIndexOf('/')) : '';
    const parent = this.spotForRestore(project, top.parent_id, parentPath, a);
    top.parent_id = parent?.id ?? null;
    // Under the parent's spelling as it is now.
    const base = parent ? `${parent.path}/${top.name}` : top.name;
    const old = top.path;
    for (const n of tree) {
      n.path = base + n.path.slice(old.length);
      n.pkey = n.path.toLowerCase();
      const there = this.db.prepare('SELECT path FROM work_nodes WHERE project = ? AND pkey = ?').get(project, n.pkey);
      if (there) throw new BoardError(409, `${there.path} is in the work tree again. Move or delete it first, then restore.`);
    }
    const archived = this.fitNotes(project, rows.notes || []);
    for (const n of tree) this.putRow('work_nodes', n);
    for (const n of rows.notes || []) this.putRow('notes', n);
    for (const n of rows.node_runs || []) this.putRow('node_runs', n);
    return archived;
  },

  /** Bring a removed link back, if both ends are still there. */
  restoreLink(project, l) {
    const live = this.db.prepare('SELECT * FROM links WHERE project = ? AND id = ?').get(project, l.id);
    if (!live) throw new BoardError(404, `Link ${l.id} is gone for good`);
    for (const end of [live.from_ref, live.to_ref]) {
      if (this.refView(project, end).gone) throw new BoardError(409, `One end of link ${l.id} (${end}) isn't on the board any more. Restore it first.`);
    }
    const t = this.acceptedType(project, 'link', live.type);
    const dup = this.db.prepare('SELECT id FROM links WHERE project = ? AND type = ? AND removed_at IS NULL AND from_ref = ? AND to_ref = ?').get(project, live.type, live.from_ref, live.to_ref);
    if (dup) throw new BoardError(409, `That link is there again already (link ${dup.id}).`);
    if (t.spec.blocking && this.db.prepare('SELECT 1 FROM links WHERE project = ? AND type = ? AND removed_at IS NULL AND from_ref = ? AND to_ref = ?').get(project, live.type, live.to_ref, live.from_ref)) {
      throw new BoardError(409, `The other end ${live.type.replace(/-/g, ' ')} this one now; the two can't hold each other up. Remove that link first.`);
    }
    this.db.prepare('UPDATE links SET removed_at = NULL WHERE id = ?').run(live.id);
  },

  /** Insert a row as it was. Ids that other things point at are kept. */
  putRow(table, row) {
    const r = { ...row };
    if (!KEEP_IDS.has(table) && table !== 'node_runs' && 'id' in r) delete r.id;
    const cols = Object.keys(r);
    this.db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => r[c]));
  },

  /** Put restored things back in the search index. */
  reindex(project, rows) {
    for (const n of rows.notes || []) if (n.status === 'active') this.indexSearch(project, 'note', n.id, n.title, n.body);
    for (const d of rows.docs || []) this.indexSearch(project, 'doc', d.path, d.title, d.body);
    for (const w of rows.work_nodes || []) {
      const now = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(w.id);
      this.indexSearch(project, 'work', now.id, `${now.path} ${now.title}`, now.summary);
    }
    for (const p of rows.posts || []) {
      const t = this.db.prepare('SELECT title FROM threads WHERE id = ?').get(p.thread_id);
      if (t) this.indexSearch(project, 'post', p.id, t.title, p.text);
    }
  },

  /**
   * Delete something in the trash for good. People only. Links that pointed
   * at it are removed too, so nothing is left dormant.
   */
  purgeItem(project, id) {
    return this.tx(project, () => {
      const t = this.db.prepare('SELECT * FROM trash WHERE project = ? AND id = ?').get(project, Number(id));
      if (!t) throw new BoardError(404, `Nothing in the trash with id ${id}`);
      if (t.restored_at) throw new BoardError(409, `${t.ref} was restored; delete it again first`);
      const rows = JSON.parse(t.rows);
      const refs = [
        ...(rows.work_nodes || []).map((w) => `work:${w.id}`),
        ...(rows.notes || []).map((n) => `note:${n.id}`),
        ...(rows.threads || []).map((x) => `thread:${x.id}`),
      ];
      // A doc's links wait under its trash entry.
      for (const d of rows.docs || []) refs.push(`trashed:${t.id}:doc:${d.path}`);
      const at = this.stamp();
      const gone = this.db.prepare('UPDATE links SET removed_at = ? WHERE project = ? AND removed_at IS NULL AND (from_ref = ? OR to_ref = ?)');
      for (const ref of refs) gone.run(at, project, ref, ref);
      this.db.prepare('DELETE FROM trash WHERE id = ?').run(t.id);
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'item.purged',
        text: `${this.owner} deleted ${t.ref.replace(/^work:/, '')} for good`,
        data: { trash: t.id, kind: t.kind, ref: t.ref },
      });
      return { id: t.id, ref: t.ref, purged: true };
    });
  },
};

function publicTrash(t) {
  return {
    id: t.id,
    kind: t.kind,
    ref: t.ref,
    title: t.title,
    summary: t.summary,
    by: t.by,
    byOwner: t.by_kind === 'human',
    reason: t.reason,
    deletedAt: t.deleted_at,
    restoredAt: t.restored_at,
    restoredBy: t.restored_by,
  };
}

/** What a trash entry holds, as people read it. */
function trashContents(t, owner) {
  const rows = JSON.parse(t.rows);
  const who = (r) => (r.kind === 'human' ? owner : runLabel({ role: r.role, agent: r.agent }));
  return {
    work: (rows.work_nodes || []).map((w) => ({ path: w.path, title: w.title, status: w.status, summary: w.summary })),
    notes: (rows.notes || []).map((n) => ({ id: n.id, category: n.category, title: n.title, text: n.body, by: who(n), status: n.status })),
    threads: (rows.threads || []).map((x) => ({ id: x.id, channel: x.channel, title: x.title })),
    posts: (rows.posts || []).map((p) => ({ id: p.id, by: who(p), text: p.text, at: p.created_at })),
    docs: (rows.docs || []).map((d) => ({ path: d.path, title: d.title, body: d.body, by: who(d), version: d.version })),
    messages: (rows.messages || []).map((m) => ({ id: m.id, kind: m.kind, text: m.text, role: m.role })),
    links: (rows.links || []).map((l) => ({ id: l.id, type: l.type, from: l.from_ref, to: l.to_ref })),
  };
}

