// A small HTTP client for the board's API, shared by the CLI and the MCP server.

/**
 * @param {{url?: string, token?: string, project?: string}} opts
 * @returns {(method: string, path: string, body?: object) => Promise<any>}
 */
export function boardApi({ url = 'http://localhost:4747', token = '', project = 'default', timeoutMs = 20_000 } = {}) {
  const base = `${url.replace(/\/$/, '')}/api/p/${encodeURIComponent(project)}`;
  return async function api(method, path, body) {
    let res;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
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

/** Settings from the environment, the same names the CLI uses. */
export function envSettings(env = process.env) {
  return {
    url: env.BOARD_URL || 'http://localhost:4747',
    token: env.BOARD_TOKEN || '',
    project: env.BOARD_PROJECT || 'default',
  };
}
