-- A board database written by agent-board main at 2b6b8c0f3c3e0ff3884d67214c9ce0c849751232, before editing and the trash.
-- The search index is left out; the board rebuilds it on open. It was seeded with:
--   import { Store } from '../src/store.js';
--   const s = new Store(process.argv[2], { owner: 'John' });
--   const P = 'work';
--   s.declareType(P, { family: 'item', name: 'ticket', description: 'A ticket.', statuses: ['todo', 'doing', 'done'], fields: [{ name: 'severity', type: 'choice', choices: ['low','high'] }] });
--   const r = s.startRun(P, 'session', { agent: 'seed' }).run.id;
--   s.startWork(P, { runId: r, path: 'lantern/rc-4.2/LAN-212', title: 'Copy keeps sharing', kind: 'ticket' });
--   s.putNode(P, { runId: r, path: 'lantern/rc-4.2/LAN-219', title: 'Other ticket', kind: 'ticket', status: 'doing', fields: { severity: 'high' } });
--   const n1 = s.remember(P, { runId: r, text: 'Sync tokens cache 10 min.', category: 'gotcha', on: 'lantern' });
--   s.remember(P, { text: 'Keep PRs small.', category: 'how-i-work' });
--   s.remember(P, { runId: r, text: 'Repro found.', category: 'progress' });
--   s.addLink(P, { runId: r, from: 'lantern/rc-4.2/LAN-212', type: 'depends-on', to: 'lantern/rc-4.2/LAN-219' });
--   s.writeDoc(P, { runId: r, path: 'design/gate.md', body: '# Gate\n\nv1' });
--   s.writeDoc(P, { runId: r, path: 'design/gate.md', body: '# Gate\n\nv2' });
--   s.writeDoc(P, { path: 'owner/plan.md', body: '# Plan\n\nmine' });
--   const t = s.post(P, { runId: r, channel: 'dev', title: 'Need a call', text: 'Which way?', needsYou: 'Pick A or B' });
--   s.post(P, { thread: t.id, text: 'A' });
--   s.post(P, { runId: r, channel: 'dev', title: 'FYI', text: 'heads up' });
--   s.moveCard(P, { runId: r, path: 'lantern/rc-4.2/LAN-212', to: 'doing' });
--   s.humanMessage(P, 'ask', { text: 'How is it going?' });
--   s.humanMessage(P, 'tell', { text: 'Use the staging db.' });
--   s.finishRun(P, r, 'seeded');
--   s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
--   s.close();
--   console.log('seeded', n1.id);
BEGIN;
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  role TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary TEXT NOT NULL DEFAULT '',
  seen_event_id INTEGER NOT NULL DEFAULT 0,
  agent TEXT NOT NULL DEFAULT ''
, seen_post_id INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT '');
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL,
  item_id INTEGER,
  text TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE reads (
  event_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (event_id, run_id)
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  event_id INTEGER,
  created_at TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '',
  answered_by TEXT,
  answered_at TEXT,
  closed_at TEXT
);
CREATE TABLE acks (
  message_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  PRIMARY KEY (message_id, run_id)
);
CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  who TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  via TEXT NOT NULL DEFAULT 'http',
  method TEXT NOT NULL,
  project TEXT,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT ''
, source TEXT NOT NULL DEFAULT '');
CREATE TABLE channels (
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project, name)
);
CREATE TABLE threads (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  channel TEXT NOT NULL,
  title TEXT NOT NULL,
  to_role TEXT NOT NULL DEFAULT '',
  started_kind TEXT NOT NULL,
  started_role TEXT NOT NULL DEFAULT '',
  started_agent TEXT NOT NULL DEFAULT '',
  doc_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  needs TEXT NOT NULL DEFAULT '',
  needs_status TEXT NOT NULL DEFAULT '',
  needs_role TEXT NOT NULL DEFAULT '',
  needs_agent TEXT NOT NULL DEFAULT '',
  needs_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, needs_urgency TEXT NOT NULL DEFAULT '', callback_url TEXT NOT NULL DEFAULT '', callback_body TEXT NOT NULL DEFAULT '');
CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  text TEXT NOT NULL,
  needs TEXT NOT NULL DEFAULT '',
  event_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE docs (
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'agent',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project, path)
);
CREATE TABLE doc_versions (
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  written_at TEXT NOT NULL,
  PRIMARY KEY (project, path, version)
);
CREATE TABLE work_nodes (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  pkey TEXT NOT NULL,
  parent_id INTEGER,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  summary TEXT NOT NULL DEFAULT '',
  record_only INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, fields TEXT NOT NULL DEFAULT '{}', col TEXT, rank REAL NOT NULL DEFAULT 0, col_at TEXT,
  UNIQUE(project, pkey)
);
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  node_id INTEGER,
  category TEXT NOT NULL,
  lifespan TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  agent TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  replaced_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE categories (
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  lifespan TEXT NOT NULL,
  status TEXT NOT NULL,
  proposed_by TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  PRIMARY KEY (project, name)
);
CREATE TABLE node_runs (
  run_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, node_id)
);
CREATE TABLE types (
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
CREATE TABLE links (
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
CREATE TABLE callbacks (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  body TEXT NOT NULL,
  event TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  next_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE TABLE boards (
  project TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  columns TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  admin INTEGER NOT NULL DEFAULT 0,
  boards TEXT NOT NULL DEFAULT '"*"',
  created TEXT NOT NULL
);
CREATE TABLE signin_links (
  hash TEXT PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created TEXT NOT NULL,
  expires TEXT NOT NULL,
  used TEXT,
  -- A link made from a signed-in browser signs in no longer than that browser is.
  session_until TEXT
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  expires TEXT NOT NULL
);
CREATE TABLE keys (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  hash TEXT NOT NULL UNIQUE,
  boards TEXT NOT NULL DEFAULT '"*"',
  created TEXT NOT NULL
);
CREATE TABLE access_settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX events_project ON events(project, id);
CREATE INDEX messages_project ON messages(project, status);
CREATE INDEX runs_project_role ON runs(project, role, started_at);
CREATE INDEX threads_project ON threads(project, updated_at);
CREATE INDEX posts_thread ON posts(thread_id, id);
CREATE INDEX posts_project ON posts(project, id);
CREATE INDEX notes_node ON notes(project, node_id, status);
CREATE INDEX nodes_parent ON work_nodes(project, parent_id);
CREATE INDEX links_from ON links(project, from_ref);
CREATE INDEX links_to ON links(project, to_ref);
CREATE INDEX callbacks_pending ON callbacks (status, next_at);
CREATE INDEX callbacks_thread ON callbacks (project, thread_id);
CREATE INDEX nodes_board ON work_nodes(project, col, rank);
CREATE INDEX events_card ON events(project, json_extract(data, '$.node'));
INSERT INTO runs (id, project, role, started_at, finished_at, summary, seen_event_id, agent, seen_post_id, source) VALUES ('r_e6ac511cfe', 'work', 'session', '2026-12-08T17:38:52.905Z', '2026-12-08T17:38:52.941Z', 'seeded', 1, 'seed', 0, '');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (1, 'work', '2026-12-08T17:38:52.902Z', 'John', 'human', NULL, 'type.declared', NULL, 'John declared the item type "ticket"', '{"family":"item","name":"ticket"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (2, 'work', '2026-12-08T17:38:52.906Z', 'session', 'agent', 'r_e6ac511cfe', 'run.started', NULL, 'Session (seed) started and read 0 updates from John', '{"read":[]}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (3, 'work', '2026-12-08T17:38:52.912Z', 'session', 'agent', 'r_e6ac511cfe', 'work.started', NULL, 'Session (seed) started work on lantern/rc-4.2/LAN-212 (new)', '{"path":"lantern/rc-4.2/LAN-212"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (4, 'work', '2026-12-08T17:38:52.919Z', 'session', 'agent', 'r_e6ac511cfe', 'work.created', NULL, 'Session (seed) added lantern/rc-4.2/LAN-219 to the work tree', '{"path":"lantern/rc-4.2/LAN-219"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (5, 'work', '2026-12-08T17:38:52.922Z', 'session', 'agent', 'r_e6ac511cfe', 'note.added', NULL, 'Session (seed) noted (gotcha, lantern): Sync tokens cache 10 min.', '{"noteId":1,"category":"gotcha","path":"lantern"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (6, 'work', '2026-12-08T17:38:52.923Z', 'John', 'human', NULL, 'note.added', NULL, 'John noted (how-i-work): Keep PRs small.', '{"noteId":2,"category":"how-i-work","path":null}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (7, 'work', '2026-12-08T17:38:52.924Z', 'session', 'agent', 'r_e6ac511cfe', 'note.added', NULL, 'Session (seed) noted (progress, lantern/rc-4.2/LAN-212): Repro found.', '{"noteId":3,"category":"progress","path":"lantern/rc-4.2/LAN-212"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (8, 'work', '2026-12-08T17:38:52.926Z', 'session', 'agent', 'r_e6ac511cfe', 'link.added', NULL, 'Session (seed) linked lantern/rc-4.2/LAN-212 depends on lantern/rc-4.2/LAN-219', '{"link":1}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (9, 'work', '2026-12-08T17:38:52.928Z', 'session', 'agent', 'r_e6ac511cfe', 'doc.written', NULL, 'Session (seed) wrote design/gate.md: Gate', '{"path":"design/gate.md","version":1}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (10, 'work', '2026-12-08T17:38:52.929Z', 'session', 'agent', 'r_e6ac511cfe', 'doc.written', NULL, 'Session (seed) updated design/gate.md (v2): Gate', '{"path":"design/gate.md","version":2}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (11, 'work', '2026-12-08T17:38:52.930Z', 'John', 'human', NULL, 'doc.written', NULL, 'John wrote owner/plan.md: Plan', '{"path":"owner/plan.md","version":1}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (12, 'work', '2026-12-08T17:38:52.932Z', 'session', 'agent', 'r_e6ac511cfe', 'needs.raised', NULL, 'Session (seed) needs John: Pick A or B', '{"threadId":1,"postId":1,"channel":"dev"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (13, 'work', '2026-12-08T17:38:52.934Z', 'John', 'human', NULL, 'post.created', NULL, 'John replied in "Need a call": A', '{"threadId":1,"postId":2,"channel":"dev"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (14, 'work', '2026-12-08T17:38:52.935Z', 'session', 'agent', 'r_e6ac511cfe', 'post.created', NULL, 'Session (seed) started "FYI" in #dev', '{"threadId":2,"postId":3,"channel":"dev"}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (15, 'work', '2026-12-08T17:38:52.938Z', 'session', 'agent', 'r_e6ac511cfe', 'card.added', NULL, 'Session (seed) put LAN-212 "Copy keeps sharing" in Doing (now doing)', '{"node":3,"path":"lantern/rc-4.2/LAN-212","from":null,"to":"doing","note":""}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (16, 'work', '2026-12-08T17:38:52.940Z', 'John', 'human', NULL, 'ask.created', NULL, 'John asked every role: "How is it going?"', '{"messageId":1}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (17, 'work', '2026-12-08T17:38:52.941Z', 'John', 'human', NULL, 'tell.created', NULL, 'John told every role: "Use the staging db."', '{"messageId":2}');
INSERT INTO events (id, project, at, actor, actor_kind, run_id, kind, item_id, text, data) VALUES (18, 'work', '2026-12-08T17:38:52.942Z', 'session', 'agent', 'r_e6ac511cfe', 'run.finished', NULL, 'Session (seed) finished: seeded', '{"counts":{"card.added":1,"doc.written":2,"link.added":1,"needs.raised":1,"note.added":2,"post.created":1,"run.started":1,"work.created":1,"work.started":1}}');
INSERT INTO messages (id, project, kind, text, role, status, event_id, created_at, answer, answered_by, answered_at, closed_at) VALUES (1, 'work', 'ask', 'How is it going?', '', 'open', 16, '2026-12-08T17:38:52.940Z', '', NULL, NULL, NULL);
INSERT INTO messages (id, project, kind, text, role, status, event_id, created_at, answer, answered_by, answered_at, closed_at) VALUES (2, 'work', 'tell', 'Use the staging db.', '', 'open', 17, '2026-12-08T17:38:52.941Z', '', NULL, NULL, NULL);
INSERT INTO channels (project, name, created_at) VALUES ('work', 'dev', '2026-12-08T17:38:52.932Z');
INSERT INTO threads (id, project, channel, title, to_role, started_kind, started_role, started_agent, doc_path, status, needs, needs_status, needs_role, needs_agent, needs_at, created_at, updated_at, needs_urgency, callback_url, callback_body) VALUES (1, 'work', 'dev', 'Need a call', '', 'agent', 'session', 'seed', '', 'open', 'Pick A or B', 'answered', 'session', 'seed', '2026-12-08T17:38:52.932Z', '2026-12-08T17:38:52.932Z', '2026-12-08T17:38:52.934Z', 'later', '', '');
INSERT INTO threads (id, project, channel, title, to_role, started_kind, started_role, started_agent, doc_path, status, needs, needs_status, needs_role, needs_agent, needs_at, created_at, updated_at, needs_urgency, callback_url, callback_body) VALUES (2, 'work', 'dev', 'FYI', '', 'agent', 'session', 'seed', '', 'open', '', '', '', '', NULL, '2026-12-08T17:38:52.935Z', '2026-12-08T17:38:52.935Z', '', '', '');
INSERT INTO posts (id, project, thread_id, kind, role, agent, run_id, text, needs, event_id, created_at) VALUES (1, 'work', 1, 'agent', 'session', 'seed', 'r_e6ac511cfe', 'Which way?', 'Pick A or B', 12, '2026-12-08T17:38:52.932Z');
INSERT INTO posts (id, project, thread_id, kind, role, agent, run_id, text, needs, event_id, created_at) VALUES (2, 'work', 1, 'human', '', '', NULL, 'A', '', 13, '2026-12-08T17:38:52.934Z');
INSERT INTO posts (id, project, thread_id, kind, role, agent, run_id, text, needs, event_id, created_at) VALUES (3, 'work', 2, 'agent', 'session', 'seed', 'r_e6ac511cfe', 'heads up', '', 14, '2026-12-08T17:38:52.935Z');
INSERT INTO docs (project, path, title, body, role, agent, kind, version, created_at, updated_at) VALUES ('work', 'design/gate.md', 'Gate', '# Gate

v2', 'session', 'seed', 'agent', 2, '2026-12-08T17:38:52.927Z', '2026-12-08T17:38:52.929Z');
INSERT INTO docs (project, path, title, body, role, agent, kind, version, created_at, updated_at) VALUES ('work', 'owner/plan.md', 'Plan', '# Plan

mine', '', '', 'human', 1, '2026-12-08T17:38:52.930Z', '2026-12-08T17:38:52.930Z');
INSERT INTO doc_versions (project, path, version, title, body, role, agent, kind, written_at) VALUES ('work', 'design/gate.md', 1, 'Gate', '# Gate

v1', 'session', 'seed', 'agent', '2026-12-08T17:38:52.927Z');
INSERT INTO work_nodes (id, project, path, pkey, parent_id, name, title, kind, status, summary, record_only, created_by, created_at, updated_at, fields, col, rank, col_at) VALUES (1, 'work', 'lantern', 'lantern', NULL, 'lantern', 'lantern', '', 'open', '', 0, 'Session (seed)', '2026-12-08T17:38:52.911Z', '2026-12-08T17:38:52.911Z', '{}', NULL, 0, NULL);
INSERT INTO work_nodes (id, project, path, pkey, parent_id, name, title, kind, status, summary, record_only, created_by, created_at, updated_at, fields, col, rank, col_at) VALUES (2, 'work', 'lantern/rc-4.2', 'lantern/rc-4.2', 1, 'rc-4.2', 'rc-4.2', '', 'open', '', 0, 'Session (seed)', '2026-12-08T17:38:52.911Z', '2026-12-08T17:38:52.911Z', '{}', NULL, 0, NULL);
INSERT INTO work_nodes (id, project, path, pkey, parent_id, name, title, kind, status, summary, record_only, created_by, created_at, updated_at, fields, col, rank, col_at) VALUES (3, 'work', 'lantern/rc-4.2/LAN-212', 'lantern/rc-4.2/lan-212', 2, 'LAN-212', 'Copy keeps sharing', 'ticket', 'doing', '', 0, 'Session (seed)', '2026-12-08T17:38:52.911Z', '2026-12-08T17:38:52.937Z', '{}', 'doing', 0, '2026-12-08T17:38:52.937Z');
INSERT INTO work_nodes (id, project, path, pkey, parent_id, name, title, kind, status, summary, record_only, created_by, created_at, updated_at, fields, col, rank, col_at) VALUES (4, 'work', 'lantern/rc-4.2/LAN-219', 'lantern/rc-4.2/lan-219', 2, 'LAN-219', 'Other ticket', 'ticket', 'doing', '', 0, 'Session (seed)', '2026-12-08T17:38:52.918Z', '2026-12-08T17:38:52.919Z', '{"severity":"high"}', NULL, 0, NULL);
INSERT INTO notes (id, project, node_id, category, lifespan, title, body, kind, role, agent, run_id, status, replaced_by, created_at, updated_at) VALUES (1, 'work', 1, 'gotcha', 'lasting', '', 'Sync tokens cache 10 min.', 'agent', 'session', 'seed', 'r_e6ac511cfe', 'active', NULL, '2026-12-08T17:38:52.921Z', '2026-12-08T17:38:52.921Z');
INSERT INTO notes (id, project, node_id, category, lifespan, title, body, kind, role, agent, run_id, status, replaced_by, created_at, updated_at) VALUES (2, 'work', NULL, 'how-i-work', 'lasting', '', 'Keep PRs small.', 'human', '', '', NULL, 'active', NULL, '2026-12-08T17:38:52.922Z', '2026-12-08T17:38:52.922Z');
INSERT INTO notes (id, project, node_id, category, lifespan, title, body, kind, role, agent, run_id, status, replaced_by, created_at, updated_at) VALUES (3, 'work', 3, 'progress', 'working', '', 'Repro found.', 'agent', 'session', 'seed', 'r_e6ac511cfe', 'active', NULL, '2026-12-08T17:38:52.923Z', '2026-12-08T17:38:52.923Z');
INSERT INTO node_runs (run_id, node_id, at) VALUES ('r_e6ac511cfe', 3, '2026-12-08T17:38:52.912Z');
INSERT INTO types (project, family, name, description, spec, status, proposed_by, reason, created_at, decided_at) VALUES ('work', 'item', 'ticket', 'A ticket.', '{"statuses":["todo","doing","done"],"closed":["done"],"fields":[{"name":"severity","type":"choice","choices":["low","high"]}]}', 'accepted', 'John', '', '2026-12-08T17:38:52.901Z', '2026-12-08T17:38:52.901Z');
INSERT INTO links (id, project, type, from_ref, to_ref, note, kind, by, run_id, created_at, removed_at) VALUES (1, 'work', 'depends-on', 'work:3', 'work:4', '', 'agent', 'Session (seed)', 'r_e6ac511cfe', '2026-12-08T17:38:52.926Z', NULL);
INSERT INTO boards (project, title, description, columns, created_at, updated_at) VALUES ('work', '', '', '', '2026-12-08T17:38:52.899Z', '2026-12-08T17:38:52.899Z');
COMMIT;
