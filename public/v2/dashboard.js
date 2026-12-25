const $ = (id) => document.getElementById(id);
const TZ = 'Asia/Kuala_Lumpur';
const MIN = 60_000;
const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dayFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (ms) => hm.format(ms);

let state = null;
let offset = 0;
let selected = null;
let pinned = false;
let query = '';
const armed = new Map();
const now = () => Date.now() + offset;

const SETTING_LABELS = {
  slotMinutes: 'Slot length (min)',
  seatsPerSlot: 'Seats per slot',
  prebookSeats: 'Pre-book seats',
  maxPrebookPax: 'Biggest pre-book group',
  maxWalkinPax: 'Biggest walk-in group',
  prebookCutoffMinutes: 'Pre-booking closes (min before)',
  reconfirmLeadMinutes: 'Ask to reconfirm (min before)',
  reconfirmGraceMinutes: 'Time to reconfirm (min)',
  reminderLeadMinutes: 'Reminder (min before)',
  checkInLeadMinutes: 'Check-in opens (min before)',
  checkInGraceMinutes: 'Check-in closes (min after)',
  lateCancelMinutes: 'Late cancel (min before)',
  offerMinutes: 'Time to answer an offer (min)',
  flagStrikes: 'Flag an account after (strikes)',
  openTime: 'Opens',
  closeTime: 'Closes',
};

function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.className = 'toast'), 2800);
}

/** Posts a command. Returns { ok, result, error }. */
async function send(name, body = {}) {
  const res = await fetch(`/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401) {
    location.href = '/login';
    return { ok: false, error: 'Signed out' };
  }
  const json = await res.json().catch(() => ({}));
  return res.ok ? { ok: true, result: json.result ?? null } : { ok: false, error: json.error || 'Something went wrong' };
}

async function command(name, body = {}, done) {
  const out = await send(name, body);
  if (!out.ok) toast(out.error, true);
  else if (done) toast(done);
  return out;
}

// ---- helpers ------------------------------------------------------------------

const slotByStart = (start) => state.slots.find((s) => s.startsAt === start);
const isActive = (b) => b.status === 'booked' || b.status === 'checked_in' || b.status === 'pending';
const plural = (n, w) => (w === 'person' ? `${n} ${n === 1 ? 'person' : 'people'}` : `${n} ${w}${n === 1 ? '' : 's'}`);

function defaultSlot() {
  const by = (phase) => state.slots.find((s) => s.phase === phase);
  return (by('check_in') ?? by('running') ?? by('upcoming') ?? state.slots.at(-1))?.startsAt ?? null;
}

function canStaffCheckIn(b) {
  const s = state.settings;
  return b.status === 'booked' && now() >= b.slotStart - s.checkInLeadMinutes * MIN && now() < b.slotStart + s.slotMinutes * MIN;
}

function confirmButton(key, label, extra = '') {
  const on = armed.has(key);
  return `<button class="btn small danger${on ? ' armed' : ''}" data-confirm="${esc(key)}" ${extra} type="button">${on ? 'Sure?' : label}</button>`;
}

// ---- render -----------------------------------------------------------------------

function render() {
  if (!state) return;
  offset = state.now - Date.now();
  if (!pinned || !slotByStart(selected)) selected = defaultSlot();
  renderTop();
  renderStrip();
  renderSlots();
  renderDetail();
  renderQueue();
  renderAccounts();
  renderLog();
}

function renderTop() {
  $('day').textContent = dayFormat.format(now());
  const w = state.registration.walkin;
  const walkin = $('sw-walkin');
  walkin.className = `switch ${w.kind === 'open' ? 'on' : state.registration.walkinPaused ? '' : 'auto'}`;
  $('sw-walkin-state').textContent =
    w.kind === 'open' ? 'Open' : { manual: 'Paused', full: 'Full (auto)', before_hours: 'Not open yet', after_hours: 'Closed for today' }[w.reason];
  const prebook = $('sw-prebook');
  prebook.className = `switch ${state.registration.prebook ? 'on' : ''}`;
  $('sw-prebook-state').textContent = state.registration.prebook ? 'Open' : 'Closed';
}

function stat(label, value, sub = '', cls = '') {
  return `<div class="stat ${cls}"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
}

function renderStrip() {
  const { kiosk, stats, bookings } = state;
  const live = bookings.filter((b) => b.status === 'booked' || b.status === 'checked_in');
  const pax = (list) => list.reduce((sum, b) => sum + b.pax, 0);
  const parts = [];
  if (kiosk.checkIn) {
    parts.push(stat(`Check-in code, ${time(kiosk.checkIn.startsAt)} slot`, esc(kiosk.checkIn.code), `Door closes ${time(kiosk.checkIn.closesAt)}`, 'code'));
  } else if (kiosk.nextCheckInOpensAt) {
    parts.push(stat('Next check-in opens', time(kiosk.nextCheckInOpensAt), 'The code appears here and on the iPad', 'code'));
  } else {
    parts.push(stat('Check-in', 'Done', 'No more slots today', 'code'));
  }
  parts.push(stat('Today', `${pax(live.filter((b) => b.status === 'checked_in'))} / ${pax(live)}`, 'people checked in / booked'));
  parts.push(stat('Walk-ins, last 10 min', `${stats.recentGroups}<span class="u">${stats.recentGroups === 1 ? 'group' : 'groups'}</span>`, plural(stats.recentPax, 'person')));
  const rate = stats.noShowRate;
  const high = rate !== null && stats.decided >= 3 && rate >= 0.3;
  parts.push(stat('Walk-in no-show rate', rate === null ? '-' : `${Math.round(rate * 100)}%`, rate === null ? 'No walk-ins decided yet' : `${stats.noShows} of ${stats.decided} decided`, high ? 'warn' : ''));
  parts.push(`<button class="stat link" data-open="link" type="button"><div class="label">Walk-in link</div><div class="value small">Show / rotate</div><div class="sub">iPad QR follows it</div></button>`);
  $('strip').innerHTML = parts.join('');
}

const PHASE = { upcoming: '', check_in: 'Check-in', running: 'Running', done: 'Done' };

function renderSlots() {
  const s = state.settings;
  const walkSeats = s.seatsPerSlot - s.prebookSeats;
  $('slots').innerHTML = state.slots
    .map((slot) => {
      const pre = slot.held.prebook;
      const walk = slot.held.other;
      const pct = (n, of) => (of > 0 ? Math.min(100, Math.round((n / of) * 100)) : 0);
      const full = slot.openCapacity === 0;
      return `<li><button class="slot ${slot.phase}${slot.startsAt === selected ? ' selected' : ''}" data-slot="${slot.startsAt}" type="button">
        <span class="t num">${time(slot.startsAt)}</span>
        <span class="bars">
          <span class="bar"><span class="track"><span class="fill" style="width:${pct(pre, s.prebookSeats)}%"></span></span><span class="num">${pre}/${s.prebookSeats}</span></span>
          <span class="bar"><span class="track"><span class="fill walk${full ? ' full' : ''}" style="width:${pct(walk, walkSeats)}%"></span></span><span class="num">${walk}/${walkSeats}</span></span>
        </span>
        <span class="tag ${slot.phase}">${PHASE[slot.phase] || (full ? 'Full' : '')}</span>
      </button></li>`;
    })
    .join('');
}

const SRC = { prebook: 'Pre-book', walkin: 'Walk-in', manual: 'Manual' };
const STATUS = { pending: 'Unconfirmed', booked: 'Waiting', checked_in: 'Checked in', no_show: 'No-show', cancelled: 'Cancelled', released: 'Released' };

function bookingRow(b, showSlot) {
  const slot = slotByStart(b.slotStart);
  const acts = [];
  if (canStaffCheckIn(b)) acts.push(`<button class="btn small" data-act="check-in" data-id="${b.id}" type="button">Check in</button>`);
  if (b.status === 'booked') acts.push(confirmButton(`no-show:${b.id}`, 'No-show', `data-act="no-show" data-id="${b.id}"`));
  if (b.status === 'booked' || b.status === 'pending') acts.push(confirmButton(`cancel:${b.id}`, 'Cancel', `data-act="cancel" data-id="${b.id}"`));
  if (b.status === 'no_show' && !b.restored && slot && slot.phase !== 'done')
    acts.push(`<button class="btn small" data-act="restore" data-id="${b.id}" type="button">Restore</button>`);
  if (b.hasTelegram && b.blocked) acts.push(`<button class="btn small" data-act="unblock" data-id="${b.id}" type="button">Unblock</button>`);
  else if (b.hasTelegram) acts.push(confirmButton(`block:${b.id}`, 'Block', `data-act="block" data-id="${b.id}"`));
  const flagged = b.strikes >= state.settings.flagStrikes;
  const mark = b.blocked
    ? ' <span class="tag blocked">Blocked</span>'
    : b.strikes > 0
      ? ` <span class="tag strike${flagged ? ' flagged' : ''}" title="No-shows, late cancels and missed reconfirms on this Telegram account">&#9873; ${b.strikes}</span>`
      : '';
  const meta = [showSlot ? time(b.slotStart) : null, b.phone, b.restored ? 'restored' : null].filter(Boolean).join(' · ');
  return `<tr class="${isActive(b) ? '' : 'dim'}">
    <td class="n">${b.number === null ? '-' : `#${b.number}`}</td>
    <td><div class="who">${esc(b.leaderName)}${mark}</div><div class="meta">${esc(meta)}</div></td>
    <td class="num">${b.pax}</td>
    <td><span class="tag src-${b.source}">${SRC[b.source]}</span>${b.hasTelegram ? '' : ' <span class="tag notg">no Telegram</span>'}</td>
    <td><span class="tag s-${b.status}">${STATUS[b.status]}</span></td>
    <td class="acts">${acts.join('')}</td>
  </tr>`;
}

function renderDetail() {
  const q = query.trim().toLowerCase();
  let list;
  if (q) {
    list = state.bookings.filter((b) => `#${b.number} ${b.leaderName} ${b.phone ?? ''}`.toLowerCase().includes(q));
    $('detail-title').textContent = `Search: ${list.length} found`;
    $('detail-sub').innerHTML = '';
  } else {
    list = state.bookings.filter((b) => b.slotStart === selected);
    const slot = slotByStart(selected);
    $('detail-title').textContent = slot ? `${time(slot.startsAt)} slot` : 'Bookings';
    if (slot) {
      const live = list.filter((b) => b.status === 'booked' || b.status === 'checked_in');
      const waiting = live.filter((b) => b.status === 'booked').reduce((n, b) => n + b.pax, 0);
      $('detail-sub').innerHTML = [
        `<span class="tag ${slot.phase}">${PHASE[slot.phase] || 'Upcoming'}</span>`,
        `<span>Checked in <strong>${slot.checkedInPax}</strong> of <strong>${slot.bookedPax}</strong></span>`,
        `<span>Still waiting <strong>${waiting}</strong></span>`,
        `<span>Open seats <strong>${slot.openCapacity}</strong></span>`,
        slot.code ? `<span>Code <strong>${esc(slot.code)}</strong></span>` : '',
        slot.started ? '<span>Started early, no more walk-ins</span>' : '',
        now() < slot.startsAt && !slot.started ? `<button class="btn small" data-act="start-slot" data-slot-start="${slot.startsAt}" type="button">Start now</button>` : '',
      ].join('');
    }
  }
  list = [...list].sort((a, b) => Number(!isActive(a)) - Number(!isActive(b)) || (a.number ?? 1e9) - (b.number ?? 1e9) || a.id - b.id);
  $('bookings').innerHTML = list.length
    ? `<table><thead><tr><th>#</th><th>Guest</th><th>Pax</th><th>Type</th><th>Status</th><th></th></tr></thead><tbody>${list.map((b) => bookingRow(b, Boolean(q))).join('')}</tbody></table>`
    : `<p class="empty">${q ? 'No booking matches.' : 'No bookings in this slot yet.'}</p>`;
}

function renderQueue() {
  const standby = new Set(state.standby);
  const offers = new Map(state.offers.map((o) => [o.bookingId, o]));
  const waiting = state.bookings
    .filter((b) => (b.source === 'walkin' || b.source === 'manual') && b.status === 'booked' && b.slotStart + state.settings.slotMinutes * MIN > now())
    .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  $('queue-count').textContent = waiting.length ? plural(waiting.length, 'group') : '';
  $('queue').innerHTML = waiting.length
    ? waiting
        .map((b) => {
          const offer = offers.get(b.id);
          const left = offer ? Math.max(0, Math.ceil((offer.expiresAt - now()) / MIN)) : 0;
          return `<li>
            <span class="n">#${b.number}</span>
            <span>${esc(b.leaderName)} <span class="meta">${b.pax} pax${b.source === 'manual' ? ' <span class="tag src-manual">added by reception</span>' : ''}${standby.has(b.id) ? ' <span class="tag standby">standby</span>' : ''}${b.hasTelegram ? '' : ' <span class="tag notg">no Telegram</span>'}</span></span>
            <span class="est num">${time(b.slotStart)}</span>
            ${offer ? `<span class="offer">Offered ${time(offer.slotStart)}, ${left} min to answer</span>` : ''}
          </li>`;
        })
        .join('')
    : '<li class="empty" style="display:block">Nobody waiting.</li>';
}

function renderAccounts() {
  const list = state.accounts;
  $('accounts-count').textContent = list.length ? plural(list.length, 'account') : '';
  $('accounts').innerHTML = list.length
    ? list
        .map((a) => {
          const parts = [
            a.noShows ? plural(a.noShows, 'no-show') : null,
            a.lateCancels ? plural(a.lateCancels, 'late cancel') : null,
            a.missedReconfirms ? `${a.missedReconfirms} missed reconfirm${a.missedReconfirms === 1 ? '' : 's'}` : null,
          ].filter(Boolean);
          const action = a.blocked
            ? `<button class="btn small" data-act="unblock" data-id="${a.ref}" type="button">Unblock</button>`
            : confirmButton(`block:${a.ref}`, 'Block', `data-act="block" data-id="${a.ref}"`);
          return `<li><span>${esc(a.name)} ${a.blocked ? '<span class="tag blocked">Blocked</span>' : `<span class="tag strike flagged">&#9873; ${a.strikes}</span>`}<span class="meta">${esc(parts.join(', ') || 'no strikes')}</span></span>${action}</li>`;
        })
        .join('')
    : '<li class="empty" style="display:block">None. Accounts show here after a few no-shows or late cancels.</li>';
}

function renderLog() {
  $('log').innerHTML = state.events.slice(0, 60).map((e) => `<li><time>${time(e.at)}</time><span>${esc(e.message)}</span></li>`).join('') || '<li class="empty" style="display:block">Nothing yet.</li>';
}

// ---- dialogs ---------------------------------------------------------------------------

function openDialog(name) {
  if (name === 'settings') fillSettings();
  if (name === 'link') $('link-url').value = `${location.origin}${state.walkinPath}`;
  const dlg = $(`dlg-${name}`);
  dlg.querySelectorAll('[data-error]').forEach((el) => (el.hidden = true));
  dlg.showModal();
}

function fillSettings() {
  $('settings-grid').innerHTML = Object.entries(SETTING_LABELS)
    .map(([key, label]) => {
      const clock = key === 'openTime' || key === 'closeTime';
      return `<label class="field"><span>${label}</span><input class="input" name="${key}" type="${clock ? 'time' : 'number'}" ${clock ? '' : 'min="0"'} value="${esc(state.settings[key])}" required></label>`;
    })
    .join('');
}

function wireForm(id, name, body, success) {
  const form = $(id);
  form.addEventListener('submit', async (event) => {
    if (event.submitter?.value === 'cancel') return;
    event.preventDefault();
    const out = await send(name, body(new FormData(form)));
    const error = form.querySelector('[data-error]');
    if (!out.ok) {
      error.textContent = out.error;
      error.hidden = false;
      return;
    }
    error.hidden = true;
    form.closest('dialog').close();
    form.reset();
    const message = typeof success === 'function' ? success(out.result) : success;
    if (message) toast(message);
  });
}

wireForm('form-add', 'add', (f) => ({ leaderName: f.get('leaderName'), pax: Number(f.get('pax')), phone: f.get('phone') || null, admit: f.get('admit') === 'on' }), showAdded);

function showAdded(added) {
  const link = `${location.origin}/b/${added.accessToken}`;
  $('added-number').textContent = `#${added.number}`;
  $('added-who').textContent = `${added.name}, ${plural(added.pax, 'person')}`;
  $('added-slot').textContent = time(added.slotStart);
  $('added-status').textContent = added.admitted ? 'Checked in, admitted now' : 'Waiting';
  $('added-note').textContent = added.admitted
    ? 'This guest is already checked in. No message is sent.'
    : `No message is sent to this guest. Tell them #${added.number} and ${time(added.slotStart)}, and to watch the numbers on the reception screen. Reception checks them in at the door.`;
  $('added-qr').src = `/api/qr/${added.id}?v=${Date.now()}`;
  $('added-link').value = link;
  $('dlg-added').showModal();
  return null;
}
wireForm('form-broadcast', 'broadcast', (f) => ({ text: f.get('text') }), (r) => `Sent to ${plural(r.sent, 'group')}`);
wireForm('form-settings', 'settings', (f) => Object.fromEntries([...f.entries()]), 'Settings saved');

// ---- events ------------------------------------------------------------------------------

document.addEventListener('click', async (event) => {
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.slot) {
    selected = Number(target.dataset.slot);
    pinned = true;
    query = '';
    $('search').value = '';
    return render();
  }
  if (target.dataset.act === 'start-slot') return command('start-slot', { slotStart: Number(target.dataset.slotStart) }, 'Slot started');
  if (target.dataset.open) return openDialog(target.dataset.open);
  if (target.dataset.confirm) {
    const key = target.dataset.confirm;
    if (armed.has(key)) {
      clearTimeout(armed.get(key));
      armed.delete(key);
      await command(target.dataset.act, { id: Number(target.dataset.id) }, 'Done');
    } else {
      armed.set(key, setTimeout(() => (armed.delete(key), render()), 3000));
    }
    return render();
  }
  if (target.dataset.act) return void (await command(target.dataset.act, { id: Number(target.dataset.id) }, 'Done'));
});

$('search').addEventListener('input', (event) => {
  query = event.target.value;
  renderDetail();
});
$('sw-walkin').addEventListener('click', () => command('registration', { kind: 'walkin', open: state.registration.walkinPaused }, state.registration.walkinPaused ? 'Walk-in opened' : 'Walk-in paused'));
$('sw-prebook').addEventListener('click', () => command('registration', { kind: 'prebook', open: !state.registration.prebook }, state.registration.prebook ? 'Pre-booking closed' : 'Pre-booking opened'));
$('added-done').addEventListener('click', () => $('dlg-added').close());
$('added-copy').addEventListener('click', async () => {
  await navigator.clipboard?.writeText($('added-link').value).catch(() => {});
  toast('Link copied');
});
$('link-copy').addEventListener('click', async () => {
  await navigator.clipboard?.writeText($('link-url').value).catch(() => {});
  toast('Link copied');
});
$('link-rotate').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (!button.classList.contains('armed')) {
    button.classList.add('armed');
    button.textContent = 'Sure? The old link stops working';
    setTimeout(() => {
      button.classList.remove('armed');
      button.textContent = 'Rotate link';
    }, 4000);
    return;
  }
  button.classList.remove('armed');
  button.textContent = 'Rotate link';
  const out = await command('rotate-link', {}, 'Walk-in link rotated');
  if (out.ok) setTimeout(() => ($('link-url').value = `${location.origin}${state.walkinPath}`), 300);
});

setInterval(() => {
  if (state) $('clock').textContent = time(now());
}, 1000);

const source = new EventSource('/api/stream');
source.addEventListener('state', (event) => {
  state = JSON.parse(event.data);
  render();
  $('clock').textContent = time(now());
});
