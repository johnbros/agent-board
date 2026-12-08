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
import { digestText, kanbanLines } from './digest.js';
import { workTreeText, nodeText, categoryText, categoriesText, searchText, typesText } from './memory-text.js';

const here = dirname(fileURLToPath(import.meta.url));
export const DOCS_DIR = join(here, '..', 'mcp');
export const VERSION = '0.1.0';
// Newest first. We speak the initialize-handshake versions; a client that
// probes with server/discover gets "method not found" and falls back.
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SCHEME = 'board://';

export const INSTRUCTIONS =
  "The agent board is the owner's shared work memory and message board. Before anything else, read README.md " +
  '(board_read with path "README.md", or the resource board://README.md). In short: call board_start_work with ' +
  'what you are working on to get its notes, file what a later session would want with board_remember, search with ' +
  'board_recall. Nothing needs closing: the board sees when you were last active. If you like, end with a one-line ' +
  'summary through board_finish_run; the next session on this spot reads it.';

// Notes in these categories are about the owner, not one piece of work.

export const TOOLS = [
  {
    name: 'board_read',
    title: 'Read the board',
    description:
      'Read a file on the board, or list a folder. Start with README.md. Paths include kanban.md, inbox/<role>.md, ' +
      'needs.md, channels/<name>.md, threads/<id>.md, library/... and docs/... An empty path lists the top. Reading changes nothing.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'A file or folder, like "kanban.md" or "inbox". Empty for the top.' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'board_start_work',
    title: 'Start work on something',
    description:
      'Call first in every session. Say what you are working on as a work tree path, like "lantern/rc-4.2/LAN-212", and get ' +
      'its notes, the notes above it, earlier sessions and related posts. New tiers are created; starts your run if needed. See docs/memory.md.',
    inputSchema: {
      type: 'object',
      properties: {
        on: { type: 'string', description: 'Where in the work tree, like "lantern/rc-4.2/LAN-212". Names of letters, numbers, . _ and - joined by /.' },
        title: { type: 'string', description: 'Optional: a title for it, like the ticket title, if it is new.' },
        kind: { type: 'string', description: 'Optional: one of the item types this board declared (see types.md). Leave out if none fits.' },
        role: { type: 'string', description: 'Optional: a role label, if this starts your run. Leave out for "session".' },
        name: { type: 'string', description: 'Optional: your own name within the role, if this starts your run.' },
      },
      required: ['on'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_remember',
    title: 'Note something for later sessions',
    description:
      'File a short note a later session would want: a gotcha and its fix, how something works, a decision, a tool, how the ' +
      "owner works, or where you left off. It goes where you're working (how-i-work and tools: board-wide). See categories.md.",
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note, in markdown. Keep it short; longer things go in a library doc.' },
        category: { type: 'string', description: 'One of the accepted categories, like "gotcha", "decision" or "progress".' },
        on: { type: 'string', description: 'Optional: a work tree path. "" for board-wide.' },
        title: { type: 'string', description: 'Optional: a few words to scan by.' },
        lifespan: { type: 'string', enum: ['lasting', 'working'], description: "Optional: the category's own lifespan is used if left out." },
        replaces: { type: 'integer', description: "Optional: the id of a note this one supersedes. That note is retired; the owner's notes can't be." },
      },
      required: ['text', 'category'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_recall',
    title: 'Search the board',
    description:
      'Search notes, library docs, message board posts and the work tree at once, by words. Use it before you dig into ' +
      'something: someone may have hit it before. Reading changes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A few words, like "sync token rotate".' },
        kinds: { type: 'array', items: { type: 'string', enum: ['note', 'doc', 'post', 'work'] }, description: 'Optional: only these kinds.' },
        limit: { type: 'integer', description: 'Optional: at most this many results (default 20, up to 50).' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'board_work_item',
    title: 'Add or update a spot in the work tree',
    description:
      "Add or update a spot without working on it: record other work in a release, including other people's " +
      '(record_only: true), move its status, set its fields, or give it a one-paragraph summary of where it stands.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Like "lantern/rc-4.2/LAN-219".' },
        title: { type: 'string' },
        kind: { type: 'string', description: 'An item type this board declared (see types.md); "" for none.' },
        status: { type: 'string', description: "One of its type's statuses (see types.md); open or done if it has no type. Any item can be archived." },
        fields: { type: 'object', description: 'Values for its type\'s fields, like {"severity": "high"}. null clears one.' },
        summary: { type: 'string', description: 'Where it stands, in a paragraph. Replaces the last one.' },
        record_only: { type: 'boolean', description: "True for someone else's work, kept so the tree is complete." },
      },
      required: ['path'],
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'board_link',
    title: 'Link two things',
    description:
      'Say how two things relate, like "lantern/LAN-237 depends-on lantern/LAN-219" or "note:12 decided-in thread:5". Links read ' +
      'both ways, and start work shows what holds an item up. Ends: work paths, note:N, thread:N, doc:path. See types.md.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Optional: defaults to what you started work on.' },
        type: { type: 'string', description: 'A declared link type, like "blocks", "depends-on" or "relates-to".' },
        to: { type: 'string', description: 'The other end, like "lantern/LAN-219", "thread:5" or "doc:design/gate.md".' },
        note: { type: 'string', description: 'Optional: a line on why.' },
      },
      required: ['type', 'to'],
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'board_unlink',
    title: 'Remove a link',
    description: "Remove a link that no longer holds, by the id shown as [link N]. The owner's links stay; say so to them instead.",
    inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'board_edit',
    title: 'Revise or move something',
    description:
      'Revise what is on the board as you learn more: rewrite a note or post, retitle a thread or work item, or move one. ' +
      "Agents change what agents wrote; the owner's things stay as they are. Earlier versions are kept. See docs/editing.md.",
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'What to change: "lantern/LAN-212", "note:12", "post:40", "thread:5" or "doc:design/gate.md".' },
        text: { type: 'string', description: 'Note or post: the new text. For a doc, write it again with board_write_doc.' },
        title: { type: 'string', description: 'Note, thread or work item: the new title.' },
        summary: { type: 'string', description: 'Work item: where it stands now.' },
        category: { type: 'string', description: 'Note: another accepted category.' },
        lifespan: { type: 'string', enum: ['lasting', 'working'], description: 'Note: how long it matters.' },
        to: { type: 'string', description: 'Move it: a work path for a work item or note ("" for board-wide), a library path for a doc, a channel for a thread. For link:N, its new other end.' },
        from: { type: 'string', description: 'Link only: its new first end.' },
        type: { type: 'string', description: 'Link only: another declared link type.' },
        note: { type: 'string', description: 'Link only: a new line on why.' },
      },
      required: ['ref'],
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'board_delete',
    title: 'Delete something (to the trash)',
    description:
      'Delete something wrong or no longer needed. It goes to the trash with what belongs to it (a work item takes what is ' +
      "under it) and can be restored. Agents delete what agents wrote. Prefer board_edit if it's only out of date. See docs/editing.md.",
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'What to delete, like "note:12", "lantern/rc-4.2/LAN-212" or "thread:5".' },
        reason: { type: 'string', description: 'One line on why, for the owner and later sessions.' },
      },
      required: ['ref', 'reason'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_restore',
    title: 'Restore from the trash',
    description: 'Put something deleted back where it was, by its id in trash.md. Agents restore what agents deleted; ask the owner for the rest.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'The trash id, shown as [trash N] in trash.md.' } }, required: ['id'] },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_propose',
    title: 'Propose a category or type',
    description:
      'Propose a note category, an item type or a link type when the same need keeps coming up and nothing declared fits. ' +
      'The owner accepts or declines; until then use the closest one. Read categories.md and types.md first.',
    inputSchema: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: ['category', 'item-type', 'link-type'] },
        name: { type: 'string', description: 'Lowercase letters, numbers and -, like "runbook" or "spike".' },
        description: { type: 'string', description: 'One line on what it is for.' },
        reason: { type: 'string', description: 'Why: what keeps coming up that has no good home.' },
        lifespan: { type: 'string', enum: ['lasting', 'working'], description: 'Category: how long its notes matter.' },
        statuses: { type: 'array', items: { type: 'string' }, description: 'Item type: the statuses it moves through, in order.' },
        closed: { type: 'array', items: { type: 'string' }, description: 'Item type: which statuses count as closed. Default: the last.' },
        fields: {
          type: 'array',
          items: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string', enum: ['text', 'number', 'date', 'choice', 'url'] }, choices: { type: 'array', items: { type: 'string' } } } },
          description: 'Item type: optional fields.',
        },
        inverse: { type: 'string', description: 'Link type: how it reads from the other end, like "blocked by".' },
        blocking: { type: 'string', enum: ['', 'to', 'from'], description: 'Link type: "to" if this end holds the other up, "from" if the other end holds this one up.' },
      },
      required: ['what', 'name', 'description', 'reason'],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_start_run',
    title: 'Start a run',
    description:
      "Start your run and get your digest: the owner's questions and notes for you, their board changes since your " +
      "last run, and the board. It records the owner's read receipt. The role is an optional label; without one you " +
      'are a "session". board_start_work starts one for you.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Optional label, like "planning" or "qa", if this board uses them. Default "session".' },
        name: {
          type: 'string',
          description: 'Optional: your own name within the role, like "tests" or "subagent-2", so several agents of one role show apart in the feed.',
        },
      },
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'board_move',
    title: 'Move a card on the board',
    description:
      'Put a spot in the work tree on the board, move it to another column, reorder it, or take it off ("off"). Columns ' +
      'are the board\'s own (kanban.md lists them), plus "backlog". Moving into a done column closes it. Read docs/kanban.md.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The card, as a work tree path like "lantern/rc-4.2/LAN-212". Default: what you started work on.' },
        to: { type: 'string', description: 'A column name from kanban.md, "backlog", or "off" to take it off the board.' },
        before: { type: 'string', description: 'Optional: the path of a card in that column to sit above.' },
        after: { type: 'string', description: 'Optional: the path of a card in that column to sit below.' },
        position: { type: 'integer', description: 'Optional: 0 for the top. Default: the bottom.' },
        title: { type: 'string', description: 'Optional: a title, if the spot is new to the tree.' },
        note: { type: 'string', description: 'Optional: one line on why, kept with the move.' },
      },
      required: ['to'],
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
      'needs_you: when you are blocked on the owner, with urgency and an optional callback_url. Read docs/message-board.md first.',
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
        urgency: { type: 'string', enum: ['blocking', 'later'], description: 'With needs_you: blocking if you have stopped until they answer, later (the default) if you have moved on.' },
        callback_url: {
          type: 'string',
          description: 'With needs_you, optional: a URL the board POSTs the answer to when the owner answers or sets it aside, like your agent server. Loopback only unless the owner allows more. See docs/message-board.md.',
        },
        callback_body: { type: 'string', description: 'With callback_url, optional: a JSON template for the POST body, with placeholders like {{message}} and {{answer}} inside quotes.' },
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
        path: { type: 'string', description: 'Like design/share-gate.md, decisions/0012-sync-conflicts.md or retro/2026-12-07.md.' },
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
    description:
      'Optional: leave a one-line summary of what you did. The owner reads it in the feed and the next session on this spot ' +
      'reads it under earlier sessions. Nothing needs closing without it: the board already shows when you were last active.',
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
 * One board as one agent session sees it: its files and its tools.
 * @param {{api: Function, run?: string, docsDir?: string}} opts
 */
function createBoardSession({ api, run = '', docsDir = DOCS_DIR, now = Date.now }) {
  // One MCP session serves one agent session, so it remembers that session's run on this board.
  let current = run ? { id: run, role: '' } : null;
  let lastSeen = 0; // when this session last told the board its run is active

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
      ['kanban.md', `The board: ${s.kanban.columns.map((c) => `${c.title} (${c.count})`).join(', ')}, and the backlog (${s.kanban.backlog.cards.length}).`],
      ['kanban.json', 'The board as JSON.'],
      ['runs.md', 'The latest run of each role (and each named agent).'],
      ['feed.md', 'Recent activity, with receipts.'],
      ...s.roles.flatMap((r) => [
        [`inbox/${encodeURIComponent(r)}.md`, `Open questions and notes for ${r}.`],
        [`inbox/${encodeURIComponent(r)}.json`, `The same, as JSON.`],
      ]),
      ...s.messages.map((m) => [`messages/${m.id}.md`, `${m.kind === 'ask' ? 'Question' : 'Note'} ${m.id} (${m.status}): ${short(m.text, 60)}`]),
      ['needs.md', `What agents are waiting on the owner for (${s.needs.length} open).`],
      ['work.md', `The work tree: ${s.memory.tree.length} spot${s.memory.tree.length === 1 ? '' : 's'}.`],
      ...s.memory.tree.map((n) => [`work/${n.path}.md`, `${short(n.title, 60)} (${n.status}${n.recordOnly ? ', record only' : ''}, ${n.notes} note${n.notes === 1 ? '' : 's'})`]),
      ['categories.md', 'Note categories: what goes in each, and ones waiting on the owner.'],
      ['types.md', 'Item types and link types this board declared, and ones waiting on the owner.'],
      ['trash.md', 'What was deleted, by whom and why. board_restore brings it back.'],
      ...s.memory.categories.filter((c) => c.status === 'accepted').map((c) => [`memory/${c.name}.md`, `Notes in ${c.name} (${c.notes}).`]),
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
    if (path === 'kanban.md') return md(kanbanText(await api('GET', '/kanban')));
    if (path === 'kanban.json') return { text: JSON.stringify(await api('GET', '/kanban'), null, 2), mimeType: 'application/json' };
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
    if (path === 'work.md') return md(workTreeText((await api('GET', '/work')).tree));
    if ((x = path.match(/^work\/(.+)\.md$/))) {
      const { node } = await api('GET', `/work/${x[1].split('/').map(encodeURIComponent).join('/')}`).catch(notFound(`Nothing at ${x[1]} in the work tree`));
      return md(nodeText(node));
    }
    if (path === 'categories.md') return md(categoriesText((await api('GET', '/categories')).categories));
    if (path === 'trash.md') return md(trashText((await api('GET', '/trash')).trash));
    if (path === 'types.md') {
      const t = await api('GET', '/types');
      return md(typesText(t.item, t.link));
    }
    if ((x = path.match(/^memory\/([a-z0-9-]+)\.md$/))) {
      const { categories } = await api('GET', '/categories');
      const c = categories.find((c) => c.name === x[1]);
      if (!c) throw new NotFound(`No category "${x[1]}". Read categories.md.`);
      const { notes } = await api('GET', `/notes?category=${encodeURIComponent(c.name)}&limit=100`);
      return md(categoryText(c, notes));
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
    if (!current) throw new ToolError('No run yet. Call board_start_work with what you are working on (or board_start_run with your role) first.');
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
    async board_start_work({ on, title, kind, role, name }) {
      wantString('on', on);
      for (const [k, v] of Object.entries({ title, kind, role, name }))
        if (v !== undefined && v !== null && typeof v !== 'string') throw new ToolError(`${k} must be a string`);
      let started = null;
      if (!current || current.finished) {
        // No role: the server uses the connection's X-Board-Role, or "session".
        const out = await api('POST', '/runs', { ...(role ? { role } : {}), ...(name ? { name } : {}) });
        current = { id: out.run.id, role: out.run.role, agent: out.run.agent || '', startedAt: out.run.startedAt };
        lastSeen = now(); // starting already marked it active
        started = out;
      }
      const out = await api('POST', '/work/start', { run: current.id, path: on.trim().replace(/^work\//, '').replace(/\.md$/, ''), title, kind });
      current.work = out.context.node.path;
      const parts = [out.text];
      if (started) {
        parts.push('', '---', '', `You started run ${started.run.id} as ${started.run.role}. Nothing needs closing; if you like, leave a one-line summary with board_finish_run when you're done, and the next session on this reads it.`, '');
        parts.push(digestText({ ...started, owner: started.owner || 'the owner', role: started.run.role, via: 'mcp' }));
      }
      return parts.join('\n');
    },
    async board_remember({ text, category, on, title, lifespan, replaces }) {
      wantString('text', text);
      wantString('category', category);
      for (const [k, v] of Object.entries({ on, title, lifespan }))
        if (v !== undefined && v !== null && typeof v !== 'string') throw new ToolError(`${k} must be a string`);
      if (replaces !== undefined && replaces !== null && (!Number.isInteger(replaces) || replaces < 1)) throw new ToolError('replaces must be a note id, like 12');
      const run = needRun();
      // With no "on", the board places it: on what this run is working on, or board-wide for how-i-work and tools.
      const out = await api('POST', '/notes', { run, text, category, on: on ?? undefined, title, lifespan, replaces });
      const n = out.note;
      return `Noted [${n.id}] in ${n.category} (${n.lifespan}), ${n.on ? `on ${n.on}` : 'board-wide'}.${n.on ? '' : ' Every session sees it when it starts work.'}`;
    },
    async board_recall({ query, kinds, limit }) {
      wantString('query', query);
      const qs = new URLSearchParams({ q: query });
      if (Array.isArray(kinds) && kinds.length) qs.set('kinds', kinds.join(','));
      if (limit !== undefined) qs.set('limit', String(limit));
      return searchText(await api('GET', `/search?${qs}`));
    },
    async board_work_item({ path, title, kind, status, fields, summary, record_only }) {
      wantString('path', path);
      if (fields !== undefined && fields !== null && (typeof fields !== 'object' || Array.isArray(fields))) throw new ToolError('fields must be an object, like {"severity": "high"}');
      const out = await api('PUT', `/work/${path.trim().replace(/^work\//, '').replace(/\.md$/, '').split('/').map(encodeURIComponent).join('/')}`, {
        run: needRun(), title, kind, status, fields, summary, ...(record_only === undefined ? {} : { record_only: record_only === true }),
      });
      const n = out.node;
      return `${n.path}${n.title !== n.name ? `: ${n.title}` : ''} (${[n.kind, n.status, n.recordOnly && 'record only'].filter(Boolean).join(', ')}). Read it at work/${n.path}.md.`;
    },
    async board_link({ from, type, to, note }) {
      wantString('type', type);
      wantString('to', to);
      if (from !== undefined && from !== null && typeof from !== 'string') throw new ToolError('from must be a string');
      const run = needRun();
      const start = from ?? current.work;
      if (!start) throw new ToolError('Say what to link from, or call board_start_work first so it defaults to that.');
      const out = await api('POST', '/links', { run, from: start, type, to, note });
      const l = out.link;
      return `Linked [link ${l.id}]: ${l.from.ref} ${l.type.replace(/-/g, ' ')} ${l.to.ref}. Both ends show it.`;
    },
    async board_unlink({ id }) {
      if (!Number.isInteger(id) || id < 1) throw new ToolError('id is the number shown as [link N]');
      const out = await api('POST', `/links/${id}/remove`, { run: needRun() });
      return `Removed link ${out.link.id} (${out.link.from.ref} ${out.link.type.replace(/-/g, ' ')} ${out.link.to.ref}).`;
    },
    async board_edit({ ref, text, title, summary, category, lifespan, to, from, type, note }) {
      wantString('ref', ref);
      for (const [k, v] of Object.entries({ text, title, summary, category, lifespan, to, from, type, note }))
        if (v !== undefined && v !== null && typeof v !== 'string') throw new ToolError(`${k} must be a string`);
      const run = needRun();
      const r = ref.trim();
      const kind = (r.match(/^(note|post|thread|ask|doc|work|message|tell|link):/i)?.[1] || 'work').toLowerCase();
      if (kind === 'link') {
        if ([text, title, summary, category, lifespan].some((v) => v !== undefined && v !== null)) throw new ToolError('A link takes from, to, type or note.');
        if ([from, to, type, note].every((v) => v === undefined || v === null)) throw new ToolError('Say what changes: from, to, type or note.');
        const { link: l } = await api('POST', `/links/${encodeURIComponent(r.slice(5).replace(/^#/, ''))}`, { run, from, to, type, note });
        return `Link ${l.id} is now ${l.from.ref} ${l.type.replace(/-/g, ' ')} ${l.to.ref}. What it was is kept in its history.`;
      }
      if ([from, type, note].some((v) => v !== undefined && v !== null)) throw new ToolError('from, type and note are for links (link:N).');
      const changes = { text, title, summary, category, lifespan };
      const given = Object.keys(changes).filter((k) => changes[k] !== undefined && changes[k] !== null);
      const wants = { note: ['text', 'title', 'category', 'lifespan'], post: ['text'], thread: ['title'], ask: ['title'], work: ['title', 'summary'], doc: [] }[kind];
      if (!wants) throw new ToolError("The owner's asks and tells are theirs to edit.");
      const wrong = given.filter((k) => !wants.includes(k));
      if (wrong.length) throw new ToolError(`${kind === 'doc' ? 'A doc' : `A ${kind}`} doesn't take ${wrong.join(' or ')}.${kind === 'doc' ? ' Write it again with board_write_doc, or move it with to.' : ''}`);
      if (!given.length && (to === undefined || to === null)) throw new ToolError('Say what changes: text, title, summary, category, lifespan, or to (to move it).');
      const id = r.slice(r.indexOf(':') + 1).replace(/^#/, '');
      const lines = [];
      if (given.length) {
        if (kind === 'note') {
          const { note } = await api('POST', `/notes/${encodeURIComponent(id)}`, { run, text, title, category, lifespan });
          lines.push(`Edited note [${note.id}] (${note.category}${note.on ? `, on ${note.on}` : ', board-wide'}).`);
        } else if (kind === 'post') {
          const { thread } = await api('POST', `/posts/${encodeURIComponent(id)}`, { run, text });
          lines.push(`Edited post ${id} in [${thread.id}] "${thread.title}".`);
        } else if (kind === 'thread' || kind === 'ask') {
          const { thread } = await api('POST', `/threads/${encodeURIComponent(id)}`, { run, title });
          lines.push(`Renamed thread [${thread.id}] to "${thread.title}".`);
        } else {
          const path = r.replace(/^work:/i, '').replace(/^work\//, '').replace(/\.md$/, '');
          const { node } = await api('PUT', `/work/${path.split('/').map(encodeURIComponent).join('/')}`, { run, title, summary });
          lines.push(`Updated ${node.path}.`);
        }
      }
      if (to !== undefined && to !== null) {
        const out = await api('POST', '/move', { run, ref: r, to });
        if (out.node) lines.push(`Moved it to ${out.node.path}${out.moved > 1 ? `, with ${out.moved - 1} item${out.moved === 2 ? '' : 's'} under it` : ''}.`);
        else if (out.doc) lines.push(`Moved it to library/${out.doc.path}.`);
        else if (out.thread) lines.push(`Moved it to #${out.thread.channel}.`);
        else lines.push(`Moved note [${out.note.id}] ${out.note.on ? `to ${out.note.on}` : 'to the whole board'}.`);
      }
      return `${lines.join(' ')} What it said before is kept in its history.`;
    },
    async board_delete({ ref, reason }) {
      wantString('ref', ref);
      wantString('reason', reason);
      const out = await api('POST', '/trash', { run: needRun(), ref: ref.trim(), reason });
      const d = out.deleted;
      return `Deleted ${d.ref.replace(/^work:/, '')}${d.summary ? ` (${d.summary})` : ''}. It's in the trash as [trash ${d.id}]; board_restore brings it back.`;
    },
    async board_restore({ id }) {
      if (!Number.isInteger(id) || id < 1) throw new ToolError('id is the number shown as [trash N] in trash.md');
      const out = await api('POST', `/trash/${id}/restore`, { run: needRun() });
      const r = out.restored;
      return `Restored ${r.ref.replace(/^work:/, '')}.${r.archived?.length ? ` ${r.archived.length} note${r.archived.length === 1 ? '' : 's'} came back archived: their category was switched off.` : ''}`;
    },
    async board_propose(p) {
      const { what, name, description, reason } = p;
      wantString('what', what);
      wantString('name', name);
      wantString('description', description);
      wantString('reason', reason);
      const run = needRun();
      if (what === 'category') {
        const out = await api('POST', '/categories', { run, name, description, lifespan: p.lifespan, reason });
        return `Proposed the category "${out.category.name}". It's waiting on the owner; until they accept it, file notes in the closest accepted category.`;
      }
      if (what !== 'item-type' && what !== 'link-type') throw new ToolError('what is "category", "item-type" or "link-type"');
      const family = what === 'item-type' ? 'item' : 'link';
      const spec = family === 'item' ? { statuses: p.statuses, closed: p.closed, fields: p.fields } : { inverse: p.inverse, blocking: p.blocking };
      const out = await api('POST', '/types', { run, family, name, description, reason, ...spec });
      return `Proposed the ${family} type "${out.type.name}". It's waiting on the owner; until they accept it, use what is declared (types.md).`;
    },
    async board_start_run({ role, name }) {
      if (role !== undefined && role !== null && typeof role !== 'string') throw new ToolError('role must be a string');
      if (name !== undefined && typeof name !== 'string') throw new ToolError('name must be a string');
      const out = await api('POST', '/runs', { role, ...(name ? { name } : {}) });
      current = { id: out.run.id, role: out.run.role, agent: out.run.agent || '', startedAt: out.run.startedAt };
        lastSeen = now(); // starting already marked it active
      return digestText({ ...out, owner: out.owner || 'the owner', role: out.run.role, via: 'mcp' });
    },
    async board_move({ path, to, before, after, position, title, note }) {
      wantString('to', to);
      for (const [k, v] of Object.entries({ path, before, after, title, note }))
        if (v !== undefined && v !== null && typeof v !== 'string') throw new ToolError(`${k} must be a string`);
      if (position !== undefined && position !== null && (!Number.isInteger(position) || position < 0)) throw new ToolError('position is 0 for the top, 1 for the next...');
      const run = needRun();
      const card = (path ?? current.work ?? '').trim().replace(/^work\//, '').replace(/\.md$/, '');
      if (!card) throw new ToolError('Say which card (path), or call board_start_work first so it defaults to that.');
      const out = await api('POST', '/kanban/move', { run, path: card, to, before, after, position, title, note });
      const c = out.card;
      const where = c.column === null ? 'off the board' : `in ${c.column === 'backlog' ? 'the backlog' : c.column}`;
      return [`${c.path} is ${where} (status ${c.status}).`, out.warning ? `Note: ${out.warning}` : ''].filter(Boolean).join('\n');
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
    async board_post({ thread, channel, title, text, to, doc, needs_you, urgency, callback_url, callback_body, resolve }) {
      wantString('text', text);
      const run = needRun();
      for (const [k, v] of Object.entries({ channel, title, to, doc, needs_you, urgency, callback_url, callback_body }))
        if (v !== undefined && v !== null && typeof v !== 'string') throw new ToolError(`${k} must be a string`);
      let out;
      if (thread !== undefined && thread !== null) {
        if (!Number.isInteger(thread) || thread < 1) throw new ToolError('thread must be a thread id, like 12');
        if (channel || title) throw new ToolError('To reply, give thread and text only. To start a thread, leave thread out.');
        out = await api('POST', `/threads/${thread}/posts`, { run, text, needs_you, urgency, callback_url, callback_body, resolve: resolve === true });
      } else {
        if (!channel || !title) throw new ToolError('To start a thread, give channel, title and text. To reply, give thread and text.');
        out = await api('POST', '/threads', { run, channel, title, text, to, doc, needs_you, urgency, callback_url, callback_body });
      }
      const t = out.thread;
      return (
        `Posted in [${t.id}] "${t.title}" (#${t.channel}). Read it all at threads/${t.id}.md.` +
        (needs_you
          ? ` It's in the owner's Needs you lane now${t.needs?.urgency === 'blocking' ? ', marked blocking' : ''}; their reply comes in your next digest` +
            (t.needs?.callback ? ` and is POSTed to ${t.needs.callback}.` : '.')
          : '') +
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

  // A tool call that wrote nothing still shows the run is active. Writes mark it
  // on the server; this covers reads and searches, at most once a minute.
  async function touch() {
    if (!current || current.finished || now() - lastSeen < 60_000) return;
    lastSeen = now();
    await api('POST', `/runs/${encodeURIComponent(current.id)}/seen`, {}).catch(() => {});
  }

  return { handlers, readPath, listPath, files, touch, get run() { return current; } };
}

const BOARD_PROP = {
  type: 'string',
  description: 'Which board. Leave out when this connection reaches one board; with several it is required (boards.md lists them).',
};
const withBoard = (tools) => tools.map((t) => ({ ...t, inputSchema: { ...t.inputSchema, properties: { board: BOARD_PROP, ...t.inputSchema.properties } } }));

/**
 * The protocol side, independent of transport. One connection can reach
 * several boards: every tool takes a board, which may be left out when there
 * is just one, and the files of each board sit under its name.
 * @param {{
 *   api: (method: string, path: string, body?: object, board?: string) => Promise<any>,
 *   board?: string,                          one fixed board (a connection sent with X-Board)
 *   listBoards?: () => Promise<string[]>,    or: the boards this connection's key reaches
 *   run?: string, docsDir?: string, now?: () => number,   a clock, for tests
 * }} opts
 */
export function createMcpServer({ api, board = '', listBoards, run = '', docsDir = DOCS_DIR, now = Date.now }) {
  const fixed = !listBoards;
  const sessions = new Map();
  const tools = withBoard(TOOLS);

  async function boards() {
    if (fixed) return [board || 'default'];
    return [...(await listBoards())];
  }

  function session(name) {
    let s = sessions.get(name);
    if (!s) {
      s = createBoardSession({ api: (m, p, b) => api(m, p, b, name), run: fixed ? run : '', docsDir, now });
      sessions.set(name, s);
    }
    return s;
  }

  const listing = (list) => list.map((b) => `"${b}"`).join(', ');

  /** The board a call is for: the one it names, or the only one there is. */
  async function pick(name) {
    const list = await boards();
    if (name !== undefined && name !== null && name !== '') {
      if (typeof name !== 'string') throw new ToolError('board must be a string');
      const n = name.trim();
      const hit = list.find((b) => b === n) || list.find((b) => b.toLowerCase() === n.toLowerCase());
      if (!hit) throw new ToolError(`No board "${n}" on this connection. It reaches ${listing(list)}.`);
      return hit;
    }
    if (list.length === 1) return list[0];
    throw new ToolError(`This connection reaches ${list.length} boards, so say which with board: ${listing(list)}. boards.md has what's on each.`);
  }

  /**
   * A path on one board's own files, when the connection reaches several and
   * the path starts with a board's name. With one board, paths are the board's
   * own, so a board named "work" or "docs" keeps its folders.
   */
  function split(list, path) {
    if (list.length < 2) return null;
    const slash = path.indexOf('/');
    if (slash === -1) return null;
    const head = path.slice(0, slash);
    const b = list.find((x) => x === head) || list.find((x) => x.toLowerCase() === head.toLowerCase());
    return b ? { board: b, rest: path.slice(slash + 1) } : null;
  }

  async function boardsText(list) {
    const lines = ['# Boards', '', `This connection reaches ${list.length === 1 ? 'one board' : `${list.length} boards`}. ${list.length === 1 ? 'Tools use it without being told.' : 'Every tool takes board: one of these names. Its files are under its name, like ' + `${list[0]}/kanban.md.`}`, ''];
    for (const b of list) {
      let line = `- **${b}**`;
      try {
        const k = await api('GET', '/kanban', undefined, b);
        line += `: ${k.columns.map((c) => `${c.title} ${c.count}`).join(', ')}, backlog ${k.backlog.cards.length}`;
      } catch (err) {
        line += `: couldn't read it (${err.message})`;
      }
      lines.push(line);
    }
    return lines.join('\n');
  }

  async function readme(list) {
    const doc = await session(list[0]).readPath('README.md');
    const tail =
      list.length === 1
        ? `\n\n## The board on this connection\n\nThis connection reaches one board, **${list[0]}**, so tools use it without being told.\n`
        : `\n\n## The boards on this connection\n\nThis connection reaches ${list.length} boards: ${list.map((b) => `**${b}**`).join(', ')}. Every tool takes \`board\`, and it's required: name the board the work belongs on. Each board's files are under its name, like \`${list[0]}/kanban.md\`; boards.md has what's on each. Your run is per board: starting work on one board doesn't start a run on another.\n`;
    return { text: doc.text + tail, mimeType: 'text/markdown' };
  }

  async function files() {
    const list = await boards();
    const one = session(list[0]);
    const own = await one.files();
    const top = [own.find(([p]) => p === 'README.md'), ['boards.md', `The boards this connection reaches (${list.length}).`]].filter(Boolean);
    if (list.length === 1) return [...top, ...own.filter(([p]) => p !== 'README.md')];
    const docs = own.filter(([p]) => p.startsWith('docs/'));
    const per = [];
    for (const b of list) {
      for (const [p, d] of await session(b).files()) if (p !== 'README.md' && !p.startsWith('docs/')) per.push([`${b}/${p}`, d]);
    }
    return [...top, ...per, ...docs];
  }

  async function readPath(raw) {
    const path = normalize(raw);
    const list = await boards();
    if (path === 'README.md') return readme(list);
    if (path === 'boards.md') return md(await boardsText(list));
    const on = split(list, path);
    if (on) return session(on.board).readPath(on.rest);
    if (list.length === 1 || path.startsWith('docs/')) return session(list[0]).readPath(path);
    throw new NotFound(`This connection reaches several boards, so put the board first, like "${list[0]}/${path.split('/').pop()}", or pass board. Boards: ${listing(list)}.`);
  }

  async function listPath(raw) {
    const dir = normalize(raw).replace(/\/$/, '');
    const list = await boards();
    const on = split(list, `${dir}/`);
    if (on) {
      const out = await session(on.board).listPath(on.rest.replace(/\/$/, ''));
      return out && out.replace(/^# .*$/m, `# ${dir}/`);
    }
    if (list.length === 1 || dir === 'docs' || dir.startsWith('docs/')) {
      if (dir) return session(list[0]).listPath(dir);
      const out = await session(list[0]).listPath('');
      return out && out.replace(/^(- README\.md .*)$/m, `$1\n- boards.md  The boards this connection reaches (1).`);
    }
    if (dir) return null;
    const lines = ['# board/', '', `- README.md  ${docDescription('README.md')}`, `- boards.md  The boards this connection reaches (${list.length}).`];
    for (const b of list) lines.push(`- ${b}/  The board "${b}": kanban.md, the work tree, threads, the library and its runs.`);
    lines.push(`- docs/  ${folderDescription('docs')}`);
    return lines.join('\n');
  }

  async function readTool({ board: name, path = '' }) {
    if (typeof path !== 'string') throw new ToolError('path must be a string');
    const p = normalize(path).replace(/\/$/, '');
    if (name !== undefined && name !== null && name !== '') {
      // A named board reads that board's own files; the path is never taken as another board.
      const b = await pick(name);
      if (p === 'README.md' || p === 'boards.md') return (await readPath(p)).text;
      const s = session(b);
      if (/\.(md|json)$/.test(p)) return (await s.readPath(p)).text;
      const out = await s.listPath(p);
      if (out !== null) return out;
      return (await s.readPath(p)).text;
    }
    if (/\.(md|json)$/.test(p)) return (await readPath(p)).text;
    const out = await listPath(p);
    if (out !== null) return out;
    return (await readPath(p)).text;
  }

  // ---- JSON-RPC ------------------------------------------------------------

  async function dispatch(method, params) {
    params ??= {};
    if (typeof params !== 'object') throw rpcError(-32602, 'params must be an object');
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        const list = await boards();
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
          serverInfo: { name: 'agent-board', title: 'Agent board', version: VERSION },
          instructions:
            INSTRUCTIONS +
            (list.length === 1
              ? ` This connection reaches one board, "${list[0]}".`
              : ` This connection reaches ${list.length} boards (${listing(list)}): every tool needs board, so name the one the work belongs on.`),
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools };
      case 'tools/call': {
        const name = params.name;
        if (name !== 'board_read' && !TOOLS.some((t) => t.name === name)) throw rpcError(-32602, `Unknown tool: ${name}`);
        try {
          const args = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {};
          let text;
          if (name === 'board_read') text = await readTool(args);
          else {
            const b = await pick(args.board);
            delete args.board;
            text = await session(b).handlers[name](args);
          }
          for (const sess of sessions.values()) await sess.touch();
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
      case 'resources/templates/list': {
        const pre = (await boards()).length === 1 ? '' : '{board}/';
        return {
          resourceTemplates: [
            { uriTemplate: `${SCHEME}${pre}inbox/{role}.md`, name: 'inbox', description: 'Open questions and notes for a role.', mimeType: 'text/markdown' },
            { uriTemplate: `${SCHEME}${pre}inbox/{role}.json`, name: 'inbox-json', description: 'Open questions and notes for a role, as JSON.', mimeType: 'application/json' },
            { uriTemplate: `${SCHEME}${pre}messages/{id}.md`, name: 'message', description: 'One question or note with its answer and receipts.', mimeType: 'text/markdown' },
          ],
        };
      }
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

  return {
    handle,
    readPath,
    listPath,
    files,
    boards,
    /** The run on a board (the only board, if none is named). */
    run(name) {
      const s = name ? sessions.get(name) : sessions.size === 1 ? [...sessions.values()][0] : null;
      return s?.run ?? null;
    },
  };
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
  'docs/kanban.md': 'The board: columns, the backlog, moving cards, and how columns and statuses go together.',
  'docs/asks-and-tells.md': 'How questions and notes move, and who closes them.',
  'docs/memory.md': 'The work tree, notes, categories and search: what to note and where.',
  'docs/editing.md': "Fixing what's out of date, deleting to the trash, and restoring.",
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
    work: 'The work tree: one file per spot, with its notes and sessions.',
    memory: 'Notes, one file per category.',
  })[f] || 'Folder.';

function kanbanText(k) {
  return [
    '# The board',
    '',
    'Columns left to right, each top first, then the backlog. Move cards with board_move; docs/kanban.md has the rules.',
    '',
    ...kanbanLines(k),
  ].join('\n');
}

function needsText(st) {
  const waiting = st.needs.filter((t) => t.needs.status === 'waiting');
  if (!waiting.length) return `# Waiting on ${st.owner}\n\nNothing. When you're blocked on ${st.owner}, post with needs_you (see docs/message-board.md).`;
  return [
    `# Waiting on ${st.owner}`,
    '',
    ...waiting.map((t) => `- [${t.id}]${t.needs.urgency === 'blocking' ? ' BLOCKING' : ''} ${t.needs.role}${t.needs.agent ? ` (${t.needs.agent})` : ''} since ${t.needs.at}: ${oneLine(t.needs.text)} (#${t.channel} "${oneLine(t.title)}")`),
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
    t.needs ? `- needs ${owner}: ${oneLine(t.needs.text)} (${t.needs.status === 'waiting' ? 'waiting' : `${owner} replied`}${t.needs.urgency === 'blocking' ? ', blocking' : ''})` : '',
    t.needs?.callback ? `- answer goes to: ${t.needs.callback}` : '',
    ...(t.callbacks || []).slice(0, 3).map((c) => `- callback to ${c.host}: ${c.status}${c.error ? ` (${oneLine(c.error)})` : ''}, ${c.attempts} tr${c.attempts === 1 ? 'y' : 'ies'}`),
  ].filter(Boolean);
  // Each post is quoted, so nothing inside one can pass for another author's post.
  const posts = t.posts.map((p) =>
    [`## ${p.author}, ${p.at} [post ${p.id}]${p.editedAt ? ` (edited ${p.editedAt})` : ''}${p.needs ? ` (needs ${owner}: ${oneLine(p.needs)})` : ''}`, '', String(p.text).split('\n').map((l) => `> ${l}`).join('\n')].join('\n'),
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

function trashText(trash) {
  if (!trash.length) return '# Trash\n\nNothing deleted.';
  return [
    '# Trash (newest first)',
    '',
    'Deleted things wait here until the owner empties them. board_restore puts one back; agents restore what agents deleted.',
    '',
    ...trash.map((t) => `- [trash ${t.id}] ${t.ref.replace(/^work:/, '')}: ${oneLine(t.title)}${t.summary ? ` (${t.summary})` : ''}. Deleted by ${t.by} at ${t.deletedAt}${t.reason ? `: ${oneLine(t.reason)}` : ''}`),
  ].join('\n');
}

function runText(run) {
  if (!run) return '# Your run\n\nNo run yet. Call board_start_run with your role to start one and get your digest.';
  if (run.finished) return `# Your run\n\nRun ${run.id} (${run.role}) has its summary. Start another with board_start_run only if you are doing a new run.`;
  const role = run.role || '(started elsewhere; role unknown here)';
  return [`# Your run`, '', `- id: ${run.id}`, `- role: ${role}`, run.agent ? `- name: ${run.agent}` : '', run.startedAt ? `- started: ${run.startedAt}` : '', '', 'Nothing needs closing. If you like, leave a one-line summary with board_finish_run when you are done.']
    .filter((l, i, a) => l !== '' || a[i - 1] !== '')
    .join('\n');
}

function runsText(st) {
  if (!st.runs.length) return '# Runs\n\nNo runs yet.';
  return [
    '# Latest run of each role (and each named agent)',
    '',
    ...st.runs.map(
      (r) => `- **${r.role}**${r.agent ? ` (${r.agent})` : ''} ${r.id}, started ${r.startedAt}, last active ${r.lastAt || r.startedAt}${r.summary ? `: ${r.summary}` : ''}`,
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
