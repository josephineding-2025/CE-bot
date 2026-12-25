import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { BookingService, openBookingDatabase } from '../src/bookings.ts';
import { createDashboardApp } from '../src/dashweb.ts';
import { atClock } from '../src/time.ts';

const DAY = '2026-11-20';
const at = (hhmm: string) => atClock(DAY, hhmm);

function setup(start = at('17:00')) {
  let now = start;
  const sent: { chatId: number; text: string }[] = [];
  const service = new BookingService(openBookingDatabase(':memory:'), { send: (chatId, text) => sent.push({ chatId, text }) }, 'test-secret', () => now);
  const app = createDashboardApp({ service, password: 'letmein', cookieSecret: 'cookie', kioskToken: 'kiosk-tok', publicDir: resolve(import.meta.dirname, '../public'), clock: () => now });
  const login = async () => {
    const res = await app.request('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=letmein' });
    return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  };
  const call = async (cookie: string, command: string, body: object = {}) => {
    const res = await app.request(`/api/${command}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const state = async (cookie: string) => (await (await app.request('/api/state', { headers: { cookie } })).json()) as Record<string, any>;
  const guest = (chatId: number, pax: number) => {
    const made = service.walkin({ leaderName: `Guest ${chatId}`, pax });
    assert.ok(made.ok);
    const linked = service.linkTelegram(made.booking.accessToken, chatId);
    assert.ok(linked.ok);
    return linked.booking;
  };
  return { app, service, login, call, state, guest, sent, setNow: (ms: number) => (now = ms) };
}

describe('dashboard access', () => {
  test('everything needs the password', async () => {
    const { app } = setup();
    assert.equal((await app.request('/api/state')).status, 401);
    assert.equal((await app.request('/api/anything', { method: 'POST' })).status, 401);
    const home = await app.request('/');
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/login');
  });

  test('a wrong password is turned away and the right one opens the page', async () => {
    const { app, login } = setup();
    const bad = await app.request('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=nope' });
    assert.equal(bad.headers.get('location'), '/login?error=1');
    const cookie = await login();
    const page = await app.request('/', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Reception/);
  });

  test('the page assets are served, and nothing else in the folder', async () => {
    const { app } = setup();
    assert.equal((await app.request('/dash/dashboard.js')).status, 200);
    assert.equal((await app.request('/dash/login.html')).status, 404);
    assert.equal((await app.request('/dash/..%2Fkiosk.html')).status, 404);
  });
});

describe('dashboard state', () => {
  test('lists the day with seat use, standby and stats, and keeps private links out', async () => {
    const t = setup(at('17:30'));
    const cookie = await t.login();
    const a = t.guest(1, 6);
    t.guest(2, 6);
    const state = await t.state(cookie);
    assert.equal(state.day, DAY);
    assert.equal(state.bookings.length, 2);
    assert.equal(state.slots.length, 21);
    const slot = state.slots.find((s: any) => s.startsAt === a.slotStart);
    assert.equal(slot.held.other, 12); // past the cutoff, unsold pre-book seats are open to walk-ins
    assert.equal(state.stats.recentGroups, 2);
    assert.match(state.walkinPath, /^\/w\/.+/);
    assert.equal(state.kioskPath, '/kiosk/kiosk-tok');
    const raw = JSON.stringify(state);
    assert.doesNotMatch(raw, /accessToken|chatId/);
    assert.equal(state.bookings[0].hasTelegram, true);
  });

  test('shows the code of the slot that is checking in', async () => {
    const t = setup(at('17:16'));
    const cookie = await t.login();
    const state = await t.state(cookie);
    const open = state.slots.find((s: any) => s.phase === 'check_in');
    assert.equal(open.code, t.service.codeFor(open.startsAt));
    assert.equal(state.slots.filter((s: any) => s.code !== null).length, 1);
  });

  test('reports registration switches', async () => {
    const t = setup();
    const cookie = await t.login();
    await t.call(cookie, 'registration', { kind: 'walkin', open: false });
    await t.call(cookie, 'registration', { kind: 'prebook', open: false });
    const state = await t.state(cookie);
    assert.equal(state.registration.walkinPaused, true);
    assert.equal(state.registration.prebook, false);
  });
});

describe('dashboard commands', () => {
  test('cancel, no-show, restore and check-in act on a booking', async () => {
    const t = setup(at('17:16'));
    const cookie = await t.login();
    const a = t.guest(1, 2);
    const b = t.guest(2, 2);
    const c = t.guest(3, 2);
    assert.equal((await t.call(cookie, 'check-in', { id: a.id })).status, 200);
    assert.equal(t.service.bookingById(a.id)?.status, 'checked_in');
    assert.equal((await t.call(cookie, 'no-show', { id: b.id })).status, 200);
    assert.equal(t.service.bookingById(b.id)?.status, 'no_show');
    assert.equal((await t.call(cookie, 'restore', { id: b.id })).status, 200);
    assert.equal(t.service.bookingById(b.id)?.status, 'checked_in');
    assert.equal((await t.call(cookie, 'cancel', { id: c.id })).status, 200);
    assert.equal(t.service.bookingById(c.id)?.status, 'cancelled');
    assert.ok(t.sent.some((m) => m.chatId === 3 && m.text.includes('reception counter has cancelled')));
  });

  test('add creates a manual booking, and admit puts it straight in', async () => {
    const t = setup(at('17:16'));
    const cookie = await t.login();
    assert.equal((await t.call(cookie, 'add', { leaderName: 'Auntie Lim', pax: 3, phone: null, admit: true })).status, 200);
    const state = await t.state(cookie);
    assert.equal(state.bookings[0].status, 'checked_in');
    assert.equal(state.bookings[0].source, 'manual');
    assert.equal(state.bookings[0].hasTelegram, false);
  });

  test('settings are saved, and a bad value comes back as a message', async () => {
    const t = setup();
    const cookie = await t.login();
    assert.equal((await t.call(cookie, 'settings', { prebookSeats: '8', openTime: '14:00' })).status, 200);
    assert.equal(t.service.settings().prebookSeats, 8);
    assert.equal(t.service.settings().openTime, '14:00');
    const bad = await t.call(cookie, 'settings', { seatsPerSlot: '4' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /Pre-book seats cannot be more/);
    assert.equal((await t.call(cookie, 'settings', { slotMinutes: 'abc' })).status, 400);
  });

  test('start-slot closes an upcoming slot to walk-ins, and refuses one that has begun', async () => {
    const t = setup(at('17:10'));
    const cookie = await t.login();
    assert.equal((await t.call(cookie, 'start-slot', { slotStart: at('17:20') })).status, 200);
    const slots = (await t.state(cookie)).slots as { startsAt: number; started: boolean }[];
    assert.equal(slots.find((s) => s.startsAt === at('17:20'))?.started, true);
    assert.equal((await t.call(cookie, 'start-slot', { slotStart: at('17:20') })).status, 400);
    assert.equal((await t.call(cookie, 'start-slot', { slotStart: at('17:00') })).status, 400);
  });

  test('rotating the link replaces the walk-in path', async () => {
    const t = setup();
    const cookie = await t.login();
    const before = (await t.state(cookie)).walkinPath;
    assert.equal((await t.call(cookie, 'rotate-link')).status, 200);
    assert.notEqual((await t.state(cookie)).walkinPath, before);
  });

  test('broadcast reaches guests and reports how many', async () => {
    const t = setup(at('17:30'));
    const cookie = await t.login();
    t.guest(1, 2);
    t.guest(2, 2);
    const res = await t.call(cookie, 'broadcast', { text: 'Rain delay' });
    assert.equal(res.json.result.sent, 2);
    assert.equal((await t.call(cookie, 'broadcast', { text: '  ' })).status, 400);
  });

  test('bad input and unknown commands are refused politely', async () => {
    const t = setup();
    const cookie = await t.login();
    assert.equal((await t.call(cookie, 'nope')).status, 404);
    assert.equal((await t.call(cookie, 'cancel', { id: 'x' })).status, 400);
    assert.equal((await t.call(cookie, 'cancel', { id: 99999 })).status, 400);
    assert.equal((await t.call(cookie, 'registration', { kind: 'other', open: true })).status, 400);
  });
});

describe('account flags on the dashboard', () => {
  test('rows carry strike and block marks, and the flagged list shows who to look at', async () => {
    const t = setup(at('17:30'));
    const cookie = await t.login();
    const a = t.guest(1, 2);
    const b = t.guest(2, 2);
    await t.call(cookie, 'no-show', { id: a.id });
    const second = t.guest(1, 2);
    await t.call(cookie, 'no-show', { id: second.id });
    let state = await t.state(cookie);
    assert.equal(state.bookings.find((x: any) => x.id === a.id).strikes, 2);
    assert.equal(state.accounts.length, 1);
    assert.equal(state.accounts[0].noShows, 2);
    assert.doesNotMatch(JSON.stringify(state), /chatId/);

    assert.equal((await t.call(cookie, 'block', { id: a.id })).status, 200);
    state = await t.state(cookie);
    assert.equal(state.accounts[0].blocked, true);
    assert.equal(state.bookings.find((x: any) => x.id === a.id).blocked, true);
    assert.equal(state.bookings.find((x: any) => x.id === b.id).blocked, false);

    assert.equal((await t.call(cookie, 'unblock', { id: a.id })).status, 200);
    assert.equal((await t.state(cookie)).accounts.length, 0);
  });

  test('blocking a guest without Telegram is refused with a message', async () => {
    const t = setup(at('17:16'));
    const cookie = await t.login();
    await t.call(cookie, 'add', { leaderName: 'Walk', pax: 1, admit: true });
    const state = await t.state(cookie);
    const res = await t.call(cookie, 'block', { id: state.bookings[0].id });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /no Telegram/);
  });
});

describe('adding a booking from the dashboard', () => {
  test('the answer carries what reception must tell the guest, and a QR of their page', async () => {
    const t = setup(at('17:00'));
    const cookie = await t.login();
    const res = await t.call(cookie, 'add', { leaderName: 'Auntie Lim', pax: 3, phone: null, admit: false });
    assert.equal(res.status, 200);
    const added = res.json.result;
    assert.equal(added.number, 1);
    assert.equal(added.name, 'Auntie Lim');
    assert.equal(added.admitted, false);
    assert.equal(typeof added.slotStart, 'number');
    assert.equal(t.service.bookingByToken(added.accessToken)?.id, added.id);

    const qr = await t.app.request(`/api/qr/${added.id}`, { headers: { cookie } });
    assert.equal(qr.status, 200);
    assert.equal(qr.headers.get('content-type'), 'image/svg+xml');
    assert.match(await qr.text(), /<svg/);
  });

  test('admit now says the guest is already in', async () => {
    const t = setup(at('17:16'));
    const cookie = await t.login();
    const res = await t.call(cookie, 'add', { leaderName: 'Walk', pax: 1, phone: null, admit: true });
    assert.equal(res.json.result.admitted, true);
  });

  test('the QR needs the password and a real booking', async () => {
    const t = setup(at('17:00'));
    assert.equal((await t.app.request('/api/qr/1')).status, 401);
    const cookie = await t.login();
    assert.equal((await t.app.request('/api/qr/999', { headers: { cookie } })).status, 404);
  });
});
