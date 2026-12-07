// Who is calling, and what they may do. See docs/SECURITY.md.
//
// A token is a random secret. The server keeps only its SHA-256 hash, in a JSON
// tokens file, next to a name and a scope:
//
//   owner  the human: everything, including setting columns, moving cards with no run, asks and tells.
//   agent  everything the owner runs: read the board, and act as whatever role
//          it says it is on each call. One agent key covers every role.
//
// Either kind can be limited to some projects. The old single BOARD_TOKEN still
// works and counts as an owner token for every project.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';

export const SCOPES = ['owner', 'agent'];
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
// Names the server uses for itself: the old single token, and the no-token demo.
const RESERVED = new Set(['BOARD_TOKEN', 'open', '-']);

export class AuthError extends Error {
  /** @param {401|403|429} status */
  constructor(status, message, { scope = '', retryAfter = 0 } = {}) {
    super(message);
    this.status = status;
    this.scope = scope;
    this.retryAfter = retryAfter;
  }
}

export const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
export const newToken = () => `brd_${randomBytes(32).toString('base64url')}`;
export const normRole = (role) => String(role ?? '').trim().slice(0, 40).toLowerCase();

/** The caller when the server has no tokens at all: the local, single-user demo. */
export const OPEN = Object.freeze({ name: 'open', scope: 'owner', projects: '*' });

/** Check and tidy one tokens-file entry. Throws on anything malformed. */
export function checkEntry(e) {
  if (!e || typeof e !== 'object') throw new Error('Each token must be an object');
  if (!NAME.test(e.name || '')) throw new Error(`Bad token name ${JSON.stringify(e.name)}`);
  if (RESERVED.has(e.name)) throw new Error(`${e.name} is a reserved token name`);
  if (!SCOPES.includes(e.scope)) throw new Error(`Token ${e.name}: scope must be owner or agent`);
  if (!HASH.test(e.hash || '')) throw new Error(`Token ${e.name}: hash must be 64 hex characters`);
  // Keys used to be limited to roles. Agent keys now act as any role, so an old
  // role-limited entry would quietly get wider. Refuse it rather than widen it.
  const r = e.roles;
  if (r !== undefined && r !== '*' && !(Array.isArray(r) && r.length === 1 && r[0] === '*'))
    throw new Error(
      `Token ${e.name} is limited to roles ${JSON.stringify(r)}, from an older version. ` +
        'Agent keys now act as any role the agent declares. Delete its "roles" field to accept that, or remove the token.',
    );
  const p = e.projects;
  let projects = '*';
  if (p !== undefined && p !== '*') {
    if (!Array.isArray(p) || !p.length || p.some((x) => typeof x !== 'string' || !x.trim()))
      throw new Error(`Token ${e.name}: projects must be "*" or a list of names`);
    projects = p.includes('*') ? '*' : p.map((x) => x.trim());
  }
  return { name: e.name, hash: e.hash, scope: e.scope, projects, created: e.created || '' };
}

export function readTokensFile(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const data = JSON.parse(raw || '{}');
  const entries = (data.tokens || []).map(checkEntry);
  const names = new Set();
  for (const e of entries) {
    if (names.has(e.name)) throw new Error(`Two tokens are named ${e.name}`);
    names.add(e.name);
  }
  return entries;
}

export function writeTokensFile(path, entries) {
  const tmp = `${path}.${process.pid}.tmp`;
  const out = entries.map(({ name, hash, scope, projects, created }) => ({
    name,
    scope,
    projects,
    hash,
    created,
  }));
  writeFileSync(tmp, `${JSON.stringify({ tokens: out }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Resolves bearer tokens to callers. Re-reads the tokens file when it changes
 * (checked at most every few seconds), so revoking a token needs no restart.
 */
export class Auth {
  /** @param {{token?: string, tokensFile?: string, recheckMs?: number}} opts */
  constructor({ token = '', tokensFile = '', recheckMs = 3000 } = {}) {
    this.legacy = token ? { name: 'BOARD_TOKEN', hash: hashToken(token), scope: 'owner', projects: '*' } : null;
    this.tokensFile = tokensFile;
    this.recheckMs = recheckMs;
    this.entries = [];
    this.mtime = '';
    this.checkedAt = 0;
    if (tokensFile) this.reload(true);
  }

  /** True when the server has no tokens at all, so anyone who can connect is the owner. */
  get open() {
    if (this.tokensFile) this.reload();
    return !this.legacy && !this.tokensFile;
  }

  reload(force = false) {
    const now = Date.now();
    if (!force && now - this.checkedAt < this.recheckMs) return;
    this.checkedAt = now;
    // Size and inode too, so a restore that keeps the old mtime still reloads.
    let mtime = 'none';
    try {
      const st = statSync(this.tokensFile);
      mtime = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (mtime === this.mtime) return;
    try {
      this.entries = readTokensFile(this.tokensFile);
      this.mtime = mtime;
    } catch (err) {
      // A bad edit shouldn't lock the owner out or let anyone in: keep the last good list.
      if (force) throw err;
      console.error(`Tokens file ${this.tokensFile} not reloaded: ${err.message}`);
    }
  }

  /** The caller for a presented token, or null. Compares every hash in constant time. */
  identify(token) {
    if (this.open) return OPEN;
    if (!token) return null;
    const given = Buffer.from(hashToken(token), 'hex');
    let found = null;
    for (const e of this.legacy ? [this.legacy, ...this.entries] : this.entries) {
      if (timingSafeEqual(given, Buffer.from(e.hash, 'hex')) && !found) found = e;
    }
    return found && { name: found.name, scope: found.scope, projects: found.projects };
  }
}

export const canProject = (who, project) => who.projects === '*' || who.projects.includes(project);

export function needOwner(who) {
  if (who.scope !== 'owner') throw new AuthError(403, 'Only the owner can do this', { scope: 'owner' });
}

/** A fixed-window counter per caller. Enough to stop a runaway loop, not a DDoS shield. */
export class RateLimit {
  constructor({ perMinute = 600, now = () => Date.now() } = {}) {
    this.perMinute = perMinute;
    this.now = now;
    this.windows = new Map();
  }

  hit(key) {
    if (!this.perMinute) return;
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || t - w.start >= 60_000) {
      if (this.windows.size > 10_000) this.windows.clear();
      w = { start: t, count: 0 };
      this.windows.set(key, w);
    }
    if (++w.count > this.perMinute) {
      const retryAfter = Math.ceil((w.start + 60_000 - t) / 1000);
      throw new AuthError(429, 'Too many requests; slow down', { retryAfter });
    }
  }
}
