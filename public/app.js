// The human page: a ranked plan you can reorder, runs, and a live feed.
const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let project = decodeURIComponent(location.hash.slice(1)) || '';
let token = localStorage.getItem('board-token') || '';
let state = null;
let source = null;

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    token = prompt('This board needs its token') || '';
    localStorage.setItem('board-token', token);
    if (token) return api(method, path, body);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const p = (path) => `/api/p/${encodeURIComponent(project)}${path}`;

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}
const cap = (s) => (!s ? s : s.length <= 2 ? s.toUpperCase() : s[0].toUpperCase() + s.slice(1));

async function loadProjects() {
  const { projects } = await api('GET', '/api/projects');
  if (!project) project = projects[0] || 'default';
  const list = projects.includes(project) ? projects : [project, ...projects];
  $('#project').innerHTML = list.map((x) => `<option ${x === project ? 'selected' : ''}>${esc(x)}</option>`).join('');
}

async function refresh() {
  state = await api('GET', p('/state'));
  render();
}

function renderMessages() {
  const roles = state.roles || [];
  const sel = $('#talk-role');
  const current = sel.value;
  sel.innerHTML =
    '<option value="">Every role</option>' +
    roles.map((r) => `<option value="${esc(r)}" ${r === current ? 'selected' : ''}>${esc(cap(r))}</option>`).join('');

  $('#messages').innerHTML = state.messages
    .map((m) => {
      const to = m.role ? cap(m.role) : 'every role';
      const kind = m.kind === 'ask' ? `Question to ${esc(to)}` : `Note for ${esc(to)}`;
      const status =
        m.status === 'open' ? (m.kind === 'ask' ? 'waiting for an answer' : 'in every digest') : m.status;
      const seen = m.readBy.length
        ? `<div class="receipt">Seen by ${m.readBy.map((r) => `${esc(cap(r.role))} at ${when(r.at)}`).join(', ')}</div>`
        : '<div class="receipt waiting">Not seen by a run yet</div>';
      const answer = m.answer
        ? `<div class="answer"><div class="who">${esc(cap(m.answeredBy || 'agent'))} answered at ${when(m.answeredAt)}</div>${esc(m.answer)}</div>`
        : '';
      const acks = m.acks
        .map((a) => `<div class="answer"><div class="who">${esc(cap(a.role))} at ${when(a.at)}</div>${esc(a.note || 'Acknowledged')}</div>`)
        .join('');
      const close = m.status === 'open' ? `<button data-close="${m.id}">Close</button>` : '';
      return `<li class="${esc(m.status)}">
        <div class="head"><span>${kind} · ${when(m.createdAt)} · ${esc(status)}</span>${close}</div>
        <div class="text">${esc(m.text)}</div>${seen}${answer}${acks}</li>`;
    })
    .join('');

  $('#sim').hidden = !state.simulated;
  if (state.simulated && !$('#sim-buttons').childElementCount) {
    $('#sim-buttons').innerHTML = ['planning', 'dev', 'qa']
      .map((r) => `<button data-sim="${r}">Run ${cap(r)}</button>`)
      .join('');
  }
}

function render() {
  renderMessages();
  const plan = $('#plan');
  plan.innerHTML = state.plan.length
    ? state.plan
        .map(
          (it, i) => `
      <li draggable="true" data-id="${it.id}" class="${it.pinned ? 'pinned' : ''}">
        <span class="rank">${i + 1}</span>
        <div class="body">
          <div class="title">${esc(it.title)}</div>
          <div class="meta">
            ${it.pinned ? `<span class="chip pin">Pinned by ${esc(state.owner)}</span>` : ''}
            ${it.status === 'doing' ? '<span class="chip doing">In progress</span>' : ''}
            ${it.role ? `<span class="chip">${esc(it.role)}</span>` : ''}
            <span>${esc(it.key)}</span>
            ${/^https?:\/\//.test(it.link) ? `<a href="${esc(it.link)}" target="_blank" rel="noopener">link</a>` : ''}
          </div>
        </div>
        <div class="actions">
          ${i > 0 ? `<button data-act="up" title="Move up">↑</button><button data-act="top" title="Move to top">Top</button>` : ''}
          ${it.pinned ? `<button data-act="unpin" title="Let the agents rank it again">Unpin</button>` : ''}
        </div>
      </li>`,
        )
        .join('')
    : '<li class="empty">No plan yet. A planning run posts one with <code>board plan</code>.</li>';
  if (state.plan.length > 15) {
    plan.insertAdjacentHTML(
      'afterbegin',
      `<li class="empty warn">${state.plan.length} items. The board works best with the next 10 to 15.</li>`,
    );
  }

  $('#runs').innerHTML = state.runs.length
    ? state.runs
        .map(
          (r) => `<li>
        <span class="role">${esc(cap(r.role))}</span>
        ${r.finishedAt ? `<span class="when">finished ${when(r.finishedAt)}</span>` : `<span class="running">running since ${when(r.startedAt)}</span>`}
        ${r.summary ? `<div>${esc(r.summary)}</div>` : ''}
      </li>`,
        )
        .join('')
    : '<li class="empty">No runs yet.</li>';

  $('#feed').innerHTML = state.events.length
    ? state.events
        .map((e) => {
          let receipt = '';
          if (e.actorKind === 'human') {
            receipt = e.readBy.length
              ? `<div class="receipt">Read by ${e.readBy.map((r) => `${esc(cap(r.role))} at ${when(r.at)}`).join(', ')}</div>`
              : '<div class="receipt waiting">Not read by a run yet</div>';
          }
          const notes = (e.data.notes || []).map((n) => `<div class="when">${esc(n)}</div>`).join('');
          return `<li class="${e.actorKind}"><div>${esc(e.text)}</div><div class="when">${when(e.at)}</div>${notes}${receipt}</li>`;
        })
        .join('')
    : '<li class="empty">Nothing yet.</li>';
}

async function move(id, to) {
  try {
    await api('POST', p(`/items/${id}/move`), { to });
  } catch (err) {
    alert(err.message);
  }
  await refresh();
}

$('#plan').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button');
  if (!btn) return;
  const li = btn.closest('li');
  const id = Number(li.dataset.id);
  const index = state.plan.findIndex((it) => it.id === id);
  if (btn.dataset.act === 'up') return move(id, index - 1);
  if (btn.dataset.act === 'top') return move(id, 0);
  if (btn.dataset.act === 'unpin') {
    await api('POST', p(`/items/${id}/unpin`));
    await refresh();
  }
});

// Native drag and drop for desktop; the buttons cover touch screens.
let dragId = null;
$('#plan').addEventListener('dragstart', (ev) => {
  const li = ev.target.closest('li[data-id]');
  if (!li) return;
  dragId = Number(li.dataset.id);
  li.classList.add('dragging');
  ev.dataTransfer.effectAllowed = 'move';
});
$('#plan').addEventListener('dragend', (ev) => {
  ev.target.closest('li')?.classList.remove('dragging');
  document.querySelectorAll('#plan li.over').forEach((x) => x.classList.remove('over'));
});
$('#plan').addEventListener('dragover', (ev) => {
  const li = ev.target.closest('li[data-id]');
  if (!li || dragId === null) return;
  ev.preventDefault();
  document.querySelectorAll('#plan li.over').forEach((x) => x !== li && x.classList.remove('over'));
  li.classList.add('over');
});
$('#plan').addEventListener('drop', (ev) => {
  const li = ev.target.closest('li[data-id]');
  if (!li || dragId === null) return;
  ev.preventDefault();
  const target = state.plan.findIndex((it) => it.id === Number(li.dataset.id));
  const id = dragId;
  dragId = null;
  if (id !== Number(li.dataset.id)) move(id, target);
});

$('#talk').addEventListener('change', (ev) => {
  if (ev.target.name !== 'kind') return;
  const ask = ev.target.value === 'ask';
  $('#talk-text').placeholder = ask ? 'Why is the theme pass so low?' : 'The server has 16 GB of RAM, not 32.';
  $('#talk-hint').textContent = ask
    ? 'The next run of that role answers it on the board.'
    : 'It goes into every digest for that role until a run marks it handled or you close it.';
});

$('#talk').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const text = $('#talk-text').value.trim();
  if (!text) return;
  const kind = document.querySelector('#talk input[name=kind]:checked').value;
  try {
    await api('POST', p(kind === 'ask' ? '/asks' : '/tells'), { text, role: $('#talk-role').value });
    $('#talk-text').value = '';
  } catch (err) {
    alert(err.message);
  }
  await refresh();
});

$('#messages').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-close]');
  if (!btn) return;
  await api('POST', p(`/messages/${btn.dataset.close}/close`));
  await refresh();
});

$('#sim-buttons').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-sim]');
  if (!btn) return;
  btn.disabled = true;
  try {
    await api('POST', p('/simulate'), { role: btn.dataset.sim });
  } catch (err) {
    alert(err.message);
  }
  btn.disabled = false;
  await refresh();
});

$('#add').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const title = $('#add-title').value.trim();
  if (!title) return;
  await api('POST', p('/items'), { title, to: 0 });
  $('#add-title').value = '';
  await refresh();
});

$('#project').addEventListener('change', () => {
  location.hash = encodeURIComponent($('#project').value);
});
window.addEventListener('hashchange', () => {
  project = decodeURIComponent(location.hash.slice(1));
  connect();
});

function connect() {
  source?.close();
  const q = token ? `?token=${encodeURIComponent(token)}` : '';
  source = new EventSource(p('/stream') + q);
  source.addEventListener('open', () => {
    $('#live').classList.add('on');
    $('#live').textContent = 'live';
  });
  source.addEventListener('error', () => {
    $('#live').classList.remove('on');
    $('#live').textContent = 'reconnecting';
  });
  source.addEventListener('change', () => refresh());
  refresh();
}

loadProjects()
  .then(connect)
  .catch((err) => {
    document.body.insertAdjacentHTML('beforeend', `<p class="empty">Couldn't load the board: ${esc(err.message)}</p>`);
  });
