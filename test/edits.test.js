import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { parseItemRef } from '../src/edits.js';
import { hostedBoard } from './hosted.js';

const P = 'work';

function board() {
  const s = new Store(':memory:', { owner: 'John' });
  const run = s.startRun(P, 'session', { agent: 'a' }).run.id;
  const other = s.startRun(P, 'review', { agent: 'b' }).run.id;
  return { s, run, other };
}

const hits = (s, q) => s.search(P, q).results.map((r) => `${r.kind}:${r.ref ?? r.id ?? r.path}`);

test('refs: work paths, numbered things, docs', () => {
  assert.deepEqual(parseItemRef('lantern/LAN-1'), { kind: 'work', id: 'lantern/LAN-1' });
  assert.deepEqual(parseItemRef('work:lantern/LAN-1'), { kind: 'work', id: 'lantern/LAN-1' });
  assert.deepEqual(parseItemRef('note:12'), { kind: 'note', id: 12 });
  assert.deepEqual(parseItemRef('ask:#5'), { kind: 'thread', id: 5 });
  assert.deepEqual(parseItemRef('tell:3'), { kind: 'message', id: 3 });
  assert.deepEqual(parseItemRef('doc:library/design/gate.md'), { kind: 'doc', id: 'design/gate.md' });
  assert.throws(() => parseItemRef('note:abc'), /number/);
  assert.throws(() => parseItemRef(''), /say which/);
});

test('notes: agents edit agents\' notes, not the owner\'s, and every edit keeps what it replaced', () => {
  const { s, run, other } = board();
  const mine = s.remember(P, { runId: run, text: 'Tokens cache 10 min.', category: 'gotcha', on: 'lantern' });
  const owners = s.remember(P, { text: 'Keep PRs small.', category: 'how-i-work' });

  // Any session revises what an agent wrote.
  const edited = s.editNote(P, mine.id, { runId: other, text: 'Tokens cache 15 min since 4.2.' });
  assert.equal(edited.text, 'Tokens cache 15 min since 4.2.');
  assert.throws(() => s.editNote(P, owners.id, { runId: run, text: 'nope' }), /John's; agents can't/);
  s.editNote(P, owners.id, { text: 'Keep PRs to one concern.' });
  s.editNote(P, mine.id, { runId: run, on: 'lantern/rc-4.2' });

  const revs = s.revisions(P, `note:${mine.id}`);
  assert.equal(revs.length, 2);
  assert.deepEqual(revs[0].before, { on: 'lantern' });
  assert.deepEqual(revs[1].before, { text: 'Tokens cache 10 min.' });
  assert.equal(revs[1].by, 'Review (b)');
  assert.equal(s.revisions(P, `note:${owners.id}`)[0].byOwner, true);
  assert.ok(hits(s, 'since').includes(`note:${mine.id}`), 'the edit is searchable');
});

test('posts, threads and the owner\'s asks are edited in place, with revisions', () => {
  const { s, run, other } = board();
  const t = s.post(P, { runId: run, channel: 'dev', title: 'Rate limits', text: 'Limit is 100/min.' });
  const reply = s.post(P, { thread: t.id, text: 'Thanks' });
  const agentPost = t.posts[0].id;
  const ownerPost = reply.posts[1].id;

  const after = s.editPost(P, agentPost, { runId: other, text: 'Limit is 600/min (checked).' });
  assert.equal(after.posts[0].text, 'Limit is 600/min (checked).');
  assert.ok(after.posts[0].editedAt);
  assert.equal(after.posts[1].editedAt, null);
  assert.throws(() => s.editPost(P, ownerPost, { runId: run, text: 'x' }), /John's/);
  s.editPost(P, ownerPost, { text: 'Thanks!' });
  assert.deepEqual(s.revisions(P, `post:${agentPost}`)[0].before, { text: 'Limit is 100/min.' });

  s.editThread(P, t.id, { runId: run, title: 'API rate limits' });
  assert.equal(s.thread(P, t.id).title, 'API rate limits');
  assert.ok(hits(s, 'API').includes(`post:${agentPost}`), 'posts are found by the new title');
  const ownerThread = s.post(P, { channel: 'dev', title: 'Mine', text: 'hi' });
  assert.throws(() => s.editThread(P, ownerThread.id, { runId: run, title: 'x' }), /John's/);

  const ask = s.humanMessage(P, 'ask', { text: 'How is it going?' });
  const m = s.editMessage(P, ask.id, { text: 'How is LAN-212 going?', role: 'session' });
  assert.equal(m.text, 'How is LAN-212 going?');
  assert.equal(m.role, 'session');
  assert.ok(m.editedAt);
  assert.deepEqual(s.revisions(P, `message:${ask.id}`)[0].before, { text: 'How is it going?', role: '' });
});

test('a note goes to the trash and comes back with its id, and new notes never take that id', () => {
  const { s, run, other } = board();
  const n = s.remember(P, { runId: run, text: 'Flaky test in sync suite.', category: 'gotcha', on: 'lantern' });
  const del = s.trashItem(P, { runId: other, ref: `note:${n.id}`, reason: 'fixed in 4.2' });
  assert.equal(del.kind, 'note');
  assert.equal(del.contents.notes[0].text, 'Flaky test in sync suite.');
  assert.equal(s.notes(P, { status: 'all' }).length, 0);
  assert.deepEqual(hits(s, 'flaky'), []);
  assert.equal(s.trash(P)[0].reason, 'fixed in 4.2');
  assert.match(s.state(P).events[0].text, /Review \(b\) deleted note \d+: fixed in 4.2/);

  const next = s.remember(P, { runId: run, text: 'Another.', category: 'gotcha' });
  assert.notEqual(next.id, n.id, 'a trashed id is never handed out again');

  const back = s.restoreItem(P, del.id, { runId: run });
  assert.ok(back.restoredAt);
  assert.equal(s.notes(P).find((x) => x.id === n.id).on, 'lantern');
  assert.ok(hits(s, 'flaky').includes(`note:${n.id}`));
  assert.equal(s.trash(P).length, 0);
  assert.throws(() => s.restoreItem(P, del.id), /restored already/);
});

test('agents can\'t delete the owner\'s things or restore what the owner deleted', () => {
  const { s, run } = board();
  const owners = s.remember(P, { text: 'Mine.', category: 'how-i-work' });
  assert.throws(() => s.trashItem(P, { runId: run, ref: `note:${owners.id}` }), /John's/);
  const t = s.post(P, { runId: run, channel: 'dev', title: 'Q', text: 'q' });
  s.post(P, { thread: t.id, text: 'answer' });
  assert.throws(() => s.trashItem(P, { runId: run, ref: `thread:${t.id}` }), /John's posts in it/);
  const ask = s.humanMessage(P, 'ask', { text: 'status?' });
  assert.throws(() => s.trashItem(P, { runId: run, ref: `message:${ask.id}` }), /John's/);

  const agentNote = s.remember(P, { runId: run, text: 'temp', category: 'progress' });
  const del = s.trashItem(P, { ref: `note:${agentNote.id}` }); // the owner deletes an agent's note
  assert.throws(() => s.restoreItem(P, del.id, { runId: run }), /only they can bring it back/);
  s.restoreItem(P, del.id);

  s.remember(P, { text: 'Owner note on a ticket.', category: 'gotcha', on: 'lantern/LAN-1' });
  assert.throws(() => s.trashItem(P, { runId: run, ref: 'lantern' }), /John's notes on it/);
});

test('threads and posts: a thread takes its posts; a lone post is deleted with its thread', () => {
  const { s, run } = board();
  const t = s.post(P, { runId: run, channel: 'dev', title: 'Plan', text: 'first' });
  const two = s.post(P, { runId: run, thread: t.id, text: 'second' });
  s.trashItem(P, { runId: run, ref: `post:${t.posts[0].id}` });
  assert.throws(() => s.trashItem(P, { runId: run, ref: `post:${two.posts[1].id}` }), /only post/);
  assert.equal(s.thread(P, t.id).posts.length, 1);

  const del = s.trashItem(P, { runId: run, ref: `thread:${t.id}` });
  assert.throws(() => s.thread(P, t.id), /No thread/);
  assert.equal(del.summary, '1 post');
  const postEntry = s.trash(P).find((x) => x.kind === 'post');
  assert.throws(() => s.restoreItem(P, postEntry.id, { runId: run }), /in the trash too \(entry \d+\)\. Restore that first/);
  s.restoreItem(P, del.id, { runId: run });
  s.restoreItem(P, postEntry.id, { runId: run });
  assert.deepEqual(s.thread(P, t.id).posts.map((p) => p.text), ['first', 'second']);
  assert.ok(hits(s, 'second').length);
});

test('the owner deleting a waiting ask tells whoever asked it was set aside', () => {
  const s = new Store(':memory:', { owner: 'John', callbackHosts: ['hooks.test'] });
  const run = s.startRun(P, 'session').run.id;
  const t = s.post(P, { runId: run, channel: 'dev', title: 'Need a call', text: 'A or B?', needsYou: 'Pick one', callbackUrl: 'https://hooks.test/x' });
  s.trashItem(P, { ref: `thread:${t.id}` });
  const cb = s.db.prepare('SELECT event FROM callbacks WHERE thread_id = ?').all(t.id);
  assert.deepEqual(cb.map((c) => c.event), ['ask.set-aside']);
  assert.equal(s.needs(P).length, 0);
});

test('a work item goes with everything under it; its links lie dormant and come back on restore', () => {
  const { s, run, other } = board();
  s.declareType(P, { family: 'item', name: 'ticket', description: 'A ticket.', statuses: ['todo', 'doing', 'done'] });
  s.putNode(P, { runId: run, path: 'lantern/rc-4.2/LAN-212', title: 'Copy keeps sharing', kind: 'ticket' });
  s.putNode(P, { runId: run, path: 'lantern/rc-4.2/LAN-219', title: 'Blocker', kind: 'ticket', status: 'doing' });
  s.putNode(P, { runId: run, path: 'other/X-1', title: 'Elsewhere' });
  s.addLink(P, { runId: run, from: 'lantern/rc-4.2/LAN-212', type: 'depends-on', to: 'lantern/rc-4.2/LAN-219' });
  s.addLink(P, { runId: run, from: 'other/X-1', type: 'relates-to', to: 'lantern/rc-4.2/LAN-212' });
  s.moveCard(P, { runId: run, path: 'lantern/rc-4.2/LAN-212', to: 'doing' });
  const n = s.remember(P, { runId: run, text: 'Repro: two members.', category: 'progress', on: 'lantern/rc-4.2/LAN-212' });
  const ids = Object.fromEntries(s.db.prepare('SELECT path, id FROM work_nodes').all().map((r) => [r.path, r.id]));

  const del = s.trashItem(P, { runId: other, ref: 'lantern/rc-4.2', reason: 'release cancelled' });
  assert.equal(del.summary, '2 items under it, 1 note');
  assert.deepEqual(del.contents.work.map((w) => w.path), ['lantern/rc-4.2', 'lantern/rc-4.2/LAN-212', 'lantern/rc-4.2/LAN-219']);
  assert.equal(s.nodeRow(P, 'lantern/rc-4.2/LAN-212'), null);
  assert.ok(s.nodeRow(P, 'lantern'), 'the parent stays');
  assert.deepEqual(s.linksFor(P, 'other/X-1'), [], 'a link to something in the trash lies dormant');
  assert.equal(s.kanban(P).columns.find((c) => c.name === 'doing').cards.length, 0);
  assert.deepEqual(hits(s, 'repro'), []);

  // New spots don't take the trashed ids.
  const fresh = s.putNode(P, { runId: run, path: 'lantern/rc-4.3' });
  assert.ok(!Object.values(ids).includes(s.nodeRow(P, fresh.path).id));

  s.restoreItem(P, del.id, { runId: run });
  assert.equal(s.nodeRow(P, 'lantern/rc-4.2/LAN-212').id, ids['lantern/rc-4.2/LAN-212']);
  assert.equal(s.linksFor(P, 'other/X-1').length, 1);
  const held = s.linksFor(P, 'lantern/rc-4.2/LAN-212').find((l) => l.type === 'depends-on');
  assert.equal(held.blocking, true, 'the link holds it up again');
  assert.equal(s.kanban(P).columns.find((c) => c.name === 'doing').cards[0].path, 'lantern/rc-4.2/LAN-212', 'the card is back where it was');
  assert.equal(s.notes(P, { on: 'lantern/rc-4.2/LAN-212' })[0].id, n.id);
  assert.ok(hits(s, 'repro').includes(`note:${n.id}`));
  assert.ok(s.cardHistory(P, 'lantern/rc-4.2/LAN-212').length >= 1, 'card history is kept');

  // Restoring over something that took the path again is refused.
  const again = s.trashItem(P, { runId: run, ref: 'lantern/rc-4.2/LAN-219' });
  s.putNode(P, { runId: run, path: 'lantern/rc-4.2/LAN-219', title: 'New one' });
  assert.throws(() => s.restoreItem(P, again.id, { runId: run }), /in the work tree again/);
});

test('a work item whose parent is in the trash waits for it; a parent gone for good is made again', () => {
  const { s, run } = board();
  s.putNode(P, { runId: run, path: 'a/b/c', title: 'Deep' });
  const c = s.trashItem(P, { runId: run, ref: 'a/b/c' });
  const a = s.trashItem(P, { runId: run, ref: 'a' });
  // Restoring c first would leave a stand-in a/b that blocks a's restore.
  assert.throws(() => s.restoreItem(P, c.id, { runId: run }), /a\/b, which is in the trash too \(entry \d+\)/);
  s.restoreItem(P, a.id, { runId: run });
  s.restoreItem(P, c.id, { runId: run });
  assert.equal(s.node(P, 'a/b/c').title, 'Deep');

  // Under a parent that has moved since, it goes back under the parent where it is now.
  const c2 = s.trashItem(P, { runId: run, ref: 'a/b/c' });
  s.moveItem(P, { runId: run, ref: 'a', to: 'z' });
  s.restoreItem(P, c2.id, { runId: run });
  assert.ok(s.nodeRow(P, 'z/b/c'));

  // Parent emptied for good: made again as a plain spot.
  const c3 = s.trashItem(P, { runId: run, ref: 'z/b/c' });
  s.purgeItem(P, s.trashItem(P, { runId: run, ref: 'z' }).id);
  s.restoreItem(P, c3.id, { runId: run });
  assert.equal(s.node(P, 'z/b/c').title, 'Deep');
});

test('a note comes back onto its spot, which waits in the trash or is made again', () => {
  const { s, run } = board();
  s.putNode(P, { runId: run, path: 'lan/LAN-1' });
  const n = s.remember(P, { runId: run, on: 'lan/LAN-1', text: 'the cache is per pod', category: 'gotcha' });
  const del = s.trashItem(P, { runId: run, ref: `note:${n.id}` });
  const spot = s.trashItem(P, { runId: run, ref: 'lan/LAN-1' });
  assert.throws(() => s.restoreItem(P, del.id, { runId: run }), /lan\/LAN-1, which is in the trash too/);
  s.purgeItem(P, spot.id);
  s.restoreItem(P, del.id, { runId: run });
  assert.equal(s.notes(P, { on: 'lan/LAN-1' }).some((x) => x.id === n.id), true);
});

test('agents can\'t delete spots the owner made or that hold any of the owner\'s notes, or change what the owner edited', () => {
  const { s, run } = board();
  s.putNode(P, { path: 'own/X' });
  assert.throws(() => s.trashItem(P, { runId: run, ref: 'own' }), /John made own/);
  s.putNode(P, { runId: run, path: 'lan/LAN-1' });
  const n = s.remember(P, { on: 'lan/LAN-1', text: 'old', category: 'gotcha' });
  s.editNote(P, n.id, { status: 'archived' });
  assert.throws(() => s.trashItem(P, { runId: run, ref: 'lan' }), /John's notes on it/);

  const t = s.post(P, { runId: run, channel: 'dev', title: 'Plan', text: 'first' });
  const postId = t.posts[0].id;
  s.editPost(P, postId, { text: 'corrected by John' });
  assert.throws(() => s.editPost(P, postId, { runId: run, text: 'reverted' }), /John edited/);
  const mine = s.remember(P, { runId: run, text: 'agent note', category: 'gotcha' });
  s.editNote(P, mine.id, { text: 'fixed by John' });
  assert.throws(() => s.editNote(P, mine.id, { runId: run, text: 'back' }), /John edited/);
  assert.throws(() => s.trashItem(P, { runId: run, ref: `note:${mine.id}` }), /John edited/);
});

test('a link comes back only if it wouldn\'t duplicate or hold up another', () => {
  const { s, run } = board();
  s.putNode(P, { runId: run, path: 'a' });
  s.putNode(P, { runId: run, path: 'b' });
  const ab = s.addLink(P, { runId: run, from: 'a', type: 'blocks', to: 'b' });
  const del = s.trashItem(P, { runId: run, ref: `link:${ab.id}` });
  const ba = s.addLink(P, { runId: run, from: 'b', type: 'blocks', to: 'a' });
  assert.throws(() => s.restoreItem(P, del.id, { runId: run }), /hold each other up/);
  s.trashItem(P, { runId: run, ref: `link:${ba.id}` });
  s.addLink(P, { runId: run, from: 'a', type: 'blocks', to: 'b' });
  assert.throws(() => s.restoreItem(P, del.id, { runId: run }), /there again already/);
});

test('a deleted doc\'s links and threads wait for it; a new doc at its path doesn\'t get them', () => {
  const { s, run } = board();
  s.putNode(P, { runId: run, path: 'w' });
  s.writeDoc(P, { runId: run, path: 'x.md', body: '# X' });
  s.writeDoc(P, { runId: run, path: 'y.md', body: '# Y' });
  s.addLink(P, { runId: run, from: 'w', type: 'relates-to', to: 'doc:x.md' });
  const t = s.post(P, { runId: run, channel: 'dev', title: 'About x', text: 'see the doc', doc: 'x.md' });
  const del = s.trashItem(P, { runId: run, ref: 'doc:x.md' });
  assert.equal(s.linksFor(P, 'w').length, 0);
  s.moveItem(P, { runId: run, ref: 'doc:y.md', to: 'x.md' });
  assert.equal(s.linksFor(P, 'w').length, 0);
  assert.equal(s.thread(P, t.id).doc, '');
  s.moveItem(P, { runId: run, ref: 'doc:x.md', to: 'y.md' });
  s.restoreItem(P, del.id, { runId: run });
  assert.equal(s.linksFor(P, 'w')[0].to?.ref ?? s.linksFor(P, 'w')[0].other?.ref, 'doc:x.md');
  assert.equal(s.thread(P, t.id).doc, 'x.md');

  // Emptied for good: its links go, and a new doc at the path starts clean.
  const again = s.trashItem(P, { runId: run, ref: 'doc:x.md' });
  s.purgeItem(P, again.id);
  s.writeDoc(P, { runId: run, path: 'x.md', body: '# New X' });
  assert.equal(s.linksFor(P, 'w').length, 0);
});

test('moving a note needs somewhere to go', () => {
  const { s, run } = board();
  const n = s.remember(P, { runId: run, text: 'a note', category: 'gotcha' });
  assert.throws(() => s.moveItem(P, { runId: run, ref: `note:${n.id}` }), /to is required/);
});

test('notes in a category switched off since come back archived', () => {
  const { s, run } = board();
  s.addCategory(P, { name: 'scratch', description: 'Throwaway notes.' });
  const n = s.remember(P, { runId: run, text: 'temp', category: 'scratch' });
  const del = s.trashItem(P, { runId: run, ref: `note:${n.id}` });
  s.decideCategory(P, 'scratch', false);
  const back = s.restoreItem(P, del.id, { runId: run });
  assert.deepEqual(back.archived, [n.id]);
  assert.equal(s.notes(P, { status: 'archived' })[0].id, n.id);
});

test('docs go to the trash with their versions; a path written again blocks the restore', () => {
  const { s, run } = board();
  s.writeDoc(P, { runId: run, path: 'design/gate.md', body: '# Gate\n\nv1' });
  s.writeDoc(P, { runId: run, path: 'design/gate.md', body: '# Gate\n\nv2' });
  s.writeDoc(P, { path: 'owner/plan.md', body: '# Plan' });
  assert.throws(() => s.trashItem(P, { runId: run, ref: 'doc:owner/plan.md' }), /John's/);
  const del = s.trashItem(P, { runId: run, ref: 'doc:design/gate.md' });
  assert.equal(del.summary, '2 versions');
  assert.throws(() => s.doc(P, 'design/gate.md'), /No doc/);
  s.restoreItem(P, del.id, { runId: run });
  const d = s.doc(P, 'design/gate.md');
  assert.equal(d.version, 2);
  assert.equal(d.versions.length, 1);
  assert.equal(s.docVersion(P, 'design/gate.md', 1).body, '# Gate\n\nv1');

  const again = s.trashItem(P, { runId: run, ref: 'doc:design/gate.md' });
  s.writeDoc(P, { runId: run, path: 'design/gate.md', body: '# Gate\n\nnew' });
  assert.throws(() => s.restoreItem(P, again.id, { runId: run }), /written again/);
});

test('moves: a work item takes its subtree, history and links; docs and threads move too', () => {
  const { s, run, other } = board();
  s.putNode(P, { runId: run, path: 'lantern/rc-4.2/LAN-212', title: 'Copy keeps sharing' });
  s.putNode(P, { runId: run, path: 'lantern/rc-4.2/LAN-212/sub', title: 'Sub' });
  s.putNode(P, { runId: run, path: 'other' });
  s.addLink(P, { runId: run, from: 'other', type: 'relates-to', to: 'lantern/rc-4.2/LAN-212' });
  s.moveCard(P, { runId: run, path: 'lantern/rc-4.2/LAN-212', to: 'doing' });
  const id = s.nodeRow(P, 'lantern/rc-4.2/LAN-212').id;

  const out = s.moveItem(P, { runId: other, ref: 'lantern/rc-4.2/LAN-212', to: 'lantern/rc-4.3/LAN-212' });
  assert.equal(out.moved, 2);
  assert.equal(s.nodeRow(P, 'lantern/rc-4.3/LAN-212').id, id);
  assert.ok(s.nodeRow(P, 'lantern/rc-4.3/LAN-212/sub'));
  assert.equal(s.nodeRow(P, 'lantern/rc-4.2/LAN-212'), null);
  assert.equal(s.linksFor(P, 'other')[0].other.ref, 'lantern/rc-4.3/LAN-212');
  assert.ok(s.cardHistory(P, 'lantern/rc-4.3/LAN-212').length >= 1);
  assert.deepEqual(s.revisions(P, 'lantern/rc-4.3/LAN-212')[0].before, { path: 'lantern/rc-4.2/LAN-212' });
  assert.ok(hits(s, 'rc-4.3').length);
  assert.throws(() => s.moveItem(P, { runId: run, ref: 'lantern/rc-4.3', to: 'lantern/rc-4.3/LAN-212/x' }), /under itself/);
  assert.throws(() => s.moveItem(P, { runId: run, ref: 'other', to: 'lantern/rc-4.3/LAN-212' }), /already in the work tree/);

  // A rename that only changes the name: the title follows when it was just the name.
  s.putNode(P, { runId: run, path: 'scratch' });
  s.moveItem(P, { runId: run, ref: 'scratch', to: 'drafts' });
  assert.equal(s.node(P, 'drafts').title, 'drafts');

  s.writeDoc(P, { runId: run, path: 'design/gate.md', body: '# Gate' });
  s.post(P, { runId: run, channel: 'dev', title: 'About the gate', doc: 'design/gate.md', text: 'see doc' });
  s.addLink(P, { runId: run, from: 'other', type: 'relates-to', to: 'doc:design/gate.md' });
  const d = s.moveItem(P, { runId: run, ref: 'doc:design/gate.md', to: 'design/share-gate.md' });
  assert.equal(d.path, 'design/share-gate.md');
  assert.equal(d.threads.length, 1, 'its threads follow');
  assert.ok(s.linksFor(P, 'other').some((l) => l.other.ref === 'doc:design/share-gate.md'));

  const t = s.post(P, { runId: run, channel: 'dev', title: 'Wrong place', text: 'x' });
  assert.equal(s.moveItem(P, { runId: run, ref: `thread:${t.id}`, to: '#design' }).channel, 'design');
  assert.ok(s.channels(P).some((c) => c.name === 'design'));

  const n = s.remember(P, { runId: run, text: 'n', category: 'gotcha', on: 'other' });
  assert.equal(s.moveItem(P, { runId: run, ref: `note:${n.id}`, to: 'drafts' }).on, 'drafts');
});

test('work item edits keep what they replaced', () => {
  const { s, run } = board();
  s.putNode(P, { runId: run, path: 'app/a', title: 'First', summary: 'one' });
  s.putNode(P, { path: 'app/a', title: 'First thing', summary: 'two' });
  const [rev] = s.revisions(P, 'app/a');
  assert.deepEqual(rev.before, { title: 'First', summary: 'one' });
  assert.equal(rev.byOwner, true);
});

test('links: removing one puts it in the trash, and it can be put back', () => {
  const { s, run } = board();
  s.putNode(P, { runId: run, path: 'a' });
  s.putNode(P, { runId: run, path: 'b' });
  const l = s.addLink(P, { runId: run, from: 'a', type: 'blocks', to: 'b' });
  const del = s.trashItem(P, { runId: run, ref: `link:${l.id}`, reason: 'not related' });
  assert.equal(del.kind, 'link');
  assert.equal(s.linksFor(P, 'a').length, 0);
  assert.throws(() => s.trashItem(P, { runId: run, ref: `link:${l.id}` }), /removed already/);
  s.restoreItem(P, del.id, { runId: run });
  assert.equal(s.linksFor(P, 'a').length, 1);
});

test('emptying an entry for good removes the links that pointed at it', () => {
  const { s, run } = board();
  s.putNode(P, { runId: run, path: 'a' });
  s.putNode(P, { runId: run, path: 'b' });
  const l = s.addLink(P, { runId: run, from: 'a', type: 'blocks', to: 'b' });
  const del = s.trashItem(P, { runId: run, ref: 'b' });
  s.purgeItem(P, del.id);
  assert.ok(s.db.prepare('SELECT removed_at FROM links WHERE id = ?').get(l.id).removed_at);
  assert.equal(s.trash(P).length, 0);
  assert.throws(() => s.trashEntry(P, del.id), /Nothing in the trash/);
});

test('over HTTP: agents edit and delete with a run; only people edit asks and empty the trash', async () => {
  const b = await hostedBoard({ store: new Store(':memory:', { owner: 'John' }), keys: { k: { name: 'agent' } }, people: { own: 'John' } });
  try {
    const run = (await b.call('k', 'POST', `/p/${P}/runs`, { role: 'session' })).data.run.id;
    const note = (await b.call('k', 'POST', `/p/${P}/notes`, { run, text: 'v1', category: 'gotcha' })).data.note;
    let r = await b.call('k', 'POST', `/p/${P}/notes/${note.id}`, { run, text: 'v2' });
    assert.equal(r.status, 200);
    assert.equal(r.data.note.text, 'v2');
    r = await b.call('k', 'POST', `/p/${P}/notes/${note.id}`, { text: 'no run' });
    assert.equal(r.status, 403, 'an agent key with no run is not the owner');
    r = await b.call('own', 'GET', `/p/${P}/revisions?ref=note:${note.id}`);
    assert.deepEqual(r.data.revisions[0].before, { text: 'v1' });

    const thread = (await b.call('k', 'POST', `/p/${P}/threads`, { run, channel: 'dev', title: 'T', text: 'p' })).data.thread;
    r = await b.call('k', 'POST', `/p/${P}/posts/${thread.posts[0].id}`, { run, text: 'p2' });
    assert.equal(r.data.thread.posts[0].text, 'p2');
    r = await b.call('k', 'POST', `/p/${P}/threads/${thread.id}`, { run, title: 'T2', channel: 'ops' });
    assert.equal(r.data.thread.title, 'T2');
    assert.equal(r.data.thread.channel, 'ops');

    r = await b.call('k', 'POST', `/p/${P}/trash`, { run, ref: `note:${note.id}`, reason: 'stale' });
    assert.equal(r.status, 201);
    const entry = r.data.deleted.id;
    r = await b.call('k', 'GET', `/p/${P}/trash`);
    assert.equal(r.data.trash[0].ref, `note:${note.id}`);
    r = await b.call('k', 'DELETE', `/p/${P}/trash/${entry}`);
    assert.equal(r.status, 403, 'only people empty the trash');
    r = await b.call('k', 'POST', `/p/${P}/trash/${entry}/restore`, { run });
    assert.equal(r.status, 200);

    const ask = (await b.call('own', 'POST', `/p/${P}/asks`, { text: 'status?' })).data.message;
    r = await b.call('k', 'POST', `/p/${P}/messages/${ask.id}`, { text: 'x' });
    assert.equal(r.status, 403);
    r = await b.call('own', 'POST', `/p/${P}/messages/${ask.id}`, { text: 'status on LAN-212?' });
    assert.equal(r.data.message.text, 'status on LAN-212?');

    r = await b.call('k', 'POST', `/p/${P}/move`, { run, ref: 'lantern/a', to: 'lantern/b' });
    assert.equal(r.status, 404);
    await b.call('k', 'PUT', `/p/${P}/work/lantern/a`, { run, title: 'A' });
    r = await b.call('k', 'POST', `/p/${P}/move`, { run, ref: 'lantern/a', to: 'lantern/b' });
    assert.equal(r.data.node.path, 'lantern/b');

    await b.call('k', 'PUT', `/p/${P}/work/lantern/c`, { run });
    const link = (await b.call('k', 'POST', `/p/${P}/links`, { run, from: 'lantern/b', type: 'blocks', to: 'lantern/c' })).data.link;
    r = await b.call('own', 'POST', `/p/${P}/links/${link.id}`, { note: 'checked' });
    assert.equal(r.data.link.note, 'checked');

    r = await b.call('own', 'POST', `/p/${P}/trash`, { ref: 'lantern' });
    r = await b.call('own', 'DELETE', `/p/${P}/trash/${r.data.deleted.id}`);
    assert.equal(r.data.purged, true);
  } finally {
    b.close();
  }
});

test('a board written before editing existed upgrades in place, with nothing lost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-upgrade-'));
  try {
    const file = join(dir, 'board.db');
    const old = new DatabaseSync(file);
    old.exec(readFileSync(new URL('./fixtures/board-before-edits.sql', import.meta.url), 'utf8'));
    const count = (t) => old.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    const before = Object.fromEntries(['runs', 'events', 'work_nodes', 'notes', 'threads', 'posts', 'docs', 'doc_versions', 'links', 'messages', 'types'].map((t) => [t, count(t)]));
    old.close();

    const s = new Store(file, { owner: 'John' });
    for (const [t, n] of Object.entries(before)) {
      assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, n, `${t} kept`);
    }
    // What was there reads as it did.
    assert.equal(s.node(P, 'lantern/rc-4.2/LAN-219').fields.severity, 'high');
    assert.equal(s.kanban(P).columns.find((c) => c.name === 'doing').cards[0].path, 'lantern/rc-4.2/LAN-212');
    assert.equal(s.linksFor(P, 'lantern/rc-4.2/LAN-212')[0].blocking, true);
    assert.equal(s.doc(P, 'design/gate.md').version, 2);
    assert.equal(s.thread(P, 1).posts[1].text, 'A');
    assert.equal(s.thread(P, 1).posts[1].editedAt, null);
    assert.equal(s.messages(P).length, 2);
    assert.ok(s.search(P, 'sync').results.length, 'search rebuilt');

    // And all of it can now be edited, deleted and restored.
    const run = s.startRun(P, 'session').run.id;
    s.editNote(P, 1, { runId: run, text: 'Sync tokens cache 15 min.' });
    s.editPost(P, 1, { runId: run, text: 'Which way, A or B?' });
    s.editMessage(P, 1, { text: 'How is LAN-212 going?' });
    const del = s.trashItem(P, { runId: run, ref: 'lantern/rc-4.2' });
    const t = s.post(P, { runId: run, channel: 'dev', title: 'New', text: 'after the upgrade' });
    assert.ok(t.id > 2);
    s.restoreItem(P, del.id, { runId: run });
    assert.equal(s.notes(P).find((n) => n.id === 1).text, 'Sync tokens cache 15 min.');
    assert.equal(s.nodeRow(P, 'lantern/rc-4.2/LAN-212').id, 3);
    s.close();

    // Opening it again changes nothing.
    const again = new Store(file, { owner: 'John' });
    assert.equal(again.revisions(P, 'note:1').length, 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('links are repointed, retyped and renoted in place, with history', () => {
  const { s, run } = board();
  for (const p of ['a', 'b', 'c']) s.putNode(P, { runId: run, path: p });
  const l = s.addLink(P, { runId: run, from: 'a', type: 'blocks', to: 'b' });
  const v = s.editLink(P, l.id, { runId: run, to: 'c', note: 'c was the real blocker' });
  assert.equal(v.to.ref, 'c');
  assert.equal(s.linksFor(P, 'b').length, 0);
  assert.equal(s.linksFor(P, 'c')[0].blocking, true);
  assert.deepEqual(s.revisions(P, `link:${l.id}`)[0].before, { to: 'b', note: '' });
  s.editLink(P, l.id, { runId: run, type: 'relates-to' });
  assert.equal(s.linksFor(P, 'c')[0].blocking, false);
  assert.throws(() => s.editLink(P, l.id, { runId: run, to: 'a' }), /itself/);
  const owners = s.addLink(P, { from: 'b', type: 'blocks', to: 'c' });
  assert.throws(() => s.editLink(P, owners.id, { runId: run, note: 'x' }), /John's/);
  assert.throws(() => s.editLink(P, owners.id, { from: 'a', type: 'relates-to' }), /there already/);
});
