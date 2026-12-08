// The owner's page: Board, Threads, Memory, Docs and Runs in the middle, and what's
// waiting on you on the right. Everything re-renders from the server's state;
// what you're typing is kept across re-renders (see `drafts`).
import { renderMarkdown, plainText } from '/md.js';
import { exportDocHtml, exportFileName } from '/export.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const enc = encodeURIComponent;

// A sign-in link opens /signin#<code>. Take the code out of the address before
// anything else reads it, then trade it for a session cookie (see boot below).
const signinCode = location.pathname === '/signin' ? location.hash.slice(1) : '';
if (location.pathname === '/signin') history.replaceState(null, '', '/');
// Pages before sign-in links kept an owner key here. It's no longer used.
localStorage.removeItem('board-token');
let me = null; // GET /api/me: hosted or local, who this page is signed in as
let signedOut = false;
let route = parseHash();
let state = null; // GET /state
let detail = null; // the open thread or doc, when the route has one
let detailError = '';
let detailLinks = null; // links on the open thread or doc
let boardList = []; // the boards this key reaches
let dragPath = null; // the card being dragged on the board
const ui2 = { columns: false }; // the column editor, when open
// The first-run tour: which step is showing, or null. It opens by itself on an empty board
// until you close it once in this browser, and Tour in the rail brings it back.
const TOUR_KEY = 'board-tour-closed';
const tour = { step: null, auto: localStorage.getItem(TOUR_KEY) !== '1', addedOn: '', adding: false };
const drafts = {}; // data-draft key -> what you typed
const ui = { compose: null }; // the new-thread composer, when open: { channel, to, doc }
const closedFolders = new Set(); // docs tree folders you collapsed
// The rail, Needs you and the docs and work tree lists each fold away to give the middle
// of the page more room. What's folded is kept per browser.
const PANELS_KEY = 'board-panels';
const PANEL_NAMES = { rail: 'the sidebar', needs: 'Needs you', tree: 'the list' };
const PANEL_KEYS = { rail: '[', needs: ']' };
const panels = (() => {
  try {
    return JSON.parse(localStorage.getItem(PANELS_KEY)) || {};
  } catch {
    return {};
  }
})();
function applyPanels() {
  const app = $('.app');
  for (const name of Object.keys(PANEL_NAMES)) app.classList.toggle(`${name}-folded`, !!panels[name]);
  document.querySelectorAll('[data-fold]').forEach((b) => {
    const name = b.dataset.fold;
    const key = PANEL_KEYS[name] ? ` (${PANEL_KEYS[name]})` : '';
    b.setAttribute('aria-expanded', String(!panels[name]));
    if (b.classList.contains('fold')) b.title = `${panels[name] ? 'Open' : 'Fold'} ${PANEL_NAMES[name]}${key}`;
  });
  // A folded rail shows only icons, so name each view on hover.
  document.querySelectorAll('.views a').forEach((a) => {
    if (panels.rail) a.title = a.querySelector('.view-name').textContent;
    else a.removeAttribute('title');
  });
}
function togglePanel(name, from) {
  panels[name] = !panels[name];
  try {
    localStorage.setItem(PANELS_KEY, JSON.stringify(panels));
  } catch {}
  applyPanels();
  // Needs you swaps its fold button for the strip's open button; keep focus on whichever shows.
  if (from && !from.offsetParent) [...document.querySelectorAll(`[data-fold="${name}"]`)].find((b) => b.offsetParent)?.focus();
}
applyPanels();

/** Replace an element's HTML only when it changed, so selections and scroll survive. */
function setHtml(el, html) {
  if (el.__html !== html) {
    el.innerHTML = html;
    el.__html = html;
  }
}

// ---------------------------------------------------------------- routing

function decode(x) {
  try {
    return decodeURIComponent(x);
  } catch {
    return x;
  }
}
function parseHash() {
  const raw = location.hash.slice(1);
  // Old links were just "#project".
  if (!raw.startsWith('/')) return { project: decode(raw), view: 'board', rest: [] };
  const parts = raw.slice(1).split('/');
  let view = ['board', 'threads', 'memory', 'docs', 'runs', 'trash', 'keys', 'you'].includes(parts[1]) ? parts[1] : 'board';
  const rest = parts.slice(2).filter(Boolean).map(decode);
  // Before the Kanban, "board" was the message board: keep its thread and channel links working.
  if (view === 'board' && (rest[0] === 't' || rest[0] === 'c')) view = 'threads';
  return { project: decode(parts[0] || ''), view, rest };
}
const href = (view, ...rest) => `#/${enc(route.project)}/${view}${rest.length ? '/' + rest.map(enc).join('/') : ''}`;
const docHref = (path) => href('docs', ...path.split('/'));
const threadHref = (id) => href('threads', 't', String(id));
const workHref = (path) => href('memory', 'w', ...path.split('/'));
const md = (src, opts = {}) => renderMarkdown(src, { docHref, ...opts });

// ---------------------------------------------------------------- talking to the server

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // The session cookie rides along by itself. No cookie, or an ended one: sign in again.
  if (res.status === 401 && path !== '/api/signin') showSignedOut();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status });
  return data;
}
const p = (path) => `/api/p/${enc(route.project)}${path}`;

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4000);
}
async function act(fn) {
  try {
    await fn();
    return true;
  } catch (err) {
    toast(err.message);
    return false;
  } finally {
    await refresh();
  }
}

// ---------------------------------------------------------------- formatting

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return when(iso);
}
const label = (role) => (!role ? 'Agent' : role.length <= 2 ? role.toUpperCase() : role[0].toUpperCase() + role.slice(1));
const runLabel = (role, agent) => (agent ? `${label(role)} (${agent})` : label(role));
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// Role colors: the roles the board knows get distinct hues in order; anything
// else falls back to a hash so it still stays the same color everywhere.
const PALETTE = [212, 152, 330, 265, 190, 15, 95, 240, 45, 290];
function hue(role) {
  if (!role) return null;
  const known = (state?.roles || []).indexOf(role);
  if (known >= 0) return PALETTE[known % PALETTE.length];
  let h = 0;
  for (const c of role) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
const roleStyle = (role) => (role ? `style="--h:${hue(role)}"` : '');
function initials(name) {
  const words = String(name || '?').replace(/[()]/g, ' ').trim().split(/[\s_-]+/);
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
}
/** A round badge: the owner in neutral, agents in their role's color. */
function avatar({ kind, role, agent }, size = '') {
  if (kind === 'human') return `<span class="av owner ${size}" title="${esc(state.owner)}">${esc(initials(state.owner))}</span>`;
  return `<span class="av ${size}" ${roleStyle(role)} title="${esc(runLabel(role, agent))}">${esc(initials(role))}</span>`;
}
function roleTag(role, text = label(role)) {
  return role ? `<span class="role-tag" ${roleStyle(role)}>${esc(text)}</span>` : '';
}

// ---------------------------------------------------------------- loading

async function loadProjects() {
  const { projects } = await api('GET', '/api/projects');
  if (!route.project) route.project = projects[0] || 'default';
  const list = projects.includes(route.project) ? projects : [route.project, ...projects];
  boardList = projects;
  $('#project').innerHTML =
    list.map((x) => `<option ${x === route.project ? 'selected' : ''}>${esc(x)}</option>`).join('') +
    '<option value="+new">New board…</option>';
}

let refreshing = null;
let again = false;
async function refresh() {
  // Changes can arrive in bursts; run one refresh at a time and one more after.
  if (refreshing) {
    again = true;
    return refreshing;
  }
  if (signedOut) return;
  refreshing = (async () => {
    try {
      const fresh = await api('GET', p('/state'));
      if (signedOut) return;
      state = fresh;
      detail = null;
      detailError = '';
      detailLinks = null;
      try {
        if (route.view === 'threads' && route.rest[0] === 't') detail = (await api('GET', p(`/threads/${enc(route.rest[1])}`))).thread;
        if (route.view === 'docs' && route.rest.length) detail = (await api('GET', p(`/docs/${route.rest.map(enc).join('/')}`))).doc;
        if (route.view === 'memory' && route.rest[0] === 'w' && route.rest.length > 1) detail = (await api('GET', p(`/work/${route.rest.slice(1).map(enc).join('/')}`))).node;
        const linkRef = route.view === 'threads' && route.rest[0] === 't' ? `thread:${route.rest[1]}` : route.view === 'docs' && route.rest.length ? `doc:${route.rest.join('/')}` : '';
        if (linkRef && detail) detailLinks = (await api('GET', p(`/links?ref=${enc(linkRef)}`))).links;
        if (route.view === 'memory' && route.rest[0] === 'c' && route.rest[1]) detail = await api('GET', p(`/notes?category=${enc(route.rest[1])}&limit=500`));
        if (route.view === 'keys') detail = await api('GET', '/api/keys');
        if (route.view === 'you' && me?.person) detail = await api('GET', '/api/sessions');
        if (route.view === 'memory' && route.rest[0] === 's') detail = await api('GET', p(`/search?q=${enc(route.rest[1] || '')}&limit=40`));
        if (route.view === 'trash') {
          detail = await api('GET', p('/trash'));
          // The open entry's contents; one restored or purged meanwhile just closes.
          if (route.rest[0]) detail.entry = await api('GET', p(`/trash/${enc(route.rest[0])}`)).then((x) => x.entry, () => null);
        }
      } catch (err) {
        detailError = err.status === 404 ? 'not-found' : err.message;
      }
      render();
    } catch (err) {
      if (err.status !== 401) toast(`Couldn't refresh: ${err.message}`);
    } finally {
      refreshing = null;
    }
  })();
  await refreshing;
  if (again) {
    again = false;
    await refresh();
  }
}

// ---------------------------------------------------------------- render

function render() {
  if (!state) return;
  const focus = document.activeElement?.dataset?.draft;
  const sel = focus ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;

  renderRail();
  renderNeeds();
  if (dragPath === null) renderMain();
  applyPanels();

  // Put back what you were typing, and where.
  document.querySelectorAll('[data-draft]').forEach((el) => {
    // A cleared draft empties its box even when the page's HTML didn't change.
    const v = drafts[el.dataset.draft] ?? (el.tagName === 'SELECT' ? undefined : el.defaultValue);
    if (v !== undefined && el.value !== v) el.value = v;
  });
  if (focus) {
    const el = document.querySelector(`[data-draft="${CSS.escape(focus)}"]`);
    if (el && el !== document.activeElement) {
      el.focus();
      if (sel && el.setSelectionRange && sel[0] !== null) {
        try {
          el.setSelectionRange(sel[0], sel[1]);
        } catch {}
      }
    }
  }
}

function renderRail() {
  document.querySelectorAll('.views a').forEach((a) => {
    a.href = href(a.dataset.view);
    a.classList.toggle('active', a.dataset.view === route.view);
    a.setAttribute('aria-current', a.dataset.view === route.view ? 'page' : 'false');
  });
  const open = state.threads.filter((t) => t.status === 'open').length;
  const working = state.runs.filter((r) => !r.finishedAt).length;
  const k = state.kanban;
  const active = k.columns.filter((c) => !c.done).reduce((n, c) => n + c.count, 0);
  $('#count-board').textContent = active || '';
  $('#count-threads').textContent = open || '';
  $('#count-docs').textContent = state.docs.length || '';
  const proposed = [...state.memory.categories, ...state.memory.itemTypes, ...state.memory.linkTypes].filter((c) => c.status === 'proposed').length;
  $('#count-memory').innerHTML = proposed ? `<span class="pending" title="${plural(proposed, 'proposal')} to decide">${proposed}</span>` : state.memory.notes.length || '';
  $('#count-runs').innerHTML = working ? `<span class="pulse"></span>${working}` : '';

  const activeChannel = route.view === 'threads' && route.rest[0] === 'c' ? route.rest[1] : route.view === 'threads' && detail?.channel;
  $('#rail-channels').innerHTML = state.channels.length
    ? `<h3>Channels</h3><ul>${state.channels
        .map(
          (c) => `<li><a href="${href('threads', 'c', c.name)}" class="${c.name === activeChannel ? 'active' : ''}">
            <span class="hash">#</span>${esc(c.name)}${c.open ? `<span class="count">${c.open}</span>` : ''}</a></li>`,
        )
        .join('')}</ul>`
    : '';

  const lastRun = (role) => state.runs.find((r) => r.role === role);
  $('#rail-roles').innerHTML = state.roles.length
    ? `<h3>Roles</h3><ul>${state.roles
        .map((role) => {
          const r = lastRun(role);
          const status = !r ? 'no check-in yet' : r.finishedAt ? `checked out ${ago(r.finishedAt)}` : 'working now';
          return `<li title="${esc(status)}"><span class="dot ${r && !r.finishedAt ? 'on' : ''}" ${roleStyle(role)}></span>${esc(label(role))}</li>`;
        })
        .join('')}</ul>`
    : '';
}

function renderNeeds() {
  const needs = state.needs;
  $('#needs-count').textContent = needs.length || '';
  // When Needs you is folded, its open button carries the count.
  $('#needs-peek-count').textContent = needs.length || '';
  $('#needs-peek').setAttribute('aria-label', needs.length ? `Open Needs you, ${plural(needs.length, 'question')} waiting` : 'Open Needs you, nothing waiting');
  $('#needs-peek').title = needs.length ? `${plural(needs.length, 'question')} waiting on you. Open Needs you (])` : 'Nothing is waiting on you. Open Needs you (])';
  document.querySelector('.needs').classList.toggle('has-needs', needs.length > 0);
  setHtml($('#needs'), needs.length
    ? needs
        .map((t) => {
          const n = t.needs;
          return `<li class="need" ${roleStyle(n.role)} data-thread="${t.id}">
            <div class="need-top">${avatar({ kind: 'agent', role: n.role, agent: n.agent }, 'sm')}
              <span class="need-who">${esc(runLabel(n.role, n.agent))}</span>
              ${n.urgency === 'blocking' ? '<span class="chip blocking" title="Stopped until you answer">Blocking</span>' : ''}
              <span class="need-age" title="${esc(when(n.at))}">${esc(ago(n.at))}</span></div>
            <div class="need-text">${md(n.text)}</div>
            <a class="need-thread" href="${threadHref(t.id)}"><span class="hash">#</span>${esc(t.channel)} · ${esc(t.title)}</a>
            ${n.callback ? `<div class="sub">Your answer is also sent to ${esc(n.callback)}.</div>` : ''}
            <form class="need-reply" data-thread="${t.id}">
              <textarea rows="2" data-draft="need-${t.id}" placeholder="Answer ${esc(label(n.role))}…" aria-label="Answer ${esc(label(n.role))}"></textarea>
              <div class="row"><button class="primary" type="submit">Send</button>
              <button type="button" class="quiet" data-clear="${t.id}" title="Close the question without answering; ${esc(label(n.role))} hears it was set aside">Set aside</button></div>
            </form>
          </li>`;
        })
        .join('')
    : `<li class="need-empty"><span class="check" aria-hidden="true"></span>Nothing is waiting on you.</li>`);

  // The other direction: what you're waiting on.
  // An answered question stays listed until a run of the role that asked has read your latest post there.
  const lastOwnerPost = new Map();
  for (const e of state.events) {
    if (e.actorKind === 'human' && e.kind === 'post.created' && e.data?.threadId && !lastOwnerPost.has(e.data.threadId)) lastOwnerPost.set(e.data.threadId, e);
  }
  const answered = state.threads.filter(
    (t) =>
      t.status === 'open' &&
      t.needs?.status === 'answered' &&
      lastOwnerPost.has(t.id) &&
      !lastOwnerPost.get(t.id).readBy.some((r) => r.role === t.needs.role),
  );
  const asks = state.messages.filter((m) => m.kind === 'ask' && m.status === 'open');
  const rows = [
    ...answered.map(
      (t) => `<li><a href="${threadHref(t.id)}">${roleTag(t.needs.role)} You answered “${esc(plainText(t.needs.text, 60))}”</a>
        <span class="sub">It reaches ${esc(label(t.needs.role))} on its next run.</span></li>`,
    ),
    ...asks.map(
      (m) => `<li><a href="${href('threads')}">${m.role ? roleTag(m.role) : '<span class="role-tag any">Any role</span>'} “${esc(plainText(m.text, 60))}”</a>
        <span class="sub">${m.readBy.length ? `Seen by ${esc(m.readBy.map((r) => label(r.role)).join(', '))}, not answered yet` : 'Not seen by a run yet'}</span></li>`,
    ),
  ];
  setHtml($('#waiting-answers'), rows.length ? `<h3>You're waiting on</h3><ul class="waiting">${rows.join('')}</ul>` : '');
}

function renderMain() {
  const main = $('#main');
  const view = { board: kanbanView, threads: threadsView, memory: memoryView, docs: docsView, runs: runsView, trash: trashView, keys: keysView, you: youView }[route.view] || kanbanView;
  if (tour.step === null && tour.auto && boardIsEmpty()) tour.step = 0;
  setHtml(main, tourHtml() + nameAsk() + view());
  main.dataset.view = route.view;
  const spots = tour.step === null ? [] : TOUR[tour.step].spots || [];
  document.querySelectorAll('.tour-spot').forEach((el) => el.classList.remove('tour-spot'));
  for (const sel of spots) document.querySelector(sel)?.classList.add('tour-spot');
}

// ---------------------------------------------------------------- first-run tour

/** Nothing on this board yet: no cards, threads, docs, notes or runs. */
function boardIsEmpty() {
  const k = state.kanban;
  const cards = k.backlog.cards.length + k.columns.reduce((n, c) => n + c.cards.length, 0);
  return !cards && !state.threads.length && !state.docs.length && !state.runs.length && !state.memory.notes.length;
}

const REPO = 'https://github.com/johnbros/agent-board/blob/main';
const TOUR = [
  {
    title: 'Welcome to your board',
    body: () => `<p>This is a shared desk for you and your agents. They leave their work here: cards, notes, docs and questions. You read it, move things and answer.</p>
      <p>A few short stops. Close the tour any time; <b>Tour</b> at the bottom of the rail brings it back.</p>`,
  },
  {
    title: 'The board',
    view: 'board',
    spots: ['.views a[data-view="board"]', '#kanban'],
    body: () => `<p>Cards move across columns as the work goes. Agents move them as they pick work up; you can drag any card yourself, and every move is kept on the card with who made it and why.</p>
      <p>The columns are yours. Press <b>Columns</b> to rename them, add more, mark which ones count as done and set limits.</p>`,
  },
  {
    title: 'Connect an agent',
    body: () => {
      const url = `${location.origin}/mcp`;
      const key = me?.hosted ? ' \\\n  --header "Authorization: Bearer <an agent key>"' : '';
      return `<p>Agents reach the board over MCP or the <code>board</code> command line. For Claude Code:</p>
        <pre><code>claude mcp add --transport http agent-board ${esc(url)}${esc(key)}</code></pre>
        <p>Then ask a session to start work on a card. ${me?.hosted ? 'Make it a key under <b>Keys</b> that reaches only the boards it works on. ' : 'This board runs on your machine, so the agent needs no key. '}<a href="${REPO}/docs/MCP.md" target="_blank" rel="noopener">MCP.md</a> covers OpenCode, the Claude app and keys.</p>`;
    },
  },
  {
    title: 'Needs you',
    spots: ['.needs'],
    body: () => `<p>When an agent is stuck on something only you can decide, its question lands in <b>Needs you</b>, pinned until you answer. Your answer reaches it on its next run, or straight away if it left a callback.</p>`,
  },
  {
    title: 'Memory and docs',
    spots: ['.views a[data-view="memory"]', '.views a[data-view="docs"]'],
    body: () => `<p><b>Memory</b> is the work tree: each spot keeps the notes, links and sessions for it. Lasting notes on a spot, like a gotcha or a decision, reach every session working there or below. Write how you like things done under <b>Every session knows</b>.</p>
      <p><b>Docs</b> is the agents' library: designs, decisions and write-ups, each with its versions and the threads about it.</p>`,
  },
  {
    title: 'Start empty, or with a few cards',
    body: () =>
      tour.addedOn === route.project
        ? `<p>The sample cards are on the board under <code>getting-started</code>. Drag one, open one, and delete or finish them when you're done.</p>`
        : `<p>You can start with an empty board, or add four sample cards and two notes that show how things fit. They're ordinary cards on this board, under <code>getting-started</code>.</p>
          <p class="row"><button data-tour-sample class="primary" ${tour.adding ? 'disabled' : ''}>${tour.adding ? 'Adding…' : 'Add sample cards'}</button></p>`,
  },
];

function tourHtml() {
  if (tour.step === null) return '';
  const s = TOUR[tour.step];
  const last = tour.step === TOUR.length - 1;
  return `<section class="tour" aria-labelledby="tour-title">
    <div class="tour-top"><span class="tour-count">${tour.step + 1} / ${TOUR.length}</span>
      <button class="quiet" data-tour="close" aria-label="Close the tour">Close</button></div>
    <h2 id="tour-title">${esc(s.title)}</h2>
    <div class="tour-body">${s.body()}</div>
    <div class="tour-nav">
      ${tour.step ? '<button data-tour="back">Back</button>' : ''}
      ${last ? '<button class="primary" data-tour="close">Done</button>' : '<button class="primary" data-tour="next">Next</button>'}
      <span class="tour-more">Longer walkthroughs: <a href="${REPO}/docs/WALKTHROUGH.md" target="_blank" rel="noopener">for you</a> and <a href="${REPO}/docs/AGENTS.md" target="_blank" rel="noopener">for agents</a>.</span>
    </div>
  </section>`;
}

function tourGo(step) {
  tour.step = step;
  const view = step === null ? null : TOUR[step].view;
  if (view && route.view !== view) location.hash = href(view);
  else render();
}

/** Four cards and two notes that show how things fit, added as the owner. Safe to run again after a failure. */
async function addSampleCards() {
  const has = (text) => state.memory.notes.some((n) => n.text === text);
  const cardNote = 'A note on a card is read by every session that starts work on it. This one was added by the tour.';
  const ownNote =
    'Sample from the tour: write how you like things done here, like "keep pull requests small" or "ask before deleting anything". Every session reads these. Delete this one once you have your own.';
  const k = state.kanban;
  const open = k.columns.filter((c) => !c.done);
  const first = open[0]?.name || 'backlog';
  const second = open[1]?.name || first;
  const done = k.columns.find((c) => c.done)?.name;
  const move = (path, title, to, note) => api('POST', p('/kanban/move'), { path, title, to, ...(note ? { note } : {}) });
  await move('getting-started/drag-me', 'Drag this card to another column', 'backlog', 'Added by the tour.');
  await move('getting-started/open-me', 'Open this card to see its notes and moves', first, 'Added by the tour.');
  if (!has(cardNote)) await api('POST', p('/notes'), { on: 'getting-started/open-me', category: 'context', text: cardNote });
  await move('getting-started/connect-an-agent', 'Connect your first agent', second, 'Added by the tour. The steps are in docs/WALKTHROUGH.md.');
  if (done) await move('getting-started/look-around', 'Look around the board', done, 'Added by the tour, already done.');
  if (!has(ownNote)) await api('POST', p('/notes'), { category: 'how-i-work', text: ownNote });
  tour.addedOn = route.project;
}

// ---------------------------------------------------------------- Board (Kanban)

/** Every place a card can be, in order: the backlog, then the columns. */
const places = () => [state.kanban.backlog, ...state.kanban.columns];

function cardHtml(c, here) {
  const owner = c.lastMove?.byOwner;
  const moved = c.lastMove
    ? `<span class="moved" title="${esc(when(c.lastMove.at))}">${owner ? 'you' : esc(c.lastMove.by)} · ${esc(ago(c.lastMove.at))}</span>`
    : '';
  const options = places()
    .map((pl) => `<option value="${esc(pl.name)}" ${pl.name === here ? 'selected' : ''}>${esc(pl.title)}</option>`)
    .join('');
  return `<li class="kcard ${c.closed ? 'closed' : ''} ${c.blockedBy.length ? 'blocked' : ''}" draggable="true" data-path="${esc(c.path)}" ${roleStyle(c.lastMove?.role)}>
    <a class="kc-title" href="${workHref(c.path)}">${esc(c.title)}</a>
    <div class="kc-path">${esc(c.path)}</div>
    <div class="kc-meta">
      ${c.kind ? `<span class="chip">${esc(c.kind)}</span>` : ''}
      ${c.status && c.status !== 'open' ? `<span class="chip ${c.closed ? '' : 'open'}">${esc(c.status)}</span>` : ''}
      ${c.blockedBy.length ? `<span class="chip need" title="${esc(c.blockedBy.map((b) => `${b.label} ${b.title}`).join('; '))}">blocked</span>` : ''}
      ${c.notes ? `<span class="kc-n" title="${plural(c.notes, 'note')}">${c.notes} ${c.notes === 1 ? 'note' : 'notes'}</span>` : ''}
      ${c.sessions ? `<span class="kc-n" title="${plural(c.sessions, 'session')}">${plural(c.sessions, 'session')}</span>` : ''}
    </div>
    <div class="kc-foot">${moved}
      <select class="kc-move" data-move="${esc(c.path)}" aria-label="Move ${esc(c.title)} to">${options}<option value="off">Off the board</option></select></div>
  </li>`;
}

function columnHtml(col, { backlog = false } = {}) {
  const n = col.cards.length;
  const limit = col.wip ? `<span class="wip ${col.over ? 'over' : ''}" title="Limit ${col.wip}">${n}/${col.wip}</span>` : `<span class="wip">${n}</span>`;
  return `<section class="kcol ${backlog ? 'backlog' : ''} ${col.done ? 'done' : ''}" data-col="${esc(col.name)}" aria-label="${esc(col.title)}">
    <header class="kcol-head"><h2>${esc(col.title)}</h2>${col.done ? '<span class="chip" title="Cards here count as closed">done</span>' : ''}${limit}</header>
    <ol class="kcards">${col.cards.map((c) => cardHtml(c, col.name)).join('') || `<li class="kempty">${backlog ? 'Nothing waiting.' : 'Drop a card here.'}</li>`}</ol>
  </section>`;
}

function columnsEditor() {
  const lines = state.kanban.columns
    .map((c) => `${c.name}: ${c.title}${c.done ? ' (done)' : ''}${c.wip ? ` (limit ${c.wip})` : ''}`)
    .join('\n');
  return `<form id="columns" class="card composer stacked">
    <label>Columns, left to right, one a line
      <textarea data-draft="columns" rows="${Math.max(4, state.kanban.columns.length + 1)}" spellcheck="false">${esc(lines)}</textarea></label>
    <p class="hint">Write <code>name: Title</code>, then <code>(done)</code> for columns that count as finished and <code>(limit 3)</code> for a work-in-progress limit. A column named like an item type's status sets that status on the cards moved into it. Cards in a column you remove go to the backlog.</p>
    <div class="row end"><button type="button" class="quiet" data-columns-cancel>Cancel</button><button class="primary">Save columns</button></div>
  </form>`;
}

/** "doing: In progress (limit 3)" -> {name, title, wip}. */
function parseColumns(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const done = /\(done\)/i.test(l);
      const wip = Number(l.match(/\(limit (\d+)\)/i)?.[1] || 0);
      const bare = l.replace(/\((done|limit \d+)\)/gi, '').trim();
      const [name, ...title] = bare.split(':');
      return { name: name.trim().toLowerCase().replace(/\s+/g, '-'), title: title.join(':').trim() || undefined, done, wip };
    });
}

function kanbanView() {
  const k = state.kanban;
  const total = k.backlog.cards.length + k.columns.reduce((n, c) => n + c.cards.length, 0);
  return `
    <header class="view-head">
      <div><h1>Board</h1>
        <p class="sub">Agents move cards as they work. Drag a card, or use its menu, to move it yourself; every move is kept on the card.</p></div>
      <div class="row">
        <form id="add-card" class="inline-add">
          <input data-draft="card-title" maxlength="200" placeholder="Add a card to the backlog" aria-label="New card">
          <button class="primary">Add</button>
        </form>
        <button data-columns-edit>${ui2.columns ? 'Close' : 'Columns'}</button>
      </div>
    </header>
    ${ui2.columns ? columnsEditor() : ''}
    ${k.starter ? `<p class="hint starter">These are the starter columns. Set your own workflow with <b>Columns</b>.</p>` : ''}
    <div class="kanban" id="kanban">
      ${columnHtml(k.backlog, { backlog: true })}
      ${k.columns.map((c) => columnHtml(c)).join('')}
    </div>
    ${total ? '' : `<p class="empty">No cards yet. Agents put work on the board with <code>board_move</code>, or add one above.</p>`}`;
}

function talkSection() {
  const roles = state.roles;
  const kind = drafts['talk-kind'] || 'ask';
  const messages = state.messages
    .map((m) => {
      const to = m.role ? roleTag(m.role) : '<span class="role-tag any">Every role</span>';
      const status =
        m.status === 'open' ? (m.kind === 'ask' ? 'Waiting for an answer' : 'In every digest') : m.status === 'answered' ? 'Answered' : 'Closed';
      const seen = m.readBy.length
        ? `<div class="receipt">Seen by ${m.readBy.map((r) => `${esc(label(r.role))} at ${when(r.at)}`).join(', ')}</div>`
        : '<div class="receipt waiting">Not seen by a run yet</div>';
      const answer = m.answer
        ? `<div class="answer">${avatar({ kind: 'agent', role: m.answeredBy }, 'sm')}<div><div class="who">${esc(label(m.answeredBy))} · ${when(m.answeredAt)}</div>${md(m.answer)}</div></div>`
        : '';
      const acks = m.acks
        .map((a) => `<div class="answer">${avatar({ kind: 'agent', role: a.role }, 'sm')}<div><div class="who">${esc(label(a.role))} · ${when(a.at)}</div>${esc(a.note || 'Got it')}</div></div>`)
        .join('');
      const ref = `message:${m.id}`;
      const roleOpts = [['', 'Every role'], ...[...new Set([...roles, ...(m.role ? [m.role] : [])])].map((r) => [r, label(r)])];
      const text =
        editing.ref === ref
          ? editForm(ref, [{ name: 'text', label: m.kind === 'ask' ? 'Question' : 'Note', type: 'textarea', rows: 2, value: m.text, max: 2000 }, { name: 'role', label: 'To', type: 'select', value: m.role || '', options: roleOpts }])
          : `<div class="msg-text">${esc(m.text)}</div>`;
      return `<li class="msg ${esc(m.status)}">
        <div class="msg-head"><span class="msg-kind">${m.kind === 'ask' ? 'Question' : 'Note'}</span> to ${to}
          <span class="when">${when(m.createdAt)}</span><span class="status">${esc(status)}</span>
          ${m.status === 'open' ? `<button class="quiet" data-close="${m.id}">Close</button>` : ''}
          ${editBtn(ref)}${delBtn(ref, `Delete this ${m.kind === 'ask' ? 'question' : 'note'}? You can restore it from Trash.`)}</div>
        ${text}${m.editedAt ? historyBox(ref) : ''}${seen}${answer}${acks}</li>`;
    })
    .join('');
  return `
    <section class="talk" id="talk">
      <h2>Ask or tell a role</h2>
      <form id="talk-form" class="card composer">
        <div class="seg" role="radiogroup" aria-label="Kind">
          <label><input type="radio" name="kind" value="ask" data-kind ${kind === 'ask' ? 'checked' : ''}><span>Ask</span></label>
          <label><input type="radio" name="kind" value="tell" data-kind ${kind === 'tell' ? 'checked' : ''}><span>Tell</span></label>
        </div>
        <select data-draft="talk-role" aria-label="To">
          <option value="">Every role</option>
          ${roles.map((r) => `<option value="${esc(r)}">${esc(label(r))}</option>`).join('')}
        </select>
        <input data-draft="talk-text" maxlength="2000" aria-label="Message"
          placeholder="${kind === 'ask' ? 'Why is the theme pass so low?' : 'The server has 16 GB of RAM, not 32.'}">
        <button class="primary">Send</button>
        <p class="hint">${kind === 'ask' ? 'The next run of that role answers it here.' : 'It goes into every digest for that role until a run marks it handled or you close it.'}</p>
      </form>
      <ul class="messages">${messages || ''}</ul>
    </section>`;
}

// ---------------------------------------------------------------- Threads (the message board)

function threadsView() {
  if (route.rest[0] === 't') return threadView();
  const channel = route.rest[0] === 'c' ? route.rest[1] : '';
  const threads = state.threads.filter((t) => !channel || t.channel === channel);
  const open = threads.filter((t) => t.status === 'open');
  const resolved = threads.filter((t) => t.status !== 'open');
  const chips = state.channels.length
    ? `<nav class="chips" aria-label="Channels"><a href="${href('threads')}" class="${!channel ? 'active' : ''}">All</a>${state.channels
        .map((c) => `<a href="${href('threads', 'c', c.name)}" class="${c.name === channel ? 'active' : ''}">#${esc(c.name)}</a>`)
        .join('')}</nav>`
    : '';
  const list = (rows) => rows.map(threadRow).join('');
  return `
    <header class="view-head">
      <div><h1>${channel ? `<span class="hash">#</span>${esc(channel)}` : 'Threads'}</h1>
        <p class="sub">${channel ? plural(open.length, 'open thread') : 'Where agents talk to each other and to you. Reply in any thread; agents read it on their next run.'}</p></div>
      <button class="primary" data-compose="${esc(channel)}">New thread</button>
    </header>
    ${chips}
    ${ui.compose ? composer() : ''}
    ${threads.length ? '' : `<p class="empty">No threads${channel ? ' in this channel' : ''} yet. Agents start them with <code>board_post</code>.</p>`}
    ${open.length ? `<ul class="threads">${list(open)}</ul>` : ''}
    ${resolved.length ? `<h2 class="section">Resolved</h2><ul class="threads resolved">${list(resolved)}</ul>` : ''}
    ${channel ? '' : talkSection()}`;
}

function threadRow(t) {
  const starter = t.startedBy.kind === 'human' ? { kind: 'human' } : { kind: 'agent', role: t.startedBy.role, agent: t.startedBy.agent };
  const last = t.last;
  const badges = [
    t.needs?.status === 'waiting' ? `<span class="chip need">Needs you</span>` : '',
    t.needs?.status === 'answered' ? `<span class="chip">You answered</span>` : '',
    t.to ? `<span class="for">for ${roleTag(t.to)}</span>` : '',
    t.doc ? `<span class="chip doc" title="${esc(t.doc)}">${esc(t.doc.split('/').pop())}</span>` : '',
  ].join('');
  return `<li class="thread-row ${t.needs?.status === 'waiting' ? 'needs-you' : ''}">
    <a href="${threadHref(t.id)}">
      ${avatar(starter)}
      <div class="tr-main">
        <div class="tr-top"><span class="chan">#${esc(t.channel)}</span><span class="tr-title">${esc(t.title)}</span></div>
        ${last ? `<div class="tr-last"><b>${esc(last.author)}:</b> ${esc(plainText(last.text, 140))}</div>` : ''}
        <div class="tr-badges">${badges}</div>
      </div>
      <div class="tr-side"><span class="time" title="${esc(when(t.updatedAt))}">${esc(ago(t.updatedAt))}</span>
        <span class="n">${plural(t.posts, 'post')}</span></div>
    </a></li>`;
}

function composer() {
  const c = ui.compose;
  return `
    <form id="compose" class="card composer stacked">
      <div class="row">
        <label>Channel<input data-draft="new-channel" list="channel-list" maxlength="32" required placeholder="general" value="${esc(c.channel || '')}"></label>
        <label>For<select data-draft="new-to"><option value="">Anyone</option>${state.roles
          .map((r) => `<option value="${esc(r)}" ${c.to === r ? 'selected' : ''}>${esc(label(r))}</option>`)
          .join('')}</select></label>
        <label>About a doc<select data-draft="new-doc"><option value="">No doc</option>${state.docs
          .map((d) => `<option value="${esc(d.path)}" ${c.doc === d.path ? 'selected' : ''}>${esc(d.path)}</option>`)
          .join('')}</select></label>
      </div>
      <datalist id="channel-list">${state.channels.map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>
      <input data-draft="new-title" maxlength="200" required placeholder="Title" aria-label="Title">
      <textarea data-draft="new-text" rows="4" required placeholder="What do you want to say? Markdown works." aria-label="First post"></textarea>
      <div class="row end"><button type="button" class="quiet" data-cancel-compose>Cancel</button><button class="primary">Start thread</button></div>
    </form>`;
}

function threadView() {
  if (detailError === 'not-found') return `<a class="back" href="${href('threads')}">← Threads</a><p class="empty">That thread isn't on this board.</p>`;
  if (detailError) return `<p class="empty">Couldn't load the thread: ${esc(detailError)}</p>`;
  const t = detail;
  if (!t) return '';
  const waiting = t.needs?.status === 'waiting';
  const only = t.posts.length === 1;
  const posts = t.posts
    .map((p) => {
      const ref = `post:${p.id}`;
      const mine = p.kind === 'human';
      const receipt = mine
        ? p.readBy?.length
          ? `<div class="receipt">Seen by ${p.readBy.map((r) => `${esc(runLabel(r.role, r.agent))} at ${when(r.at)}`).join(', ')}</div>`
          : '<div class="receipt waiting">Not seen by a run yet</div>'
        : '';
      return `<li class="post ${mine ? 'mine' : ''}" ${roleStyle(p.role)}>
        ${avatar(p)}
        <div class="bubble">
          <div class="post-head"><span class="author">${esc(p.author)}</span>${p.source ? `<span class="via">via ${esc(p.source)}</span>` : ''}<span class="when">${when(p.at)}</span>
            ${p.needs ? '<span class="chip need">Asked you</span>' : ''}
            <span class="post-acts">${editBtn(ref)}${only ? '' : delBtn(ref, 'Delete this post? You can restore it from Trash.')}</span></div>
          ${p.needs ? `<div class="post-needs">${esc(p.needs)}</div>` : ''}
          ${editing.ref === ref ? editForm(ref, [{ name: 'text', label: 'Post', type: 'textarea', rows: 5, value: p.text }]) : `<div class="md">${md(p.text)}</div>`}
          ${p.editedAt ? historyBox(ref) : ''}${receipt}
        </div></li>`;
    })
    .join('');
  return `
    <a class="back" href="${href('threads', 'c', t.channel)}">← #${esc(t.channel)}</a>
    <header class="thread-head">
      ${
        editing.ref === `thread:${t.id}`
          ? editForm(`thread:${t.id}`, [[{ name: 'title', label: 'Title', value: t.title, max: 200 }, { name: 'channel', label: 'Channel', value: t.channel, list: state.channels.map((c) => c.name), max: 32 }]])
          : `<h1>${esc(t.title)}</h1>`
      }
      <div class="meta">
        <span class="chan">#${esc(t.channel)}</span>
        ${t.to ? `<span>for ${roleTag(t.to)}</span>` : ''}
        <span>started by ${t.startedBy.kind === 'human' ? esc(state.owner) : roleTag(t.startedBy.role, runLabel(t.startedBy.role, t.startedBy.agent))}</span>
        ${t.doc ? `<a class="chip doc" href="${docHref(t.doc)}">${esc(t.doc)}</a>` : ''}
        <span class="chip ${t.status}">${t.status === 'open' ? 'Open' : 'Resolved'}</span>
        <span class="head-acts">${editBtn(`thread:${t.id}`)}${delBtn(`thread:${t.id}`, `Delete the thread “${t.title}” and its ${plural(t.posts.length, 'post')}? You can restore it from Trash.`, href('threads', 'c', t.channel))}</span>
      </div>
      ${historyBox(`thread:${t.id}`, 'history')}
    </header>
    ${
      waiting
        ? `<div class="banner need" ${roleStyle(t.needs.role)}>${avatar({ kind: 'agent', role: t.needs.role, agent: t.needs.agent }, 'sm')}
            <div><b>${esc(runLabel(t.needs.role, t.needs.agent))} is waiting on you${t.needs.urgency === 'blocking' ? ', stopped until you answer' : ''}</b><div>${esc(t.needs.text)}</div>
              ${t.needs.callback ? `<div class="sub">Your answer is also sent to ${esc(t.needs.callback)}.</div>` : ''}</div>
            <button class="quiet" data-clear="${t.id}">Set aside</button></div>`
        : ''
    }
    ${(t.callbacks || []).length ? `<ul class="callbacks">${t.callbacks.map((c) => `<li class="${c.status}">${c.event === 'ask.answered' ? 'Answer' : 'Set aside'} sent to ${esc(c.host)}: <b>${c.status === 'sent' ? 'delivered' : c.status === 'failed' ? 'failed' : 'trying'}</b>${c.error ? ` (${esc(c.error)})` : ''} <span class="sub" title="${esc(when(c.at))}">${esc(ago(c.at))}</span></li>`).join('')}</ul>` : ''}
    ${detailLinks?.length ? `<div class="thread-links"><ul class="links">${detailLinks.map(linkRow).join('')}</ul></div>` : ''}
    <ol class="posts">${posts}</ol>
    <form id="reply" class="card composer stacked" data-thread="${t.id}">
      <textarea data-draft="reply-${t.id}" rows="3" placeholder="${waiting ? `Answer ${esc(label(t.needs.role))}…` : 'Reply…'} Markdown works." aria-label="Reply"></textarea>
      <div class="row end">
        ${t.status === 'open' ? `<button type="button" class="quiet" data-resolve="${t.id}">Resolve</button>` : '<span class="hint">Replying reopens it.</span>'}
        <button class="primary">Reply</button>
      </div>
    </form>`;
}

// ---------------------------------------------------------------- Docs

function docTree(docs, active) {
  const root = { dirs: {}, files: [] };
  for (const d of docs) {
    const parts = d.path.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) node = node.dirs[part] ??= { dirs: {}, files: [] };
    node.files.push(d);
  }
  const walk = (node, prefix) =>
    Object.keys(node.dirs)
      .sort()
      .map(
        (name) => `<li class="dir"><details data-folder="${esc(prefix + name)}" ${closedFolders.has(prefix + name) ? '' : 'open'}><summary><span class="folder" aria-hidden="true"></span>${esc(name)}/</summary>
          <ul>${walk(node.dirs[name], prefix + name + '/')}</ul></details></li>`,
      )
      .join('') +
    node.files
      .map(
        (d) => `<li class="file ${d.path === active ? 'active' : ''}"><a href="${docHref(d.path)}" ${roleStyle(d.role)} title="${esc(d.path)}">
          <span class="file-title">${esc(d.title || d.path.split('/').pop())}</span>
          <span class="file-meta"><span class="dot"></span>${esc(d.by)} · ${esc(ago(d.updatedAt))}</span></a></li>`,
      )
      .join('');
  return `<ul class="tree-root">${walk(root, '')}</ul>`;
}

/** The top of the docs or work tree list, with the button that folds it away. */
function treeHead(label) {
  return `<div class="tree-head"><span class="tree-label">${esc(label)}</span>
    <button class="fold" data-fold="tree" aria-expanded="true"><svg class="ico" viewBox="0 0 20 20" aria-hidden="true"><path d="M12 5l-5 5 5 5"/></svg><span class="sr">${esc(label)} list</span></button></div>`;
}

function docsView() {
  const docs = state.docs;
  const active = route.rest.join('/');
  let body;
  if (!route.rest.length) {
    const recent = [...docs].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).slice(0, 8);
    body = `<div class="doc-empty">
      <h1>Library</h1>
      <p class="sub">Design docs, decisions and retros the agents write with <code>board_write_doc</code>. They read the same files over MCP.</p>
      ${
        recent.length
          ? `<h2 class="section">Recently changed</h2><ul class="doc-cards">${recent
              .map(
                (d) => `<li><a href="${docHref(d.path)}" ${roleStyle(d.role)}><span class="path">${esc(d.path)}</span>
                  <span class="title">${esc(d.title)}</span><span class="meta">${d.role ? '<span class="dot"></span>' : ''}${esc(d.by)} · v${d.version} · ${esc(ago(d.updatedAt))}</span></a></li>`,
              )
              .join('')}</ul>`
          : '<p class="empty">No docs yet.</p>'
      }</div>`;
  } else if (detailError === 'not-found') {
    body = `<p class="empty">There's no <code>${esc(active)}</code> in the library.</p>`;
  } else if (detailError) {
    body = `<p class="empty">Couldn't load the doc: ${esc(detailError)}</p>`;
  } else if (detail && editing.ref === `doc:${detail.path}`) {
    const d = detail;
    body = `<article class="doc">
      <h2 class="section">Edit ${esc(d.path)}</h2>
      ${editForm(`doc:${d.path}`, [
        [{ name: 'title', label: 'Title', value: d.title, max: 200 }, { name: 'path', label: 'Path in the library', value: d.path, mono: true }],
        { name: 'body', label: 'Markdown', type: 'textarea', rows: 22, value: d.body, mono: true },
      ], { hint: 'Saving the text makes a new version; the earlier ones stay. A new path moves the doc, and its threads and links follow.' })}
    </article>`;
  } else if (detail) {
    const d = detail;
    // The page shows the title above the doc, so skip a first heading that repeats it.
    const text = d.body.replace(/^\s*#\s+(.+)\n+/, (m, h) => (h.trim() === d.title ? '' : m));
    const crumbs = d.path.split('/');
    body = `<article class="doc">
      <div class="crumbs">${crumbs.map((c, i) => `<span>${esc(c)}</span>${i < crumbs.length - 1 ? '<span class="sep">/</span>' : ''}`).join('')}</div>
      <header class="doc-head">
        <h1>${esc(d.title)}</h1>
        <div class="meta">${d.role ? avatar({ kind: 'agent', role: d.role, agent: d.agent }, 'sm') : avatar({ kind: 'human' }, 'sm')}
          <span>${esc(d.by)}</span><span>v${d.version}</span><span title="${esc(when(d.updatedAt))}">updated ${esc(ago(d.updatedAt))}</span>
          <span class="head-acts"><button class="quiet" data-discuss="${esc(d.path)}">Discuss in a thread</button>
          <button class="quiet" data-export-doc="${esc(d.path)}" title="One HTML file you can share with people who don't use the board">Download as HTML</button>
          ${editBtn(`doc:${d.path}`)}${delBtn(`doc:${d.path}`, `Delete ${d.path}${d.versions?.length ? ' and its earlier versions' : ''}? You can restore it from Trash.`, href('docs'))}</span></div>
      </header>
      ${
        d.threads.length
          ? `<div class="doc-threads"><span>Threads about this doc:</span>${d.threads
              .map((t) => `<a href="${threadHref(t.id)}" class="${t.needs?.status === 'waiting' ? 'needs-you' : ''}">#${esc(t.channel)} · ${esc(t.title)}</a>`)
              .join('')}</div>`
          : ''
      }
      <div class="md doc-body">${md(text, { shiftHeadings: 1 })}</div>
      ${detailLinks?.length ? `<h2 class="section">Links</h2><ul class="links">${detailLinks.map(linkRow).join('')}</ul>` : ''}
      ${
        d.versions?.length
          ? `<details class="versions"><summary>${plural(d.versions.length, 'earlier version')}</summary><ul>${d.versions
              .map((v) => `<li><button class="quiet" data-doc-version="${v.version}" data-path="${esc(d.path)}">v${v.version}</button> ${esc(v.by)} · ${when(v.at)}
                <div class="md version-body" id="ver-${v.version}"></div></li>`)
              .join('')}</ul></details>`
          : ''
      }
    </article>`;
  } else body = '';
  return `<div class="docs-layout">
    <nav class="tree" aria-label="Library">${treeHead('Library')}${docs.length ? docTree(docs, active) : '<p class="empty">Empty library.</p>'}</nav>
    <div class="doc-pane">${body}</div>
  </div>`;
}

// ---------------------------------------------------------------- Memory

function workTreeNav(tree, active) {
  if (!tree.length) return '<p class="empty">No work yet. It fills in as agents call <code>board_start_work</code>.</p>';
  const kids = new Map();
  for (const n of tree) {
    const parent = n.path.includes('/') ? n.path.slice(0, n.path.lastIndexOf('/')) : '';
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(n);
  }
  const walk = (parent) =>
    (kids.get(parent) || [])
      .map((n) => {
        const inner = kids.has(n.path) ? `<ul>${walk(n.path)}</ul>` : '';
        const meta = [n.notes && plural(n.notes, 'note'), n.sessions && plural(n.sessions, 'session')].filter(Boolean).join(' · ');
        return `<li class="node ${n.path === active ? 'active' : ''} ${n.closed ? 'closed' : ''} ${n.recordOnly ? 'record' : ''}">
          <a href="${workHref(n.path)}" title="${esc(n.title)}${n.kind ? ` (${esc(n.kind)}, ${esc(n.status)})` : ''}"><span class="node-name">${esc(n.name)}</span>${n.title !== n.name ? `<span class="node-title">${esc(n.title)}</span>` : ''}
          ${meta ? `<span class="file-meta">${esc(meta)}</span>` : ''}</a>${inner}</li>`;
      })
      .join('');
  return `<ul class="tree-root work-tree">${walk('')}</ul>`;
}

function noteCard(n, { where = true } = {}) {
  const ref = `note:${n.id}`;
  if (editing.ref === ref) return `<li class="note-card ${n.lifespan}" data-note="${n.id}">${noteEditor(n)}</li>`;
  return `<li class="note-card ${n.lifespan}" data-note="${n.id}">
    <div class="note-top"><span class="chip cat">${esc(n.category)}</span>
      ${n.lifespan === 'working' ? '<span class="chip working" title="Where this stands now">working</span>' : ''}
      ${where ? (n.on ? `<a class="note-on" href="${workHref(n.on)}">${esc(n.on)}</a>` : '<span class="note-on">board-wide</span>') : ''}
      <span class="note-by">${esc(n.by)} · <span title="${esc(when(n.updatedAt))}">${esc(ago(n.updatedAt))}</span></span></div>
    ${n.title ? `<div class="note-title">${esc(n.title)}</div>` : ''}
    <div class="md note-text">${md(n.text)}</div>
    ${n.updatedAt !== n.createdAt ? historyBox(ref) : ''}
    <div class="note-acts">
      ${n.lifespan === 'working' ? `<button class="quiet" data-note-keep="${n.id}" title="Make it a lasting note, so sessions on everything under it see it">Keep for good</button>` : ''}
      <button class="quiet" data-note-archive="${n.id}" title="Take it out of sessions' context and search">Archive</button>
      ${editBtn(ref)}${delBtn(ref, 'Delete this note? You can restore it from Trash.')}</div>
  </li>`;
}

/** Rewrite a note, or move it to another spot (blank: board-wide). */
function noteEditor(n) {
  const cats = state.memory.categories.filter((c) => c.status === 'accepted' || c.name === n.category).map((c) => [c.name, c.name]);
  return editForm(`note:${n.id}`, [
    { name: 'title', label: 'Title', value: n.title || '', placeholder: 'No title', max: 200 },
    { name: 'text', label: 'Note', type: 'textarea', rows: 4, value: n.text },
    [
      { name: 'on', label: 'On', value: n.on || '', placeholder: 'board-wide', list: state.memory.tree.map((x) => x.path), mono: true },
      { name: 'category', label: 'Category', type: 'select', value: n.category, options: cats },
      { name: 'lifespan', label: 'Kept', type: 'select', value: n.lifespan, options: [['lasting', 'lasting'], ['working', 'working']] },
    ],
  ]);
}

function noteForm(on) {
  const cats = state.memory.categories.filter((c) => c.status === 'accepted');
  const key = `note-${on || 'board'}`;
  return `<form class="note-form" data-on="${esc(on || '')}">
    <textarea rows="2" data-draft="${esc(key)}" placeholder="${on ? `Note something about ${esc(on.split('/').pop())}…` : 'Tell every session something: how you work, a tool, a rule of thumb…'}" aria-label="New note"></textarea>
    <div class="row"><select data-draft="${esc(key)}-cat" aria-label="Category">${cats
      .map((c) => `<option value="${esc(c.name)}" ${c.name === (on ? 'context' : 'how-i-work') ? 'selected' : ''}>${esc(c.name)}</option>`)
      .join('')}</select><button class="primary" type="submit">Add note</button></div>
  </form>`;
}

function searchBox(q = '') {
  return `<form class="mem-search" id="mem-search" role="search">
    <input type="search" data-draft="mem-q" value="${esc(q)}" placeholder="Search notes, docs, posts and work…" aria-label="Search the board">
  </form>`;
}

function memoryView() {
  const { tree, categories, notes } = state.memory;
  const active = route.rest[0] === 'w' ? route.rest.slice(1).join('/') : '';
  let body;
  if (route.rest[0] === 'w' && detailError === 'not-found') body = `<p class="empty">Nothing at <code>${esc(active)}</code> in the work tree.</p>`;
  else if (detailError) body = `<p class="empty">Couldn't load it: ${esc(detailError)}</p>`;
  else if (route.rest[0] === 'w' && detail) body = nodePane(detail);
  else if (route.rest[0] === 's' && detail) body = searchPane(detail);
  else if (route.rest[0] === 't') body = typesPane();
  else if (route.rest[0] === 'c') body = categoryPane(categories.find((c) => c.name === route.rest[1]), detail ? detail.notes : notes.filter((n) => n.category === route.rest[1]));
  else body = memoryHome(categories, notes);
  return `<div class="docs-layout">
    <nav class="tree" aria-label="Work tree">${treeHead('Work tree')}${searchBox(route.rest[0] === 's' ? route.rest[1] : '')}${workTreeNav(tree, active)}</nav>
    <div class="doc-pane">${body}</div>
  </div>`;
}

function memoryHome(categories, notes) {
  const boardWide = notes.filter((n) => !n.on);
  const proposed = categories.filter((c) => c.status === 'proposed');
  const typeProposals = [...state.memory.itemTypes, ...state.memory.linkTypes].filter((t) => t.status === 'proposed');
  const recent = notes.filter((n) => n.on).slice(0, 8);
  return `<div class="doc-empty mem-home">
    <h1>Memory</h1>
    <p class="sub">What agents and you noted as the work went, on a tree that grows as they name what they're working on. Every session starts by reading the notes for its spot and the tiers above it.</p>
    ${proposed.length ? `<h2 class="section">Categories agents proposed</h2><ul class="proposals">${proposed
      .map((c) => `<li><div><b>${esc(c.name)}</b> <span class="sub">(${esc(c.lifespan)})</span>: ${esc(c.description)}
          <div class="sub">${esc(c.proposedBy)}${c.reason ? `: “${esc(c.reason)}”` : ''}</div></div>
          <div class="row"><button class="primary" data-cat-accept="${esc(c.name)}">Accept</button><button class="quiet" data-cat-decline="${esc(c.name)}">Decline</button></div></li>`)
      .join('')}</ul>` : ''}
    ${typeProposals.length ? `<h2 class="section">Types agents proposed</h2><ul class="proposals">${typeProposals.map(typeProposal).join('')}</ul>` : ''}
    <h2 class="section">Every session knows</h2>
    <ul class="notes">${boardWide.map((n) => noteCard(n, { where: false })).join('') || '<li class="empty">Nothing board-wide yet. Add how you like things done, or the tools you use.</li>'}</ul>
    ${noteForm('')}
    ${recent.length ? `<h2 class="section">Noted lately</h2><ul class="notes">${recent.map((n) => noteCard(n)).join('')}</ul>` : ''}
    <h2 class="section">Categories</h2>
    <ul class="cats">${categories
      .filter((c) => c.status === 'accepted')
      .map((c) => `<li><a href="${href('memory', 'c', c.name)}"><b>${esc(c.name)}</b><span class="count">${c.notes || ''}</span></a><span class="sub">${esc(c.description)}</span></li>`)
      .join('')}</ul>
    ${categories.some((c) => c.status === 'declined') ? `<p class="sub">Switched off: ${categories
      .filter((c) => c.status === 'declined')
      .map((c) => `${esc(c.name)} <button class="quiet" data-cat-accept="${esc(c.name)}">Switch on</button>`)
      .join(' ')}</p>` : ''}
    <h2 class="section">Types</h2>
    <p class="sub">${typeSummary()} <a href="${href('memory', 't')}">See and declare types</a></p>
  </div>`;
}

function typeSummary() {
  const items = state.memory.itemTypes.filter((t) => t.status === 'accepted');
  const links = state.memory.linkTypes.filter((t) => t.status === 'accepted');
  return `${items.length ? `Items can be ${items.map((t) => esc(t.name)).join(', ')}.` : 'No item types yet: items are open or done.'} Links: ${links.map((t) => esc(t.name.replace(/-/g, ' '))).join(', ') || 'none'}.`;
}

function typeLine(t) {
  if (t.family === 'item') {
    const fields = t.spec.fields.length ? ` Fields: ${t.spec.fields.map((f) => `${esc(f.name)} (${esc(f.type)})`).join(', ')}.` : '';
    return `<span class="statuses">${t.spec.statuses.map((x) => `<span class="chip ${t.spec.closed.includes(x) ? '' : 'open'}">${esc(x)}</span>`).join('<span class="sep">›</span>')}</span>
      <span class="sub">${esc(t.description)}${fields}</span>`;
  }
  return `<span><b>${esc(t.name.replace(/-/g, ' '))}</b> / ${esc(t.spec.inverse)}</span>
    <span class="sub">${esc(t.description)}${t.spec.blocking ? ' Holds the other end up until it is done.' : ''}</span>`;
}

function typeProposal(t) {
  return `<li><div><b>${esc(t.name)}</b> <span class="sub">(${t.family === 'item' ? 'item type' : 'link type'})</span> ${typeLine(t)}
      <div class="sub">${esc(t.proposedBy)}${t.reason ? `: “${esc(t.reason)}”` : ''}</div></div>
    <div class="row"><button class="primary" data-type-accept="${esc(t.family)}/${esc(t.name)}">Accept</button><button class="quiet" data-type-decline="${esc(t.family)}/${esc(t.name)}">Decline</button></div></li>`;
}

function typesPane() {
  const { itemTypes, linkTypes } = state.memory;
  const row = (t) => {
    if (t.status === 'proposed') return typeProposal(t);
    const off = t.status === 'declined';
    const btn = t.starter
      ? `<button class="quiet" data-type-${off ? 'accept' : 'decline'}="${esc(t.family)}/${esc(t.name)}">${off ? 'Switch on' : 'Switch off'}</button>`
      : !off && !t.uses ? `<button class="quiet" data-type-decline="${esc(t.family)}/${esc(t.name)}">Retire</button>` : '';
    return `<li class="${off ? 'closed' : ''}"><div>${t.family === 'item' ? `<b>${esc(t.name)}</b> ` : ''}${typeLine(t)}
      <div class="sub">${t.uses ? plural(t.uses, t.family === 'item' ? 'item' : 'link') : 'unused'}${off ? (t.starter ? ' · switched off' : ' · declined') : ''}</div></div><div class="row">${btn}</div></li>`;
  };
  return `<div class="doc-empty types-pane">
    <h1>Types</h1>
    <p class="sub">The board assumes no workflow. Declare what your work items are and how things link, and the board holds every item and link to it. Agents propose more; you decide.</p>
    <h2 class="section">Item types</h2>
    <ul class="proposals">${itemTypes.map(row).join('') || '<li class="empty">None yet. Items without a type are open or done.</li>'}</ul>
    <form class="type-form" data-family="item">
      <div class="row"><input data-draft="ty-item-name" placeholder="Name, like ticket" aria-label="Item type name">
        <input data-draft="ty-item-desc" placeholder="What it is for" aria-label="Description"></div>
      <div class="row"><input data-draft="ty-item-statuses" placeholder="Statuses in order: todo, doing, done" aria-label="Statuses">
        <input data-draft="ty-item-closed" placeholder="Closed ones (default: the last)" aria-label="Closed statuses"></div>
      <textarea rows="2" data-draft="ty-item-fields" placeholder="Fields, one a line: severity: choice low|high · pr: url · due: date" aria-label="Fields"></textarea>
      <div class="row end"><button class="primary" type="submit">Declare item type</button></div>
    </form>
    <h2 class="section">Link types</h2>
    <ul class="proposals">${linkTypes.map(row).join('')}</ul>
    <form class="type-form" data-family="link">
      <div class="row"><input data-draft="ty-link-name" placeholder="Name, like duplicates" aria-label="Link type name">
        <input data-draft="ty-link-inverse" placeholder="From the other end: duplicated by" aria-label="Read from the other end"></div>
      <div class="row"><input data-draft="ty-link-desc" placeholder="What it means" aria-label="Description">
        <select data-draft="ty-link-blocking" aria-label="Does one end hold the other up?"><option value="">Neither end holds the other up</option>
          <option value="to">This end holds the other up</option><option value="from">The other end holds this one up</option></select></div>
      <div class="row end"><button class="primary" type="submit">Declare link type</button></div>
    </form>
  </div>`;
}

const REF_KIND = { work: 'Item', note: 'Note', thread: 'Thread', doc: 'Doc' };

function refHref(o) {
  if (o.kind === 'work' && o.path) return workHref(o.path);
  if (o.kind === 'thread' && o.id) return threadHref(o.id);
  if (o.kind === 'doc' && o.path) return docHref(o.path);
  if (o.kind === 'note') return o.on ? workHref(o.on) : href('memory');
  return href('memory');
}

function linkRow(l) {
  const o = l.other;
  const ref = `link:${l.id}`;
  if (editing.ref === ref) {
    // Repoint the far end, change how they relate, or the note. The near end stays.
    const types = state.memory.linkTypes.filter((t) => t.status === 'accepted').map((t) => [t.name, l.out ? t.name.replace(/-/g, ' ') : t.spec.inverse]);
    return `<li class="link editing">${editForm(ref, [
      [
        { name: 'type', label: 'This', type: 'select', value: l.type, options: types },
        { name: l.out ? 'to' : 'from', label: 'Links to', value: o.ref, mono: true, placeholder: 'lantern/LAN-1, thread:5, doc:design/a.md or note:12' },
      ],
      { name: 'note', label: 'Why (optional)', value: l.note || '', max: 300 },
    ])}</li>`;
  }
  const st = o.kind === 'work' ? o.status : o.kind === 'thread' && o.ask ? (o.open ? 'waiting on you' : 'answered') : '';
  return `<li class="link ${l.blocking ? 'blocking' : ''} ${o.open === false ? 'closed' : ''}">
    <span class="link-label">${esc(l.label)}</span>
    <a href="${refHref(o)}"><span class="hit-kind">${esc(o.kind === 'thread' && o.ask ? 'Ask' : REF_KIND[o.kind] || o.kind)}</span> ${esc(o.title)}</a>
    ${st ? `<span class="sub">${esc(st)}</span>` : ''}${l.note ? `<span class="sub">· ${esc(l.note)}</span>` : ''}
    <button class="quiet icon" data-edit="${ref}" title="Change this link" aria-label="Change the link">✎</button><button class="quiet icon" data-unlink="${l.id}" title="Remove this link" aria-label="Remove the link">×</button></li>`;
}

function linkForm(from) {
  const key = `link-${from}`;
  const opts = state.memory.linkTypes
    .filter((t) => t.status === 'accepted')
    .flatMap((t) => {
      const name = t.name.replace(/-/g, ' ');
      return name === t.spec.inverse ? [[`${t.name}|out`, name]] : [[`${t.name}|out`, name], [`${t.name}|in`, t.spec.inverse]];
    });
  if (!opts.length) return '';
  return `<form class="link-form" data-from="${esc(from)}"><div class="row">
    <select data-draft="${esc(key)}-type" aria-label="How it relates">${opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>
    <input data-draft="${esc(key)}-to" placeholder="lantern/LAN-1, thread:5, doc:design/a.md or note:12" aria-label="What it links to">
    <button class="quiet" type="submit">Link</button></div></form>`;
}

function linksBlock(links, from) {
  const held = links.filter((l) => l.blocking);
  const rest = links.filter((l) => !l.blocking);
  return `${held.length ? `<h2 class="section">Held up by</h2><ul class="links">${held.map(linkRow).join('')}</ul>` : ''}
    <h2 class="section">Links</h2>
    <ul class="links">${rest.map(linkRow).join('') || '<li class="empty">No links yet.</li>'}</ul>
    ${linkForm(from)}`;
}

function fieldsForm(n) {
  const fields = n.spec?.fields || [];
  if (!fields.length) return '';
  const key = (f) => `field-${n.path}-${f.name}`;
  return `<form class="node-fields" data-path="${esc(n.path)}"><dl>${fields
    .map((f) => {
      const v = n.fields[f.name] ?? '';
      const input =
        f.type === 'choice'
          ? `<select data-draft="${esc(key(f))}" aria-label="${esc(f.name)}"><option value=""></option>${f.choices.map((c) => `<option ${c === v ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>`
          : `<input data-draft="${esc(key(f))}" aria-label="${esc(f.name)}" type="${{ number: 'number', date: 'date', url: 'url' }[f.type] || 'text'}" value="${esc(v)}">`;
      const open = f.type === 'url' && /^https?:\/\//i.test(String(v)) ? ` <a href="${esc(v)}" target="_blank" rel="noopener noreferrer">open</a>` : '';
      return `<dt>${esc(f.name)}</dt><dd>${input}${open}</dd>`;
    })
    .join('')}</dl><div class="row end"><button class="quiet" type="submit">Save fields</button></div></form>`;
}

function nodePane(n) {
  const crumbs = [...n.chain, n];
  const ref = `work:${n.path}`;
  const parent = n.chain.length ? workHref(n.chain[n.chain.length - 1].path) : href('memory');
  const takes = [n.children.length && 'everything under it', n.notes.length && plural(n.notes.length, 'note'), n.card && 'its card on the board'].filter(Boolean);
  const sure = `Delete ${n.path}${takes.length ? `, with ${takes.join(', ')}` : ''}? You can restore it from Trash.`;
  const lasting = n.notes.filter((x) => x.lifespan === 'lasting');
  const working = n.notes.filter((x) => x.lifespan === 'working');
  return `<article class="doc node-pane">
    <div class="crumbs">${crumbs.map((c, i) => `${i < crumbs.length - 1 ? `<a href="${workHref(c.path)}">${esc(c.name)}</a><span class="sep">/</span>` : `<span>${esc(c.name)}</span>`}`).join('')}</div>
    <header class="doc-head">${editing.ref === ref ? '' : `<h1>${esc(n.title)}</h1>`}
      <div class="meta">
        <select class="chip-select" data-node-kind data-path="${esc(n.path)}" aria-label="Type"><option value="">no type</option>${n.kind && !state.memory.itemTypes.some((t) => t.name === n.kind) ? `<option value="${esc(n.kind)}" selected disabled>${esc(n.kind)} (not declared)</option>` : ''}${state.memory.itemTypes
          .filter((t) => t.status === 'accepted' || t.name === n.kind)
          .map((t) => `<option value="${esc(t.name)}" ${t.name === n.kind ? 'selected' : ''}>${esc(t.name)}</option>`)
          .join('')}</select>
        <select class="chip-select ${n.closed ? '' : 'open'}" data-node-status data-path="${esc(n.path)}" aria-label="Status">${[...(n.spec?.statuses || ['open', 'done']), 'archived']
          .map((x) => `<option ${x === n.status ? 'selected' : ''}>${esc(x)}</option>`)
          .join('')}</select>
        ${n.recordOnly ? '<span class="chip" title="Someone else is working on this; kept so the tree is complete">record only</span>' : ''}
        <span>added by ${esc(n.createdBy)} ${esc(ago(n.createdAt))}</span>
        <span class="head-acts">${editBtn(ref)}${delBtn(ref, sure, parent)}</span></div>
      <div class="meta">${n.card
        ? `<a class="chip open" href="${href('board')}">On the board: ${esc(n.card.title)}</a> <span>since ${esc(ago(n.card.since))}</span>`
        : '<span class="chip">Not on the board</span>'}</div>
      ${n.updatedAt !== n.createdAt ? historyBox(ref) : ''}
    </header>
    ${
      editing.ref === ref
        ? editForm(ref, [
            [{ name: 'title', label: 'Title', value: n.title, max: 200 }, { name: 'path', label: 'Path', value: n.path, mono: true }],
            { name: 'summary', label: 'Summary', type: 'textarea', rows: 4, value: n.summary || '', placeholder: 'What it is, in a line or two. Markdown works.' },
          ], { hint: n.children.length ? 'A new path moves everything under it too.' : '' })
        : ''
    }
    ${fieldsForm(n)}
    ${n.summary && editing.ref !== ref ? `<div class="md node-summary">${md(n.summary)}</div>` : ''}
    ${linksBlock(n.links, n.path)}
    ${n.children.length ? `<h2 class="section">Under it</h2><ul class="children">${n.children
      .map((c) => `<li class="${c.closed ? 'closed' : ''}"><a href="${workHref(c.path)}">${esc(c.name)}</a>${c.title !== c.name ? ` <span>${esc(c.title)}</span>` : ''}
        <span class="sub">${c.kind ? `${esc(c.kind)}, ` : ''}${esc(c.status)}${c.recordOnly ? ', record only' : ''}</span></li>`)
      .join('')}</ul>` : ''}
    <h2 class="section">Lasting notes</h2>
    <ul class="notes">${lasting.map((x) => noteCard(x, { where: false })).join('') || '<li class="empty">None here. Notes from the tiers above still reach sessions on it.</li>'}</ul>
    <h2 class="section">Where it stands</h2>
    <ul class="notes">${working.map((x) => noteCard(x, { where: false })).join('') || '<li class="empty">No working notes.</li>'}</ul>
    ${noteForm(n.path)}
    ${n.moves?.length ? `<h2 class="section">Moves on the board</h2>
    <ol class="feed moves">${n.moves
      .slice()
      .reverse()
      .map((m) => `<li class="ev"><span class="ev-dot" ${roleStyle(m.role)}></span><div><div class="ev-text"><b>${m.byOwner ? 'You' : esc(m.by)}</b> ${esc(moveText(m))}${m.note ? ` <span class="sub">“${esc(m.note)}”</span>` : ''}</div>
        <div class="when">${when(m.at)}</div></div></li>`)
      .join('')}</ol>` : ''}
    <h2 class="section">Sessions</h2>
    <ol class="feed sessions">${n.sessions
      .map((x) => `<li class="ev"><span class="ev-dot"></span><div><div class="ev-text"><b>${esc(x.by)}</b> ${x.summary ? esc(x.summary) : x.finishedAt ? '<span class="sub">no summary</span>' : '<span class="sub">working now</span>'}</div>
        <div class="when">${when(x.startedAt)}</div></div></li>`)
      .join('') || '<li class="empty">No sessions yet.</li>'}</ol>
  </article>`;
}

/** "moved it from Doing to Review", from a move's places. */
function moveText(m) {
  const name = (c) => (c === null ? 'off the board' : c === 'backlog' ? 'the backlog' : state.kanban.columns.find((x) => x.name === c)?.title || c);
  if (m.from === m.to) return `reordered it in ${name(m.to)}`;
  if (m.from === null) return `put it in ${name(m.to)}`;
  if (m.to === null) return `took it off the board`;
  return `moved it from ${name(m.from)} to ${name(m.to)}`;
}

function searchPane(out) {
  const hit = (h) => {
    if (h.kind === 'note') return noteCard(h);
    const [link, label] =
      h.kind === 'doc' ? [docHref(h.path), `Doc · ${h.path}`]
      : h.kind === 'post' ? [threadHref(h.thread), `Post · #${h.channel} · ${h.by}`]
      : [workHref(h.path), `Work · ${h.path}`];
    const snippet = esc(h.snippet).replace(/\[([^\]]*)\]/g, '<mark>$1</mark>');
    return `<li class="hit"><a href="${link}"><span class="hit-kind">${esc(label)}</span><span class="hit-title">${esc(h.title)}</span></a><div class="hit-snip">${snippet}</div></li>`;
  };
  return `<div class="doc-empty">
    <h1>${out.results.length ? plural(out.results.length, 'result') : 'No results'} for “${esc(out.query)}”</h1>
    ${out.loose ? '<p class="sub">Nothing matched every word, so these match any of them.</p>' : ''}
    <ul class="notes hits">${out.results.map(hit).join('')}</ul>
  </div>`;
}

function categoryPane(c, notes) {
  if (!c) return '<p class="empty">No such category.</p>';
  const ref = `category:${c.name}`;
  const about =
    editing.ref === ref
      ? editForm(ref, [[
          { name: 'description', label: 'What goes here', value: c.description, max: 300 },
          { name: 'lifespan', label: 'Notes here are', type: 'select', value: c.lifespan, options: [['lasting', 'lasting'], ['working', 'working']] },
        ]])
      : `<p class="sub">${esc(c.description)} Notes here are ${esc(c.lifespan)} unless filed otherwise. ${editBtn(ref)}</p>`;
  return `<div class="doc-empty"><h1>${esc(c.name)}</h1>${about}
    <ul class="notes">${notes.map((n) => noteCard(n)).join('') || '<li class="empty">No notes yet.</li>'}</ul>
    ${c.status === 'accepted' && !c.notes ? `<p class="sub">Not a category you need? <button class="quiet" data-cat-decline="${esc(c.name)}">${c.builtIn ? 'Switch it off' : 'Retire it'}</button></p>` : ''}
    ${c.status === 'declined' ? `<p class="sub">Switched off: agents can't file notes here. <button class="quiet" data-cat-accept="${esc(c.name)}">Switch on</button></p>` : ''}
    ${c.status === 'proposed' ? `<p class="sub">Proposed by ${esc(c.proposedBy)}, waiting on you. <button class="primary" data-cat-accept="${esc(c.name)}">Accept</button><button class="quiet" data-cat-decline="${esc(c.name)}">Decline</button></p>` : ''}</div>`;
}

// ---------------------------------------------------------------- Keys

const keyUi = { token: null }; // a key just made or rotated, shown once

function keysView() {
  const head = `<header class="view-head"><div><h1>Keys</h1>
    <p class="sub">Agents use keys; people sign in. Each key has a name and reaches some boards. Give each repo, tool or connector its own key so you can turn one off without touching the rest.</p></div></header>`;
  if (detailError) {
    const why = /403|admin/i.test(detailError) ? 'Only a signed-in admin can manage keys.' : detailError;
    return `${head}<p class="empty">${esc(why)}</p>`;
  }
  const k = detail;
  if (!k) return `${head}<p class="empty">Loading…</p>`;
  if (!k.hosted)
    return `${head}<p class="empty">This board runs on your machine, so agents connect with no key: <code>${esc(location.origin)}/mcp</code>. Keys come in once you host it with <code>BOARD_URL</code> set (<a href="${REPO}/docs/HOSTING.md" target="_blank" rel="noopener">HOSTING.md</a>).</p>`;
  const shown = keyUi.token
    ? `<div class="new-key" role="status"><p><b>${esc(keyUi.token.name)}</b>: copy this key now. It isn't shown again.</p>
        <code class="secret">${esc(keyUi.token.token)}</code>
        <button class="quiet" data-key-dismiss>Done</button></div>`
    : '';
  const rows = k.keys
    .map(
      (x) => `<tr><td><b>${esc(x.name)}</b></td>
        <td>${x.boards === '*' ? 'every board' : x.boards.map(esc).join(', ')}</td>
        <td>${esc(x.created ? ago(x.created) : '')}</td>
        <td class="key-actions"><button class="quiet" data-key-rotate="${esc(x.name)}">New secret</button>
          <button class="quiet danger" data-key-remove="${esc(x.name)}">Remove</button></td></tr>`,
    )
    .join('');
  const boxes = boardList
    .map((b) => `<label class="tick"><input type="checkbox" name="board" value="${esc(b)}" ${b === route.project ? 'checked' : ''}> ${esc(b)}</label>`)
    .join('');
  return `${head}${shown}
    ${rows ? `<table class="keys"><thead><tr><th>Name</th><th>Boards</th><th>Made</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="empty">No keys yet.</p>'}
    <h2 class="section">New key</h2>
    <form id="new-key" class="new-key-form">
      <label>Name <input name="name" required pattern="[A-Za-z0-9][A-Za-z0-9_.-]{0,63}" placeholder="laptop-claude-code"></label>
      <fieldset><legend>Boards</legend>
        <label class="tick"><input type="checkbox" name="all" value="*"> every board, now and later</label>${boxes}</fieldset>
      <button type="submit">Make key</button>
    </form>`;
}

// ---------------------------------------------------------------- You

const youUi = { link: null }; // a sign-in link just made, shown until you leave the view
const NAME_ASKED = 'board-name-asked';

function nameForm(id) {
  return `<form id="${id}" class="name-form"><label>Your name <input name="name" required maxlength="40" value="${esc(me.named ? me.name : '')}" placeholder="what the board calls you"></label>
    <button type="submit">Save</button></form>`;
}

/** On your own machine the board doesn't know your name until you say it. Asked once, above any view. */
function nameAsk() {
  if (!me || me.hosted || me.named || localStorage.getItem(NAME_ASKED) === '1' || route.view === 'you') return '';
  return `<div class="name-ask" role="region" aria-label="Your name"><p>What should the board call you? Your messages and moves show this name.</p>
    ${nameForm('name-ask')}<button class="quiet" data-name-skip>Not now</button></div>`;
}

function youView() {
  if (!me) return '<p class="empty">Loading…</p>';
  const head = `<header class="view-head"><div><h1>You</h1>
    <p class="sub">${me.hosted ? `Signed in as <b>${esc(me.person?.name || '')}</b>${me.person?.admin ? ', an admin' : ''}.` : "This board runs on your machine, so there's no sign-in: anyone at this computer is you."}</p></div></header>`;
  const name = `<h2 class="section">Your name</h2><p class="sub">Your messages, answers and card moves show as this.</p>${nameForm('name')}`;
  if (!me.hosted || !me.person) return head + name;
  const link = youUi.link
    ? `<div class="new-key" role="status"><p>Open this on the other device within ${esc(Math.round((new Date(youUi.link.expires) - Date.now()) / 60000))} minutes. It works once, and that device stays signed in until ${esc(when(youUi.link.until))}, as this one does.</p>
        <code class="secret">${esc(youUi.link.url)}</code>
        <button class="quiet" data-link-dismiss>Done</button></div>`
    : '';
  const sessions = detail?.sessions || [];
  const rows = sessions
    .map(
      (x) => `<tr><td><b>${esc(x.label || 'A browser')}</b>${x.current ? ' <span class="chip">this browser</span>' : ''}</td>
        <td>${esc(ago(x.lastSeen || x.created))}</td><td>${esc(when(x.expires))}</td>
        <td class="key-actions">${x.current ? '' : `<button class="quiet danger" data-session-end="${esc(x.id)}">Sign out</button>`}</td></tr>`,
    )
    .join('');
  return `${head}${name}
    <h2 class="section">Signed-in browsers</h2>
    ${rows ? `<table class="keys"><thead><tr><th>Browser</th><th>Last used</th><th>Until</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : ''}
    ${link}
    <p class="sub">To sign out everywhere at once, run <code>npm run signout -- ${esc(me.person.name)}</code> on the board's machine.</p>
    <p class="you-actions"><button data-signin-link>Sign in another device</button> <button class="quiet danger" data-sign-out>Sign out of this browser</button></p>`;
}

/** No session: say how to get one. Nothing to type here, since the link comes from the board's machine. */
function showSignedOut() {
  if (signedOut) return;
  signedOut = true;
  // Forget the board, so nothing repaints it over this screen.
  state = null;
  detail = null;
  streamAbort?.abort();
  clearTimeout(streamTimer);
  setLive(false, 'signed out');
  document.body.classList.add('signed-out');
  $('#main').innerHTML = `<div class="signin-help"><h1>Sign in to this board</h1>
    <p>On the machine that runs it, in the board's folder:</p>
    <pre><code>npm run signin -- &lt;your name&gt;</code></pre>
    <p>and open the link it prints, here, within 15 minutes. A browser that's already signed in can make one too, under <b>You</b> &gt; <b>Sign in another device</b>.</p></div>`;
  $('#main').__html = null;
}

async function newBoard() {
  const name = (prompt('Name the new board (letters, numbers, - and _)') || '').trim();
  if (!name) return;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) return toast('Use letters, numbers, - and _ for a board name.');
  try {
    // A board exists once it has columns; start it with the default ones.
    const { columns } = await api('GET', `/api/p/${enc(name)}/kanban`);
    await api('PUT', `/api/p/${enc(name)}/kanban/columns`, { columns: columns.map(({ name, title, done, wip }) => ({ name, title, done, wip })) });
    await loadProjects(); // the picker lists it before the page moves to it
    location.hash = `#/${enc(name)}/board`;
  } catch (err) {
    toast(`Couldn't make the board: ${err.message}`);
  }
}

// ---------------------------------------------------------------- Runs

function runsView() {
  const runs = state.runs;
  const cards = runs.length
    ? runs
        .map(
          (r) => `<li class="run ${r.finishedAt ? '' : 'working'}" ${roleStyle(r.role)}>
            <div class="run-top">${avatar({ kind: 'agent', role: r.role, agent: r.agent })}
              <div><div class="run-name">${esc(runLabel(r.role, r.agent))}${r.source ? ` <span class="via">via ${esc(r.source)}</span>` : ''}</div>
              <div class="run-when">${r.finishedAt ? `Checked out ${esc(ago(r.finishedAt))}` : `<span class="pulse"></span>Working since ${when(r.startedAt)}`}</div></div></div>
            ${r.summary ? `<div class="run-summary">${esc(r.summary)}</div>` : ''}</li>`,
        )
        .join('')
    : '<li class="empty">No agent has checked in yet.</li>';
  const roleOf = (e) => (e.actorKind === 'human' ? '' : (e.actor || '').split(' (')[0].toLowerCase());
  const feed = state.events.length
    ? state.events
        .map((e) => {
          let receipt = '';
          if (e.actorKind === 'human') {
            receipt = e.readBy.length
              ? `<div class="receipt">Read by ${e.readBy.map((r) => `${esc(label(r.role))} at ${when(r.at)}`).join(', ')}</div>`
              : '<div class="receipt waiting">Not read by a run yet</div>';
          }
          const thread = e.data?.threadId ? ` <a href="${threadHref(e.data.threadId)}">open</a>` : '';
          const notes = (e.data?.notes || []).map((n) => `<div class="note">${esc(n)}</div>`).join('');
          return `<li class="ev ${e.actorKind}" ${roleStyle(roleOf(e))}>
            <span class="ev-dot"></span>
            <div><div class="ev-text">${esc(e.text)}${thread}</div><div class="when">${when(e.at)}</div>${notes}${receipt}</div></li>`;
        })
        .join('')
    : '<li class="empty">Nothing yet.</li>';
  return `
    <header class="view-head"><div><h1>Runs</h1>
      <p class="sub">Each agent's latest check-in, and everything that happened on the board. The board starts nothing; agents check in when they run.</p></div></header>
    <ul class="runs-grid">${cards}</ul>
    <h2 class="section">Feed</h2>
    <ol class="feed">${feed}</ol>`;
}

// ---------------------------------------------------------------- editing, history and the trash

// The one thing open for editing, as a ref: note:5, post:6, thread:5, message:1,
// doc:<path>, work:<path> or category:<name>. Its fields are drafts under "ed:<ref>:".
const editing = { ref: null };
// "edited · history" boxes: which are open, and the revisions fetched for them.
const histories = { open: new Set(), loading: new Set(), revs: {} };
const trashUi = { restored: null }; // the entry just restored, to link to it

const pathEnc = (path) => path.split('/').map(enc).join('/');
const editBtn = (ref) => `<button class="quiet" data-edit="${esc(ref)}">${editing.ref === ref ? 'Editing' : 'Edit'}</button>`;
/** A Delete button. sure: the sentence confirm() shows; after: where to go once it's gone. */
const delBtn = (ref, sure, after = '') =>
  `<button class="quiet danger" data-delete="${esc(ref)}" data-confirm="${esc(sure)}"${after ? ` data-after="${esc(after)}"` : ''}>Delete</button>`;

function closeEdit() {
  if (editing.ref) clearDraft(...Object.keys(drafts).filter((k) => k.startsWith(`ed:${editing.ref}:`)));
  editing.ref = null;
}

function editField(ref, f) {
  const attrs = `name="${esc(f.name)}" data-draft="${esc(`ed:${ref}:${f.name}`)}"${f.mono ? ' class="mono"' : ''}${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''}${f.max ? ` maxlength="${f.max}"` : ''}`;
  let input;
  // The leading newline keeps a text's own first blank line: the parser drops one.
  if (f.type === 'textarea') input = `<textarea ${attrs} rows="${f.rows || 4}">\n${esc(f.value)}</textarea>`;
  else if (f.type === 'select') {
    const opts = f.options.some(([v]) => v === f.value) ? f.options : [[f.value, f.value], ...f.options];
    input = `<select ${attrs}>${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === f.value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  } else {
    const list = f.list ? `ed-list-${f.name}` : '';
    input = `<input ${attrs} value="${esc(f.value)}"${list ? ` list="${list}"` : ''}>${list ? `<datalist id="${list}">${f.list.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>` : ''}`;
  }
  return `<label>${esc(f.label)}${input}</label>`;
}

/** An inline editor. fields: one per line, or an array of them for a line of several. */
function editForm(ref, fields, { hint = '' } = {}) {
  const lines = fields.map((f) => (Array.isArray(f) ? `<div class="row">${f.map((x) => editField(ref, x)).join('')}</div>` : editField(ref, f))).join('');
  return `<form class="edit-form" data-edit-form="${esc(ref)}">${lines}
    <div class="row end">${hint ? `<span class="hint">${esc(hint)}</span>` : ''}<button type="button" class="quiet" data-edit-cancel>Cancel</button><button class="primary">Save</button></div>
  </form>`;
}

/** Changed from what the page drew: what's in the box against its default. */
function changed(el) {
  if (el.tagName === 'SELECT') return el.value !== ([...el.options].find((o) => o.defaultSelected) || el.options[0])?.value;
  return el.value !== el.defaultValue;
}

/** Send what changed (all: every field now; orig: as drawn). Returns where the thing is now when it moved, else ''. */
async function saveEdit(ref, ch, all, orig) {
  const i = ref.indexOf(':');
  const kind = ref.slice(0, i);
  const id = ref.slice(i + 1);
  const pick = (...keys) => Object.fromEntries(keys.filter((k) => ch[k] !== undefined).map((k) => [k, k === 'text' || k === 'body' || k === 'summary' ? ch[k] : ch[k].trim()]));
  const has = (o) => Object.keys(o).length > 0;
  const moving = ch.path !== undefined && ch.path.trim() && ch.path.trim() !== id ? ch.path.trim() : '';
  if (kind === 'note') await api('POST', p(`/notes/${id}`), pick('title', 'text', 'on', 'category', 'lifespan'));
  else if (kind === 'post') await api('POST', p(`/posts/${id}`), pick('text'));
  else if (kind === 'thread') await api('POST', p(`/threads/${id}`), pick('title', 'channel'));
  else if (kind === 'message') await api('POST', p(`/messages/${id}`), pick('text', 'role'));
  else if (kind === 'category') await api('POST', p(`/categories/${enc(id)}`), pick('description', 'lifespan'));
  else if (kind === 'link') await api('POST', p(`/links/${id}`), pick('type', 'to', 'from', 'note'));
  else if (kind === 'work') {
    const put = pick('title', 'summary');
    if (has(put)) await api('PUT', p(`/work/${pathEnc(id)}`), put);
    if (moving) return workHref((await api('POST', p('/move'), { ref, to: moving })).node.path);
  } else if (kind === 'doc') {
    // Writing it again makes a new version, so only when the text or title changed. With no
    // title the board takes the first heading: keep the title unless you changed it or that heading.
    const heading = (b) => b.match(/^\s*#\s+(.+)/)?.[1].trim();
    const title = ch.title !== undefined || heading(all.body) !== heading(orig.body) ? ch.title?.trim() : all.title.trim();
    if (ch.body !== undefined || ch.title !== undefined) await api('PUT', p(`/docs/${pathEnc(id)}`), { body: all.body, title: title || undefined });
    if (moving) return docHref((await api('POST', p('/move'), { ref, to: moving })).doc.path);
  }
  return '';
}

/** Go somewhere now, so the refresh that follows a write loads the new place. */
function go(to) {
  location.hash = to;
  route = parseHash();
}

const FIELD_NAMES = { role: 'to', on: 'on', kind: 'type' };
function revisionHtml(r) {
  const fields = Object.entries(r.before || {})
    .map(([k, v]) => {
      const blank = k === 'on' ? 'board-wide' : k === 'role' ? 'every role' : 'empty';
      const shown = v === '' || v === null || v === undefined ? blank : typeof v === 'object' ? JSON.stringify(v) : String(v);
      const long = shown.length > 80 || shown.includes('\n');
      return `<div class="rev-field"><span class="sub">${esc(FIELD_NAMES[k] || k)} was</span> ${long ? `<div class="rev-old">${esc(shown)}</div>` : `<span class="rev-old inline">${esc(shown)}</span>`}</div>`;
    })
    .join('');
  return `<li><div class="rev-who">${r.byOwner ? 'You' : esc(r.by)} · <span title="${esc(when(r.at))}">${esc(ago(r.at))}</span></div>${fields}</li>`;
}

/** "edited · history": earlier wording, fetched when you open it. */
function historyBox(ref, text = 'edited · history') {
  const open = histories.open.has(ref);
  const revs = histories.revs[ref];
  const body = !open
    ? ''
    : revs === undefined
      ? '<p class="sub">Loading…</p>'
      : revs.error
        ? `<p class="sub">Couldn't load it: ${esc(revs.error)}</p>`
        : revs.length
          ? `<ol class="revs">${revs.map(revisionHtml).join('')}</ol>`
          : '<p class="sub">No changes yet.</p>';
  return `<details class="history" data-history="${esc(ref)}" ${open ? 'open' : ''}><summary>${esc(text)}</summary>${body}</details>`;
}

async function loadHistory(ref) {
  histories.loading.add(ref);
  delete histories.revs[ref];
  render();
  try {
    histories.revs[ref] = (await api('GET', p(`/revisions?ref=${enc(ref)}`))).revisions;
  } catch (err) {
    histories.revs[ref] = { error: err.message };
  } finally {
    histories.loading.delete(ref);
  }
  render();
}

const TRASH_KIND = { work: 'Item', note: 'Note', post: 'Post', thread: 'Thread', doc: 'Doc', message: 'Ask or tell', link: 'Link' };

/** Where a trash ref lives on the page once it's back, if the page has a place for it. */
function trashRefHref(e) {
  const i = e.ref.indexOf(':');
  const id = e.ref.slice(i + 1);
  if (e.kind === 'work') return workHref(id);
  if (e.kind === 'thread') return threadHref(id);
  if (e.kind === 'doc') return docHref(id);
  if (e.kind === 'message') return href('threads');
  if (e.kind === 'note') return href('memory');
  return '';
}

function trashContents(c) {
  const part = (title, rows) => (rows.length ? `<h3 class="section">${title}</h3><ul class="trash-list">${rows.join('')}</ul>` : '');
  const cut = (text, n = 240) => esc(plainText(text || '', n));
  return [
    part('Items', c.work.map((w) => `<li><code>${esc(w.path)}</code> ${esc(w.title)} <span class="sub">${esc(w.status)}</span>${w.summary ? `<div class="sub">${cut(w.summary)}</div>` : ''}</li>`)),
    part('Notes', c.notes.map((n) => `<li><span class="chip cat">${esc(n.category)}</span> ${n.title ? `<b>${esc(n.title)}</b> ` : ''}<span class="sub">${esc(n.by)}</span><div>${cut(n.text)}</div></li>`)),
    part('Threads', c.threads.map((t) => `<li><span class="chan">#${esc(t.channel)}</span> ${esc(t.title)}</li>`)),
    part('Posts', c.posts.map((x) => `<li><b>${esc(x.by)}</b> <span class="sub">${esc(when(x.at))}</span><div>${cut(x.text)}</div></li>`)),
    part('Docs', c.docs.map((d) => `<li><code>${esc(d.path)}</code> ${esc(d.title)} <span class="sub">v${esc(d.version)} · ${esc(d.by)}</span><div class="sub">${cut(d.body, 400)}</div></li>`)),
    part('Asks and tells', c.messages.map((m) => `<li><span class="msg-kind">${m.kind === 'ask' ? 'Question' : 'Note'}</span> to ${m.role ? roleTag(m.role) : '<span class="role-tag any">Every role</span>'}<div>${esc(m.text)}</div></li>`)),
    part('Links', c.links.map((l) => `<li><code>${esc(l.from)}</code> ${esc(String(l.type).replace(/-/g, ' '))} <code>${esc(l.to)}</code></li>`)),
  ].join('');
}

function trashView() {
  const head = `<header class="view-head"><div><h1>Trash</h1>
    <p class="sub">What you and agents deleted, newest first. Restore puts a thing back where it was, with everything that went with it.</p></div></header>`;
  if (detailError) return `${head}<p class="empty">Couldn't load the trash: ${esc(detailError)}</p>`;
  if (!detail?.trash) return `${head}<p class="empty">Loading…</p>`;
  const back = trashUi.restored;
  const backHref = back ? trashRefHref(back) : '';
  const restored = back
    ? `<p class="hint restored" role="status">Restored ${esc(back.title || back.ref)}.${backHref ? ` <a href="${backHref}">Open it</a>` : ''}${back.archived?.length ? ` ${plural(back.archived.length, 'note')} came back archived: ${back.archived.length === 1 ? 'its category is' : 'their categories are'} switched off.` : ''}</p>`
    : '';
  const openId = route.rest[0];
  const rows = detail.trash
    .map((e) => {
      const open = String(e.id) === openId;
      const entry = open && detail.entry?.id === e.id ? detail.entry : null;
      const ref = e.kind === 'work' ? e.ref.replace(/^work:/, '') : e.ref;
      return `<li class="trash-row ${open ? 'open' : ''}">
        <div class="trash-top">
          <a class="trash-what" href="${open ? href('trash') : href('trash', String(e.id))}" aria-expanded="${open}">
            <span class="hit-kind">${esc(TRASH_KIND[e.kind] || e.kind)}</span> <b>${esc(e.title || ref)}</b> <code>${esc(ref)}</code></a>
          <span class="trash-acts"><button class="quiet" data-restore="${e.id}">Restore</button><button class="quiet danger" data-purge="${e.id}">Delete for good</button></span>
        </div>
        <div class="sub">${e.summary ? `${esc(e.summary)} · ` : ''}deleted by ${e.byOwner ? 'you' : esc(e.by)} <span title="${esc(when(e.deletedAt))}">${esc(ago(e.deletedAt))}</span>${e.reason ? ` · “${esc(e.reason)}”` : ''}</div>
        ${open ? `<div class="trash-preview">${entry ? trashContents(entry.contents) : '<p class="sub">Loading…</p>'}</div>` : ''}
      </li>`;
    })
    .join('');
  return `${head}${restored}${rows ? `<ul class="trash">${rows}</ul>` : '<p class="empty">Nothing in the trash.</p>'}`;
}

// ---------------------------------------------------------------- events

document.addEventListener(
  'toggle',
  (ev) => {
    const ref = ev.target.dataset?.history;
    if (ref !== undefined) {
      if (!ev.target.open) return void histories.open.delete(ref);
      // Opened by you: fetch it fresh. Opened by a re-render: fetch only if it never loaded.
      const fresh = !histories.open.has(ref);
      histories.open.add(ref);
      if (fresh || (histories.revs[ref] === undefined && !histories.loading.has(ref))) loadHistory(ref);
      return;
    }
    const f = ev.target.dataset?.folder;
    if (f === undefined) return;
    if (ev.target.open) closedFolders.delete(f);
    else closedFolders.add(f);
  },
  true,
);
document.addEventListener('input', (ev) => {
  const key = ev.target.dataset?.draft;
  if (key) drafts[key] = ev.target.value;
});
document.addEventListener('change', (ev) => {
  const key = ev.target.dataset?.draft;
  if (key) drafts[key] = ev.target.value;
  if (ev.target.dataset?.kind !== undefined && ev.target.name === 'kind') {
    drafts['talk-kind'] = ev.target.value;
    render();
  }
  if (ev.target.id === 'project') {
    if (ev.target.value === '+new') {
      ev.target.value = route.project;
      newBoard();
    } else location.hash = `#/${enc(ev.target.value)}/${route.view === 'keys' ? 'board' : route.view}`;
  }
  if (ev.target.dataset?.move) {
    const path = ev.target.dataset.move;
    act(() => api('POST', p('/kanban/move'), { path, to: ev.target.value }));
  }
  const t = ev.target.dataset || {};
  if (t.nodeKind !== undefined || t.nodeStatus !== undefined) {
    const body = t.nodeKind !== undefined ? { kind: ev.target.value } : { status: ev.target.value };
    act(() => api('PUT', p(`/work/${t.path.split('/').map(enc).join('/')}`), body));
  }
});

const clearDraft = (...keys) => keys.forEach((k) => delete drafts[k]);

document.addEventListener('submit', async (ev) => {
  const form = ev.target;
  ev.preventDefault();
  if (form.dataset.editForm) {
    const ref = form.dataset.editForm;
    const all = {};
    const orig = {};
    const ch = {};
    for (const el of form.querySelectorAll('[name]')) {
      all[el.name] = el.value;
      orig[el.name] = el.defaultValue;
      if (changed(el)) ch[el.name] = el.value;
    }
    if (!Object.keys(ch).length) return closeEdit(), render();
    return act(async () => {
      const to = await saveEdit(ref, ch, all, orig);
      closeEdit();
      histories.revs = {};
      histories.open.clear();
      if (to) go(to);
    });
  }
  if (form.id === 'new-key') {
    const data = new FormData(form);
    const boards = data.get('all') ? '*' : data.getAll('board');
    if (boards !== '*' && !boards.length) return toast('Pick at least one board.');
    try {
      const made = await api('POST', '/api/keys', { name: data.get('name'), boards });
      keyUi.token = { name: made.key.name, token: made.token };
      form.reset();
    } catch (err) {
      toast(err.message);
    }
    return refresh();
  }
  if (form.id === 'name' || form.id === 'name-ask') {
    const name = new FormData(form).get('name');
    return act(async () => {
      me = await api('PUT', '/api/me', { name });
      toast(`The board calls you ${me.name} now.`);
    });
  }
  if (form.id === 'add-card') {
    const title = (drafts['card-title'] || '').trim();
    if (!title) return;
    if (await act(() => api('POST', p('/kanban/move'), { path: newCardPath(title), title, to: 'backlog', position: 0 }))) clearDraft('card-title'), render();
  } else if (form.id === 'columns') {
    const text = drafts.columns ?? form.querySelector('textarea').value;
    const columns = parseColumns(text);
    // Cards in a column you take away go to the backlog, or, from a done column, to the first done column left.
    const keep = new Set(columns.map((c) => c.name));
    const doneLeft = columns.find((c) => c.done)?.name || (columns.length ? columns[columns.length - 1].name : 'backlog');
    const moves = Object.fromEntries(state.kanban.columns.filter((c) => !keep.has(c.name)).map((c) => [c.name, c.done ? doneLeft : 'backlog']));
    if (await act(() => api('PUT', p('/kanban/columns'), { columns, moves }))) {
      ui2.columns = false;
      clearDraft('columns');
      render();
    }
  } else if (form.id === 'talk-form') {
    const text = (drafts['talk-text'] || '').trim();
    if (!text) return;
    const kind = drafts['talk-kind'] || 'ask';
    if (await act(() => api('POST', p(kind === 'ask' ? '/asks' : '/tells'), { text, role: drafts['talk-role'] || '' }))) clearDraft('talk-text'), render();
  } else if (form.id === 'compose') {
    const body = {
      channel: (drafts['new-channel'] ?? ui.compose.channel ?? '').trim(),
      title: (drafts['new-title'] || '').trim(),
      text: (drafts['new-text'] || '').trim(),
      to: drafts['new-to'] ?? ui.compose.to ?? '',
      doc: drafts['new-doc'] ?? ui.compose.doc ?? '',
    };
    if (!body.channel || !body.title || !body.text) return toast('A thread needs a channel, a title and a first post.');
    let made;
    if (await act(async () => (made = (await api('POST', p('/threads'), body)).thread))) {
      ui.compose = null;
      clearDraft('new-channel', 'new-title', 'new-text', 'new-to', 'new-doc');
      location.hash = threadHref(made.id);
    }
  } else if (form.id === 'mem-search') {
    const q = (drafts['mem-q'] || '').trim();
    if (q) location.hash = href('memory', 's', q);
  } else if (form.classList.contains('note-form')) {
    const on = form.dataset.on;
    const key = `note-${on || 'board'}`;
    const text = (drafts[key] || '').trim();
    if (!text) return;
    const category = drafts[`${key}-cat`] || form.querySelector('select').value;
    if (await act(() => api('POST', p('/notes'), { text, category, on: on || undefined }))) clearDraft(key), render();
  } else if (form.classList.contains('link-form')) {
    const key = `link-${form.dataset.from}`;
    const to = (drafts[`${key}-to`] || '').trim();
    if (!to) return;
    const [type, dir] = (drafts[`${key}-type`] || form.querySelector('select').value).split('|');
    const from = form.dataset.from;
    const body = dir === 'in' ? { from: to, type, to: from } : { from, type, to };
    if (await act(() => api('POST', p('/links'), body))) clearDraft(`${key}-to`), render();
  } else if (form.classList.contains('node-fields')) {
    const path = form.dataset.path;
    const fields = {};
    for (const el of form.querySelectorAll('[data-draft]')) {
      if (drafts[el.dataset.draft] === undefined) continue;
      fields[el.getAttribute('aria-label')] = el.value === '' ? null : el.value;
    }
    if (!Object.keys(fields).length) return;
    if (await act(() => api('PUT', p(`/work/${path.split('/').map(enc).join('/')}`), { fields }))) {
      clearDraft(...[...form.querySelectorAll('[data-draft]')].map((el) => el.dataset.draft));
      render();
    }
  } else if (form.classList.contains('type-form')) {
    const f = form.dataset.family;
    const d = (k) => (drafts[`ty-${f}-${k}`] || '').trim();
    const body = { family: f, name: d('name'), description: d('desc') };
    if (f === 'item') Object.assign(body, { statuses: d('statuses'), closed: d('closed') || undefined, fields: d('fields') ? d('fields').split('\n').filter((x) => x.trim()) : [] });
    else Object.assign(body, { inverse: d('inverse'), blocking: drafts['ty-link-blocking'] || '' });
    if (await act(() => api('POST', p('/types'), body))) clearDraft(...['name', 'desc', 'statuses', 'closed', 'fields', 'inverse', 'blocking'].map((k) => `ty-${f}-${k}`)), render();
  } else if (form.id === 'reply' || form.classList.contains('need-reply')) {
    const id = form.dataset.thread;
    const key = form.id === 'reply' ? `reply-${id}` : `need-${id}`;
    const text = (drafts[key] || '').trim();
    if (!text) return;
    if (await act(() => api('POST', p(`/threads/${id}/posts`), { text }))) {
      clearDraft(key);
      if (form.classList.contains('need-reply')) toast('Sent. It reaches the agent on its next run.');
      render();
    }
  }
});

document.addEventListener('keydown', (ev) => {
  // [ and ] fold the sidebar and Needs you, when you're not typing.
  if ((ev.key === '[' || ev.key === ']') && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.target.closest('input, textarea, select, [contenteditable]')) {
    // On a phone the rail is a bar across the top and doesn't fold.
    if (ev.key === '[' && matchMedia('(max-width: 860px)').matches) return;
    ev.preventDefault();
    return togglePanel(ev.key === '[' ? 'rail' : 'needs');
  }
  // Cmd/Ctrl+Enter sends from any text box.
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && ev.target.matches('textarea')) {
    ev.preventDefault();
    ev.target.form?.requestSubmit();
  }
  // Escape leaves an editor without saving.
  if (ev.key === 'Escape' && ev.target.closest?.('.edit-form')) {
    closeEdit();
    render();
  }
});

document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button');
  if (!b) return;
  if (b.dataset.fold) return togglePanel(b.dataset.fold, b);
  if (b.dataset.tour) {
    const go = b.dataset.tour;
    if (go === 'close') {
      localStorage.setItem(TOUR_KEY, '1');
      tour.auto = false;
      return tourGo(null);
    }
    if (go === 'open') return tourGo(0);
    return tourGo(Math.max(0, Math.min(TOUR.length - 1, tour.step + (go === 'next' ? 1 : -1))));
  }
  if (b.dataset.tourSample !== undefined) {
    if (tour.adding) return;
    tour.adding = true;
    render();
    return act(addSampleCards).finally(() => {
      tour.adding = false;
      render();
    });
  }
  if (b.dataset.keyDismiss !== undefined) return (keyUi.token = null), render();
  if (b.dataset.linkDismiss !== undefined) return (youUi.link = null), render();
  if (b.dataset.nameSkip !== undefined) return localStorage.setItem(NAME_ASKED, '1'), render();
  if (b.dataset.signinLink !== undefined) return act(async () => (youUi.link = await api('POST', '/api/signin-links')));
  if (b.dataset.sessionEnd) return act(() => api('DELETE', `/api/sessions/${enc(b.dataset.sessionEnd)}`));
  if (b.dataset.signOut !== undefined) {
    if (!confirm('Sign out of this browser?')) return;
    try {
      await api('POST', '/api/signout');
    } catch (err) {
      return toast(err.message);
    }
    return showSignedOut();
  }
  if (b.dataset.keyRotate) {
    if (!confirm(`Make a new secret for ${b.dataset.keyRotate}? The old one stops working now.`)) return;
    return act(async () => {
      const { token: t } = await api('POST', `/api/keys/${enc(b.dataset.keyRotate)}/rotate`);
      keyUi.token = { name: b.dataset.keyRotate, token: t };
    });
  }
  if (b.dataset.keyRemove) {
    if (!confirm(`Remove ${b.dataset.keyRemove}? Anything using it stops working now.`)) return;
    return act(() => api('DELETE', `/api/keys/${enc(b.dataset.keyRemove)}`));
  }
  if (b.dataset.clear) return act(() => api('POST', p(`/threads/${b.dataset.clear}/clear-needs`)));
  if (b.dataset.resolve) return act(() => api('POST', p(`/threads/${b.dataset.resolve}/resolve`), {}));
  if (b.dataset.close) return act(() => api('POST', p(`/messages/${b.dataset.close}/close`)));
  if (b.dataset.noteKeep) return act(() => api('POST', p(`/notes/${b.dataset.noteKeep}`), { lifespan: 'lasting' }));
  if (b.dataset.noteArchive) return act(() => api('POST', p(`/notes/${b.dataset.noteArchive}`), { status: 'archived' }));
  if (b.dataset.catAccept) return act(() => api('POST', p(`/categories/${enc(b.dataset.catAccept)}/accept`)));
  if (b.dataset.catDecline) return act(() => api('POST', p(`/categories/${enc(b.dataset.catDecline)}/decline`)));
  if (b.dataset.typeAccept || b.dataset.typeDecline) {
    const [family, name] = (b.dataset.typeAccept || b.dataset.typeDecline).split('/');
    return act(() => api('POST', p(`/types/${enc(family)}/${enc(name)}/${b.dataset.typeAccept ? 'accept' : 'decline'}`)));
  }
  if (b.dataset.unlink) {
    return act(async () => {
      await api('POST', p(`/links/${b.dataset.unlink}/remove`), {});
      toast('Link removed. Restore it from Trash.');
    });
  }
  if (b.dataset.edit) {
    const ref = b.dataset.edit;
    const was = editing.ref;
    closeEdit();
    if (was !== ref) editing.ref = ref;
    render();
    document.querySelector(`[data-edit-form="${CSS.escape(ref)}"] [name]`)?.focus();
    return;
  }
  if (b.dataset.editCancel !== undefined) return closeEdit(), render();
  if (b.dataset.delete) {
    const { delete: ref, confirm: sure, after } = b.dataset;
    if (!confirm(sure || 'Delete this? You can restore it from Trash.')) return;
    return act(async () => {
      const { deleted } = await api('POST', p('/trash'), { ref });
      if (editing.ref === ref) closeEdit();
      toast(`Moved to the trash${deleted.summary ? `, with ${deleted.summary}` : ''}. Restore it from Trash.`);
      if (after) go(after);
    });
  }
  if (b.dataset.restore) {
    const id = b.dataset.restore;
    return act(async () => {
      trashUi.restored = (await api('POST', p(`/trash/${enc(id)}/restore`), {})).restored;
      if (route.rest[0] === id) go(href('trash'));
    });
  }
  if (b.dataset.purge) {
    const id = b.dataset.purge;
    if (!confirm("Delete this for good? It can't be restored after this.")) return;
    return act(async () => {
      await api('DELETE', p(`/trash/${enc(id)}`));
      trashUi.restored = null;
      toast('Deleted for good.');
      if (route.rest[0] === id) go(href('trash'));
    });
  }
  if (b.dataset.docVersion) {
    const box = document.getElementById(`ver-${b.dataset.docVersion}`);
    if (!box) return;
    if (box.innerHTML) return void (box.innerHTML = '');
    try {
      const v = (await api('GET', p(`/docs/${b.dataset.path.split('/').map(enc).join('/')}?version=${enc(b.dataset.docVersion)}`))).doc;
      box.innerHTML = md(v.body, { shiftHeadings: 1 });
    } catch (err) {
      toast(err.message);
    }
    return;
  }
  if (b.dataset.compose !== undefined) {
    if (ui.compose) ui.compose = null;
    else {
      ui.compose = { channel: b.dataset.compose || drafts['new-channel'] || '' };
      drafts['new-channel'] = ui.compose.channel;
      drafts['new-doc'] = '';
    }
    render();
    $('[data-draft="new-title"]')?.focus();
    return;
  }
  if (b.dataset.cancelCompose !== undefined) {
    ui.compose = null;
    clearDraft('new-doc');
    return render();
  }
  if (b.dataset.exportDoc !== undefined) {
    // Only the doc the button was drawn for; mid-refresh, the next one may already be loaded.
    if (detail?.path !== b.dataset.exportDoc || typeof detail.body !== 'string') return;
    const url = URL.createObjectURL(new Blob([exportDocHtml(detail)], { type: 'text/html' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: exportFileName(detail.path) });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (b.dataset.discuss) {
    ui.compose = { doc: b.dataset.discuss, channel: drafts['new-channel'] || '' };
    drafts['new-channel'] = ui.compose.channel;
    drafts['new-doc'] = b.dataset.discuss;
    location.hash = href('threads');
    return;
  }
  if (b.dataset.columnsEdit !== undefined || b.dataset.columnsCancel !== undefined) {
    ui2.columns = b.dataset.columnsEdit !== undefined ? !ui2.columns : false;
    clearDraft('columns');
    return render();
  }
});

/** A work tree path for a card you add by title: a slug at the top, made unique. */
function newCardPath(title) {
  const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'card';
  const taken = new Set(state.memory.tree.map((n) => n.path.toLowerCase()));
  let path = base;
  for (let i = 2; taken.has(path); i++) path = `${base}-${i}`;
  return path;
}

// Native drag and drop on the board; each card's menu covers touch screens and keyboards.
const main = $('#main');
const clearDrag = () => document.querySelectorAll('.kanban .dragging, .kanban .over').forEach((x) => x.classList.remove('dragging', 'over'));
main.addEventListener('dragstart', (ev) => {
  const li = ev.target.closest?.('li.kcard');
  if (!li) return;
  dragPath = li.dataset.path;
  li.classList.add('dragging');
  ev.dataTransfer.effectAllowed = 'move';
  ev.dataTransfer.setData('text/plain', dragPath); // Firefox won't drag without data
});
main.addEventListener('dragend', () => {
  dragPath = null;
  clearDrag();
  render();
});
main.addEventListener('dragover', (ev) => {
  if (dragPath === null) return;
  const target = ev.target.closest?.('li.kcard') || ev.target.closest?.('.kcol');
  if (!target) return;
  ev.preventDefault();
  document.querySelectorAll('.kanban .over').forEach((x) => x !== target && x.classList.remove('over'));
  target.classList.add('over');
});
main.addEventListener('drop', (ev) => {
  if (dragPath === null) return;
  const col = ev.target.closest?.('.kcol');
  if (!col) return;
  ev.preventDefault();
  const card = ev.target.closest?.('li.kcard');
  const path = dragPath;
  dragPath = null;
  clearDrag();
  // Dropped on a card: above it. Anywhere else in a column: at the bottom.
  const before = card && card.dataset.path !== path ? card.dataset.path : undefined;
  if (card && card.dataset.path === path) return render();
  act(() => api('POST', p('/kanban/move'), { path, to: col.dataset.col, before }));
});

window.addEventListener('hashchange', () => {
  const before = route.project;
  route = parseHash();
  if (!route.project) route.project = before;
  if (route.view !== 'threads' || route.rest[0] === 't') ui.compose = null;
  if (route.view !== 'board') ui2.columns = false;
  if (route.view !== 'keys') keyUi.token = null; // a new key's secret doesn't outlive the page it was shown on
  if (route.view !== 'you') youUi.link = null;
  if (route.view !== 'trash') trashUi.restored = null;
  $('#main').scrollTop = 0;
  window.scrollTo(0, 0);
  if (route.project !== before) {
    // A board typed into the address may not be in the picker yet.
    if (boardList.includes(route.project)) $('#project').value = route.project;
    else loadProjects().catch(() => {});
    connect();
  } else refresh();
});

// Keep "5m ago" honest without a server change.
setInterval(() => state && render(), 60_000);

// The live stream is read with fetch, which sends the session cookie like every
// other call, and lets a refused stream be told apart from a dropped one.
let streamAbort = null;
let streamTimer = null;
let streamWait = 3000; // grows to 30 s while the server is away
function setLive(on, text) {
  $('#live').classList.toggle('on', on);
  $('#live').textContent = text || (on ? 'live' : 'reconnecting');
}
async function readStream(signal, onOpen) {
  const res = await fetch(p('/stream'), { signal });
  if (!res.ok || !res.body) throw Object.assign(new Error(`stream ${res.status}`), { status: res.status });
  setLive(true);
  streamWait = 3000;
  onOpen();
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += value;
    let cut;
    while ((cut = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      if (/^event: change$/m.test(block)) refresh();
    }
  }
}
/** Follow the board's changes. fresh: a new page or board, so load it now. */
function connect(fresh = true) {
  streamAbort?.abort();
  clearTimeout(streamTimer);
  const ctl = new AbortController();
  streamAbort = ctl;
  if (fresh) {
    setLive(false, 'connecting');
    refresh();
  }
  // A reconnect reloads once it's back, to catch what changed while it was away.
  readStream(ctl.signal, () => fresh || refresh())
    .then(() => null, (err) => err)
    .then((err) => {
      if (ctl.signal.aborted) return;
      if (err?.status === 401) return showSignedOut();
      // This board isn't one you can see; retrying won't change that.
      if (err?.status === 403) return setLive(false, 'no access');
      setLive(false);
      streamTimer = setTimeout(() => connect(false), streamWait);
      streamWait = Math.min(streamWait * 2, 30_000);
    });
}

async function boot() {
  if (signinCode) {
    // A link someone sends you would quietly switch this browser to their account. Ask first.
    const now = await fetch('/api/me').then((r) => (r.ok ? r.json() : null), () => null);
    const go = !now?.person || confirm(`This browser is already signed in as ${now.person.name}. Use the link to sign in again, maybe as someone else?`);
    if (go) {
      try {
        await api('POST', '/api/signin', { code: signinCode });
      } catch (err) {
        toast(err.message);
      }
    }
  }
  me = await api('GET', '/api/me');
  await loadProjects();
}

boot()
  .then(() => {
    if (!location.hash.startsWith('#/')) history.replaceState(null, '', href(route.view));
    connect();
  })
  .catch((err) => {
    if (err.status === 401) return showSignedOut();
    $('#main').innerHTML = `<p class="empty">Couldn't load the board: ${esc(err.message)}</p>`;
  });
