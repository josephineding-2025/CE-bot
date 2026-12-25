import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { BookingService, openBookingDatabase } from '../src/bookings.ts';
import { createGuestApp } from '../src/guestweb.ts';
import { atClock } from '../src/time.ts';

const DAY = '2026-11-20';
const at = (hhmm: string) => atClock(DAY, hhmm);

function setup(start = at('15:00')) {
  let now = start;
  const service = new BookingService(openBookingDatabase(':memory:'), { send: () => {} }, 'test-secret', () => now);
  const app = createGuestApp({ service, cookieSecret: 'cookie-secret', botUsername: 'ExpoBot', publicDir: resolve(import.meta.dirname, '../public'), clock: () => now });
  const post = (path: string, fields: Record<string, string>, cookie?: string) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(fields).toString(),
    });
  return { service, app, post, setNow: (ms: number) => (now = ms) };
}

const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
const tokenOf = (res: Response) => (res.headers.get('location') ?? '').split('/').pop() ?? '';

describe('pre-booking page', () => {
  test('lists slots with seats left and closes the ones past the cutoff', async () => {
    const { app } = setup(at('16:30'));
    const body = await (await app.request('/book')).text();
    assert.match(body, /17:20/);
    assert.match(body, /9 seats left/);
    assert.match(body, /Closed/);
    assert.match(body, /noindex/);
  });

  test('the form offers only as many people as the slot has seats', async () => {
    const { app, service } = setup();
    service.prebook({ slotStart: at('17:20'), leaderName: 'A', pax: 5 });
    const body = await (await app.request(`/book/${at('17:20')}`)).text();
    assert.match(body, /<option value="4"/);
    assert.doesNotMatch(body, /<option value="5"/);
  });

  test('booking redirects to the guest page, which waits for Telegram', async () => {
    const { app, post } = setup();
    const res = await post(`/book/${at('17:20')}`, { name: 'Mei', pax: '3', phone: '' });
    assert.equal(res.status, 303);
    const page = await (await app.request(res.headers.get('location') ?? '')).text();
    assert.match(page, /https:\/\/t\.me\/ExpoBot\?start=/);
    assert.match(page, /http-equiv="refresh"/);
  });

  test('a bad name or too many people shows the form again with a message', async () => {
    const { post } = setup();
    const noName = await post(`/book/${at('17:20')}`, { name: '  ', pax: '2', phone: '' });
    assert.equal(noName.status, 400);
    assert.match(await noName.text(), /enter your name/);
    const tooMany = await post(`/book/${at('17:20')}`, { name: 'Mei', pax: '10', phone: '' });
    assert.match(await tooMany.text(), /Please choose 1 to 9 people/);
  });

  test('a slot past the cutoff cannot be booked', async () => {
    const { post, app } = setup(at('16:30'));
    assert.equal((await app.request(`/book/${at('17:20')}`)).status, 409);
    assert.equal((await post(`/book/${at('17:20')}`, { name: 'Mei', pax: '1', phone: '' })).status, 409);
  });

  test('guest names are escaped', async () => {
    const { app, post } = setup();
    const res = await post(`/book/${at('17:20')}`, { name: '<script>alert(1)</script>', pax: '1', phone: '' });
    const page = await (await app.request(res.headers.get('location') ?? '')).text();
    assert.doesNotMatch(page, /<script>alert/);
  });
});

describe('walk-in link', () => {
  test('a wrong token shows the plain page and sets no cookie', async () => {
    const { app } = setup();
    const res = await app.request('/w/not-the-token');
    assert.equal(res.status, 404);
    assert.match(await res.text(), /scan the QR code at the venue/);
    assert.equal(res.headers.get('set-cookie'), null);
  });

  test('the right token shows the form and booking works with its cookie', async () => {
    const { app, post, service } = setup(at('17:30'));
    const page = await app.request(`/w/${service.walkinToken()}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Up to 10 people/);
    const res = await post('/walkin', { name: 'Ali', pax: '4', phone: '' }, cookieOf(page));
    assert.equal(res.status, 303);
    assert.equal(service.bookingByToken(tokenOf(res))?.source, 'walkin');
  });

  test('booking without the cookie is refused', async () => {
    const { post, service } = setup(at('17:30'));
    const res = await post('/walkin', { name: 'Ali', pax: '2', phone: '' });
    assert.equal(res.status, 404);
    assert.equal(service.bookings(DAY).length, 0);
  });

  test('rotating the link ends sessions after the grace period', async () => {
    const { app, post, service, setNow } = setup(at('17:30'));
    const page = await app.request(`/w/${service.walkinToken()}`);
    service.rotateWalkinToken();
    setNow(at('17:30') + 3 * 60_000);
    const res = await post('/walkin', { name: 'Ali', pax: '2', phone: '' }, cookieOf(page));
    assert.equal(res.status, 404);
    assert.match(await res.text(), /timed out/);
  });

  test('a closed walk-in shows why instead of a form', async () => {
    const { app, service } = setup(at('14:00'));
    const body = await (await app.request(`/w/${service.walkinToken()}`)).text();
    assert.match(body, /not opened yet/);
    assert.doesNotMatch(body, /<form/);
  });

  test('the walk-in limit comes from live seats', async () => {
    const { app, post, service } = setup(at('17:30'));
    const page = await app.request(`/w/${service.walkinToken()}`);
    const res = await post('/walkin', { name: 'Ali', pax: '11', phone: '' }, cookieOf(page));
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Please choose 1 to 10 people/);
  });
});

describe('guest booking page', () => {
  async function confirmed(t: ReturnType<typeof setup>, slot = '17:20') {
    const res = await t.post(`/book/${at(slot)}`, { name: 'Mei', pax: '2', phone: '' });
    const token = tokenOf(res);
    const linked = t.service.linkTelegram(token, 111);
    assert.ok(linked.ok);
    return { token, id: linked.ok ? linked.booking.id : 0 };
  }

  test('shows the number and when check-in opens', async () => {
    const t = setup();
    const { token } = await confirmed(t);
    const page = await (await t.app.request(`/b/${token}`)).text();
    assert.match(page, /Booking #1/);
    assert.match(page, /Check-in opens at 17:15/);
    assert.doesNotMatch(page, /name="code"/);
  });

  test('checks in with the slot code and rejects a wrong one', async () => {
    const t = setup();
    const { token } = await confirmed(t);
    t.setNow(at('17:16'));
    const form = await (await t.app.request(`/b/${token}`)).text();
    assert.match(form, /name="code"/);
    const wrong = await t.post(`/b/${token}/checkin`, { code: '0000' === t.service.codeFor(at('17:20')) ? '1111' : '0000' });
    assert.equal(wrong.status, 400);
    assert.match(await wrong.text(), /not right/);
    const right = await t.post(`/b/${token}/checkin`, { code: t.service.codeFor(at('17:20')) });
    assert.equal(right.status, 303);
    assert.match(await (await t.app.request(`/b/${token}`)).text(), /You are checked in/);
  });

  test('cancelling frees the seats', async () => {
    const t = setup();
    const { token, id } = await confirmed(t);
    const res = await t.post(`/b/${token}/cancel`, {});
    assert.equal(res.status, 303);
    assert.equal(t.service.bookingById(id)?.status, 'cancelled');
    assert.match(await (await t.app.request(`/b/${token}`)).text(), /Cancelled/);
  });

  test('an expired pending booking says it was released', async () => {
    const t = setup();
    const res = await t.post(`/book/${at('17:20')}`, { name: 'Mei', pax: '2', phone: '' });
    t.setNow(at('15:30'));
    assert.match(await (await t.app.request(res.headers.get('location') ?? '')).text(), /not confirmed in time/);
  });

  test('an unknown link is a 404', async () => {
    const { app } = setup();
    assert.equal((await app.request('/b/nope')).status, 404);
  });
});

describe('page styling', () => {
  test('the inlined stylesheet keeps its quotes and selectors', async () => {
    const { app } = setup();
    const body = await (await app.request('/book')).text();
    assert.match(body, /--font-body: 'Noto Serif SC'/);
    assert.match(body, /\.card > \*/);
    assert.doesNotMatch(body, /&#39;|&gt;/);
    assert.match(body, /器语无声/);
  });
});

describe('bilingual pages', () => {
  const zh = /[\u4e00-\u9fff]/;

  test('the booking list, form, walk-in page and guest page show Chinese and English', async () => {
    const { app, post, service } = setup();
    const list = await (await app.request('/book')).text();
    assert.match(list, /预约场次/);
    assert.match(list, /Book your slot/);
    assert.match(list, /剩 9 位/);
    assert.match(list, /9 seats left/);
    assert.match(list, /今天/);
    const form = await (await app.request(`/book/${at('17:20')}`)).text();
    assert.match(form, /你的姓名/);
    assert.match(form, /Your name/);
    const walkin = await (await app.request(`/w/${service.walkinToken()}`)).text();
    assert.match(walkin, /加入现场排队/);
    assert.match(walkin, /Join the walk-in queue/);
    const made = await post(`/book/${at('17:20')}`, { name: 'Mei', pax: '2', phone: '' });
    const page = await (await app.request(made.headers.get('location') ?? '')).text();
    assert.match(page, /还差一步/);
    assert.match(page, /One more step/);
    assert.match(page, zh);
  });

  test('errors are bilingual and the page title stays on one line', async () => {
    const { app, post } = setup();
    const bad = await post(`/book/${at('17:20')}`, { name: ' ', pax: '1', phone: '' });
    const body = await bad.text();
    assert.match(body, /请填写姓名/);
    assert.match(body, /Please enter your name/);
    assert.match(body, /<title>[^<\n]*预约场次 \/ Book your slot<\/title>/);
    assert.equal((await app.request('/b/nope')).status, 404);
  });

  test('a line break typed into a form field cannot turn into page markup', async () => {
    const { app, post } = setup();
    const res = await post(`/book/${at('17:20')}`, { name: 'Mei\nLing', pax: '1', phone: '' });
    assert.equal(res.status, 303);
    const page = await (await app.request(`/book/${at('17:20')}`)).text();
    assert.doesNotMatch(page, /zh-line">Mei/);
  });

  test('the confirm prompt on cancel is a single line', async () => {
    const { app, post, service } = setup();
    const made = await post(`/book/${at('17:20')}`, { name: 'Mei', pax: '1', phone: '' });
    const token = (made.headers.get('location') ?? '').split('/').pop() ?? '';
    service.linkTelegram(token, 1);
    const page = await (await app.request(`/b/${token}`)).text();
    assert.match(page, /confirm\('确定取消这个预约吗\?取消后将失去你的位置。 \/ Cancel this booking\?/);
  });
});

describe('walk-in without Telegram', () => {
  async function walkinPending(t: ReturnType<typeof setup>) {
    const page = await t.app.request(`/w/${t.service.walkinToken()}`);
    const res = await t.post('/walkin', { name: 'Ali', pax: '2', phone: '' }, cookieOf(page));
    return tokenOf(res);
  }

  test('the unconfirmed page offers the small no-Telegram choice for walk-ins only', async () => {
    const t = setup(at('17:30'));
    const walk = await (await t.app.request(`/b/${await walkinPending(t)}`)).text();
    assert.match(walk, /Don't have access to Telegram\?|Don&#39;t have access to Telegram\?/);
    assert.match(walk, /没有 Telegram/);
    const pre = await t.post(`/book/${at('18:20')}`, { name: 'Mei', pax: '1', phone: '' });
    const prePage = await (await t.app.request(pre.headers.get('location') ?? '')).text();
    assert.doesNotMatch(prePage, /no-telegram/);
  });

  test('confirming shows their number, slot and who is entering, and tells them to watch', async () => {
    const t = setup(at('17:30'));
    const token = await walkinPending(t);
    const res = await t.post(`/b/${token}/no-telegram`, {});
    assert.equal(res.status, 303);
    const page = await (await t.app.request(`/b/${token}`)).text();
    assert.match(page, /Booking #1/);
    assert.match(page, /Queue status/);
    assert.match(page, /排队情况/);
    assert.match(page, /cannot message you/);
    assert.match(page, /http-equiv="refresh" content="10"/);
  });

  test('during their check-in window the page lists the numbers entering and says it is their turn', async () => {
    const t = setup(at('17:30'));
    const token = await walkinPending(t);
    await t.post(`/b/${token}/no-telegram`, {});
    const booking = t.service.bookingByToken(token);
    assert.ok(booking);
    t.setNow(booking.slotStart - 2 * 60_000);
    const page = await (await t.app.request(`/b/${token}`)).text();
    assert.match(page, /chip me">#1/);
    assert.match(page, /It is your turn/);
    assert.match(page, /name="code"/);
  });

  test('a pre-booking cannot skip Telegram', async () => {
    const t = setup();
    const pre = await t.post(`/book/${at('17:20')}`, { name: 'Mei', pax: '1', phone: '' });
    const token = tokenOf(pre);
    const res = await t.post(`/b/${token}/no-telegram`, {});
    assert.equal(res.status, 400);
    assert.match(await res.text(), /only for walk-in/);
    assert.equal(t.service.bookingByToken(token)?.status, 'pending');
  });

  test('the unconfirmed page shows the check-in window and a deadline that fits the slot', async () => {
    const t = setup(at('17:39'));
    const token = await walkinPending(t);
    const page = await (await t.app.request(`/b/${token}`)).text();
    assert.match(page, /17:35 - 17:45/);
    assert.match(page, /by 17:45/);
  });
});
