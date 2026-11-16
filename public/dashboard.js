const $ = (id) => document.getElementById(id);
const TZ = 'Asia/Kuala_Lumpur';
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dayFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let state = null;
let offset = 0;
let selection = null;
let settingsDirty = false;
let dragging = null;
let renaming = null;
const armed = new Map();

const now = () => Date.now() + offset;
const minutesSince = (ms) => Math.max(0, Math.floor((now() - ms) / 60_000));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.className = 'toast'), 2600);
}

async function command(name, body = {}) {
  const res = await fetch(`/api/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    location.href = '/login';
    return null;
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    toast(json.error || 'Something went wrong', true);
    return null;
  }
  return json.result ?? true;
}

function selectedIds() {
  const waiting = new Set(state.waiting.map((g) => g.id));
  const ids = selection ?? new Set(state.proposalIds);
  return [...ids].filter((id) => waiting.has(id));
}

function selectedPax() {
  const ids = new Set(selectedIds());
  return state.waiting.filter((g) => ids.has(g.id)).reduce((sum, g) => sum + g.pax, 0);
}

function confirmButton(key, label, confirmLabel, extra = '') {
  const isArmed = armed.has(key);
  return `<button class="btn small danger${isArmed ? ' armed' : ''}" data-confirm="${key}" ${extra} type="button">${isArmed ? confirmLabel : label}</button>`;
}

function renderHeader() {
  const { registration, settings, queueBatches, capacity } = state;
  $('day').textContent = dayFormat.format(state.now);

  const ratio = capacity === 0 ? 1 : queueBatches / capacity;
  const level = queueBatches >= capacity ? 'bad' : ratio >= 0.8 ? 'warn' : '';
  $('meter').className = `meter ${level}`;
  $('meter').innerHTML = `
    <div class="meter-bar"><div class="meter-fill" style="width:${Math.min(100, ratio * 100)}%"></div></div>
    <span class="meter-text num">Queue <b>${plural(queueBatches, 'tour')}</b> · <b>${capacity}</b> left today</span>`;

  const pill = {
    open: ['ok', 'Registration open'],
    full: ['bad', 'Full'],
    manual: ['warn', 'Registration closed'],
    before_hours: ['muted', `Opens at ${settings.openTime}`],
    after_hours: ['muted', 'Closed for today'],
  }[registration.kind === 'open' ? 'open' : registration.reason];
  $('registration').innerHTML = `<span class="pill ${pill[0]}">${pill[1]}</span>`;

  const toggle = $('toggle-registration');
  const reason = registration.kind === 'closed' ? registration.reason : null;
  toggle.hidden = reason === 'after_hours';
  toggle.textContent = registration.kind === 'open' ? 'Close registration' : reason === 'before_hours' ? 'Open now' : 'Open registration';
  toggle.dataset.open = registration.kind === 'open' ? 'false' : 'true';

  const banner = $('reopen');
  banner.hidden = state.reopenBatches === null;
  if (state.reopenBatches !== null) {
    banner.innerHTML = `<span>Room for ${plural(state.reopenBatches, 'more tour')} opened up.</span><span class="spacer"></span>
      <button class="btn primary small" data-action="reopen" type="button">Reopen registration</button>`;
  }
  $('served').textContent = `Served ${plural(state.served.groups, 'group')} · ${state.served.pax} pax`;
}

function chip(g, action = '') {
  return `<span class="chip"><b class="num">#${g.number}</b><span class="who" title="${esc(g.leaderName)}">${esc(g.leaderName)} · ${g.pax}</span>${
    g.phone ? `<span class="phone num">${esc(g.phone)}</span>` : ''
  }${action}</span>`;
}

function renderSlots() {
  const tourMs = state.settings.tourMinutes * 60_000;
  const picked = selectedIds();
  const numbers = state.waiting.filter((g) => picked.includes(g.id)).map((g) => `#${g.number}`);
  $('slots').innerHTML = state.slots
    .map(({ facilitator, batch }) => {
      const name =
        renaming?.id === facilitator.id
          ? `<input class="input slot-name-input" data-rename="${facilitator.id}" maxlength="40" value="${esc(renaming.value)}" aria-label="Facilitator name">`
          : `<button class="slot-name" data-action="rename" data-id="${facilitator.id}" title="Rename" type="button">${esc(facilitator.name)}</button>`;
      if (!batch) {
        const removable = state.slots.length > 1;
        return `<div class="slot">${name}<span class="slot-state">Free</span><span class="slot-groups">${
          removable
            ? confirmButton(`facilitator-remove:${facilitator.id}`, 'Remove', 'Confirm', `data-action="facilitator-remove" data-id="${facilitator.id}"`)
            : ''
        }</span>
          <button class="btn primary" data-action="call" data-id="${facilitator.id}" ${picked.length ? '' : 'disabled'} type="button">${
            picked.length ? `Call ${numbers.join(' ')}` : 'Call'
          }</button></div>`;
      }
      if (batch.status === 'called') {
        const groups = batch.groups
          .filter((g) => g.status === 'called')
          .map((g) => chip(g, confirmButton(`no-show:${g.id}`, 'No-show', 'Confirm', `data-action="no-show" data-id="${g.id}"`)))
          .join('');
        return `<div class="slot called">${name}<span class="slot-state">Called ${minutesSince(batch.calledAt)} min ago</span>
          <span class="slot-groups">${groups}</span>
          <button class="btn primary" data-action="start" data-id="${batch.id}" type="button">Start tour</button></div>`;
      }
      const elapsed = now() - batch.startedAt;
      const over = Math.floor((elapsed - tourMs) / 60_000);
      const status = over > 0 ? `${over} min over` : `On tour ${minutesSince(batch.startedAt)} min`;
      return `<div class="slot touring${over > 0 ? ' overrun' : ''}">${name}
        <span class="slot-state">${status}<span class="progress"><span style="width:${Math.min(100, (elapsed / tourMs) * 100)}%"></span></span></span>
        <span class="slot-groups">${batch.groups.map((g) => chip(g)).join('')}</span>
        <button class="btn" data-action="back" data-id="${batch.id}" type="button">Back</button></div>`;
    })
    .join('');
}

function renderQueue() {
  const waiting = state.waiting;
  const pax = waiting.reduce((sum, g) => sum + g.pax, 0);
  $('queue-count').textContent = waiting.length ? `${plural(waiting.length, 'group')} · ${pax} pax` : '';

  const picked = new Set(selectedIds());
  const total = selectedPax();
  const threshold = state.settings.batchThreshold;
  const summary = $('selection');
  summary.className = `select-summary num${total > threshold ? ' over' : ''}`;
  summary.innerHTML = picked.size ? `Selected <b>${total} / ${threshold}</b> pax${total > threshold ? ' · over batch size' : ''}` : '';
  $('reset-selection').hidden = selection === null;

  if (waiting.length === 0) {
    $('queue').innerHTML = '<li class="empty">No one waiting</li>';
    return;
  }
  $('queue').innerHTML = batches()
    .map((groups, index) => {
      const lead = groups[0];
      const batchPax = groups.reduce((sum, g) => sum + g.pax, 0);
      const pinned = lead.bundle !== null;
      const when = lead.eta === null ? 'Past today’s capacity' : lead.eta <= now() + 60_000 ? 'Now' : `~${clock.format(lead.eta)}`;
      const rows = groups
        .map(
          (g) => `<div class="row${picked.has(g.id) ? ' selected' : ''}" draggable="true" data-group="${g.id}">
      <span class="grip" aria-hidden="true"></span>
      <input type="checkbox" data-select="${g.id}" ${picked.has(g.id) ? 'checked' : ''} aria-label="Select #${g.number}">
      <span class="number num">#${g.number}</span>
      <span class="name">${esc(g.leaderName)}${g.phone ? `<small class="num">${esc(g.phone)}</small>` : ''}</span>
      <span>${g.chatId === null ? '<span class="tag">No Telegram</span>' : ''}</span>
      <span class="pax num">${g.pax} pax</span>
      ${confirmButton(`remove:${g.id}`, 'Remove', 'Confirm', `data-action="remove" data-id="${g.id}"`)}
    </div>`,
        )
        .join('');
      return `<li class="batch${pinned ? ' pinned' : ''}" data-batch="${index}">
        <div class="batch-label" data-select-batch="${index}">
          <span>${index === 0 ? 'Next batch' : `Batch ${index + 1}`}</span>
          <span class="num${batchPax > state.settings.batchThreshold ? ' over' : ''}">${batchPax} pax</span>
          ${pinned ? `<button class="btn small" data-action="unpin" data-id="${lead.id}" type="button">Unpin</button>` : ''}
          <span class="spacer"></span>
          <span class="num">${when}</span>
        </div>${rows}</li>`;
    })
    .join('');
}

function batches() {
  const list = [];
  for (const g of state.waiting) (list[g.batchIndex] ??= []).push(g);
  return list;
}

function renderMissed() {
  $('missed-panel').hidden = state.missed.length === 0;
  $('missed').innerHTML = state.missed
    .map(
      (g) => `<li class="row missed">
      <span class="number num">#${g.number}</span>
      <span class="name">${esc(g.leaderName)}${g.phone ? `<small class="num">${esc(g.phone)}</small>` : ''}</span>
      <span class="pax num">${g.pax} pax</span>
      <button class="btn small" data-action="restore" data-id="${g.id}" type="button">Skip to front</button>
      ${confirmButton(`remove:${g.id}`, 'Remove', 'Confirm', `data-action="remove" data-id="${g.id}"`)}
    </li>`,
    )
    .join('');
}

function renderSide() {
  const form = $('settings-form');
  if (!settingsDirty) {
    for (const [key, value] of Object.entries(state.settings)) {
      if (form.elements[key] && document.activeElement !== form.elements[key]) form.elements[key].value = value;
    }
  }
  const link = $('kiosk-link');
  link.href = state.kioskPath;
  link.textContent = `Kiosk screen: ${location.origin}${state.kioskPath}`;

  const called = state.slots.flatMap((s) => (s.batch?.status === 'called' ? s.batch.groups : []));
  const reach = [...state.waiting, ...called].filter((g) => g.chatId !== null).length;
  const send = $('broadcast-send');
  send.textContent = `Send to ${plural(reach, 'group')}`;
  $('broadcast-reach').textContent = plural(reach, 'group');
  send.disabled = reach === 0;

  $('log').innerHTML = state.events.length
    ? state.events
        .map(
          (e) => `<li><time class="num">${clock.format(e.at)}</time><span>${esc(e.message)}</span>
            <span class="cap num" title="Tours needed / tours left">${e.queueBatches}/${e.capacity}</span></li>`,
        )
        .join('')
    : '<li class="empty" style="display:block">Nothing yet today</li>';
}

function render() {
  if (!state || dragging) return;
  renderHeader();
  if (!renaming) renderSlots();
  renderQueue();
  renderMissed();
  renderSide();
}

document.addEventListener('click', async (event) => {
  const tab = event.target.closest('[data-tab]');
  if (tab) {
    for (const t of document.querySelectorAll('[data-tab]')) t.setAttribute('aria-selected', String(t === tab));
    for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== tab.dataset.tab;
    return;
  }

  const button = event.target.closest('button[data-action], button[data-confirm]');
  if (!button) return;
  const key = button.dataset.confirm;
  if (key && !armed.has(key)) {
    armed.set(key, setTimeout(() => {
      armed.delete(key);
      render();
    }, 5000));
    render();
    return;
  }
  if (key) {
    clearTimeout(armed.get(key));
    armed.delete(key);
  }

  const id = Number(button.dataset.id);
  if (button.dataset.action === 'rename') {
    const facilitator = state.slots.find((s) => s.facilitator.id === id).facilitator;
    startRename(facilitator.id, facilitator.name);
    return;
  }
  button.disabled = true;
  switch (button.dataset.action) {
    case 'call':
      if (await command('call', { facilitatorId: id, groupIds: selectedIds() })) selection = null;
      break;
    case 'unpin':
      await command('unpin', { groupId: id });
      break;
    case 'facilitator-add': {
      const added = await command('facilitator-add');
      if (added) startRename(added.id, added.name);
      break;
    }
    case 'facilitator-remove':
      await command('facilitator-remove', { id });
      break;
    case 'start':
      await command('start', { batchId: id });
      break;
    case 'back':
      await command('back', { batchId: id });
      break;
    case 'no-show':
      await command('no-show', { groupId: id });
      break;
    case 'restore':
      await command('restore', { groupId: id });
      break;
    case 'remove':
      await command('remove', { groupId: id });
      break;
    case 'reopen':
      await command('registration', { open: true });
      break;
  }
  button.disabled = false;
  render();
});

function startRename(id, value) {
  renaming = { id, value };
  renderSlots();
  const input = document.querySelector('[data-rename]');
  input.focus();
  input.select();
}

async function finishRename(save) {
  if (!renaming) return;
  const { id, value } = renaming;
  const current = state.slots.find((s) => s.facilitator.id === id)?.facilitator;
  const name = value.trim();
  if (save && current && name && name !== current.name) {
    await command('facilitator-rename', { id, name });
  }
  renaming = null;
  render();
}

$('slots').addEventListener('input', (event) => {
  if (event.target.matches('[data-rename]')) renaming.value = event.target.value;
});
$('slots').addEventListener('keydown', (event) => {
  if (!event.target.matches('[data-rename]')) return;
  if (event.key === 'Enter') event.target.blur();
  if (event.key === 'Escape') {
    renaming = null;
    render();
  }
});
$('slots').addEventListener('focusout', (event) => {
  if (event.target.matches('[data-rename]')) finishRename(true);
});

$('queue').addEventListener('click', (event) => {
  const label = event.target.closest('[data-select-batch]');
  if (!label || event.target.closest('button')) return;
  selection = new Set(batches()[Number(label.dataset.selectBatch)].map((g) => g.id));
  render();
});

const batchOf = (id) => state.waiting.find((g) => g.id === id)?.batchIndex;

function clearDropTarget() {
  for (const el of document.querySelectorAll('.batch.drop')) el.classList.remove('drop');
}

$('queue').addEventListener('dragstart', (event) => {
  const row = event.target.closest('[data-group]');
  if (!row) return;
  dragging = Number(row.dataset.group);
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', String(dragging));
  requestAnimationFrame(() => row.classList.add('dragging'));
});

$('queue').addEventListener('dragover', (event) => {
  const batch = event.target.closest('[data-batch]');
  if (dragging === null || !batch || Number(batch.dataset.batch) === batchOf(dragging)) {
    clearDropTarget();
    return;
  }
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  if (!batch.classList.contains('drop')) {
    clearDropTarget();
    batch.classList.add('drop');
  }
});

$('queue').addEventListener('drop', async (event) => {
  const batch = event.target.closest('[data-batch]');
  const groupId = dragging;
  if (groupId === null || !batch) return;
  event.preventDefault();
  const target = batches()[Number(batch.dataset.batch)][0];
  dragging = null;
  if (await command('move', { groupId, targetId: target.id })) selection = null;
  render();
});

$('queue').addEventListener('dragend', () => {
  dragging = null;
  render();
});

document.addEventListener('change', (event) => {
  const box = event.target.closest('[data-select]');
  if (!box) return;
  const ids = new Set(selectedIds());
  const id = Number(box.dataset.select);
  box.checked ? ids.add(id) : ids.delete(id);
  selection = ids;
  render();
});

$('reset-selection').addEventListener('click', () => {
  selection = null;
  render();
});

$('toggle-registration').addEventListener('click', async (event) => {
  await command('registration', { open: event.currentTarget.dataset.open === 'true' });
});

$('add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  if (await command('add', { ...data, pax: Number(data.pax) })) {
    form.reset();
    toast(`${data.leaderName} added to the queue`);
  }
});

$('broadcast-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const result = await command('broadcast', { text: form.elements.text.value });
  if (result) {
    form.reset();
    toast(`Sent to ${plural(result.sent, 'group')}`);
  }
});

$('settings-form').addEventListener('input', () => (settingsDirty = true));
$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget));
  const body = {};
  for (const [key, value] of Object.entries(data)) body[key] = key.endsWith('Time') ? value : Number(value);
  if (await command('settings', body)) {
    settingsDirty = false;
    toast('Settings saved');
    render();
  }
});

function connect() {
  const source = new EventSource('/api/stream');
  source.addEventListener('state', (event) => {
    state = JSON.parse(event.data);
    offset = state.now - Date.now();
    $('offline').hidden = true;
    render();
  });
  source.onerror = async () => {
    $('offline').hidden = false;
    const res = await fetch('/api/state').catch(() => null);
    if (res?.status === 401) location.href = '/login';
  };
}

connect();
