// Pretend agent runs, so the board can be tried without real agents.
// Each step is one run: it starts, reads the digest, answers questions,
// acknowledges notes, does a little work and finishes with a summary.
// Everything a simulated run writes says "(simulated)".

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

export const ROTATION = ['planning', 'dev', 'qa', 'dev'];

export function seed(store, project) {
  const r = store.startRun(project, 'planning');
  store.pushPlan(project, { runId: r.run.id, items: SEED_PLAN });
  store.finishRun(project, r.run.id, 'Ranked 8 items; front-door gate work first. (simulated)');

  const ask = store.humanMessage(project, 'ask', { text: 'Why is gate work above the theme pass?', role: 'planning' });
  const p2 = store.startRun(project, 'planning');
  store.answer(project, ask.id, {
    runId: p2.run.id,
    text: 'The beta can’t open until the gate is done, and the theme pass only matters once people can get in. (simulated)',
  });
  store.finishRun(project, p2.run.id, 'Answered 1 question; plan unchanged. (simulated)');

  const d = store.startRun(project, 'dev');
  store.setStatus(project, 'cards#1245', 'doing', { runId: d.run.id });
  store.finishRun(project, d.run.id, 'Picked up "Finish the front-door gate". (simulated)');
}

export class Simulator {
  constructor(store, project) {
    this.store = store;
    this.project = project;
    this.turn = 0;
    this.ideas = 0;
    this.shuffles = 0;
  }

  next() {
    const role = ROTATION[this.turn % ROTATION.length];
    this.turn++;
    return this.run(role);
  }

  run(role) {
    if (!ROTATION.includes(role)) throw new Error(`No simulated ${role} run`);
    const { store, project } = this;
    const start = store.startRun(project, role);
    const runId = start.run.id;
    const did = [];
    if (start.changes.length) did.push(`read ${start.changes.length} plan change${start.changes.length === 1 ? '' : 's'}`);

    for (const a of start.asks) {
      store.answer(project, a.id, { runId, text: fakeAnswer(role, a.text, start.plan) });
      did.push(`answered "${clip(a.text)}"`);
    }
    for (const t of start.tells) {
      const handled = t.role === role;
      store.ack(project, t.id, {
        runId,
        handled,
        note: handled
          ? `Handled it in this run. (simulated)`
          : `Read it; a real ${role} run would factor it into its work. (simulated)`,
      });
      did.push(`${handled ? 'handled' : 'acknowledged'} a note`);
    }

    if (role === 'planning') did.push(...this.plan(runId, start.plan));
    if (role === 'dev') did.push(...this.dev(runId, start.plan));
    if (role === 'qa') did.push(...this.qa());

    const summary = did.length ? cap(did.join('; ')) : 'Nothing new to do';
    return store.finishRun(project, runId, `${summary}. (simulated)`);
  }

  plan(runId, plan) {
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
    this.store.pushPlan(this.project, { runId, items });
    return out;
  }

  dev(runId, plan) {
    const doing = plan.find((it) => it.status === 'doing' && (it.role === 'dev' || !it.role));
    if (doing) {
      this.store.setStatus(this.project, doing.key, 'done', { runId, note: 'finished (simulated)' });
      return [`finished "${clip(doing.title)}"`];
    }
    const next = plan.find((it) => it.status === 'planned' && (it.role === 'dev' || !it.role));
    if (!next) return ['found no dev work'];
    this.store.setStatus(this.project, next.key, 'doing', { runId });
    return [`picked up "${clip(next.title)}" (#${plan.indexOf(next) + 1})`];
  }

  qa() {
    const done = this.store.db
      .prepare(`SELECT COUNT(*) AS n FROM items WHERE project = ? AND status = 'done'`)
      .get(this.project).n;
    return [`checked ${done} finished item${done === 1 ? '' : 's'}`];
  }
}

function fakeAnswer(role, question, plan) {
  const top = plan[0];
  return (
    `I read "${clip(question, 60)}". A real ${role} run would answer from its own context here.` +
    (top ? ` For now: "${clip(top.title, 50)}" is #1 on the plan.` : '') +
    ' (simulated)'
  );
}

const clip = (s, n = 40) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const cap = (s) => s[0].toUpperCase() + s.slice(1);
