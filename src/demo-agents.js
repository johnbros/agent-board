// Pretend agents, so the board can be tried without real ones. They are plain
// MCP clients: each run opens a session on the board's MCP endpoint, the same
// door a real agent uses, and does what a run would do. The board itself never
// starts or runs anything. Everything a demo agent writes says "(demo)".

const SEED_PLAN = [
  { key: 'cards#1245', title: 'Finish the front-door gate: Overflow remix flow', role: 'dev' },
  { key: 'cards#1319', title: 'Studio rules editor: inline errors', role: 'dev' },
  { key: 'lang-corpus', title: 'Raise language corpus pass rate toward 80%', role: 'language' },
  { key: 'cards#1416', title: 'Theme pass on the beta site', role: 'dev' },
  { key: 'cards#1374', title: 'Unstick PR for #1241 part 3', role: 'dev' },
  { key: 'overflow-lines', title: 'Get Overflow under 20 lines', role: 'language' },
  { key: 'qa-phones', title: 'Real-phone check of live play', role: 'qa' },
  { key: 'mem-tables', title: 'Cut memory per live table', role: 'dev' },
];

const NEW_IDEAS = [
  { key: 'studio-undo', title: 'Undo and redo in the studio', role: 'dev' },
  { key: 'bots-fill', title: 'Bots fill empty seats faster', role: 'dev' },
  { key: 'lang-errors', title: 'Plainer compiler error messages', role: 'language' },
  { key: 'signup-keys', title: 'Signup keys for the beta', role: 'dev' },
  { key: 'qa-sizes', title: 'Screen-size pass on the studio', role: 'qa' },
];

/** Who runs next, round and round. Two dev agents show how one role's subagents look in the feed. */
export const ROTATION = [
  { role: 'planning' },
  { role: 'dev', name: 'gate' },
  { role: 'qa' },
  { role: 'dev', name: 'studio' },
];

export class DemoAgents {
  /** @param {{connect: () => Promise<{call: Function, read: Function, close: Function}>}} opts */
  constructor({ connect }) {
    this.connect = connect;
    this.turn = 0;
    this.ideas = 0;
    this.shuffles = 0;
    // What each dev agent picked up, by name. Agents of one role keep track of their own work.
    this.working = new Map();
  }

  /** The next run in the rotation. */
  next() {
    const who = ROTATION[this.turn % ROTATION.length];
    this.turn++;
    return this.run(who.role, { name: who.name });
  }

  /**
   * One run, start to finish, over its own MCP session.
   * @returns {Promise<string>} the summary it finished with
   */
  async run(role, { name, answer, items } = {}) {
    const mcp = await this.connect();
    try {
      await mcp.call('board_start_run', { role, ...(name ? { name } : {}) });
      const inbox = await mcp.read(`inbox/${encodeURIComponent(role)}.json`);
      const plan = await mcp.read('plan.json');
      const did = [];

      for (const a of inbox.filter((m) => m.kind === 'ask')) {
        await mcp.call('board_answer', { id: a.id, text: answer || fakeAnswer(role, a.text, plan) });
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

      if (role === 'planning') did.push(...(await this.plan(mcp, plan, items)));
      if (role === 'dev') did.push(...(await this.dev(mcp, plan, name || '')));
      if (role === 'qa') did.push(...this.qa(plan));

      const summary = `${did.length ? cap(did.join('; ')) : 'Nothing new to do'}. (demo)`;
      await mcp.call('board_finish_run', { summary });
      return summary;
    } finally {
      await mcp.close();
    }
  }

  /** The sample history try mode opens with. ownerAsk is the human's part. */
  async seed(ownerAsk) {
    await this.run('planning', { items: SEED_PLAN });
    await ownerAsk('Why is gate work above the theme pass?', 'planning');
    await this.run('planning', {
      answer: 'The beta can’t open until the gate is done, and the theme pass only matters once people can get in. (demo)',
      items: 'keep',
    });
    await this.run('dev', { name: 'gate' });
  }

  async plan(mcp, plan, given) {
    if (given === 'keep') return [];
    if (given) {
      await mcp.call('board_post_plan', { items: given });
      return [`ranked ${given.length} items; front-door gate work first`];
    }
    const out = [];
    const items = plan.map(({ key, title, role, link, detail }) => ({ key, title, role, link, detail }));
    // Re-rank a little: swap one pair of unpinned neighbours, a different pair each time.
    const free = plan.map((it, i) => (it.pinned || it.status === 'doing' ? -1 : i)).filter((i) => i >= 0);
    if (free.length >= 2) {
      const k = this.shuffles++ % (free.length - 1);
      const [i, j] = [free[k], free[k + 1]];
      [items[i], items[j]] = [items[j], items[i]];
      out.push(`moved "${clip(items[i].title)}" up one`);
    }
    if (items.length < 12 && this.ideas < NEW_IDEAS.length) {
      const idea = NEW_IDEAS[this.ideas++];
      items.push(idea);
      out.push(`added "${clip(idea.title)}"`);
    }
    const pinned = plan.filter((it) => it.pinned).length;
    if (pinned) out.push(`kept your ${pinned} pinned item${pinned === 1 ? '' : 's'} in place`);
    await mcp.call('board_post_plan', { items });
    return out;
  }

  async dev(mcp, plan, name) {
    const mine = (it) => it.role === 'dev' || !it.role;
    const doing = plan.find((it) => it.status === 'doing' && it.key === this.working.get(name));
    if (doing) {
      await mcp.call('board_set_status', { key: doing.key, status: 'done', note: 'finished (demo)' });
      this.working.delete(name);
      return [`finished "${clip(doing.title)}"`];
    }
    this.working.delete(name);
    const next = plan.find((it) => it.status === 'planned' && mine(it));
    if (!next) return ['found no dev work'];
    await mcp.call('board_set_status', { key: next.key, status: 'doing' });
    this.working.set(name, next.key);
    return [`picked up "${clip(next.title)}" (#${plan.indexOf(next) + 1})`];
  }

  qa(plan) {
    const open = plan.length;
    return [`looked over the ${open} open item${open === 1 ? '' : 's'}`];
  }
}

function fakeAnswer(role, question, plan) {
  const top = plan[0];
  return (
    `I read "${clip(question, 60)}". A real ${role} run would answer from its own context here.` +
    (top ? ` For now: "${clip(top.title, 50)}" is #1 on the plan.` : '') +
    ' (demo)'
  );
}

const clip = (s, n = 40) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const cap = (s) => s[0].toUpperCase() + s.slice(1);
