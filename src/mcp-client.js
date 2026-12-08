// A tiny MCP client for the board's HTTP endpoint: just enough to connect,
// call tools and read files. The demo agents use it, so they go through the
// same door as a real agent.

/**
 * Open an MCP session.
 * @param {{url: string, token?: string, project?: string, headers?: object, timeoutMs?: number}} opts
 *   url: the board server, like http://localhost:4747; MCP is at /mcp. Without
 *   project, the connection reaches every board the key does. With project, it
 *   sends X-Board to narrow the connection to that one board. headers: extra
 *   ones on every call, like {"x-board-role": "dev"}.
 */
export async function connectMcp({ url, token = '', project = '', headers = {}, timeoutMs = 20_000 }) {
  const endpoint = `${url.replace(/\/$/, '')}/mcp`;
  let session = '';
  let version = '';
  let id = 0;

  async function post(msg) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
        ...(project ? { 'x-board': project } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(session ? { 'mcp-session-id': session } : {}),
        ...(version ? { 'mcp-protocol-version': version } : {}),
      },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 202) return { res, data: null };
    const data = await res.json().catch(() => null);
    if (!res.ok && !data?.error) throw new Error(`MCP ${res.status}: ${data?.error || res.statusText}`);
    return { res, data };
  }

  async function rpc(method, params) {
    const { res, data } = await post({ jsonrpc: '2.0', id: ++id, method, params });
    if (!data) throw new Error(`MCP ${method}: the board answered ${res.status} with no JSON`);
    if (data.error) throw new Error(`MCP ${method}: ${data.error.message ?? data.error}`);
    return data.result;
  }

  const { res, data } = await post({
    jsonrpc: '2.0',
    id: ++id,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agent-board-demo', version: '1' } },
  });
  if (!data) throw new Error(`MCP initialize: the board answered ${res.status} with no JSON`);
  if (data.error) throw new Error(`MCP initialize: ${res.status} ${data.error.message ?? data.error}`);
  session = res.headers.get('mcp-session-id') || '';
  version = data.result.protocolVersion;
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });

  return {
    /** What the server said to read first, with the boards this connection reaches. */
    instructions: data.result.instructions || '',
    /** Call a tool. Returns its text; throws if the tool reports an error. */
    async call(name, args = {}) {
      const r = await rpc('tools/call', { name, arguments: args });
      const text = r.content?.map((c) => c.text).join('\n') ?? '';
      if (r.isError) throw new Error(text);
      return text;
    },
    /** board_read, parsed as JSON for .json files. */
    async read(path) {
      const text = await this.call('board_read', { path });
      return path.endsWith('.json') ? JSON.parse(text) : text;
    },
    async close() {
      if (!session) return;
      await fetch(endpoint, {
        method: 'DELETE',
        headers: { ...headers, ...(project ? { 'x-board': project } : {}), 'mcp-session-id': session, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => {});
      session = '';
    },
  };
}
