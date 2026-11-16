const $ = (id) => document.getElementById(id);
const CIRCUMFERENCE = 2 * Math.PI * 44;
const WINDOW_MS = 30_000;
const base = location.pathname.replace(/\/$/, '');

let state = null;
let offset = 0;

function waitRange(minutes) {
  if (minutes < 10) return 'Under 10 min';
  const low = Math.floor(minutes / 10) * 10;
  return `${low}-${low + 10} min`;
}

function render() {
  if (!state) return;
  const { text, registration } = state;
  $('title').textContent = text.title;
  $('calling-label').textContent = text.nowCalling;
  $('calling').innerHTML = state.nowCalling.length
    ? state.nowCalling.map((n) => `<span>#${n}</span>`).join('')
    : '<span class="none">-</span>';

  const open = registration.kind === 'open';
  $('code-wrap').hidden = !open;
  $('closed').hidden = open;
  $('foot').hidden = !open;

  if (open) {
    $('code').innerHTML = [...state.code.code].map((d) => `<span>${d}</span>`).join('');
    $('steps').innerHTML = text.steps.map((s) => `<li>${s}</li>`).join('');
  } else {
    $('closed-title').textContent = state.closed.title;
    $('closed-sub').textContent = state.closed.sub;
  }

  const minutes = state.joinEta === null ? null : Math.max(0, Math.round((state.joinEta - state.now) / 60_000));
  $('wait').hidden = !open || minutes === null;
  $('wait-label').textContent = text.wait;
  if (minutes !== null) $('wait-value').textContent = waitRange(minutes);
}

function tick() {
  if (state?.code) {
    const left = Math.max(0, state.code.expiresAt - (Date.now() + offset));
    const ring = $('ring');
    ring.style.strokeDashoffset = String(CIRCUMFERENCE * (1 - left / WINDOW_MS));
    ring.classList.toggle('low', left < 5_000);
    $('seconds').textContent = String(Math.ceil(left / 1000));
  }
  requestAnimationFrame(tick);
}

function connect() {
  const source = new EventSource(`${base}/stream`);
  source.addEventListener('state', (event) => {
    state = JSON.parse(event.data);
    offset = state.now - Date.now();
    render();
  });
}

$('qr').src = `${base}/qr.svg`;
connect();
requestAnimationFrame(tick);
