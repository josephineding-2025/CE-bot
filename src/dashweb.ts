import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import QRCode from 'qrcode';
import { BookingError, type Booking, type BookingService } from './bookings.ts';
import { DEFAULT_SLOT_SETTINGS, type SlotSettings } from './slots.ts';
import { dayOf } from './time.ts';

export interface DashboardConfig {
  service: BookingService;
  password: string;
  cookieSecret: string;
  kioskToken: string;
  publicDir: string;
  /** Public address of the site, for the QR codes reception hands to guests. Falls back to the address the dashboard was opened on. */
  publicUrl?: string;
  clock?: () => number;
}

const SESSION_COOKIE = 'session';
const CLOCK_SETTINGS = new Set(['openTime', 'closeTime']);
const FILES: Record<string, string> = {
  'theme.css': 'text/css; charset=utf-8',
  'dashboard.css': 'text/css; charset=utf-8',
  'dashboard.js': 'text/javascript; charset=utf-8',
};

class BadInput extends Error {}

type Body = Record<string, unknown>;

function whole(body: Body, key: string, min: number, max: number): number {
  const value = Number(body[key]);
  if (!Number.isInteger(value) || value < min || value > max) throw new BadInput(`${key} must be a whole number from ${min} to ${max}`);
  return value;
}

const id = (body: Body) => whole(body, 'id', 1, Number.MAX_SAFE_INTEGER);

function text(body: Body, key: string, max: number): string {
  const value = typeof body[key] === 'string' ? (body[key] as string).trim() : '';
  if (!value || value.length > max) throw new BadInput(`${key} is required (max ${max} characters)`);
  return value;
}

function parseSettings(body: Body): Partial<SlotSettings> {
  const patch: Record<string, number | string> = {};
  for (const key of Object.keys(DEFAULT_SLOT_SETTINGS)) {
    if (!(key in body)) continue;
    const value = body[key];
    if (CLOCK_SETTINGS.has(key)) {
      if (typeof value !== 'string') throw new BadInput(`${key} must look like 15:00`);
      patch[key] = value;
    } else {
      const number = Number(value);
      if (value === '' || value === null || !Number.isFinite(number)) throw new BadInput(`${key} must be a number`);
      patch[key] = number;
    }
  }
  return patch as Partial<SlotSettings>;
}

const COMMANDS: Record<string, (service: BookingService, body: Body) => unknown> = {
  cancel: (s, b) => s.cancel(id(b), 'reception'),
  'no-show': (s, b) => s.noShow(id(b)),
  restore: (s, b) => s.restore(id(b)),
  'check-in': (s, b) => s.staffCheckIn(id(b)),
  add: (s, b) => {
    const phone = typeof b.phone === 'string' ? b.phone : null;
    const added = s.addManual({ leaderName: text(b, 'leaderName', 50), pax: whole(b, 'pax', 1, 500), phone, admit: b.admit === true });
    // What reception tells the guest: they are not messaged, so they need their number and slot.
    return { id: added.id, number: added.number, name: added.leaderName, pax: added.pax, accessToken: added.accessToken, slotStart: added.slotStart, admitted: added.status === 'checked_in' };
  },
  settings: (s, b) => s.updateSettings(parseSettings(b)),
  registration: (s, b) => {
    if (b.kind !== 'walkin' && b.kind !== 'prebook') throw new BadInput('kind must be walkin or prebook');
    s.setRegistrationOpen(b.kind, b.open === true);
  },
  block: (s, b) => s.blockAccount(id(b)),
  unblock: (s, b) => s.unblockAccount(id(b)),
  'start-slot': (s, b) => s.startSlot(whole(b, 'slotStart', 0, Number.MAX_SAFE_INTEGER)),
  'rotate-link': (s) => void s.rotateWalkinToken(),
  broadcast: (s, b) => ({ sent: s.broadcast(text(b, 'text', 1000)) }),
};

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** What reception sees. A booking's private link token and Telegram chat id stay on the server. */
function publicBooking(b: Booking, accounts: Map<number, { strikes: number; blocked: boolean }>) {
  const { accessToken: _token, chatId, ...rest } = b;
  const account = chatId === null ? undefined : accounts.get(chatId);
  return { ...rest, hasTelegram: chatId !== null, strikes: account?.strikes ?? 0, blocked: account?.blocked ?? false };
}

export function createDashboardApp(config: DashboardConfig): Hono {
  const { service } = config;
  const clock = config.clock ?? Date.now;
  const file = (name: string) => readFileSync(`${config.publicDir}/v2/${name}`, 'utf8');
  const app = new Hono();
  const authed = async (c: Context) => (await getSignedCookie(c, config.cookieSecret, SESSION_COOKIE)) === 'reception';

  app.get('/dash/:name', (c) => {
    const type = FILES[c.req.param('name')];
    if (!type) return c.notFound();
    return c.body(file(c.req.param('name')), 200, { 'content-type': type, 'cache-control': 'no-cache' });
  });

  app.get('/login', (c) => c.html(file('login.html')));
  app.post('/login', async (c) => {
    const form = await c.req.parseBody();
    if (typeof form.password !== 'string' || !sameSecret(form.password, config.password)) return c.redirect('/login?error=1', 303);
    await setSignedCookie(c, SESSION_COOKIE, 'reception', config.cookieSecret, { httpOnly: true, sameSite: 'Strict', path: '/', maxAge: 60 * 60 * 24 * 7 });
    return c.redirect('/', 303);
  });
  app.post('/logout', (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/login', 303);
  });

  app.get('/', async (c) => ((await authed(c)) ? c.html(file('dashboard.html')) : c.redirect('/login')));
  app.use('/api/*', async (c, next) => ((await authed(c)) ? next() : c.json({ error: 'Signed out' }, 401)));

  const payload = () => {
    const now = clock();
    const day = dayOf(now);
    const bookings = service.bookings(day);
    const registration = service.walkinRegistration(now);
    const accounts = service.accountSummaries(bookings.flatMap((b) => (b.chatId === null ? [] : [b.chatId])));
    // Seats each slot is holding, split the way the capacity rules count them.
    const held = new Map<number, { prebook: number; other: number }>();
    for (const b of bookings) {
      const holding = b.status === 'booked' || b.status === 'checked_in' || (b.status === 'pending' && (b.pendingUntil ?? 0) > now);
      if (!holding) continue;
      const entry = held.get(b.slotStart) ?? { prebook: 0, other: 0 };
      entry[b.source === 'prebook' ? 'prebook' : 'other'] += b.pax;
      held.set(b.slotStart, entry);
    }
    const kiosk = service.kiosk();
    return JSON.stringify({
      now,
      day,
      settings: service.settings(),
      registration: {
        walkin: registration,
        walkinPaused: registration.kind === 'closed' && registration.reason === 'manual',
        prebook: service.prebookOpen(),
      },
      walkinPath: `/w/${service.walkinToken()}`,
      kioskPath: `/kiosk/${config.kioskToken}`,
      kiosk,
      slots: service.slots(day).map((slot) => ({ ...slot, held: held.get(slot.startsAt) ?? { prebook: 0, other: 0 }, code: kiosk.checkIn?.startsAt === slot.startsAt ? kiosk.checkIn.code : null })),
      bookings: bookings.map((b) => publicBooking(b, accounts)),
      accounts: service.flaggedAccounts(),
      standby: service.standbyIds(now),
      offers: service.openOffers(now),
      stats: service.walkinStats(now),
      events: service.events(day),
    });
  };

  app.get('/api/state', (c) => c.body(payload(), 200, { 'content-type': 'application/json', 'cache-control': 'no-store' }));
  // A QR code of one booking's own page, for reception to show a guest who has no Telegram.
  app.get('/api/qr/:id', async (c) => {
    const booking = service.bookingById(Number(c.req.param('id')));
    if (!booking) return c.notFound();
    const origin = (config.publicUrl ?? new URL(c.req.url).origin).replace(/\/$/, '');
    const svg = await QRCode.toString(`${origin}/b/${booking.accessToken}`, { type: 'svg', margin: 0, color: { dark: '#14181a', light: '#f4efe2' } });
    return c.body(svg, 200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
  });
  app.get('/api/stream', (c) =>
    streamSSE(c, async (stream) => {
      const push = () => void stream.writeSSE({ event: 'state', data: payload() });
      const unsubscribe = service.subscribe(push);
      const heartbeat = setInterval(push, 5_000);
      stream.onAbort(() => {
        unsubscribe();
        clearInterval(heartbeat);
      });
      push();
      while (!stream.aborted) await stream.sleep(60_000);
    }),
  );
  app.post('/api/:command', async (c) => {
    const command = COMMANDS[c.req.param('command')];
    if (!command) return c.json({ error: 'Unknown command' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Body;
    try {
      return c.json({ ok: true, result: command(service, body) ?? null });
    } catch (error) {
      if (error instanceof BadInput || error instanceof BookingError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  return app;
}
