import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { BookingService, openBookingDatabase } from '../src/bookings.ts';
import { createKioskApp } from '../src/kioskweb.ts';
import { atClock } from '../src/time.ts';

const DAY = '2026-11-20';
const at = (hhmm: string) => atClock(DAY, hhmm);

function setup(start = at('17:00')) {
  let now = start;
  const service = new BookingService(openBookingDatabase(':memory:'), { send: () => {} }, 'test-secret', () => now);
  const app = createKioskApp({ service, kioskToken: 'kiosk-secret', publicDir: resolve(import.meta.dirname, '../public'), publicUrl: 'https://expo.example/' });
  return { service, app, setNow: (ms: number) => (now = ms) };
}

/** First state event of the stream. */
async function firstState(app: ReturnType<typeof setup>['app']): Promise<Record<string, any>> {
  const res = await app.request('/kiosk/kiosk-secret/stream');
  const reader = res.body!.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  return JSON.parse(text.split('data: ')[1]!.trim());
}

describe('kiosk page', () => {
  test('a wrong token finds nothing on any path', async () => {
    const { app } = setup();
    for (const path of ['', '/stream', '/qr.svg', '/kiosk.js']) assert.equal((await app.request(`/kiosk/wrong${path}`)).status, 404);
  });

  test('the page points its assets at the token folder', async () => {
    const { app } = setup();
    const res = await app.request('/kiosk/kiosk-secret');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<base href="\/kiosk\/kiosk-secret\/">/);
    assert.equal((await app.request('/kiosk/kiosk-secret/kiosk.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal((await app.request('/kiosk/kiosk-secret/secret.txt')).status, 404);
  });

  test('the QR is an image and its key changes when the link rotates', async () => {
    const { app, service } = setup();
    const svg = await (await app.request('/kiosk/kiosk-secret/qr.svg')).text();
    assert.match(svg, /<svg/);
    const before = await firstState(app);
    service.rotateWalkinToken();
    const after = await firstState(app);
    assert.notEqual(before.walkinKey, after.walkinKey);
  });

  test('the stream never carries a walk-in token', async () => {
    const { app, service } = setup();
    assert.doesNotMatch(JSON.stringify(await firstState(app)), new RegExp(service.walkinToken()));
  });
});

describe('kiosk state', () => {
  test('shows no code before a window and the next opening time', async () => {
    const { app } = setup(at('17:08'));
    const state = await firstState(app);
    assert.equal(state.checkIn, null);
    assert.equal(state.nextCheckInOpensAt, at('17:15'));
    assert.equal(state.closed, null);
  });

  test('shows the slot code and who is entering while a window is open', async () => {
    const { app, service } = setup(at('17:16'));
    const made = service.walkin({ leaderName: 'Ali', pax: 2 });
    assert.ok(made.ok);
    service.linkTelegram(made.booking.accessToken, 5);
    const state = await firstState(app);
    assert.equal(state.checkIn.code, service.codeFor(state.checkIn.startsAt));
    assert.ok(state.nowEntering.length > 0);
  });

  test('says why walk-in is closed', async () => {
    const { app } = setup(at('14:00'));
    const state = await firstState(app);
    assert.equal(state.closed.en, 'Not open yet');
    assert.equal(state.closed.zh, '尚未开放');
  });

  test('says when the day is over', async () => {
    const { app } = setup(at('22:30'));
    const state = await firstState(app);
    assert.equal(state.nextCheckInOpensAt, null);
    assert.equal(state.closed.en, 'Closed for today');
  });
});
