const $ = (id) => document.getElementById(id);
let skew = 0;
let state = null;

const clock = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kuala_Lumpur' });
const both = (zhId, enId, text) => { $(zhId).textContent = text.zh; $(enId).textContent = text.en; };

function render(next) {
  state = next;
  skew = state.now - Date.now();
  const t = state.text;
  both('title-zh', 'title-en', t.title);
  $('title-zh').textContent = t.title.zh;
  $('title-en').textContent = t.title.en;
  both('walkin-zh', 'walkin-en', t.walkin);
  both('scan-zh', 'scan-en', t.scan);
  both('code-zh', 'code-en', t.code);
  both('entering-zh', 'entering-en', t.entering);
  both('slot-zh', 'slot-en', t.slot);
  both('closes-zh', 'closes-en', t.closesIn);
  both('next-zh', 'next-en', t.nextOpens);
  $('enter').textContent = `${t.enter.zh}\n${t.enter.en}`;

  // Walk-in panel: the QR while registration is open, the reason when it is not.
  const walkin = $('walkin');
  walkin.classList.toggle('is-closed', state.closed !== null);
  $('closed').hidden = state.closed === null;
  if (state.closed) {
    $('closed-zh').textContent = state.closed.zh;
    $('closed-en').textContent = state.closed.en;
    $('closed-sub').textContent = `${state.closed.sub.zh}  ·  ${state.closed.sub.en}`;
  } else {
    const src = `qr.svg?v=${encodeURIComponent(state.walkinKey)}`;
    if (!$('qr').src.endsWith(src)) $('qr').src = src;
    const facts = [];
    if (state.walkinEstimate !== null) facts.push([t.earliest, `<span class="time num">${clock(state.walkinEstimate)}</span>`]);
    facts.push([{ zh: '', en: '' }, `${t.maxGroup.zh} · ${t.maxGroup.en}`]);
    $('facts').replaceChildren(
      ...facts.map(([label, value]) => {
        const row = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = label.zh ? `${label.zh} ${label.en}` : '';
        const dd = document.createElement('dd');
        dd.innerHTML = value;
        row.append(...(label.zh ? [dt, dd] : [dd]));
        return row;
      }),
    );
  }

  // Check-in panel: the code only while a slot's window is open.
  const live = state.checkIn !== null;
  $('code-live').hidden = !live;
  $('code-wait').hidden = live;
  if (live) {
    $('digits').textContent = state.checkIn.code;
    $('slot-time').textContent = clock(state.checkIn.startsAt);
  } else if (state.nextCheckInOpensAt !== null) {
    $('next-time').textContent = clock(state.nextCheckInOpensAt);
  } else {
    $('next-zh').textContent = t.noMoreSlots.zh;
    $('next-en').textContent = t.noMoreSlots.en;
    $('next-time').textContent = '';
  }

  // Now entering.
  $('entering').replaceChildren(
    ...state.nowEntering.map((n) => {
      const li = document.createElement('li');
      li.textContent = `#${n}`;
      return li;
    }),
  );
  $('nobody').hidden = state.nowEntering.length > 0;
  $('nobody').textContent = `${t.nobody.zh} · ${t.nobody.en}`;
  tick();
}

function tick() {
  if (!state?.checkIn) return;
  const left = Math.max(0, state.checkIn.closesAt - (Date.now() + skew));
  const m = String(Math.floor(left / 60_000)).padStart(2, '0');
  const s = String(Math.floor((left % 60_000) / 1000)).padStart(2, '0');
  $('countdown').textContent = `${m}:${s}`;
  document.querySelector('.closes').classList.toggle('soon', left < 60_000);
}
setInterval(tick, 500);

const source = new EventSource('stream');
source.addEventListener('state', (event) => render(JSON.parse(event.data)));
