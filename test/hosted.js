// A hosted board for tests: BOARD_URL is https://board.test, but it listens on
// 127.0.0.1 the way it would behind a proxy or tunnel. Agents call with keys;
// people with a session cookie and the board's own Origin, as a browser would.
import { Store } from '../src/store.js';
import { createBoardServer } from '../src/server.js';
import { hashToken } from '../src/auth.js';

export const SITE = 'https://board.test';
export const COOKIE = '__Host-board_session';

/**
 * keys:   { secret: { name, boards } }  agent keys, by the secret a test sends
 * people: { alias: name }               each signed in once; call(alias, ...) sends their cookie
 */
export async function hostedBoard({ store = new Store(':memory:'), keys = {}, people = {}, ...opts } = {}) {
  for (const [secret, k] of Object.entries(keys)) store.importKey({ name: k.name, hash: hashToken(secret), boards: k.boards ?? '*' });
  const cookies = {};
  for (const [alias, name] of Object.entries(people)) {
    const person = store.ensurePerson(name);
    cookies[alias] = `${COOKIE}=${store.startSession(person.id, 'test').value}`;
  }
  const server = createBoardServer({ store, publicUrl: SITE, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  /** Headers for a person (cookie and Origin) or a key (Bearer). */
  const as = (who) => (cookies[who] ? { cookie: cookies[who], origin: SITE } : who ? { authorization: `Bearer ${who}` } : {});
  const call = async (who, method, path, body, headers = {}) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...as(who), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  };
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { store, server, base, url: base, call, as, cookies, close };
}
