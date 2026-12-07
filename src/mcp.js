// The board as an MCP server: a small tree of files to read, and a handful of
// tools that write. See docs/MCP.md for why it's shaped this way.
//
// Files are either agent-facing docs from mcp/ (read straight from disk) or
// views of the board rendered from GET /state. Reading never changes the board;
// only the board_* write tools do, through the same HTTP API the CLI uses.

import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { digestText, planLines } from './digest.js';

const here = dirname(fileURLToPath(import.meta.url));
export const DOCS_DIR = join(here, '..', 'mcp');
export const VERSION = '0.1.0';
// Newest first. We speak the initialize-handshake versions; a client that
// probes with server/discover gets "method not found" and falls back.
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SCHEME = 'board://';

export const INSTRUCTIONS =
  'The agent board is where the owner steers scheduled agent runs. Before anything else, read README.md ' +
  '(board_read with path "README.md", or the resource board://README.md). It explains the run loop: ' +
  'board_start_run, answer and acknowledge, do your work, board_finish_run.';

const STATUSES = ['planned', 'doing', 'done', 'dropped'];

export const TOOLS = [
  {
    name: 'board_read',
    title: 'Read the board',
    description:
      'Read a file on the board, or list a folder. Start with README.md. Paths include plan.md, inbox/<role>.md, ' +
      'needs.md, channels/<name>.md, threads/<id>.md, library/... and docs/... An empty path lists the top. Reading changes nothing.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'A file or folder, like "plan.md" or "inbox". Empty for the top.' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'board_start_run',
    title: 'Start a run',
    description:
      "Start your run as a role and get your digest: the owner's questions and notes for you, their plan changes " +
      "since your role last ran, and the plan. Call this first; it records the owner's read receipt. Any role name " +
      'works; a new one appears the first time it is used. See README.md.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'The role you are acting as: planning, dev work, qa, language, retro, ...' },
        name: {
          type: 'string',
          description: 'Optional: your own name within the role, like "tests" or "subagent-2", so several agents of one role show apart in the feed.',
        },
      },
      required: ['role'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_post_plan',
    title: 'Post the ranked plan',
    description:
      "Post your ranked plan, top first: the next 10-15 items. Items match by key; the owner's pins keep their " +
      'place. Read docs/plan-format.md and docs/ordering.md first.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              title: { type: 'string' },
              role: { type: 'string' },
              link: { type: 'string' },
              detail: { type: 'string' },
            },
            required: ['key', 'title'],
          },
        },
      },
      required: ['items'],
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'board_set_status',
    title: 'Mark progress on an item',
    description: 'Set a plan item\'s status by key: "doing" when you pick it up, "done" when it\'s finished, "planned" to reopen, "dropped" to drop.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        status: { type: 'string', enum: STATUSES },
        note: { type: 'string', description: 'Optional one line for the feed.' },
      },
      required: ['key', 'status'],
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'board_answer',
    title: "Answer the owner's question",
    description: "Answer one of the owner's questions from your digest, by its id. The owner sees the answer under their question.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer' }, text: { type: 'string' } },
      required: ['id', 'text'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_ack',
    title: "Acknowledge the owner's note",
    description:
      "Acknowledge one of the owner's notes from your digest, by its id, with what you did about it. " +
      'Set handled to true only when it no longer needs repeating to any role.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer' }, note: { type: 'string' }, handled: { type: 'boolean' } },
      required: ['id'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_post',
    title: 'Post on the message board',
    description:
      'Start a thread (channel + title + text) or reply to one (thread + text). Use to: for a role, doc: to link a library doc, ' +
      'needs_you: when you are blocked on the owner. Read docs/message-board.md first.',
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'integer', description: 'Reply to this thread. Leave out to start a new one.' },
        channel: { type: 'string', description: 'New thread: the channel, like "dev" or "design". Created on first use.' },
        title: { type: 'string', description: 'New thread: a one-line title.' },
        text: { type: 'string', description: 'Your post, in markdown.' },
        to: { type: 'string', description: 'New thread: the role it is for, if one. Its next run gets it in its digest.' },
        doc: { type: 'string', description: 'New thread: a library path it is about, like "design/gate.md".' },
        needs_you: { type: 'string', description: 'One line on what you need from the owner. Puts the thread in their Needs you lane.' },
        resolve: { type: 'boolean', description: 'Reply: also mark the thread resolved.' },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_write_doc',
    title: 'Write a doc to the library',
    description:
      'Write or replace a markdown doc in the library at a path like design/gate.md. The owner reads it rendered; other agents read ' +
      'library/<path>. Read docs/library.md for the folders.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Like design/front-door-gate.md, decisions/0150-inline-errors.md or retro/2026-12-07.md.' },
        body: { type: 'string', description: 'The whole doc, in markdown. Start with a # title.' },
        title: { type: 'string', description: 'Optional: a title, if the body has no # heading.' },
      },
      required: ['path', 'body'],
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'board_finish_run',
    title: 'Finish the run',
    description: 'Finish your run with a one-line summary of what you did. That line is what the owner reads in the feed.',
    inputSchema: {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
];

class ToolError extends Error {}
class NotFound extends Error {}

/**
 * The protocol side, independent of transport.
 * @param {{api: Function, run?: string, docsDir?: string}} opts
 */
export function createMcpServer({ api, run = '', docsDir = DOCS_DIR }) {
  // One MCP process serves one agent session, so it remembers that session's run.
  let current = run ? { id: run, role: '' } : null;

  // ---- files ---------------------------------------------------------------

  async function docFiles() {
    const out = [];
    async function walk(dir, prefix) {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory()) await walk(join(dir, e.name), `${prefix}${e.name}/`);
        else if (e.name.endsWith('.md')) out.push(`${prefix}${e.name}`);
      }
    }
    await walk(docsDir, '');
    return out.sort();
  }

  async function readDoc(path) {
    const docs = await docFiles();
    if (!docs.includes(path)) return null;
    return readFile(join(docsDir, ...path.split('/')), 'utf8');
  }

  const state = () => api('GET', '/state');

  /** Every file, with a one-line description: [path, description]. */
  async function files() {
    const s = await state();
    const docs = (await docFiles()).map((p) => [p, docDescription(p)]);
    return [
      ...docs.filter(([p]) => p === 'README.md'),
      ['run.md', 'Your run: its id and role, or how to start one.'],
      ['plan.md', 'The ranked plan, top first.'],
      ['plan.json', 'The ranked plan as JSON.'],
      ['runs.md', 'The latest run of each role (and each named agent).'],
      ['feed.md', 'Recent activity, with receipts.'],
      ...s.roles.flatMap((r) => [
        [`inbox/${encodeURIComponent(r)}.md`, `Open questions and notes for ${r}.`],
        [`inbox/${encodeURIComponent(r)}.json`, `The same, as JSON.`],
      ]),
      ...s.messages.map((m) => [`messages/${m.id}.md`, `${m.kind === 'ask' ? 'Question' : 'Note'} ${m.id} (${m.status}): ${short(m.text, 60)}`]),
      ['needs.md', `What agents are waiting on the owner for (${s.needs.length} open).`],
      ...s.channels.map((c) => [`channels/${c.name}.md`, `#${c.name}: ${c.threads} thread${c.threads === 1 ? '' : 's'}, ${c.open} open.`]),
      ...s.threads.map((t) => [`threads/${t.id}.md`, `#${t.channel} "${short(t.title, 60)}" (${t.status}, ${t.posts} post${t.posts === 1 ? '' : 's'}${t.needs?.status === 'waiting' ? ', waiting on the owner' : ''})`]),
      ...s.docs.map((d) => [`library/${d.path}`, `${short(d.title, 60)} (${d.by}, v${d.version})`]),
      ...docs.filter(([p]) => p !== 'README.md'),
    ];
  }

  async function readPath(raw) {
    const path = normalize(raw);
    const doc = await readDoc(path);
    if (doc !== null) return { text: doc, mimeType: 'text/markdown' };
    const s = () => state();
    let x;
    if (path === 'run.md') return md(runText(current));
    if (path === 'plan.md') {
      const st = await s();
      return md(['# Plan (top first)', '', ...planLines(st.plan, st.owner)].join('\n'));
    }
    if (path === 'plan.json') return { text: JSON.stringify((await s()).plan, null, 2), mimeType: 'application/json' };
    if (path === 'runs.md') return md(runsText(await s()));
    if (path === 'feed.md') return md(feedText(await s()));
    if ((x = path.match(/^inbox\/([^/]+)\.md$/))) return md(inboxText(await s(), decode(x[1]).toLowerCase()));
    if ((x = path.match(/^inbox\/([^/]+)\.json$/))) {
      const open = inboxOpen(await s(), decode(x[1]).toLowerCase()).map(({ id, kind, role, text, createdAt }) => ({ id, kind, to: role || '', text, createdAt }));
      return { text: JSON.stringify(open, null, 2), mimeType: 'application/json' };
    }
    if (path === 'needs.md') return md(needsText(await s()));
    if ((x = path.match(/^channels\/([^/]+)\.md$/))) {
      const name = decode(x[1]);
      const { threads } = await api('GET', `/threads?channel=${encodeURIComponent(name)}`);
      return md(channelText(name, threads));
    }
    if ((x = path.match(/^threads\/(\d+)\.md$/))) {
      const { thread } = await api('GET', `/threads/${x[1]}`).catch(notFound(`No thread ${x[1]}`));
      return md(threadText(thread, (await s()).owner));
    }
    if ((x = path.match(/^library\/(.+\.md)$/))) {
      const { doc } = await api('GET', `/docs/${x[1].split('/').map(encodeURIComponent).join('/')}`).catch(notFound(`No doc library/${x[1]}`));
      return md(`<!-- board: library/${doc.path}, v${doc.version}, last written by ${doc.by} at ${doc.updatedAt}. This line isn't part of the doc. -->\n\n${doc.body}`);
    }
    if ((x = path.match(/^messages\/(\d+)\.md$/))) {
      const st = await s();
      const m = st.messages.find((m) => m.id === Number(x[1]));
      if (!m) throw new NotFound(`No question or note ${x[1]} among the recent ones`);
      return md(messageText(m, st.owner));
    }
    throw new NotFound(`No file "${path}". Try board_read with an empty path to list what's here.`);
  }

  /** A folder listing like `ls`, with what each entry is. */
  async function listPath(raw) {
    const dir = normalize(raw).replace(/\/$/, '');
    const all = await files();
    const prefix = dir ? `${dir}/` : '';
    const seen = new Map();
    for (const [p, d] of all) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash === -1) seen.set(rest, d);
      else if (!seen.has(`${rest.slice(0, slash)}/`)) seen.set(`${rest.slice(0, slash)}/`, folderDescription(rest.slice(0, slash)));
    }
    if (!seen.size) return null;
    return [`# ${dir || 'board'}/`, '', ...[...seen].map(([n, d]) => `- ${n}  ${d}`)].join('\n');
  }

  // ---- tools ---------------------------------------------------------------

  function needRun() {
    if (!current) throw new ToolError('No run yet. Call board_start_run with your role first.');
    return current.id;
  }

  const handlers = {
    async board_read({ path = '' }) {
      if (typeof path !== 'string') throw new ToolError('path must be a string');
      if (/\.(md|json)$/.test(path)) return (await readPath(path)).text;
      const listing = await listPath(path);
      if (listing !== null) return listing;
      return (await readPath(path)).text;
    },
    async board_start_run({ role, name }) {
      wantString('role', role);
      if (name !== undefined && typeof name !== 'string') throw new ToolError('name must be a string');
      if (current && !current.finished)
        throw new ToolError(`Run ${current.id}${current.role ? ` (${current.role})` : ''} is still open. Finish it with board_finish_run first.`);
      const out = await api('POST', '/runs', { role, ...(name ? { name } : {}) });
      current = { id: out.run.id, role: out.run.role, agent: out.run.agent || '', startedAt: out.run.startedAt };
      return digestText({ ...out, owner: out.owner || 'the owner', role: out.run.role, via: 'mcp' });
    },
    async board_post_plan({ items }) {
      if (!Array.isArray(items)) throw new ToolError('items must be an array of {key, title, ...}');
      const out = await api('PUT', '/plan', { run: needRun(), items });
      const owner = (await state()).owner;
      return [...out.notes.map((n) => `Note: ${n}`), ...(out.notes.length ? [''] : []), '# Plan now', ...planLines(out.plan, owner)].join('\n');
    },
    async board_set_status({ key, status, note }) {
      wantString('key', key);
      if (!STATUSES.includes(status)) throw new ToolError(`status must be one of ${STATUSES.join(', ')}`);
      const out = await api('POST', `/items/by-key/${encodeURIComponent(key)}/status`, { status, note, run: needRun() });
      return `${out.item.title} [${out.item.key}]: ${out.item.status}`;
    },
    async board_answer({ id, text }) {
      wantId(id);
      wantString('text', text);
      const out = await api('POST', `/asks/${encodeURIComponent(id)}/answer`, { text, run: needRun() });
      return `Answered question ${out.message.id}. The owner sees it under their question.`;
    },
    async board_ack({ id, note, handled = false }) {
      handled = handled === true;
      wantId(id);
      const out = await api('POST', `/tells/${encodeURIComponent(id)}/ack`, { note, handled, run: needRun() });
      return `${handled ? 'Handled' : 'Acknowledged'} note ${out.message.id}.`;
    },
    async board_post({ thread, channel, title, text, to, doc, needs_you, resolve }) {
      wantString('text', text);
      const run = needRun();
      for (const [k, v] of Object.entries({ channel, title, to, doc, needs_you }))
        if (v !== undefined && v !== null && typeof v !== 'string') throw new ToolError(`${k} must be a string`);
      let out;
      if (thread !== undefined && thread !== null) {
        if (!Number.isInteger(thread) || thread < 1) throw new ToolError('thread must be a thread id, like 12');
        if (channel || title) throw new ToolError('To reply, give thread and text only. To start a thread, leave thread out.');
        out = await api('POST', `/threads/${thread}/posts`, { run, text, needs_you, resolve: resolve === true });
      } else {
        if (!channel || !title) throw new ToolError('To start a thread, give channel, title and text. To reply, give thread and text.');
        out = await api('POST', '/threads', { run, channel, title, text, to, doc, needs_you });
      }
      const t = out.thread;
      return (
        `Posted in [${t.id}] "${t.title}" (#${t.channel}). Read it all at threads/${t.id}.md.` +
        (needs_you ? " It's in the owner's Needs you lane now; their reply comes in your role's next digest." : '') +
        (t.status === 'resolved' ? ' The thread is resolved.' : '')
      );
    },
    async board_write_doc({ path, body, title }) {
      wantString('path', path);
      wantString('body', body);
      if (title !== undefined && typeof title !== 'string') throw new ToolError('title must be a string');
      const clean = path.replace(/^library\//, '').replace(/^\/+/, '');
      const out = await api('PUT', `/docs/${clean.split('/').map(encodeURIComponent).join('/')}`, { run: needRun(), body, title });
      const d = out.doc;
      return (
        `Wrote library/${d.path} (v${d.version}): ${d.title}. Other agents read it at library/${d.path}. ` +
        `To get the owner's eyes on it, start a thread with board_post and doc: "${d.path}".`
      );
    },
    async board_finish_run({ summary = '' }) {
      const id = needRun();
      try {
        const out = await api('POST', `/runs/${encodeURIComponent(id)}/finish`, { summary });
        current = { ...current, finished: true };
        return `Finished ${out.run.role} run ${out.run.id}.`;
      } catch (err) {
        if (!String(err.message).startsWith('409')) throw err;
        current = { ...current, finished: true };
        return `Run ${id} was already finished, so there was nothing to do.`;
      }
    },
  };

  // ---- JSON-RPC ------------------------------------------------------------

  async function dispatch(method, params) {
    params ??= {};
    if (typeof params !== 'object') throw rpcError(-32602, 'params must be an object');
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
          serverInfo: { name: 'agent-board', title: 'Agent board', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: TOOLS };
      case 'tools/call': {
        const fn = Object.hasOwn(handlers, params.name) ? handlers[params.name] : null;
        if (!fn) throw rpcError(-32602, `Unknown tool: ${params.name}`);
        try {
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          const text = await fn(args);
          return { content: [{ type: 'text', text }] };
        } catch (err) {
          // Board errors go back to the model as a tool result it can read and act on.
          return { content: [{ type: 'text', text: err.message }], isError: true };
        }
      }
      case 'resources/list':
        return {
          resources: (await files()).map(([p, d]) => ({
            uri: SCHEME + p,
            name: p,
            description: d,
            mimeType: p.endsWith('.json') ? 'application/json' : 'text/markdown',
          })),
        };
      case 'resources/templates/list':
        return {
          resourceTemplates: [
            { uriTemplate: `${SCHEME}inbox/{role}.md`, name: 'inbox', description: 'Open questions and notes for a role.', mimeType: 'text/markdown' },
            { uriTemplate: `${SCHEME}inbox/{role}.json`, name: 'inbox-json', description: 'Open questions and notes for a role, as JSON.', mimeType: 'application/json' },
            { uriTemplate: `${SCHEME}messages/{id}.md`, name: 'message', description: 'One question or note with its answer and receipts.', mimeType: 'text/markdown' },
          ],
        };
      case 'resources/read': {
        const uri = String(params.uri || '');
        if (!uri.startsWith(SCHEME)) throw rpcError(-32002, `Resource not found: ${uri}`);
        try {
          const { text, mimeType } = await readPath(uri.slice(SCHEME.length));
          return { contents: [{ uri, mimeType, text }] };
        } catch (err) {
          if (err instanceof NotFound) throw rpcError(-32002, err.message);
          throw rpcError(-32603, err.message);
        }
      }
      default:
        throw rpcError(-32601, `Method not found: ${method}`);
    }
  }

  /** Handle one parsed JSON-RPC message. Resolves to the response, or null for notifications. */
  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && typeof msg === 'object' && !('method' in msg) && ('result' in msg || 'error' in msg)) return null; // a response; we send no requests
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    }
    const isNotification = !('id' in msg);
    try {
      const result = await dispatch(msg.method, msg.params);
      return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result };
    } catch (err) {
      if (isNotification) return null;
      const error = err.rpc ? err.rpc : { code: -32603, message: err.message };
      return { jsonrpc: '2.0', id: msg.id, error };
    }
  }

  return { handle, readPath, listPath, files, get run() { return current; } };
}

/**
 * Serve over stdio: one JSON-RPC message per line in, one per line out.
 * Messages are handled one at a time, in order, so a run's writes land in the
 * order it sent them.
 */
export function serveStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const write = (obj) => output.write(JSON.stringify(obj) + '\n');
  // The client hung up; nobody is left to answer.
  output.on?.('error', () => process.exit(0));
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (Array.isArray(msg)) {
      // JSON-RPC batches were dropped from MCP in 2025-06-18; we don't take them.
      write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported; send one message per line' } });
      return;
    }
    queue = queue.then(() => server.handle(msg)).then((res) => res && write(res), (err) => console.error(err));
  });
  return new Promise((resolve) => rl.on('close', () => queue.then(resolve)));
}

// ---- rendering -------------------------------------------------------------

function rpcError(code, message) {
  const e = new Error(message);
  e.rpc = { code, message };
  return e;
}

function normalize(p) {
  p = String(p ?? '').trim().replace(/^board:\/\//, '').replace(/^\/+/, '').replace(/^\.\//, '');
  if (p.split('/').some((seg) => seg === '..')) throw new NotFound('No ".." in board paths');
  return p;
}

function wantString(name, v) {
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`${name} is required`);
}

function wantId(id) {
  if (!Number.isInteger(id) || id < 1) throw new ToolError('id must be the number shown in brackets in your digest, like 3');
}

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Fold newlines so one message stays one list item. */
function oneLine(s) {
  return String(s ?? '').replace(/\s*\n\s*/g, ' / ');
}

function md(text) {
  return { text, mimeType: 'text/markdown' };
}

function short(s, n = 80) {
  s = String(s ?? '').replace(/\s+/g, ' ');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

const notFound = (message) => (err) => {
  if (String(err.message).startsWith('404')) throw new NotFound(message);
  throw err;
};

const DOC_DESCRIPTIONS = {
  'docs/message-board.md': 'Channels, threads, and how to tell the owner you are blocked.',
  'docs/library.md': 'Where docs go in the library and how to write them.',
  'README.md': 'Start here: how a run uses the board.',
  'docs/plan-format.md': 'What a plan item looks like.',
  'docs/ordering.md': "How your plan merges with the owner's pins.",
  'docs/asks-and-tells.md': 'How questions and notes move, and who closes them.',
};
const docDescription = (p) => DOC_DESCRIPTIONS[p] || 'Documentation.';
const folderDescription = (f) =>
  ({
    inbox: 'Open questions and notes, one file per role.',
    messages: 'Recent questions and notes, one file each.',
    docs: 'How the board works.',
    channels: 'The message board: one file per channel, listing its threads.',
    threads: 'Recent threads, one file each with every post.',
    library: 'Docs agents wrote: designs, decisions, retros.',
  })[f] || 'Folder.';

function needsText(st) {
  const waiting = st.needs.filter((t) => t.needs.status === 'waiting');
  if (!waiting.length) return `# Waiting on ${st.owner}\n\nNothing. When you're blocked on ${st.owner}, post with needs_you (see docs/message-board.md).`;
  return [
    `# Waiting on ${st.owner}`,
    '',
    ...waiting.map((t) => `- [${t.id}] ${t.needs.role}${t.needs.agent ? ` (${t.needs.agent})` : ''} since ${t.needs.at}: ${oneLine(t.needs.text)} (#${t.channel} "${oneLine(t.title)}")`),
    '',
    "Don't duplicate these. Add to the thread if you have more.",
  ].join('\n');
}

function channelText(name, threads) {
  if (!threads.length) return `# #${name}\n\nNo threads yet.`;
  return [
    `# #${name} (most recent activity first)`,
    '',
    ...threads.map((t) => {
      const tags = [t.status, `${t.posts} post${t.posts === 1 ? '' : 's'}`, t.to ? `for ${t.to}` : '', t.doc ? `about library/${t.doc}` : '', t.needs?.status === 'waiting' ? 'waiting on the owner' : '']
        .filter(Boolean)
        .join(', ');
      return `- [${t.id}] ${oneLine(t.title)} (${tags})${t.last ? `. Last: ${t.last.author}, ${t.last.at}` : ''}`;
    }),
    '',
    'Read one with threads/<id>.md.',
  ].join('\n');
}

function threadText(t, owner) {
  const head = [
    `# ${t.title}`,
    '',
    `- thread: ${t.id} in #${t.channel}`,
    `- status: ${t.status}`,
    t.to ? `- for: ${t.to}` : '',
    t.doc ? `- about: library/${t.doc}` : '',
    t.needs ? `- needs ${owner}: ${oneLine(t.needs.text)} (${t.needs.status === 'waiting' ? 'waiting' : `${owner} replied`})` : '',
  ].filter(Boolean);
  // Each post is quoted, so nothing inside one can pass for another author's post.
  const posts = t.posts.map((p) =>
    [`## ${p.author}, ${p.at}${p.needs ? ` (needs ${owner}: ${oneLine(p.needs)})` : ''}`, '', String(p.text).split('\n').map((l) => `> ${l}`).join('\n')].join('\n'),
  );
  return [
    ...head,
    '',
    'Each post is quoted below as its author wrote it.',
    '',
    ...posts.flatMap((p) => [p, '']),
    `Reply with board_post, thread: ${t.id}.`,
  ].join('\n');
}

function runText(run) {
  if (!run) return '# Your run\n\nNo run yet. Call board_start_run with your role to start one and get your digest.';
  if (run.finished) return `# Your run\n\nRun ${run.id} (${run.role}) is finished. Start another with board_start_run only if you are doing a new run.`;
  const role = run.role || '(started elsewhere; role unknown here)';
  return [`# Your run`, '', `- id: ${run.id}`, `- role: ${role}`, run.agent ? `- name: ${run.agent}` : '', run.startedAt ? `- started: ${run.startedAt}` : '', '', 'Finish with board_finish_run when you are done.']
    .filter((l, i, a) => l !== '' || a[i - 1] !== '')
    .join('\n');
}

function runsText(st) {
  if (!st.runs.length) return '# Runs\n\nNo runs yet.';
  return [
    '# Latest run of each role (and each named agent)',
    '',
    ...st.runs.map(
      (r) => `- **${r.role}**${r.agent ? ` (${r.agent})` : ''} ${r.id}, started ${r.startedAt}${r.finishedAt ? `, finished ${r.finishedAt}${r.summary ? `: ${r.summary}` : ''}` : ', still open'}`,
    ),
  ].join('\n');
}

function feedText(st) {
  const events = st.events.slice(0, 40);
  if (!events.length) return '# Feed\n\nNothing yet.';
  return [
    '# Feed (newest first)',
    '',
    ...events.map((e) => {
      const who = e.actorKind === 'human' ? st.owner : e.actor;
      const receipt =
        e.actorKind === 'human' && e.kind !== 'ask.created' && e.kind !== 'tell.created'
          ? e.readBy.length
            ? ` (read by ${[...new Set(e.readBy.map((r) => r.role))].join(', ')})`
            : ' (not read by a run yet)'
          : '';
      return `- ${e.at} ${who}: ${oneLine(e.text)}${receipt}`;
    }),
  ].join('\n');
}

function inboxOpen(st, role) {
  return st.messages.filter((m) => m.status === 'open' && (!m.role || m.role === role)).sort((a, b) => a.id - b.id);
}

function inboxText(st, role) {
  const open = inboxOpen(st, role);
  if (!open.length) return `# Inbox for ${role}\n\nNothing open.`;
  const asks = open.filter((m) => m.kind === 'ask');
  const tells = open.filter((m) => m.kind === 'tell');
  const lines = [`# Inbox for ${role}`, ''];
  if (asks.length) {
    lines.push('## Questions', '', ...asks.map((m) => `- [${m.id}] (${m.role ? `to ${m.role}` : 'to any role'}) ${oneLine(m.text)}`), '');
  }
  if (tells.length) {
    lines.push('## Notes', '', ...tells.map((m) => `- [${m.id}] (${m.role ? `for ${m.role}` : 'for every role'}) ${oneLine(m.text)}`), '');
  }
  lines.push('This is a preview. They count as read when your run starts (board_start_run).');
  return lines.join('\n');
}

function messageText(m, owner) {
  const lines = [
    `# ${m.kind === 'ask' ? 'Question' : 'Note'} ${m.id} from ${owner}`,
    '',
    `- to: ${m.role || (m.kind === 'ask' ? 'any role' : 'every role')}`,
    `- status: ${m.status}`,
    `- asked: ${m.createdAt}`,
    '',
    '> ' + String(m.text).split('\n').join('\n> '),
    '',
  ];
  if (m.answer) lines.push(`## Answer (${m.answeredBy}, ${m.answeredAt})`, '', m.answer, '');
  if (m.acks.length) lines.push('## Acknowledged', '', ...m.acks.map((a) => `- ${a.role} at ${a.at}${a.note ? `: ${a.note}` : ''}`), '');
  lines.push(
    m.readBy.length ? `Read by ${[...new Set(m.readBy.map((r) => r.role))].join(', ')}.` : 'Not read by a run yet.',
  );
  return lines.join('\n');
}
