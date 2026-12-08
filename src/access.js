// Who gets in: people sign in, agents use keys. See docs/ACCESS.md.
//
// Everything here lives in the board's own SQLite file, next to the boards:
//
//   people          someone who signs in on the page. The first is the admin.
//   signin_links    a one-time code that turns into a session: 15 minutes, one use.
//   sessions        a signed-in browser, for 30 days. The cookie holds the secret.
//   keys            what agents send in a header. Each reaches some boards, or all.
//   access_settings small values, like the board's public address.
//
// Secrets (codes, session cookies, keys) are random, shown once, and stored only
// as SHA-256 hashes. Being 256-bit random values, they're looked up by hash.

import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, existsSync } from 'node:fs';
import { BoardError } from './errors.js';
import { hashToken } from './auth.js';

export const LINK_MINUTES = 15;
export const SESSION_DAYS = 30;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const BOARD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TOUCH_MS = 60_000; // how often a session's "last seen" is written

export const ACCESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  admin INTEGER NOT NULL DEFAULT 0,
  boards TEXT NOT NULL DEFAULT '"*"',
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signin_links (
  hash TEXT PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created TEXT NOT NULL,
  expires TEXT NOT NULL,
  used TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  expires TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS keys (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  hash TEXT NOT NULL UNIQUE,
  boards TEXT NOT NULL DEFAULT '"*"',
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS access_settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const secret = (prefix) => `${prefix}_${randomBytes(32).toString('base64url')}`;
const later = (from, ms) => new Date(from.getTime() + ms).toISOString();

/** "*" or a list of board names, from what a caller gave. */
export function checkBoards(boards) {
  if (boards === undefined || boards === '*' || (Array.isArray(boards) && (!boards.length || boards.includes('*')))) return '*';
  if (!Array.isArray(boards) || boards.some((b) => typeof b !== 'string' || !BOARD.test(b.trim())))
    throw new BoardError(400, 'boards is "*" or a list of board names (letters, numbers, - and _)');
  return [...new Set(boards.map((b) => b.trim()))];
}

function checkName(name, what) {
  const n = String(name ?? '').trim();
  if (!NAME.test(n)) throw new BoardError(400, `Name the ${what} with letters, numbers, _ . and - (up to 64, starting with a letter or number)`);
  return n;
}

const personOut = (p) => p && { id: p.id, name: p.name, admin: !!p.admin, boards: JSON.parse(p.boards), created: p.created };
const keyOut = (k) => ({ name: k.name, boards: JSON.parse(k.boards), created: k.created });

/** Mixed into Store, and into AccessDb for the command line. Needs this.db and this.now(). */
export const accessMethods = {
  // ---- settings
  setting(name) {
    return this.db.prepare('SELECT value FROM access_settings WHERE name = ?').get(name)?.value ?? '';
  },
  setSetting(name, value) {
    if (value === '' || value === null || value === undefined) this.db.prepare('DELETE FROM access_settings WHERE name = ?').run(name);
    else this.db.prepare('INSERT INTO access_settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(name, String(value));
  },

  // ---- people
  people() {
    return this.db.prepare('SELECT * FROM people ORDER BY id').all().map(personOut);
  },
  person(name) {
    return personOut(this.db.prepare('SELECT * FROM people WHERE name = ?').get(String(name ?? '').trim()));
  },
  /** The person with this name, made if new. The first person is the admin, with every board. */
  ensurePerson(name) {
    const n = checkName(name, 'person');
    const found = this.person(n);
    if (found) return found;
    const first = !this.db.prepare('SELECT 1 FROM people LIMIT 1').get();
    // Until team mode, everyone made on the server's own command line is an admin for every board.
    this.db.prepare('INSERT INTO people (name, admin, boards, created) VALUES (?, ?, ?, ?)').run(n, 1, '"*"', this.now().toISOString());
    if (first && !this.setting('owner_name')) this.setSetting('owner_name', n);
    return this.person(n);
  },

  // ---- sign-in links
  /** A one-time sign-in code for a person: works once, for LINK_MINUTES. */
  makeSignInLink(name) {
    const person = this.person(name);
    if (!person) throw new BoardError(404, `No one is named ${name}`);
    const code = secret('sgn');
    const now = this.now();
    const expires = later(now, LINK_MINUTES * 60_000);
    this.db.prepare('DELETE FROM signin_links WHERE expires < ? OR used IS NOT NULL').run(now.toISOString());
    this.db.prepare('INSERT INTO signin_links (hash, person_id, created, expires) VALUES (?, ?, ?, ?)').run(hashToken(code), person.id, now.toISOString(), expires);
    return { code, expires, person: person.name };
  },
  /** Use a code: on success, a new session (its secret is shown once). null for a wrong, used or old code. */
  redeemSignInLink(code, { label = '' } = {}) {
    if (typeof code !== 'string' || !code) return null;
    const now = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const link = this.db.prepare('SELECT * FROM signin_links WHERE hash = ?').get(hashToken(code));
      if (!link || link.used || link.expires <= now.toISOString()) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.db.prepare('UPDATE signin_links SET used = ? WHERE hash = ?').run(now.toISOString(), link.hash);
      const out = this.startSession(link.person_id, label);
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  },

  // ---- sessions
  startSession(personId, label = '') {
    const value = secret('ses');
    const id = randomBytes(6).toString('base64url');
    const now = this.now();
    const expires = later(now, SESSION_DAYS * 86_400_000);
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(now.toISOString());
    this.db
      .prepare('INSERT INTO sessions (id, hash, person_id, label, created, last_seen, expires) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, hashToken(value), personId, String(label).slice(0, 80), now.toISOString(), now.toISOString(), expires);
    const person = personOut(this.db.prepare('SELECT * FROM people WHERE id = ?').get(personId));
    return { value, id, expires, person };
  },
  /** The person behind a session cookie, or null when it's wrong, ended or expired. */
  sessionFor(value) {
    if (typeof value !== 'string' || !value) return null;
    const now = this.now();
    const s = this.db.prepare('SELECT * FROM sessions WHERE hash = ?').get(hashToken(value));
    if (!s || s.expires <= now.toISOString()) return null;
    if (now.getTime() - new Date(s.last_seen).getTime() > TOUCH_MS) this.db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(now.toISOString(), s.id);
    const person = personOut(this.db.prepare('SELECT * FROM people WHERE id = ?').get(s.person_id));
    return person && { session: s.id, person };
  },
  sessions(personId) {
    const now = this.now().toISOString();
    return this.db
      .prepare('SELECT id, label, created, last_seen, expires FROM sessions WHERE person_id = ? AND expires > ? ORDER BY last_seen DESC')
      .all(personId, now)
      .map((s) => ({ id: s.id, label: s.label, created: s.created, lastSeen: s.last_seen, expires: s.expires }));
  },
  /** Sign one browser out. Only the person's own sessions. */
  endSession(personId, id) {
    const r = this.db.prepare('DELETE FROM sessions WHERE person_id = ? AND id = ?').run(personId, String(id));
    if (!r.changes) throw new BoardError(404, 'No such signed-in browser');
  },
  /** Sign every browser of a person out. */
  endSessions(name) {
    const person = this.person(name);
    if (!person) throw new BoardError(404, `No one is named ${name}`);
    return this.db.prepare('DELETE FROM sessions WHERE person_id = ?').run(person.id).changes;
  },

  // ---- keys (agents only)
  keys() {
    return this.db.prepare('SELECT * FROM keys ORDER BY name').all().map(keyOut);
  },
  /** The key behind a secret, as a caller, or null. */
  keyFor(value) {
    if (typeof value !== 'string' || !value) return null;
    const k = this.db.prepare('SELECT * FROM keys WHERE hash = ?').get(hashToken(value));
    return k ? keyOut(k) : null;
  },
  /** Make a key and return its secret once. */
  addKey({ name, boards = '*' }) {
    const n = checkName(name, 'key');
    if (this.db.prepare('SELECT 1 FROM keys WHERE name = ?').get(n)) throw new BoardError(409, `There's already a key named ${n}. Rotate it to replace it.`);
    const token = secret('brd');
    this.db.prepare('INSERT INTO keys (name, hash, boards, created) VALUES (?, ?, ?, ?)').run(n, hashToken(token), JSON.stringify(checkBoards(boards)), this.now().toISOString());
    return { key: keyOut(this.db.prepare('SELECT * FROM keys WHERE name = ?').get(n)), token };
  },
  /** Add a key whose secret is already hashed (importing an old tokens file, and tests). */
  importKey({ name, hash, boards = '*', created = '' }) {
    const n = checkName(name, 'key');
    if (!/^[0-9a-f]{64}$/.test(hash || '')) throw new BoardError(400, `Key ${n}: hash must be 64 hex characters`);
    if (this.db.prepare('SELECT 1 FROM keys WHERE name = ?').get(n)) return false;
    this.db.prepare('INSERT INTO keys (name, hash, boards, created) VALUES (?, ?, ?, ?)').run(n, hash, JSON.stringify(checkBoards(boards)), created || this.now().toISOString());
    return true;
  },
  /** A new secret for a key, keeping its boards. The old one stops working at once. */
  rotateKey(name) {
    const token = secret('brd');
    const r = this.db.prepare('UPDATE keys SET hash = ?, created = ? WHERE name = ?').run(hashToken(token), this.now().toISOString(), String(name));
    if (!r.changes) throw new BoardError(404, `No key named ${name}`);
    return { token };
  },
  removeKey(name) {
    const r = this.db.prepare('DELETE FROM keys WHERE name = ?').run(String(name));
    if (!r.changes) throw new BoardError(404, `No key named ${name}`);
  },
};

/**
 * The access tables alone, for the command line (`npm run signin`, `npm run key`),
 * so it doesn't load the whole board. Safe next to a running server: SQLite
 * waits for the server's writes.
 */
export class AccessDb {
  constructor(path, { now = () => new Date() } = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(ACCESS_SCHEMA);
    this.now = now;
  }
  close() {
    this.db.close();
  }
}
Object.assign(AccessDb.prototype, accessMethods);

/**
 * Bring agent keys over from a tokens file (the setup before sign-in), then
 * rename the file so it's done once. Owner keys aren't brought: people sign in now.
 * Returns what happened, for the startup log; null when there's no file.
 */
export function importTokensFile(db, file) {
  if (!file || !existsSync(file)) return null;
  const data = JSON.parse(readFileSync(file, 'utf8') || '{}');
  const out = { imported: [], skipped: [], owners: [] };
  for (const e of data.tokens || []) {
    if (!e || typeof e !== 'object') continue;
    if (e.scope === 'owner') {
      out.owners.push(String(e.name));
      continue;
    }
    // A key from before agents could act as any role, still limited to some: importing
    // it would widen it, so it's left out for you to remake.
    if (Array.isArray(e.roles)) {
      out.skipped.push(String(e.name));
      continue;
    }
    try {
      if (db.importKey({ name: e.name, hash: e.hash, boards: e.projects ?? '*', created: e.created })) out.imported.push(e.name);
      else out.skipped.push(e.name);
    } catch {
      out.skipped.push(String(e.name));
    }
  }
  renameSync(file, `${file}.imported`);
  return out;
}
