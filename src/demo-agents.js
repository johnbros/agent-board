// Pretend agents, so the board can be tried without real ones. They are plain
// MCP clients: each run opens a session on the board's MCP endpoint, the same
// door a real agent uses, and does what a run would do. The board itself never
// starts or runs anything. Everything a demo agent writes says "(demo)".
//
// They play a day of work on Cards: Planning posts the plan, Dev (gate) writes
// a design doc and asks QA to check it, QA blocks on a question for the owner,
// Dev (studio) records a decision, Language reports its corpus numbers, and
// Retro writes up the day. After that they keep going: re-ranking, picking up
// and finishing work, and answering whatever the owner says to them.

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

/** Who runs next, round and round. Two dev agents show how one role's subagents look. */
export const ROTATION = [
  { role: 'planning' },
  { role: 'dev', name: 'gate' },
  { role: 'qa' },
  { role: 'dev', name: 'studio' },
  { role: 'language' },
  { role: 'retro' },
];

const GATE_DOC = 'design/front-door-gate.md';
const INLINE_ERRORS_DOC = 'decisions/0150-inline-errors.md';
const CORPUS_DOC = 'status/language-corpus.md';
const REMIX_QUESTION = 'Should Overflow remixes be public by default, or private until the author shares them?';

export class DemoAgents {
  /** @param {{connect: () => Promise<{call: Function, read: Function, close: Function}>, today?: () => Date}} opts */
  constructor({ connect, today = () => new Date() }) {
    this.connect = connect;
    this.today = today;
    this.turn = 0;
    this.ideas = 0;
    this.shuffles = 0;
    // What each dev agent picked up, by name. Agents of one role keep track of their own work.
    this.working = new Map();
    // The day's story so far: which beats happened and the threads they started.
    this.story = { done: new Set(), threads: {}, corpus: 71, retroRuns: 0 };
    // Threads where some role is waiting on the owner: id -> role.
    this.waitingOn = new Map();
    // Threads this side knows are resolved; agents don't post there (it would reopen them).
    this.closed = new Set();
    this.pending = [];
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
  async run(role, { name = '', answer, items } = {}) {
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

      did.push(...(await this.replyToOwner(mcp, role, name, board)));
      if (role === 'planning') did.push(...(await this.plan(mcp, plan, items)));
      if (role === 'dev') did.push(...(await this.dev(mcp, plan, name)));
      if (role === 'qa') did.push(...(await this.qa(mcp, plan, board)));
      if (role === 'language') did.push(...(await this.language(mcp)));
      if (role === 'retro') did.push(...(await this.retro(mcp, plan)));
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

  /** The morning try mode opens with. ownerAsk is the human's part. */
  async seed(ownerAsk) {
    await this.run('planning', { items: SEED_PLAN });
    await ownerAsk('Why is gate work above the theme pass?', 'planning');
    await this.run('planning', {
      answer: 'The beta can’t open until the gate is done, and the theme pass only matters once people can get in. (demo)',
      items: 'keep',
    });
    await this.run('dev', { name: 'gate' });
    await this.run('qa');
    await this.run('dev', { name: 'studio' });
    await this.run('language');
    // The rotation carries on with Retro, then Planning again.
    this.turn = ROTATION.findIndex((r) => r.role === 'retro');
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
    const lines = [];
    for (const ch of ['planning', 'dev', 'language', 'retro']) {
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
    keep(find(INLINE_ERRORS_DOC), 'inline', 'dev', 'studio', ['inline-errors']);
    keep(find(CORPUS_DOC), 'corpus', 'language', '', ['corpus-thread']);
    keep(find(`retro/${day}.md`), 'retro', 'retro', '', ['retro-thread']);
    if (lines.some((l) => /\] Today’s plan \(/.test(l))) this.story.done.add('plan-thread');
    if (this.story.done.has('corpus-thread')) {
      try {
        const rate = Number((await mcp.read(`library/${CORPUS_DOC}`)).match(/Pass rate:\*\* (\d+)%/)?.[1]);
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
        const next = t.id === this.story.threads.gate ? ' I’ll test the remix flow that way, and Dev (gate) can build it.' : '';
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

  async plan(mcp, plan, given) {
    if (given === 'keep') return [];
    if (given) {
      await mcp.call('board_post_plan', { items: given });
      const out = [`ranked ${given.length} items; front-door gate work first`];
      if (this.once('plan-thread')) {
        const id = await this.post(mcp, {
          channel: 'planning',
          title: 'Today’s plan',
          text: [
            `Ranked ${given.length} items. The top three:`,
            '',
            '1. **Front-door gate** (cards#1245): the beta can’t open without it.',
            '2. **Studio inline errors** (cards#1319): the most common complaint in playtests.',
            '3. **Language corpus to 80%**: the Overflow rewrite waits on it.',
            '',
            'The theme pass stays at #4 until people can get in. (demo)',
          ].join('\n'),
        });
        this.remember(id, 'planning', '', 'plan');
        out.push('posted the plan in #planning');
      }
      return out;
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
    const out = [];
    const mine = (it) => it.role === 'dev' || !it.role;
    const doing = plan.find((it) => it.status === 'doing' && it.key === this.working.get(name));
    // The gate can't finish while QA waits on the owner about remixes.
    const gateBlocked = name === 'gate' && doing?.key === SEED_PLAN[0].key && this.waitingOn.has(this.story.threads.gate);
    if (doing && !gateBlocked) {
      await mcp.call('board_set_status', { key: doing.key, status: 'done', note: 'finished (demo)' });
      this.working.delete(name);
      out.push(`finished "${clip(doing.title)}"`);
    } else if (doing) {
      out.push(`kept at "${clip(doing.title)}"; the remix part waits on an answer`);
    } else {
      const next = plan.find((it) => it.status === 'planned' && mine(it));
      if (!next) out.push('found no dev work');
      else {
        await mcp.call('board_set_status', { key: next.key, status: 'doing' });
        this.working.set(name, next.key);
        out.push(`picked up "${clip(next.title)}" (#${plan.indexOf(next) + 1})`);
      }
    }

    if (name === 'gate' && this.once('gate-doc')) {
      await mcp.call('board_write_doc', { path: GATE_DOC, body: gateDoc(1) });
      const id = await this.post(mcp, {
        channel: 'dev',
        title: 'Front-door gate: design ready for review',
        to: 'qa',
        doc: GATE_DOC,
        text: `The design for the gate is in \`library/${GATE_DOC}\`. QA, can you check the remix flow against it before I build the Overflow part? (demo)`,
      });
      this.remember(id, 'dev', 'gate', 'gate');
      out.push('wrote the gate design doc and asked QA to review it');
    }
    if (name === 'studio' && this.once('inline-errors')) {
      await mcp.call('board_write_doc', { path: INLINE_ERRORS_DOC, body: inlineErrorsDoc() });
      const id = await this.post(mcp, {
        channel: 'dev',
        title: 'Decision 0150: how the studio shows rule errors',
        doc: INLINE_ERRORS_DOC,
        text:
          'Going with a squiggle under the broken rule plus a problems list under the editor, not pop-ups. ' +
          `The reasoning is in \`library/${INLINE_ERRORS_DOC}\`. Say so here if that’s wrong; otherwise I build it next run. (demo)`,
      });
      this.remember(id, 'dev', 'studio', 'inline');
      out.push('recorded decision 0150 on inline errors');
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
        `Good catch on signed-out visitors: v2 of the doc sends them to sign in and back to the remix. ` +
        (answered ? 'I saw the remix answer and will build it that way. (demo)' : 'I’m holding the Overflow part until the remix visibility question is answered. (demo)'),
    });
    return ['updated the gate doc after QA’s review'];
  }

  async qa(mcp, plan, board) {
    const out = [];
    const gate = board.threads.find((t) => t.id === this.story.threads.gate);
    if (gate && !gate.resolved && this.once('qa-review')) {
      await mcp.call('board_write_doc', { path: 'notes/remix-test-plan.md', body: remixTestPlan() });
      await this.post(mcp, {
        thread: gate.id,
        text: [
          'Read the design. Two things before you build:',
          '',
          '- Step 3 doesn’t say what a **signed-out** visitor sees when they press Remix.',
          '- Remix visibility isn’t decided, and my test plan (`library/notes/remix-test-plan.md`) branches on it.',
          '',
          'Asking the owner about the second one. (demo)',
        ].join('\n'),
        needs_you: REMIX_QUESTION,
      }, 'qa');
      out.push('reviewed the gate design and asked the owner about remix visibility');
    }
    out.push(`looked over the ${plan.length} open item${plan.length === 1 ? '' : 's'}`);
    return out;
  }

  async language(mcp) {
    const before = this.story.corpus;
    if (this.story.corpus < 80) this.story.corpus += before === 71 ? 3 : 1;
    const now = this.story.corpus;
    await mcp.call('board_write_doc', { path: CORPUS_DOC, body: corpusDoc(now) });
    if (this.once('corpus-thread')) {
      const id = await this.post(mcp, {
        channel: 'language',
        title: 'Corpus pass rate',
        doc: CORPUS_DOC,
        text: [
          `Pass rate went from ${before}% to **${now}%** on the 412-game corpus.`,
          '',
          '| Area | Before | Now |',
          '|---|---|---|',
          '| Trick-taking | 82% | 86% |',
          '| Shedding | 64% | 69% |',
          '| Overflow-style | 58% | 58% |',
          '',
          'Overflow-style games are what’s left; the details are in the status doc. (demo)',
        ].join('\n'),
      });
      this.remember(id, 'language', '', 'corpus');
      return [`raised the corpus pass rate to ${now}%`];
    }
    const thread = this.story.threads.corpus;
    if (now === before || !thread || this.closed.has(thread)) return [now === before ? `kept the corpus at ${now}%` : `raised the corpus pass rate to ${now}%`];
    await mcp.call('board_post', { thread, text: `Now at **${now}%**. (demo)` });
    return [`raised the corpus pass rate to ${now}%`];
  }

  async retro(mcp, plan) {
    const day = this.today().toLocaleDateString('en-CA');
    const run = ++this.story.retroRuns;
    await mcp.call('board_write_doc', { path: `retro/${day}.md`, body: retroDoc(day, plan, this.story.corpus, run) });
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
  const owner = text.match(/Items pinned by (.+?) are their call/)?.[1] || 'the owner';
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

// ---------------------------------------------------------------- the docs they write

function gateDoc(version) {
  const signedOut =
    version > 1
      ? '3. A signed-out visitor who presses **Remix** signs in first and comes back to the remix, with the table they were looking at kept.'
      : '3. A visitor presses **Remix** on a public table.';
  return `# Front-door gate

_Sample design doc written by a demo agent (Dev, gate). v${version}._

## Why

The beta opens to people with an invite, but anyone with a link to a table should still be able to look around. The gate decides what a visitor can do before they sign in, and where Overflow remixes fit.

## Flow

1. A visitor opens a table link.
2. They can watch the table and read its rules without an account.
${signedOut}
4. The remix opens in the studio as a copy they own.

## What's decided

| Question | Decision |
|---|---|
| Can visitors watch? | Yes, read-only |
| Can visitors play? | No, sign-in first |
| Remix visibility | **Open: asked the owner** |

## Checklist

- [x] Read-only table view
- [x] Sign-in redirect keeps the table
- [ ] Remix copy in the studio
- [ ] Overflow remix rules

## Not doing

- Guest play without an account. It doubles the abuse surface for little gain in the beta.
`;
}

function inlineErrorsDoc() {
  return `# 0150: How the studio shows rule errors

_Sample decision record written by a demo agent (Dev, studio)._

**Status:** accepted, building next.

## Context

Playtesters' most common complaint: a rule fails to compile and the studio shows one red banner at the top, far from the rule. Pop-ups were tried in #1290 and people closed them without reading.

## Decision

- A squiggle under the exact span of a broken rule, with the message on hover.
- A problems list under the editor, one line per error, that jumps to the rule.
- No pop-ups and no banner.

## Consequences

- The compiler has to return spans, not just line numbers. It mostly does already.
- The problems list doubles as the place for warnings later.
`;
}

function remixTestPlan() {
  return `# Remix test plan

_Sample notes written by a demo agent (QA)._

## Either way

- [ ] Remix from a public table while signed in
- [ ] Remix while signed out: sign in, come back to the remix
- [ ] Remix of a remix keeps the credit line

## If remixes are public by default

- [ ] The remix shows up in the author's public list straight away
- [ ] Reporting works on a fresh remix

## If remixes are private until shared

- [ ] Only the author sees the remix
- [ ] Sharing makes it public and keeps its link
`;
}

function corpusDoc(rate) {
  return `# Language corpus status

_Sample status page kept by a demo agent (Language)._

- **Pass rate:** ${rate}% of 412 games compile and play out the same as their reference runs.
- **Goal:** 80%.
- **What's failing:** mostly Overflow-style games, which need the new stack rules.

Each Language run updates this page.
`;
}

function retroDoc(day, plan, corpus, run) {
  const doing = plan.filter((it) => it.status === 'doing').map((it) => `- ${it.title}`);
  return `# Retro for ${day}

_Sample retro written by a demo agent (Retro). Updated ${run} time${run === 1 ? '' : 's'} today._

## Went well

- The gate design went to QA before any code, and QA found a gap.
- Language corpus at ${corpus}%.

## Didn't

- The gate waits on one product question in the Needs you lane.

## In progress

${doing.length ? doing.join('\n') : '- Nothing'}

## Proposed rule change

Design docs go to QA before a dev picks the item up. The owner decides.
`;
}
