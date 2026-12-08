// Who is calling, and what they may do. See docs/ACCESS.md.
//
// Two kinds of caller, told apart by how they got in:
//
//   person  signed in on the page, with a session cookie. Sets columns, asks,
//           tells and manages keys. (scope "owner", for the checks below.)
//   agent   sends a key in a header. Reads the board and works it, as whatever
//           role it says it is. (scope "agent")
//
// Each reaches some boards, or every board. A board on your own machine (no
// BOARD_URL) has neither: whoever can reach it is you.
//
// A key travels as Authorization: Bearer <key> or X-API-Key: <key>, never in
// the URL, so keys stay out of logs and browser history.

import { createHash, randomBytes } from 'node:crypto';

export class AuthError extends Error {
  /** @param {401|403|429} status */
  constructor(status, message, { scope = '', retryAfter = 0 } = {}) {
    super(message);
    this.status = status;
    this.scope = scope;
    this.retryAfter = retryAfter;
  }
}

/** The key a request carries, from Authorization: Bearer or X-API-Key; '' if none. */
export function presentedKey(headers = {}) {
  const auth = String(headers.authorization || '');
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const x = headers['x-api-key'];
  return x ? String(Array.isArray(x) ? x[0] : x).trim() : '';
}

export const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
export const newToken = () => `brd_${randomBytes(32).toString('base64url')}`;
export const normRole = (role) => String(role ?? '').trim().slice(0, 40).toLowerCase();

/** The caller on a board on your own machine: you, for every board. */
export const OPEN = Object.freeze({ kind: 'local', name: 'open', scope: 'owner', projects: '*', admin: true });

export const canProject = (who, project) => who.projects === '*' || who.projects.includes(project);

/**
 * The boards a key reaches: every board there is for an all-boards key, or the
 * key's own list (a board it names exists from its first use). An all-boards
 * key on an empty server gets "default".
 */
export function boardsFor(who, existing) {
  const list = who.projects === '*' ? existing : who.projects;
  return list.length ? [...list] : ['default'];
}

/** Keys are managed by a signed-in admin for every board. */
export function needKeyAdmin(who) {
  if (who.scope !== 'owner' || !who.admin || who.projects !== '*') throw new AuthError(403, 'Only a signed-in admin can manage keys', { scope: 'owner' });
}

/** People-only actions: columns, asks, tells, closing messages, the audit log. */
export function needOwner(who) {
  if (who.scope !== 'owner') throw new AuthError(403, 'Only a signed-in person can do this, not an agent key', { scope: 'owner' });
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
      if (this.windows.size > 10_000) this.sweep(t);
      w = { start: t, count: 0 };
      this.windows.set(key, w);
    }
    if (++w.count > this.perMinute) {
      const retryAfter = Math.ceil((w.start + 60_000 - t) / 1000);
      throw new AuthError(429, 'Too many requests; slow down', { retryAfter });
    }
  }

  // Drop finished windows only, so many fresh keys can't wipe out a busy one's count.
  sweep(t) {
    for (const [k, w] of this.windows) if (t - w.start >= 60_000) this.windows.delete(k);
    if (this.windows.size > 50_000) this.windows.clear(); // a flood of fresh keys within one minute
  }
}
