// Declared types and links, as Store methods.
//
// The board assumes no workflow. It ships a few repeatable pieces and lets
// each board declare what its own things are:
//
// Item types: what a spot in the work tree is (a ticket, a release, an
// investigation...), with the statuses it moves through, which of those count
// as closed, and any fields it carries. Once declared, the board enforces
// them: an item of that type only takes its statuses and fields. Items with no
// type move through open, done and archived. No item types are built in.
//
// Link types: how two things relate (blocks, depends on, relates to...), with
// the name read from the other end and whether one end holds the other up.
// Four starter link types come with every board; the owner can switch any of
// them off, and add more.
//
// Agents propose types; the owner accepts or declines, as with categories.
//
// Links join any two things on the board: work items, notes, threads (asks
// included) and library docs, and read both ways.

import { BoardError, runLabel } from './store.js';
import { checkWorkPath } from './memory.js';

export const DECLARED_SCHEMA = `
CREATE TABLE IF NOT EXISTS types (
  project TEXT NOT NULL,
  family TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  spec TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  proposed_by TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  PRIMARY KEY (project, family, name)
);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  type TEXT NOT NULL,
  from_ref TEXT NOT NULL,
  to_ref TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  by TEXT NOT NULL,
  run_id TEXT,
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE INDEX IF NOT EXISTS links_from ON links(project, from_ref);
CREATE INDEX IF NOT EXISTS links_to ON links(project, to_ref);
`;

export const FAMILIES = ['item', 'link'];
export const FIELD_TYPES = ['text', 'number', 'date', 'choice', 'url'];
export const MAX_TYPES = 40;
const MAX_STATUSES = 12;
const MAX_FIELDS = 12;

/** Items with no type. */
export const UNTYPED = { statuses: ['open', 'done'], closed: ['done'], fields: [] };

/** Link types every board starts with. The owner can switch any of them off. */
export const STARTER_LINK_TYPES = [
  ['blocks', 'blocked by', 'to', 'This has to be done before the other can go on.'],
  ['depends-on', 'needed by', 'from', 'This needs the other before it can go on.'],
  ['relates-to', 'relates to', '', 'These are connected; worth reading together.'],
  ['decided-in', 'decides', '', 'This was settled in the other: a thread, a doc or a decision note.'],
].map(([name, inverse, blocking, description]) => ({ family: 'link', name, description, spec: { inverse, blocking }, status: 'accepted', starter: true }));

const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const oneLine = (s, max) => clean(s, max).replace(/\s+/g, ' ');

/** A type, status or field name: lowercase letters, numbers and -, up to 32. */
export function checkSlug(v, what = 'name') {
  if (typeof v !== 'string') throw new BoardError(400, `${what} must be a string`);
  const s = v.trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(s)) throw new BoardError(400, `${what} "${v}" uses lowercase letters, numbers and - (up to 32), like "in-review"`);
  return s;
}

export function checkFamily(v) {
  const f = String(v ?? '').trim().toLowerCase().replace(/-type$/, '');
  if (!FAMILIES.includes(f)) throw new BoardError(400, 'family is "item" (a kind of work item) or "link" (a kind of link)');
  return f;
}

const list = (v, what) => {
  if (v === undefined || v === null || v === '') return [];
  if (typeof v === 'string') v = v.split(',');
  if (!Array.isArray(v)) throw new BoardError(400, `${what} must be a list`);
  return v;
};

/** Check and tidy an item type's statuses and fields. */
export function checkItemSpec({ statuses, closed, fields } = {}) {
  const st = [...new Set(list(statuses, 'statuses').map((s) => checkSlug(s, 'status')))];
  if (!st.length) throw new BoardError(400, 'statuses are required: the steps this type moves through, like "todo, doing, done"');
  if (st.length > MAX_STATUSES) throw new BoardError(400, `at most ${MAX_STATUSES} statuses`);
  if (st.includes('archived')) throw new BoardError(400, '"archived" is always there for hiding an item; leave it out');
  let cl = [...new Set(list(closed, 'closed').map((s) => checkSlug(s, 'status')))];
  if (!cl.length) cl = [st[st.length - 1]];
  for (const c of cl) if (!st.includes(c)) throw new BoardError(400, `closed status "${c}" isn't one of the statuses`);
  if (cl.length === st.length) throw new BoardError(400, 'at least one status has to be open');
  const fl = list(fields, 'fields').map((f) => {
    if (typeof f === 'string') {
      // "severity: choice low|medium|high", "url: url", "due: date"
      const m = f.match(/^\s*([^:]+?)\s*(?::\s*(\w+)\s*(.*))?$/);
      f = { name: m?.[1], type: m?.[2] || 'text', choices: m?.[3] ? m[3].split(/[|,]/) : undefined };
    }
    if (!f || typeof f !== 'object') throw new BoardError(400, 'each field is {name, type, choices?}');
    const name = checkSlug(f.name ?? '', 'field');
    const type = String(f.type ?? 'text').trim().toLowerCase();
    if (!FIELD_TYPES.includes(type)) throw new BoardError(400, `field "${name}": type is one of ${FIELD_TYPES.join(', ')}`);
    const out = { name, type };
    if (type === 'choice') {
      const ch = [...new Set(list(f.choices, 'choices').map((c) => oneLine(c, 40)).filter(Boolean))];
      if (!ch.length || ch.length > 20) throw new BoardError(400, `field "${name}": a choice needs 1 to 20 choices`);
      out.choices = ch;
    }
    return out;
  });
  if (fl.length > MAX_FIELDS) throw new BoardError(400, `at most ${MAX_FIELDS} fields`);
  if (new Set(fl.map((f) => f.name)).size !== fl.length) throw new BoardError(400, 'field names must differ');
  return { statuses: st, closed: cl, fields: fl };
}

/** Check and tidy a link type's other-end name and blocking. */
export function checkLinkSpec({ inverse, blocking } = {}) {
  const inv = oneLine(inverse, 40).toLowerCase();
  if (!inv) throw new BoardError(400, 'inverse is required: how the link reads from the other end, like "blocked by" for "blocks"');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} -]*$/u.test(inv)) throw new BoardError(400, 'inverse uses letters, numbers, spaces and -');
  const b = String(blocking ?? '').trim().toLowerCase();
  if (!['', 'to', 'from', 'none'].includes(b)) throw new BoardError(400, 'blocking is "to" (this end holds the other up), "from" (the other end holds this one up) or ""');
  return { inverse: inv, blocking: b === 'none' ? '' : b };
}

/** One field value, checked against its declaration. */
/** The first stored field value a spec can't hold: [name, why], or [null]. */
function badField(spec, fields) {
  for (const [k, v] of Object.entries(fields)) {
    const f = spec.fields.find((x) => x.name === k);
    if (!f) return [k, 'not a field any more'];
    try {
      checkFieldValue(f, v);
    } catch (e) {
      return [k, `${JSON.stringify(v)} isn't a ${f.type === 'choice' ? 'choice' : f.type}`];
    }
  }
  return [null];
}

function checkFieldValue(f, v) {
  if (v === null || v === '') return null;
  if (f.type === 'number') {
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    if (!Number.isFinite(n)) throw new BoardError(400, `field "${f.name}" is a number`);
    return n;
  }
  const s = oneLine(v, 500);
  if (f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new BoardError(400, `field "${f.name}" is a date, like 2026-12-07`);
  if (f.type === 'choice' && !f.choices.includes(s)) throw new BoardError(400, `field "${f.name}" is one of: ${f.choices.join(', ')}`);
  if (f.type === 'url' && !/^https?:\/\/\S+$/i.test(s)) throw new BoardError(400, `field "${f.name}" is a web address starting http:// or https://`);
  return s;
}

/**
 * A thing a link can point at: "lantern/LAN-1" (a work item), "note:12",
 * "thread:5" (or "ask:5"), "doc:design/gate.md". Returns {kind, id}.
 */
export function parseRef(v) {
  if (typeof v !== 'string' || !v.trim()) throw new BoardError(400, 'say what to link: a work path like "lantern/LAN-1", or note:12, thread:5, doc:design/gate.md');
  const s = v.trim();
  const m = s.match(/^(work|note|thread|ask|doc):(.+)$/i);
  if (!m) return { kind: 'work', id: s.replace(/^work\//, '') };
  const kind = m[1].toLowerCase() === 'ask' ? 'thread' : m[1].toLowerCase();
  let id = m[2].trim();
  if (kind === 'note' || kind === 'thread') {
    id = id.replace(/^#/, '');
    if (!/^\d+$/.test(id)) throw new BoardError(400, `${kind}:${id} needs a number, like ${kind}:12`);
  }
  if (kind === 'doc') id = id.replace(/^library\//, '');
  return { kind, id };
}

export const declaredMethods = {
  // ---- types ---------------------------------------------------------------

  /** Every declared type of a family: starters, then the board's own. */
  types(project, family) {
    const rows = this.db.prepare('SELECT * FROM types WHERE project = ? AND family = ? ORDER BY created_at, rowid').all(project, family);
    const own = rows.map((t) => ({
      family: t.family,
      name: t.name,
      description: t.description,
      spec: JSON.parse(t.spec || '{}'),
      status: t.status,
      starter: false,
      proposedBy: t.proposed_by,
      reason: t.reason,
      createdAt: t.created_at,
      decidedAt: t.decided_at,
    }));
    const starters = family === 'link' ? STARTER_LINK_TYPES : [];
    // A starter the owner switched off has a row of its own, which wins.
    const out = [...starters.filter((s) => !own.some((o) => o.name === s.name)).map((s) => ({ ...s, spec: { ...s.spec } })), ...own.map((o) => ({ ...o, starter: starters.some((s) => s.name === o.name) }))];
    if (family === 'item') {
      const counts = new Map(this.db.prepare(`SELECT kind, COUNT(*) AS n FROM work_nodes WHERE project = ? AND kind != '' GROUP BY kind`).all(project).map((r) => [r.kind, r.n]));
      return out.map((t) => ({ ...t, uses: counts.get(t.name) || 0 }));
    }
    const counts = new Map(this.db.prepare('SELECT type, COUNT(*) AS n FROM links WHERE project = ? AND removed_at IS NULL GROUP BY type').all(project).map((r) => [r.type, r.n]));
    return out.map((t) => ({ ...t, uses: counts.get(t.name) || 0 }));
  },

  type(project, family, name) {
    return this.types(project, family).find((t) => t.name === name) || null;
  },

  /** An accepted type, or an error that lists the ones there are. */
  acceptedType(project, family, name) {
    const t = this.type(project, family, name);
    if (t && t.status === 'accepted') return t;
    const ok = this.types(project, family).filter((x) => x.status === 'accepted').map((x) => x.name);
    const what = family === 'item' ? 'item type' : 'link type';
    throw new BoardError(400, `${t ? `"${name}" is ${t.status === 'proposed' ? 'waiting on ' + this.owner : t.status}` : `No ${what} "${name}"`}. ${ok.length ? `Declared: ${ok.join(', ')}.` : 'None are declared yet.'} Or propose one.`);
  },

  /**
   * Declare a type. An agent's waits for the owner; the owner's is accepted at
   * once. The owner can also re-declare one of theirs, as long as every item
   * already of that type stays valid.
   * @param {{runId?: string, family: string, name: string, description?: string, reason?: string, statuses?, closed?, fields?, inverse?, blocking?}} p
   */
  declareType(project, p) {
    const family = checkFamily(p.family);
    const name = checkSlug(p.name ?? '', 'name');
    const description = oneLine(p.description, 300);
    if (!description) throw new BoardError(400, 'description is required: one line on what this type is for');
    const spec = family === 'item' ? checkItemSpec(p) : checkLinkSpec(p);
    const reason = oneLine(p.reason, 300);
    return this.tx(project, () => {
      const run = p.runId ? this.openRun(project, p.runId) : null;
      const existing = this.type(project, family, name);
      const what = family === 'item' ? 'item type' : 'link type';
      if (existing && run) {
        if (existing.status === 'declined') throw new BoardError(409, `"${name}" was declined. Use one of the declared ${what}s.`);
        throw new BoardError(409, `"${name}" already exists (${existing.status}).${existing.status === 'proposed' ? ` It's waiting on ${this.owner}.` : ''}`);
      }
      if (existing?.status === 'accepted' && family === 'item') {
        const items = this.db.prepare('SELECT path, status, fields FROM work_nodes WHERE project = ? AND kind = ?').all(project, name);
        const bad = items.filter((w) => w.status !== 'archived' && !spec.statuses.includes(w.status));
        if (bad.length) throw new BoardError(409, `${bad.length} item${bad.length === 1 ? ' is' : 's are'} in a status this leaves out (${bad[0].path}: ${bad[0].status}). Move them first.`);
        for (const w of items) {
          const [k, why] = badField(spec, JSON.parse(w.fields || '{}'));
          if (k) throw new BoardError(409, `${w.path} has a ${k} this leaves out (${why}). Change or clear it first.`);
        }
      }
      if (run && this.db.prepare(`SELECT COUNT(*) AS n FROM types WHERE project = ? AND family = ? AND status != 'declined'`).get(project, family).n >= MAX_TYPES) {
        throw new BoardError(409, `This board has ${MAX_TYPES} ${what}s already. Use one of them.`);
      }
      const at = this.stamp();
      this.db
        .prepare(
          `INSERT INTO types (project, family, name, description, spec, status, proposed_by, reason, created_at, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (project, family, name) DO UPDATE SET description = excluded.description, spec = excluded.spec,
             status = excluded.status, decided_at = excluded.decided_at`,
        )
        .run(project, family, name, description, JSON.stringify(spec), run ? 'proposed' : 'accepted', run ? runLabel(run) : this.owner, reason, at, run ? null : at);
      const fitted = !run && family === 'item' && existing?.status !== 'accepted' ? this.fitItems(project, name, spec) : 0;
      this.addEvent(project, {
        actor: run ? run.role : this.owner,
        actorKind: run ? 'agent' : 'human',
        runId: run?.id,
        kind: run ? 'type.proposed' : 'type.declared',
        text: run ? `${runLabel(run)} proposed an ${what} "${name}": ${description}` : `${this.owner} ${existing?.status === 'accepted' ? 'changed' : 'declared'} the ${what} "${name}"${fitted ? `, moving ${fitted} item${fitted === 1 ? '' : 's'} already called that onto its statuses` : ''}`,
        data: { family, name },
      });
      return this.type(project, family, name);
    });
  },

  /** The owner accepts or declines a proposed type, or switches a starter off or back on. */
  decideType(project, family, name, accept) {
    family = checkFamily(family);
    name = checkSlug(name, 'name');
    return this.tx(project, () => {
      const t = this.type(project, family, name);
      if (!t) throw new BoardError(404, `No ${family} type "${name}"`);
      const status = accept ? 'accepted' : 'declined';
      if (t.status === status) return t;
      if (!accept && t.uses && t.status === 'accepted') {
        throw new BoardError(409, `"${name}" is in use (${t.uses} ${family === 'item' ? 'item' : 'link'}${t.uses === 1 ? '' : 's'}). ${family === 'item' ? 'Change their type' : 'Remove them'} first.`);
      }
      const at = this.stamp();
      const starter = STARTER_LINK_TYPES.find((s) => s.family === family && s.name === name);
      const row = this.db.prepare('SELECT spec FROM types WHERE project = ? AND family = ? AND name = ?').get(project, family, name);
      if (starter && accept && row && row.spec === JSON.stringify(starter.spec)) this.db.prepare('DELETE FROM types WHERE project = ? AND family = ? AND name = ?').run(project, family, name);
      else if (starter && !this.db.prepare('SELECT 1 FROM types WHERE project = ? AND family = ? AND name = ?').get(project, family, name)) {
        this.db
          .prepare('INSERT INTO types (project, family, name, description, spec, status, proposed_by, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(project, family, name, starter.description, JSON.stringify(starter.spec), status, '', at, at);
      } else this.db.prepare('UPDATE types SET status = ?, decided_at = ? WHERE project = ? AND family = ? AND name = ?').run(status, at, project, family, name);
      const fitted = accept && family === 'item' ? this.fitItems(project, name, t.spec) : 0;
      this.addEvent(project, {
        actor: this.owner,
        actorKind: 'human',
        kind: 'type.decided',
        text: `${this.owner} ${accept ? (starter ? 'switched on' : 'accepted') : starter ? 'switched off' : 'declined'} the ${family} type "${name}"${fitted ? `, moving ${fitted} item${fitted === 1 ? '' : 's'} already called that onto its statuses` : ''}`,
        data: { family, name, status },
      });
      return this.type(project, family, name);
    });
  },

  // ---- item types on work items ----------------------------------------------

  /**
   * Items can carry a kind before it's declared (from an older board, or an
   * agent's proposal). When the type becomes real, move each onto its
   * statuses, keeping whether it was closed, and drop field values it can't hold.
   * Returns how many changed.
   */
  fitItems(project, name, spec, before) {
    const was = before?.closed ? before : UNTYPED;
    let n = 0;
    for (const w of this.db.prepare('SELECT id, status, fields FROM work_nodes WHERE project = ? AND kind = ?').all(project, name)) {
      let status = w.status;
      if (status !== 'archived' && !spec.statuses.includes(status)) {
        const closed = was.closed.includes(status) || ['done', 'dropped', 'closed'].includes(status);
        status = closed ? spec.closed[0] : spec.statuses.find((x) => !spec.closed.includes(x));
      }
      const old = JSON.parse(w.fields || '{}');
      const fields = {};
      for (const [k, v] of Object.entries(old)) if (!badField(spec, { [k]: v })[0]) fields[k] = v;
      if (status !== w.status || JSON.stringify(fields) !== JSON.stringify(old)) {
        this.db.prepare('UPDATE work_nodes SET status = ?, fields = ? WHERE id = ?').run(status, JSON.stringify(fields), w.id);
        n++;
      }
    }
    return n;
  },

  /** The statuses, closed statuses and fields a work item of this kind takes. */
  itemSpec(project, kind) {
    if (!kind) return UNTYPED;
    const t = this.type(project, 'item', kind);
    return t && t.status === 'accepted' ? t.spec : UNTYPED;
  },

  isClosed(project, w) {
    return w.status === 'archived' || this.itemSpec(project, w.kind).closed.includes(w.status);
  },

  /** Check a kind, status and fields for a work item; returns what to store. */
  checkItem(project, w, { kind, status, fields }) {
    const out = {};
    let nextKind = w ? w.kind : '';
    if (kind !== undefined) {
      nextKind = kind === null || kind === '' ? '' : this.acceptedType(project, 'item', checkSlug(kind, 'kind')).name;
      out.kind = nextKind;
    }
    const spec = this.itemSpec(project, nextKind);
    if (status !== undefined) {
      const s = checkSlug(String(status), 'status');
      if (s !== 'archived' && !spec.statuses.includes(s)) {
        throw new BoardError(400, `${nextKind ? `A ${nextKind}` : 'An item with no type'} is one of: ${[...spec.statuses, 'archived'].join(', ')}`);
      }
      out.status = s;
    } else if (w && kind !== undefined && w.status !== 'archived' && !spec.statuses.includes(w.status)) {
      // A new type: carry the status over by closed-ness.
      out.status = this.isClosed(project, w) ? spec.closed[0] : spec.statuses[0];
    } else if (!w) out.status = spec.statuses[0];
    const old = w ? JSON.parse(w.fields || '{}') : {};
    const next = Object.fromEntries(Object.entries(old).filter(([k, v]) => !badField(spec, { [k]: v })[0]));
    if (fields !== undefined && fields !== null) {
      if (typeof fields !== 'object' || Array.isArray(fields)) throw new BoardError(400, 'fields is an object, like {"severity": "high"}');
      for (const [k, v] of Object.entries(fields)) {
        const f = spec.fields.find((x) => x.name === k);
        if (!f) {
          throw new BoardError(400, spec.fields.length ? `"${k}" isn't a field of ${nextKind}. Its fields: ${spec.fields.map((x) => x.name).join(', ')}` : `${nextKind ? `A ${nextKind}` : 'An item with no type'} has no fields`);
        }
        const val = checkFieldValue(f, v);
        if (val === null) delete next[k];
        else next[k] = val;
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(old)) out.fields = JSON.stringify(next);
    return out;
  },

  // ---- links ---------------------------------------------------------------

  /** Turn a ref into the stored key ("work:12", "note:4", ...) and a short view of it. Throws if it isn't there. */
  resolveRef(project, ref) {
    const r = typeof ref === 'string' ? parseRef(ref) : ref;
    if (r.kind === 'work') {
      const w = this.nodeRow(project, checkWorkPath(String(r.id)));
      if (!w) throw new BoardError(404, `Nothing at ${r.id} in the work tree. Start work on it or add it first.`);
      return { key: `work:${w.id}`, ...this.refView(project, `work:${w.id}`) };
    }
    if (r.kind === 'note') {
      const n = this.db.prepare('SELECT id FROM notes WHERE project = ? AND id = ?').get(project, Number(r.id));
      if (!n) throw new BoardError(404, `No note ${r.id}`);
      return { key: `note:${n.id}`, ...this.refView(project, `note:${n.id}`) };
    }
    if (r.kind === 'thread') {
      this.threadRow(project, r.id);
      return { key: `thread:${Number(r.id)}`, ...this.refView(project, `thread:${Number(r.id)}`) };
    }
    const d = this.db.prepare('SELECT path FROM docs WHERE project = ? AND path = ?').get(project, String(r.id));
    if (!d) throw new BoardError(404, `No doc ${r.id} in the library`);
    return { key: `doc:${d.path}`, ...this.refView(project, `doc:${d.path}`) };
  },

  /** What a stored ref points at now: kind, a ref to show, a title, and whether it's open (null if that doesn't apply). */
  refView(project, key) {
    const i = key.indexOf(':');
    const kind = key.slice(0, i);
    const id = key.slice(i + 1);
    if (kind === 'work') {
      const w = this.db.prepare('SELECT * FROM work_nodes WHERE id = ?').get(Number(id));
      if (!w) return { kind, ref: key, title: '(gone)', open: null, gone: true };
      return { kind, ref: w.path, path: w.path, title: w.title, status: w.status, itemType: w.kind, open: !this.isClosed(project, w) };
    }
    if (kind === 'note') {
      const n = this.db.prepare('SELECT * FROM notes WHERE id = ?').get(Number(id));
      if (!n) return { kind, ref: key, title: '(gone)', open: null, gone: true };
      const text = n.title || n.body.replace(/\s+/g, ' ');
      const on = n.node_id ? this.db.prepare('SELECT path FROM work_nodes WHERE id = ?').get(n.node_id)?.path : null;
      return { kind, ref: `note:${n.id}`, id: n.id, on, title: text.length > 80 ? text.slice(0, 79) + '…' : text, category: n.category, status: n.status, open: null };
    }
    if (kind === 'thread') {
      const t = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(Number(id));
      if (!t) return { kind, ref: key, title: '(gone)', open: null, gone: true };
      // An ask is open while it waits on the owner; a plain thread while it's open.
      const open = t.needs_status ? t.needs_status === 'waiting' : t.status === 'open';
      return { kind, ref: `thread:${t.id}`, id: t.id, title: t.title, channel: t.channel, ask: Boolean(t.needs_status), open };
    }
    // A deleted doc's links wait under its trash entry, so a new doc at that path doesn't pick them up.
    if (kind === 'trashed') return { kind: 'doc', ref: key, title: '(in the trash)', open: null, gone: true };
    const d = this.db.prepare('SELECT path, title FROM docs WHERE project = ? AND path = ?').get(project, id);
    return d ? { kind: 'doc', ref: `doc:${d.path}`, path: d.path, title: d.title, open: null } : { kind: 'doc', ref: key, title: '(gone)', open: null, gone: true };
  },

  /**
   * Link two things: "from <type> to", like "LAN-219 blocks LAN-237". Agents
   * link as their run; with no run, it's the owner.
   * @param {{runId?: string, from: string, type: string, to: string, note?: string}} p
   */
  addLink(project, { runId, from, type, to, note }) {
    const name = checkSlug(String(type ?? ''), 'type');
    note = oneLine(note, 300);
    return this.tx(project, () => {
      const run = runId ? this.openRun(project, runId) : null;
      const t = this.acceptedType(project, 'link', name);
      const a = this.resolveRef(project, from);
      const b = this.resolveRef(project, to);
      if (a.key === b.key) throw new BoardError(400, "A thing can't be linked to itself");
      const dup = this.db
        .prepare('SELECT id FROM links WHERE project = ? AND type = ? AND removed_at IS NULL AND ((from_ref = ? AND to_ref = ?) OR (? = 1 AND from_ref = ? AND to_ref = ?))')
        .get(project, t.name, a.key, b.key, t.spec.inverse === t.name.replace(/-/g, ' ') ? 1 : 0, b.key, a.key);
      if (dup) return this.link(project, dup.id);
      if (t.spec.blocking && this.db.prepare('SELECT 1 FROM links WHERE project = ? AND type = ? AND removed_at IS NULL AND from_ref = ? AND to_ref = ?').get(project, t.name, b.key, a.key)) {
        throw new BoardError(409, `${b.ref} already ${t.name.replace(/-/g, ' ')} ${a.ref}; the two can't hold each other up.`);
      }
      const by = run ? runLabel(run) : this.owner;
      const r = this.db
        .prepare('INSERT INTO links (project, type, from_ref, to_ref, note, kind, by, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(project, t.name, a.key, b.key, note, run ? 'agent' : 'human', by, run?.id ?? null, this.stamp());
      this.addEvent(project, {
        actor: run ? run.role : this.owner,
        actorKind: run ? 'agent' : 'human',
        runId: run?.id,
        kind: 'link.added',
        text: `${by} linked ${a.ref} ${t.name.replace(/-/g, ' ')} ${b.ref}`,
        data: { link: Number(r.lastInsertRowid) },
      });
      return this.link(project, Number(r.lastInsertRowid));
    });
  },

  link(project, id) {
    const l = this.db.prepare('SELECT * FROM links WHERE project = ? AND id = ?').get(project, Number(id));
    if (!l) throw new BoardError(404, `No link ${id}`);
    return { id: l.id, type: l.type, from: this.refView(project, l.from_ref), to: this.refView(project, l.to_ref), note: l.note, by: l.by, fromOwner: l.kind === 'human', at: l.created_at, removedAt: l.removed_at };
  },

  /** Remove a link. Agents can't remove the owner's. It's kept in the trash, so it can be put back. */
  removeLink(project, id, { runId, reason } = {}) {
    return this.tx(project, () => {
      const run = runId ? this.openRun(project, runId) : null;
      const l = this.db.prepare('SELECT * FROM links WHERE project = ? AND id = ?').get(project, Number(id));
      if (!l) throw new BoardError(404, `No link ${id}`);
      if (l.removed_at) return this.link(project, l.id);
      if (run && l.kind === 'human') throw new BoardError(403, `Link ${l.id} is ${this.owner}'s; agents can't remove it.`);
      if (run && this.ownerEdited(project, `link:${l.id}`)) throw new BoardError(403, `${this.owner} edited link ${l.id}, so it's theirs now; agents can't remove it.`);
      this.db.prepare('UPDATE links SET removed_at = ? WHERE id = ?').run(this.stamp(), l.id);
      const by = run ? runLabel(run) : this.owner;
      this.trashLink(project, l, { by, actorKind: run ? 'agent' : 'human', runId: run?.id }, reason);
      const v = this.link(project, l.id);
      this.addEvent(project, {
        actor: run ? run.role : this.owner,
        actorKind: run ? 'agent' : 'human',
        runId: run?.id,
        kind: 'link.removed',
        text: `${by} removed the link ${v.from.ref} ${l.type.replace(/-/g, ' ')} ${v.to.ref}`,
        data: { link: l.id },
      });
      return v;
    });
  },

  /**
   * Every live link touching one thing, read from its side: the link's name
   * from this end ("blocks" or "blocked by"), the other end, and whether the
   * other end holds this one up right now.
   */
  linksOf(project, key) {
    const types = new Map(this.types(project, 'link').map((t) => [t.name, t]));
    const rows = this.db.prepare('SELECT * FROM links WHERE project = ? AND removed_at IS NULL AND (from_ref = ? OR to_ref = ?) ORDER BY id').all(project, key, key);
    // A link to something in the trash lies dormant until it's restored.
    return rows.flatMap((l) => {
      const out = l.from_ref === key;
      const t = types.get(l.type);
      const spec = t?.spec || { inverse: l.type, blocking: '' };
      const other = this.refView(project, out ? l.to_ref : l.from_ref);
      if (other.gone) return [];
      // "to": the from end holds the to end up. "from": the to end holds the from end up.
      const heldUp = (spec.blocking === 'to' && !out) || (spec.blocking === 'from' && out);
      const holdsUp = (spec.blocking === 'to' && out) || (spec.blocking === 'from' && !out);
      return [{
        id: l.id,
        type: l.type,
        label: out ? l.type.replace(/-/g, ' ') : spec.inverse,
        out,
        other,
        note: l.note,
        by: l.by,
        fromOwner: l.kind === 'human',
        at: l.created_at,
        waitsOnIt: heldUp,
        holdsItUp: holdsUp,
        blocking: heldUp && other.open === true,
      }];
    });
  },

  /** Links for a ref given the way people type it. */
  linksFor(project, ref) {
    return this.linksOf(project, this.resolveRef(project, ref).key);
  },
};
