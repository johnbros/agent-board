// The markdown digest an agent reads at the start of its run. No SQLite here,
// so the MCP server can use it without loading the store.

/** How the digest tells the agent to reply: with the CLI, or with MCP tools. */
const HOW = {
  cli: {
    answer: 'Answer each with: board answer <id> "your answer".',
    ack: 'Acknowledge with: board ack <id> --note "what you did". Add --handled once it no longer needs repeating',
  },
  mcp: {
    answer: 'Answer each with the board_answer tool and its id.',
    ack: 'Acknowledge each with the board_ack tool and a note on what you did. Set handled: true once it no longer needs repeating',
  },
};

export function digestText({ owner, role, run, since, changes, plan, asks = [], tells = [], via = 'cli' }) {
  const how = HOW[via] || HOW.cli;
  const lines = [`# Board digest for ${role} (run ${run.id})`, ''];
  if (asks.length) {
    lines.push(`## Questions from ${owner} for you`);
    lines.push(`${how.answer} The first role to answer closes it.`);
    for (const a of asks) lines.push(`- [${a.id}] (${a.role ? `to ${a.role}` : 'to any role'}) ${oneLine(a.text)}`);
    lines.push('');
  }
  if (tells.length) {
    lines.push(`## Notes from ${owner}`);
    lines.push(`These stay in every digest until handled. ${how.ack}; that takes it out of every role's digest.`);
    for (const t of tells) lines.push(`- [${t.id}] (${t.role ? `for ${t.role}` : 'for every role'}) ${oneLine(t.text)}`);
    lines.push('');
  }
  if (changes.length) {
    lines.push(`## ${owner}'s changes since ${since ? `your last run (${since})` : 'the start'}`);
    for (const c of changes) lines.push(`- ${c.text}`);
  } else {
    lines.push(`No plan changes from ${owner} since ${since ? `your last run (${since})` : 'the start'}.`);
  }
  lines.push('', '## Current plan (top first)');
  lines.push(...planLines(plan, owner));
  lines.push(
    '',
    `Items pinned by ${owner} are their call: keep them where they are. Rank everything else as you see fit.`,
  );
  return lines.join('\n');
}

/** One numbered line per plan item, the same way everywhere. */
export function planLines(plan, owner = 'the owner') {
  if (!plan.length) return ['(empty)'];
  return plan.map((it, i) => {
    const tags = [it.pinned ? `pinned by ${owner}` : '', it.status === 'doing' ? 'in progress' : '', it.role ? `role: ${it.role}` : '']
      .filter(Boolean)
      .join(', ');
    return `${i + 1}. ${it.title} [${it.key}]${tags ? ` (${tags})` : ''}`;
  });
}

function oneLine(s) {
  return String(s ?? '').replace(/\s*\n\s*/g, ' / ');
}
