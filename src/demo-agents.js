// Pretend agents, so the board can be tried without real ones. They are plain
// MCP clients: each run opens a session on the board's MCP endpoint, the same
// door a real agent uses, and does what a run would do. The board itself never
// starts or runs anything. Everything a demo agent writes says "(demo)".
//
// They play a day of work on Lantern, an invented notes app: Planning fills the
// board, Dev (gate) writes a design doc and asks QA to check it, QA blocks on a
// question for the owner, Dev (editor) records a decision, Search reports its numbers, and
// Retro writes up the day. After that they keep going: moving cards across the
// board, picking up and finishing work, and answering whatever the owner says to them.
//
// Along the way they use the work memory the way a real session would: Dev
// starts work on its ticket in the work tree (lantern > rc-4.2 > LAN-212) and
// notes what a later session should know, QA records a ticket someone else
// owns and proposes a note category, and Search notes the tool it measures with.

// The cards Planning puts on the board first. The first three go to To do, the rest to the backlog.
const SEED_CARDS = [
  { path: 'lantern/rc-4.2/LAN-212', title: 'Finish the share gate: copy-to-my-notes flow', role: 'dev' },
  { path: 'lantern/rc-4.2/LAN-219', title: 'Editor: show sync conflicts inline', role: 'dev' },
  { path: 'lantern/search-recall', title: 'Raise search recall toward 80%', role: 'search' },
  { path: 'lantern/rc-4.2/LAN-241', title: 'Theme pass on settings', role: 'dev' },
  { path: 'lantern/rc-4.2/LAN-237', title: 'Unstick the offline mode PR, part 3', role: 'dev' },
  { path: 'lantern/search-pdfs', title: 'Index text inside PDF attachments', role: 'search' },
  { path: 'lantern/qa-phones', title: 'Real-phone check of offline sync', role: 'qa' },
  { path: 'lantern/mem-notebooks', title: 'Cut memory per open notebook', role: 'dev' },
];

const NEW_IDEAS = [
  { path: 'lantern/editor-undo', title: 'Undo history that survives a reload', role: 'dev' },
  { path: 'lantern/cold-start', title: 'Faster cold start on old phones', role: 'dev' },
  { path: 'lantern/search-typos', title: 'Typo-tolerant search', role: 'search' },
  { path: 'lantern/invites', title: 'Invite links for teams', role: 'dev' },
  { path: 'lantern/qa-sizes', title: 'Screen-size pass on the editor', role: 'qa' },
];

/** Whose kind of work a card is, as the demo sees it. Cards the owner adds count as anyone's. */
const ROLE_OF = new Map([...SEED_CARDS, ...NEW_IDEAS].map((c) => [c.path, c.role]));

/** One workflow, as an example: the owner declares it, and the ticket statuses line up with it. */
export const EXAMPLE_COLUMNS = [
  { name: 'todo', title: 'To do' },
  { name: 'doing', title: 'Doing', wip: 2 },
  { name: 'in-review', title: 'In review' },
  { name: 'done', title: 'Done', done: true },
];

/**
 * A second board: Lantern's website, run by its own small team. Its launch
 * agent connects once and works on both boards, which is the point of the demo.
 */
export const SITE_BOARD = 'website';
export const SITE_COLUMNS = [
  { name: 'todo', title: 'To do' },
  { name: 'doing', title: 'Doing' },
  { name: 'review', title: 'Review' },
  { name: 'live', title: 'Live', done: true },
];
const SITE_CARDS = [
  { path: 'site/pricing', title: 'Pricing page: add the team plan', to: 'todo' },
  { path: 'site/docs-search', title: 'Search for the help docs', to: 'backlog' },
  { path: 'site/changelog', title: 'Changelog page reads from releases', to: 'backlog' },
];
const LAUNCH = { path: 'site/launch-4.2', title: 'Launch post for Lantern 4.2' };
const LAUNCH_DOC = 'launch/lantern-4.2.md';
const LAUNCH_THREAD = 'The 4.2 launch post waits on the share gate';
// The app card the launch post can't go out without.
const LAUNCH_NEEDS = 'lantern/rc-4.2/LAN-212';

/** Who runs next, round and round. Two dev agents show how one role's subagents look. */
export const ROTATION = [
  { role: 'planning' },
  { role: 'dev', name: 'gate' },
  { role: 'qa' },
  { role: 'dev', name: 'editor' },
  { role: 'search' },
  { role: 'retro' },
  { role: 'launch', across: true },
];

const GATE_DOC = 'design/share-gate.md';
const CONFLICTS_DOC = 'decisions/0012-sync-conflicts.md';
const RECALL_DOC = 'status/search-recall.md';
// One way to organize, as an example: the board itself assumes none of it.
const EXAMPLE_TYPES = [
  {
    family: 'item', name: 'release', description: 'A version that ships together.',
    statuses: ['planned', 'cutting', 'shipped'], closed: ['shipped'], fields: [{ name: 'ships', type: 'date' }],
  },
  {
    family: 'item', name: 'ticket', description: 'One piece of work in the tracker.',
    statuses: ['todo', 'doing', 'in-review', 'done', 'wont-do'], closed: ['done', 'wont-do'],
    fields: [{ name: 'pr', type: 'url' }, { name: 'size', type: 'choice', choices: ['small', 'medium', 'large'] }],
  },
  {
    family: 'item', name: 'investigation', description: 'Digging into something to come back to.',
    statuses: ['open', 'parked', 'closed'], closed: ['closed'],
  },
];
const COPY_QUESTION = 'Should a copied notebook start private, or keep the sharing of the one it came from?';

export class DemoAgents {
  /** @param {{connect: () => Promise<{call: Function, read: Function, close: Function}>, today?: () => Date}} opts */
  constructor({ connect, connectAll, appBoard = '', today = () => new Date(), callbackUrl = '' }) {
    this.connect = connect;
    // One connection to every board the key reaches, for the agent that works across boards,
    // and the board the other agents work on, which it reads.
    this.connectAll = connectAll;
    this.appBoard = appBoard;
    // Where QA asks the board to send the owner's answer, if anywhere (try mode listens on one).
    this.callbackUrl = callbackUrl;
    this.today = today;
    this.turn = 0;
    this.ideas = 0;
    // What each dev agent picked up, by name. Agents of one role keep track of their own work.
    this.working = new Map();
    // The day's story so far: which beats happened and the threads they started.
    this.story = { done: new Set(), threads: {}, corpus: 71, retroRuns: 0 };
    // Threads where some role is waiting on the owner: id -> role.
    this.waitingOn = new Map();
    // The example item types this board has declared.
    this.kinds = new Set();
    // Threads this side knows are resolved; agents don't post there (it would reopen them).
    this.closed = new Set();
    this.pending = [];
  }

  /** The next run in the rotation. */
  next() {
    let who = ROTATION[this.turn % ROTATION.length];
    this.turn++;
    if (who.across && (!this.connectAll || this.noSite)) who = ROTATION[this.turn++ % ROTATION.length];
    if (who.across) return this.launch();
    return this.run(who.role, { name: who.name });
  }

  /**
   * One run, start to finish, over its own MCP session.
   * @returns {Promise<string>} the summary it finished with
   */
  async run(role, { name = '', answer, cards } = {}) {
    const mcp = await this.connect();
    let started = false;
    this.pending = [];
    try {
      const digest = await mcp.call('board_start_run', { role, ...(name ? { name } : {}) });
      started = true;
      const board = readDigest(digest);
      await this.hydrate(mcp);
      for (const t of board.threads) {
        if (t.resolved) this.closed.add(t.id);
        else this.closed.delete(t.id);
      }
      for (const id of board.setAside) this.closed.add(id);
      // A question the owner set aside isn't holding anyone up any more.
      for (const id of board.setAside) this.waitingOn.delete(id);
      const inbox = await mcp.read(`inbox/${encodeURIComponent(role)}.json`);
      const kanban = await mcp.read('kanban.json');
      const did = [];

      for (const a of inbox.filter((m) => m.kind === 'ask')) {
        await mcp.call('board_answer', { id: a.id, text: answer || fakeAnswer(role, a.text, kanban) });
        did.push(`answered "${clip(a.text)}"`);
      }
      for (const t of inbox.filter((m) => m.kind === 'tell')) {
        const handled = t.to === role;
        await mcp.call('board_ack', {
          id: t.id,
          handled,
          note: handled ? 'Handled it in this run. (demo)' : `Read it; a real ${role} run would factor it into its work. (demo)`,
        });
        did.push(`${handled ? 'handled' : 'acknowledged'} a note`);
      }

      did.push(...(await this.replyToOwner(mcp, role, name, board)));
      if (role === 'planning') did.push(...(await this.plan(mcp, kanban, cards)));
      if (role === 'dev') did.push(...(await this.dev(mcp, kanban, name)));
      if (role === 'qa') did.push(...(await this.qa(mcp, kanban, board)));
      if (role === 'search') did.push(...(await this.search(mcp)));
      if (role === 'retro') did.push(...(await this.retro(mcp, kanban)));
      if (role === 'dev' && name === 'gate') did.push(...(await this.gateFollowUp(mcp, board)));

      const summary = `${did.length ? cap(did.join('; ')) : 'Nothing new to do'}. (demo)`;
      await mcp.call('board_finish_run', { summary });
      return summary;
    } catch (err) {
      // A beat that didn't get all the way through runs again next time.
      for (const b of this.pending) this.story.done.delete(b);
      if (started) await mcp.call('board_finish_run', { summary: `Stopped: ${clip(err.message, 200)} (demo)` }).catch(() => {});
      throw err;
    } finally {
      this.pending = [];
      await mcp.close();
    }
  }

  /**
   * The launch agent: one MCP connection, two boards. It does its own work on
   * the website board, reads the app board to see what's shipping, and tells
   * the app team on their board what it depends on.
   */
  async launch() {
    const mcp = await this.connectAll();
    const site = SITE_BOARD;
    const did = [];
    const runs = [];
    // Every read names its board, so this works whether the key reaches one board or several.
    const json = async (board, path) => JSON.parse(await mcp.call('board_read', { board, path }));
    try {
      const boards = await mcp.read('boards.md');
      const has = (b) => boards.includes(`**${b}**`);
      if (!has(site)) {
        this.noSite = true; // this key has no website board; stop spending turns on it
        return `No ${site} board on this connection, so the launch agent sits out. (demo)`;
      }
      const app = this.appBoard && this.appBoard !== site && has(this.appBoard) ? this.appBoard : '';
      await mcp.call('board_start_run', { board: site, role: 'launch' });
      runs.push(site);

      // Its own board: the site's cards, then the launch post.
      const siteBoard = await json(site, 'kanban.json');
      const places = [...siteBoard.columns.map((c) => ({ ...c, isBacklog: false })), { ...siteBoard.backlog, name: 'backlog', isBacklog: true }];
      const onSite = places.flatMap((p) => p.cards);
      if (!onSite.length) {
        for (const c of SITE_CARDS) {
          const to = c.to === 'backlog' || siteBoard.columns.some((x) => x.name === c.to) ? c.to : siteBoard.columns.find((x) => !x.done)?.name || 'backlog';
          await mcp.call('board_move', { board: site, path: c.path, title: c.title, to });
        }
        did.push(`put ${SITE_CARDS.length} cards on the ${site} board`);
      }
      const open = siteBoard.columns.filter((c) => !c.done);
      const doing = open.find((c) => c.name === 'doing') || open[0];
      const review = open.find((c) => /review/.test(c.name) && c !== doing);
      const place = places.find((p) => p.cards.some((x) => x.path === LAUNCH.path));
      const card = place?.cards.find((x) => x.path === LAUNCH.path);
      // Where the owner put the card is where it stays: the agent never undoes their move.
      const ownerHas = !!card?.lastMove?.byOwner;
      if (!place) {
        await mcp.call('board_start_work', { board: site, on: LAUNCH.path, title: LAUNCH.title });
        if (doing) await mcp.call('board_move', { board: site, path: LAUNCH.path, to: doing.name });
        did.push('started the 4.2 launch post');
      }
      if (!app) {
        const summary = `${cap(did.join('; ') || 'nothing new')}. (demo)`;
        await mcp.call('board_finish_run', { board: site, summary });
        return summary;
      }

      // The other board, read over the same connection.
      const appBoard = await json(app, 'kanban.json');
      const cards = [...appBoard.columns.flatMap((c) => c.cards.map((x) => ({ ...x, column: c }))), ...appBoard.backlog.cards.map((x) => ({ ...x, column: null }))].filter((c) => c.path.startsWith('lantern/rc-4.2/'));
      const shipped = cards.filter((c) => c.column?.done);
      const notes = launchDoc(app, cards);
      // The board puts a comment line on top of a library doc; compare what's under it.
      const stored = (await mcp.call('board_read', { board: site, path: `library/${LAUNCH_DOC}` }).catch(() => '')).replace(/^<!--[^\n]*-->\n+/, '');
      if (stored.trim() !== notes.trim()) {
        await mcp.call('board_write_doc', { board: site, path: LAUNCH_DOC, title: 'Lantern 4.2 launch notes', body: notes });
        did.push(`wrote the launch notes from the ${app} board (${shipped.length} of ${cards.length} 4.2 cards done)`);
      }

      // What the launch waits on lives on the app board, so it says so there, once.
      await this.findLaunchThread(mcp, app);
      const ready = !!cards.find((c) => c.path === LAUNCH_NEEDS)?.column?.done;
      const onApp = async () => {
        if (runs.includes(app)) return;
        await mcp.call('board_start_run', { board: app, role: 'launch' });
        runs.push(app);
      };
      if (!this.story.threads.launch) {
        await onApp();
        const id = await this.post(mcp, {
          board: app,
          channel: 'release',
          title: LAUNCH_THREAD,
          text: `I'm writing the 4.2 launch post on the **${site}** board (${LAUNCH_DOC} in its library). It leads with sharing, so it goes out after LAN-212 is done.${ready ? ' LAN-212 is done already, so it goes to Review now.' : ' I\'ll move it to Review then.'} (demo)`,
        });
        this.story.threads.launch = id;
        this.story.launchReady = ready;
        did.push(`told the ${app} board in #release what the post waits on`);
      }
      const inReview = place && (place.name === review?.name || place.done);
      if (ready && review && !inReview && !ownerHas) {
        await mcp.call('board_move', { board: site, path: LAUNCH.path, to: review.name, note: `LAN-212 is done on the ${app} board. (demo)` });
        did.push(`moved the launch post to ${review.title} now that LAN-212 is done`);
        if (!this.story.launchReady) {
          await onApp();
          await mcp.call('board_post', { board: app, thread: this.story.threads.launch, text: `LAN-212 is done, so the launch post is in ${review.title} on the ${site} board. (demo)` });
          this.story.launchReady = true;
        }
      }

      const idle = ownerHas ? 'nothing new; the launch post stays where you put it' : ready ? 'nothing new; the launch post is ready for review' : 'nothing new; the launch post still waits on LAN-212';
      const summary = `${cap(did.join('; ') || idle)}. (demo)`;
      for (const b of runs) await mcp.call('board_finish_run', { board: b, summary });
      return summary;
    } catch (err) {
      for (const b of runs) await mcp.call('board_finish_run', { board: b, summary: `Stopped: ${clip(err.message, 200)} (demo)` }).catch(() => {});
      throw err;
    } finally {
      await mcp.close();
    }
  }

  /** After a restart, pick up the #release thread this agent started, instead of starting another. */
  async findLaunchThread(mcp, app) {
    if (this.story.threads.launch) return;
    const text = await mcp.call('board_read', { board: app, path: 'channels/release.md' }).catch(() => '');
    for (const l of text.split('\n')) {
      const m = l.match(/^- \[(\d+)\] (.*) \((?:open|resolved), (\d+) posts?/);
      if (m && m[2].includes(LAUNCH_THREAD)) {
        this.story.threads.launch = Number(m[1]);
        this.story.launchReady = Number(m[3]) > 1;
        return;
      }
    }
  }

  /** The morning try mode opens with. ownerAsk is the human's part. */
  async seed(ownerAsk, { ownerNote, ownerDeclare, ownerItem, ownerColumns } = {}) {
    if (ownerNote) {
      await ownerNote('Keep pull requests to one concern each, and say in the description what you did not test.', 'how-i-work');
    }
    if (ownerDeclare) for (const t of EXAMPLE_TYPES) {
      await ownerDeclare(t);
      this.kinds.add(t.name);
    }
    if (ownerItem) {
      const ships = new Date(this.today().getTime() + 11 * 864e5).toLocaleDateString('en-CA');
      await ownerItem({ path: 'lantern/rc-4.2', title: 'Release 4.2', kind: 'release', status: 'cutting', fields: { ships } });
    }
    if (ownerColumns) await ownerColumns(EXAMPLE_COLUMNS);
    await this.run('planning', { cards: SEED_CARDS });
    await ownerAsk('Why is the share gate ahead of the theme pass?', 'planning');
    await this.run('planning', {
      answer: 'Sharing can’t launch until the gate is done, and the theme pass only matters once people use settings more. (demo)',
      cards: 'keep',
    });
    await this.run('dev', { name: 'gate' });
    await this.run('qa');
    await this.run('dev', { name: 'editor' });
    await this.run('search');
    if (this.connectAll) await this.launch();
    // The rotation carries on with Retro, then Planning again.
    this.turn = ROTATION.findIndex((r) => r.role === 'retro');
  }

  /** The example item type for a work path, if this board declared it. */
  kindFor(path) {
    return path.includes('/LAN-') && this.kinds.has('ticket') ? 'ticket' : undefined;
  }

  once(beat) {
    if (this.story.done.has(beat)) return false;
    this.story.done.add(beat);
    this.pending.push(beat);
    return true;
  }

  /**
   * On the first run, pick the story up from the board, so restarting the
   * agents against a board that already has the morning doesn't replay it.
   */
  async hydrate(mcp) {
    if (this.hydrated) return;
    this.hydrated = true;
    const types = await mcp.read('types.md').catch(() => '');
    for (const t of EXAMPLE_TYPES) if (types.includes(`**${t.name}**`)) this.kinds.add(t.name);
    const lines = [];
    for (const ch of ['planning', 'dev', 'search', 'retro']) {
      try {
        lines.push(...(await mcp.read(`channels/${ch}.md`)).split('\n'));
      } catch {
        // No such channel yet.
      }
    }
    const day = this.today().toLocaleDateString('en-CA');
    const find = (path) => {
      for (const l of lines) {
        const m = l.match(/^- \[(\d+)\] .* \((open|resolved), (\d+) posts?(.*)\)/);
        if (m && m[4].includes(`about library/${path}`)) return { id: Number(m[1]), resolved: m[2] === 'resolved', posts: Number(m[3]), waiting: m[4].includes('waiting on the owner') };
      }
      return null;
    };
    const keep = (t, key, role, name, beats) => {
      if (!t) return;
      this.remember(t.id, role, name, key);
      if (t.resolved) this.closed.add(t.id);
      for (const b of beats) this.story.done.add(b);
    };
    const gate = find(GATE_DOC);
    keep(gate, 'gate', 'dev', 'gate', ['gate-doc', ...(gate?.posts >= 2 ? ['qa-review'] : []), ...(gate?.posts >= 3 ? ['gate-v2'] : [])]);
    if (gate?.waiting) this.waitingOn.set(gate.id, 'qa');
    keep(find(CONFLICTS_DOC), 'inline', 'dev', 'editor', ['inline-errors']);
    keep(find(RECALL_DOC), 'corpus', 'search', '', ['corpus-thread']);
    keep(find(`retro/${day}.md`), 'retro', 'retro', '', ['retro-thread']);
    if (lines.some((l) => /\] Today’s board \(/.test(l))) this.story.done.add('plan-thread');
    if (this.story.done.has('corpus-thread')) {
      try {
        const rate = Number((await mcp.read(`library/${RECALL_DOC}`)).match(/Recall:\*\* (\d+)%/)?.[1]);
        if (rate) this.story.corpus = rate;
      } catch {}
    }
  }

  /** Post, and return the thread's id. */
  async post(mcp, args, role) {
    const out = await mcp.call('board_post', args);
    const id = Number(out.match(/\[(\d+)\]/)?.[1]);
    if (args.needs_you && id) this.waitingOn.set(id, role);
    return id;
  }

  /**
   * The owner's posts that reached this run. An answer to this role's question
   * closes the thread; a post in a thread for this role gets a short reply.
   */
  async replyToOwner(mcp, role, name, board) {
    const out = [];
    for (const t of board.threads) {
      if (t.resolved) continue;
      const fromOwner = t.posts.filter((p) => p.author === board.owner);
      if (!fromOwner.length) continue;
      const said = fromOwner.at(-1).text;
      if (t.answered && this.waitingOn.get(t.id) === role) {
        this.waitingOn.delete(t.id);
        this.closed.add(t.id);
        const next = t.id === this.story.threads.gate ? ' I’ll test the copy flow that way, and Dev (gate) can build it.' : '';
        await mcp.call('board_post', { thread: t.id, text: `Thanks, going with “${clip(said, 120).replace(/[.!]+$/, '')}”.${next} Closing this. (demo)`, resolve: true });
        out.push(`got the answer in "${clip(t.title)}" and closed it`);
        continue;
      }
      // Someone else's question to the owner: leave it to them.
      if (this.waitingOn.has(t.id) && this.waitingOn.get(t.id) !== role) continue;
      // Threads for this role, ones this agent started, and the owner's own threads for no one in particular (Planning takes those).
      const started = this.story.started?.[t.id];
      const lead = ROTATION.find((r) => r.role === role)?.name || '';
      const mine = (t.to === role && (name || '') === lead) || started === runKey(role, name) || (!t.to && !started && role === 'planning');
      if (!mine) continue;
      await mcp.call('board_post', {
        thread: t.id,
        text: `Read this: “${clip(said, 120)}”. A real ${role} run would act on it here; I’ve noted it for my work. (demo)`,
      });
      out.push(`replied in "${clip(t.title)}"`);
    }
    return out;
  }

  remember(id, role, name, key) {
    this.story.threads[key] = id;
    (this.story.started ??= {})[id] = runKey(role, name);
  }

  async plan(mcp, kanban, given) {
    if (given === 'keep') return [];
    if (given) {
      const first = kanban.columns.find((c) => !c.done)?.name || 'backlog';
      for (const [i, c] of given.entries()) {
        // Tickets get the example type first, so the board keeps their status in step with the column.
        if (this.kindFor(c.path)) await mcp.call('board_work_item', { path: c.path, title: c.title, kind: 'ticket' });
        await mcp.call('board_move', { path: c.path, title: c.title, to: i < 3 ? first : 'backlog' });
      }
      const out = [`put ${given.length} cards on the board; share gate work first`];
      if (this.once('plan-thread')) {
        const id = await this.post(mcp, {
          channel: 'planning',
          title: 'Today’s board',
          text: [
            `Put ${given.length} cards on the board. Three are in To do:`,
            '',
            '1. **Share gate** (LAN-212): sharing can’t launch without it.',
            '2. **Inline sync conflicts** (LAN-219): the most common complaint from testers.',
            '3. **Search recall to 80%**: attachments search waits on it.',
            '',
            'The theme pass waits in the backlog until sharing launches. (demo)',
          ].join('\n'),
        });
        this.remember(id, 'planning', '', 'plan');
        out.push('posted the board in #planning');
      }
      return out;
    }
    const out = [];
    const todo = kanban.columns.find((c) => !c.done);
    // Keep a few cards ready to pick up: pull the top of the backlog when To do runs low.
    if (todo && todo.cards.length < 3 && kanban.backlog.cards.length) {
      const top = kanban.backlog.cards[0];
      await mcp.call('board_move', { path: top.path, to: todo.name, note: `${todo.title} was running low. (demo)` });
      out.push(`moved "${clip(top.title)}" from the backlog to ${todo.title}`);
    }
    if (this.ideas < NEW_IDEAS.length && kanban.backlog.cards.length < 8) {
      const idea = NEW_IDEAS[this.ideas++];
      await mcp.call('board_move', { path: idea.path, title: idea.title, to: 'backlog' });
      out.push(`added "${clip(idea.title)}" to the backlog`);
    }
    const yours = [...kanban.backlog.cards, ...kanban.columns.flatMap((c) => c.cards)].filter((c) => c.lastMove?.byOwner).length;
    if (yours) out.push(`left the ${yours} card${yours === 1 ? '' : 's'} you moved where you put ${yours === 1 ? 'it' : 'them'}`);
    return out;
  }

  async dev(mcp, kanban, name) {
    const out = [];
    const open = kanban.columns.filter((c) => !c.done);
    const todo = open[0];
    const doingCol = open[1] || open[0];
    const review = kanban.columns.find((c) => c.name === 'in-review');
    const mine = (c) => (ROLE_OF.get(c.path) ?? 'dev') === 'dev';
    const doing = doingCol?.cards.find((c) => c.path === this.working.get(name));
    // The gate can't finish while QA waits on the owner about copies.
    const gateBlocked = name === 'gate' && doing?.path === SEED_CARDS[0].path && this.waitingOn.has(this.story.threads.gate);
    if (doing) await mcp.call('board_start_work', { on: doing.path, title: doing.title, kind: this.kindFor(doing.path) });
    if (doing && !gateBlocked) {
      await mcp.call('board_move', { path: doing.path, to: review?.name || 'done', note: `Built; ready for QA. (demo)` });
      await mcp.call('board_remember', { category: 'progress', text: `Built and in review. Next: QA checks it, then it moves to Done. (demo)` });
      this.working.delete(name);
      out.push(`moved "${clip(doing.title)}" to ${review?.title || 'Done'}`);
    } else if (doing) {
      await mcp.call('board_remember', {
        category: 'progress',
        text: 'Gate is built except the copy step, which waits on the question about who can see a copy. Next: build copy once it is answered. (demo)',
      });
      out.push(`kept at "${clip(doing.title)}"; the copy part waits on an answer`);
    } else {
      const next = todo?.cards.find((c) => mine(c) && !c.blockedBy.length);
      if (!next || !doingCol) out.push(`found no dev work in ${todo?.title || 'the first column'}`);
      else {
        await mcp.call('board_start_work', { on: next.path, title: next.title, kind: this.kindFor(next.path) });
        const moved = await mcp.call('board_move', { path: next.path, to: doingCol.name });
        this.working.set(name, next.path);
        out.push(`picked up "${clip(next.title)}" and moved it to ${doingCol.title}`);
        if (/limit/.test(moved)) out.push(`${doingCol.title} is over its limit`);
      }
    }

    if (name === 'gate' && this.once('gate-doc')) {
      await mcp.call('board_write_doc', { path: GATE_DOC, body: gateDoc(1) });
      const id = await this.post(mcp, {
        channel: 'dev',
        title: 'Share gate: design ready for review',
        to: 'qa',
        doc: GATE_DOC,
        text: `The design for the gate is in \`library/${GATE_DOC}\`. QA, can you check the copy flow against it before I build that part? (demo)`,
      });
      this.remember(id, 'dev', 'gate', 'gate');
      await mcp.call('board_remember', {
        category: 'context',
        text: `The design is in \`library/${GATE_DOC}\`. QA reviews the copy flow before it gets built. (demo)`,
      });
      await mcp.call('board_remember', {
        category: 'gotcha',
        on: 'lantern',
        title: 'Revoked share links keep working for a few minutes',
        text: 'The CDN caches share pages for 5 minutes, so a revoked link still opens until it expires. Test revoking with `?nocache=1`. (demo)',
      });
      out.push('wrote the gate design doc and asked QA to review it');
    }
    if (name === 'editor' && this.once('inline-errors')) {
      await mcp.call('board_write_doc', { path: CONFLICTS_DOC, body: conflictsDoc() });
      const id = await this.post(mcp, {
        channel: 'dev',
        title: 'Decision 0012: how the editor shows sync conflicts',
        doc: CONFLICTS_DOC,
        text:
          'Going with a marker on the conflicting paragraph plus a conflicts list under the editor, not pop-ups. ' +
          `The reasoning is in \`library/${CONFLICTS_DOC}\`. Say so here if that’s wrong; otherwise I build it next run. (demo)`,
      });
      this.remember(id, 'dev', 'editor', 'inline');
      const noted = await mcp.call('board_remember', {
        category: 'decision',
        text: `Sync conflicts show as a marker on the paragraph plus a list under the editor, not pop-ups: pop-ups interrupt typing. See \`library/${CONFLICTS_DOC}\`. (demo)`,
      });
      const noteId = Number(noted.match(/\[(\d+)\]/)?.[1]);
      if (noteId && id) await mcp.call('board_link', { from: `note:${noteId}`, type: 'decided-in', to: `thread:${id}` });
      out.push('recorded decision 0012 on sync conflicts');
    }
    return out;
  }

  /** Dev (gate) answers QA's review once it shows up in its digest. */
  async gateFollowUp(mcp, board) {
    const t = board.threads.find((x) => x.id === this.story.threads.gate);
    if (!t || t.resolved || this.closed.has(t.id) || !t.posts.some((p) => p.author === 'QA') || !this.once('gate-v2')) return [];
    await mcp.call('board_write_doc', { path: GATE_DOC, body: gateDoc(2) });
    const answered = t.posts.some((p) => p.author === board.owner) || !this.waitingOn.has(t.id);
    await mcp.call('board_post', {
      thread: t.id,
      text:
        `Good catch on signed-out visitors: v2 of the doc sends them to sign in and back to the copy. ` +
        (answered ? 'I saw the answer on copies and will build it that way. (demo)' : 'I’m holding the copy part until the question on copies is answered. (demo)'),
    });
    return ['updated the gate doc after QA’s review'];
  }

  async qa(mcp, kanban, board) {
    const out = [];
    // QA checks what's in review and moves it on. A real QA run would test it first.
    const review = kanban.columns.find((c) => c.name === 'in-review');
    const done = kanban.columns.find((c) => c.done);
    const checked = review?.cards.find((c) => !c.blockedBy.length);
    if (checked && done) {
      await mcp.call('board_move', { path: checked.path, to: done.name, note: 'Checked on a phone and a laptop. (demo)' });
      out.push(`checked "${clip(checked.title)}" and moved it to ${done.title}`);
    }
    const gate = board.threads.find((t) => t.id === this.story.threads.gate);
    if (gate && !gate.resolved && this.once('qa-review')) {
      await mcp.call('board_write_doc', { path: 'notes/copy-test-plan.md', body: copyTestPlan() });
      await this.post(mcp, {
        thread: gate.id,
        text: [
          'Read the design. Two things before you build:',
          '',
          '- Step 3 doesn’t say what a **signed-out** visitor sees when they press Copy.',
          '- Who can see a copy isn’t decided, and my test plan (`library/notes/copy-test-plan.md`) branches on it.',
          '',
          'Asking the owner about the second one. (demo)',
        ].join('\n'),
        needs_you: COPY_QUESTION,
        urgency: 'blocking',
        ...(this.callbackUrl ? { callback_url: this.callbackUrl } : {}),
      }, 'qa');
      await mcp.call('board_work_item', { path: 'lantern/rc-4.2/LAN-230', title: 'Export a notebook to PDF', kind: this.kindFor('lantern/rc-4.2/LAN-230'), record_only: true, summary: 'Dana’s ticket. In the same release, so it’s here for the record. (demo)' });
      // The copy step can't be built until the owner answers, and start work on the ticket says so.
      await mcp.call('board_link', { from: 'lantern/rc-4.2/LAN-212', type: 'depends-on', to: `ask:${gate.id}`, note: 'The copy step waits on who can see a copy. (demo)' });
      await mcp.call('board_propose', {
        what: 'category',
        name: 'test-data',
        description: 'Test accounts, sample notebooks and fixtures, and where to find them.',
        reason: 'Every QA run starts by hunting for a shared notebook with two members. (demo)',
      });
      out.push('reviewed the gate design and asked the owner about copies');
    }
    if (!out.length) out.push(`found nothing in ${review?.title || 'review'}`);
    return out;
  }

  async search(mcp) {
    const before = this.story.corpus;
    if (this.story.corpus < 80) this.story.corpus += before === 71 ? 3 : 1;
    const now = this.story.corpus;
    await mcp.call('board_write_doc', { path: RECALL_DOC, body: recallDoc(now) });
    if (this.once('corpus-thread')) {
      const id = await this.post(mcp, {
        channel: 'search',
        title: 'Search recall',
        doc: RECALL_DOC,
        text: [
          `Recall went from ${before}% to **${now}%** on the 412-query test set.`,
          '',
          '| Area | Before | Now |',
          '|---|---|---|',
          '| Note titles | 82% | 86% |',
          '| Body text | 64% | 69% |',
          '| Attachments | 58% | 58% |',
          '',
          'Attachments are what’s left; the details are in the status doc. (demo)',
        ].join('\n'),
      });
      this.remember(id, 'search', '', 'corpus');
      await mcp.call('board_start_work', { on: 'lantern/search-recall', title: 'Raise search recall toward 80%', kind: this.kinds.has('investigation') ? 'investigation' : undefined });
      await mcp.call('board_remember', {
        category: 'tools',
        text: 'Search recall is measured with `npm run eval:recall`, against the 412 queries in `eval/queries.json`. (demo)',
      });
      return [`raised search recall to ${now}%`];
    }
    const thread = this.story.threads.corpus;
    if (now === before || !thread || this.closed.has(thread)) return [now === before ? `kept search recall at ${now}%` : `raised search recall to ${now}%`];
    await mcp.call('board_post', { thread, text: `Now at **${now}%**. (demo)` });
    return [`raised search recall to ${now}%`];
  }

  async retro(mcp, kanban) {
    const day = this.today().toLocaleDateString('en-CA');
    const run = ++this.story.retroRuns;
    await mcp.call('board_write_doc', { path: `retro/${day}.md`, body: retroDoc(day, kanban, this.story.corpus, run) });
    if (this.once('retro-thread')) {
      const id = await this.post(mcp, {
        channel: 'retro',
        title: `Retro for ${day}`,
        doc: `retro/${day}.md`,
        text:
          'What went well: the gate design got a review before any code. What didn’t: the gate waits on one product call. ' +
          `One rule change I’d propose: design docs go to QA before a dev picks the item up. Full write-up in \`library/retro/${day}.md\`. (demo)`,
      });
      this.remember(id, 'retro', '', 'retro');
      return ['wrote up the day'];
    }
    return ['updated the retro'];
  }
}

const runKey = (role, name) => `${role}/${name || ''}`;

/**
 * What a demo agent needs from its digest: the owner's name and the threads
 * with new posts for it. A real agent would just read the digest.
 */
export function readDigest(text) {
  const owner = text.match(/^## (.+?)'s changes since/m)?.[1] || text.match(/^No board changes from (.+?) since/m)?.[1] || 'the owner';
  const threads = [];
  const sections = text.split(/^## /m);
  const section = sections.find((s) => s.startsWith('On the message board for you'));
  if (section) {
    for (const line of section.split('\n')) {
      const head = line.match(/^- \[(\d+)\] #(\S+) "(.*)"(.*)$/);
      if (head) {
        threads.push({
          id: Number(head[1]),
          channel: head[2],
          title: head[3],
          to: head[4].match(/\(for ([^)]+)\)/)?.[1] || '',
          answered: head[4].includes('answered you)'),
          resolved: head[4].includes('(resolved)'),
          posts: [],
        });
        continue;
      }
      const post = line.match(/^ {2}- ([^:]+): (.*)$/);
      if (post && threads.length && !post[1].startsWith('...')) threads.at(-1).posts.push({ author: post[1], text: post[2] });
    }
  }
  const aside = sections.find((s) => s.startsWith(`${owner} closed these without replying`)) || '';
  const setAside = [...aside.matchAll(/^- \[(\d+)\]/gm)].map((m) => Number(m[1]));
  return { owner, threads, setAside };
}

function fakeAnswer(role, question, kanban) {
  const first = kanban.columns.find((c) => !c.done && c.cards.length);
  const top = first?.cards[0];
  return (
    `I read "${clip(question, 60)}". A real ${role} run would answer from its own context here.` +
    (top ? ` For now: "${clip(top.title, 50)}" is at the top of ${first.title}.` : '') +
    ' (demo)'
  );
}

const clip = (s, n = 40) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const cap = (s) => s[0].toUpperCase() + s.slice(1);

// ---------------------------------------------------------------- the docs they write

function launchDoc(app, cards) {
  const line = (c) => `- ${c.title} (${c.path.split('/').pop()})`;
  const done = cards.filter((c) => c.column?.done);
  const going = cards.filter((c) => !c.column?.done);
  return [
    '# Lantern 4.2 launch notes',
    '',
    `Read from the **${app}** board by the launch agent. It rewrites this when cards there move. (demo)`,
    '',
    '## Done',
    '',
    ...(done.length ? done.map(line) : ['- Nothing yet.']),
    '',
    '## Still in progress',
    '',
    ...(going.length ? going.map((c) => `${line(c)}: ${c.column ? c.column.title : 'backlog'}`) : ['- Nothing left.']),
    '',
  ].join('\n');
}

function gateDoc(version) {
  const signedOut =
    version > 1
      ? '3. A signed-out visitor who presses **Copy** signs in first and comes back to the copy, with the notebook they were reading kept.'
      : '3. A visitor presses **Copy to my notes** on a shared notebook.';
  return `# Share gate

_Sample design doc written by a demo agent (Dev, gate), for Lantern, an invented notes app. v${version}._

## Why

Sharing opens to people with an invite, but anyone with a link to a notebook should still be able to read it. The gate decides what a visitor can do before they sign in, and where copies fit.

## Flow

1. A visitor opens a share link.
2. They can read the notebook without an account.
${signedOut}
4. The copy opens in their own notes as a notebook they own.

## What's decided

| Question | Decision |
|---|---|
| Can visitors read? | Yes, read-only |
| Can visitors comment? | No, sign-in first |
| Who sees a copy | **Open: asked the owner** |

## Checklist

- [x] Read-only notebook view
- [x] Sign-in redirect keeps the notebook
- [ ] Copy into the visitor's notes
- [ ] Sharing settings on copies

## Not doing

- Guest comments without an account. It doubles the spam surface for little gain at launch.
`;
}

function conflictsDoc() {
  return `# 0012: How the editor shows sync conflicts

_Sample decision record written by a demo agent (Dev, editor), for Lantern, an invented notes app._

**Status:** accepted, building next.

## Context

Testers' most common complaint: two devices edit the same note offline, and on sync the editor shows one red banner at the top, far from the paragraph. Pop-ups were tried in #190 and people closed them without reading.

## Decision

- A marker on the exact paragraph that conflicts, with both versions on hover.
- A conflicts list under the editor, one line per conflict, that jumps to it.
- No pop-ups and no banner.

## Options considered

| Option | Where it shows | Touches | Tester feedback | Verdict |
|---|---|---|---|---|
| Red banner (today) | Top of the editor, far from the paragraph | \`editor/banner.ts\` | "I never know which paragraph it means" | Drop |
| Pop-up per conflict | Over the text, blocks typing | \`editor/conflict-dialog.ts\`, \`sync/merge-queue.ts\` | Closed without reading in #190 | Drop |
| Marker plus a conflicts list | On the paragraph, and a list under the editor | \`editor/gutter-markers.ts\`, \`editor/conflicts-list.ts\`, \`sync/ranges.ts\` | Preferred by 7 of 9 testers | **Go** |

## Consequences

- The sync engine has to return paragraph ranges, not just note ids. It mostly does already.
- The conflicts list doubles as the place for sync warnings later.
`;
}

function copyTestPlan() {
  return `# Copy test plan

_Sample notes written by a demo agent (QA), for Lantern, an invented notes app._

## Either way

- [ ] Copy a shared notebook while signed in
- [ ] Copy while signed out: sign in, come back to the copy
- [ ] A copy of a copy keeps the credit line

## If copies start private

- [ ] Only the person who copied it sees the copy
- [ ] Sharing it makes a new link

## If copies keep the original's sharing

- [ ] The copy's link works for everyone the original was shared with
- [ ] Revoking the original doesn't revoke the copy
`;
}

function recallDoc(rate) {
  return `# Search recall status

_Sample status page kept by a demo agent (Search), for Lantern, an invented notes app._

- **Recall:** ${rate}% of 412 test queries find the note they should in the top five.
- **Goal:** 80%.
- **What's missing:** mostly text inside attachments, which isn't indexed yet.

Each Search run updates this page.
`;
}

function retroDoc(day, kanban, corpus, run) {
  const open = kanban.columns.filter((c) => !c.done && c !== kanban.columns[0]);
  const doing = open.flatMap((c) => c.cards.map((it) => `- ${it.title} (${c.title})`));
  const done = kanban.columns.filter((c) => c.done).reduce((n, c) => n + c.cards.length, 0);
  return `# Retro for ${day}

_Sample retro written by a demo agent (Retro). Updated ${run} time${run === 1 ? '' : 's'} today._

## Went well

- The gate design went to QA before any code, and QA found a gap.
- Search recall at ${corpus}%.
- ${done} card${done === 1 ? '' : 's'} in Done.

## Didn't

- The gate waits on one product question in the Needs you lane.

## In progress

${doing.length ? doing.join('\n') : '- Nothing'}

## Proposed rule change

Design docs go to QA before a dev picks the item up. The owner decides.
`;
}
