// A small HTTP client for the board's API, shared by the CLI and the MCP server.

/**
 * @param {{url?: string, token?: string, project?: string, headers?: object}} opts
 * @returns {(method: string, path: string, body?: object) => Promise<any>}
 */
export function boardApi({ url = 'http://localhost:4747', token = '', project = 'default', headers = {}, timeoutMs = 20_000 } = {}) {
  const any = serverApi({ url, token, headers, timeoutMs });
  return (method, path, body) => any(method, `/p/${encodeURIComponent(project)}${path}`, body);
}

/**
 * Calls to any board on the server: api(method, path, body, board). With no
 * board, the path is server-wide, like /projects.
 */
export function boardsApi({ url = 'http://localhost:4747', token = '', headers = {}, timeoutMs = 20_000 } = {}) {
  const any = serverApi({ url, token, headers, timeoutMs });
  return (method, path, body, board) => any(method, board ? `/p/${encodeURIComponent(board)}${path}` : path, body);
}

/** The boards a key reaches on this server. */
export async function listBoards(opts) {
  return (await serverApi(opts)('GET', '/projects')).projects;
}

function serverApi({ url = 'http://localhost:4747', token = '', headers = {}, timeoutMs = 20_000 } = {}) {
  const base = `${url.replace(/\/$/, '')}/api`;
  return async function api(method, path, body) {
    let res;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...headers,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') throw new Error(`The board at ${url} didn't answer within ${timeoutMs / 1000} s`);
      throw new Error(`Can't reach the board at ${url} (${err.cause?.code || err.message})`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${res.status}: ${data.error || res.statusText}`);
    return data;
  };
}

/**
 * Settings from the environment, the same names the CLI uses. project is ''
 * when no board is named. BOARD_ROLE and BOARD_SOURCE become the optional
 * X-Board-Role and X-Board-Source headers: labels, not permissions.
 */
export function envSettings(env = process.env) {
  return {
    url: env.BOARD_URL || 'http://localhost:4747',
    token: env.BOARD_TOKEN || '',
    project: env.BOARD_PROJECT || '',
    headers: {
      ...(env.BOARD_ROLE ? { 'x-board-role': env.BOARD_ROLE } : {}),
      ...(env.BOARD_SOURCE ? { 'x-board-source': env.BOARD_SOURCE } : {}),
    },
  };
}
