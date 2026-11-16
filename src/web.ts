import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import QRCode from 'qrcode';
import { CODE_WINDOW_MS, currentCode, type Settings } from './domain.ts';
import { CommandError, type QueueService } from './queue.ts';
import { kioskText } from './strings.ts';
import { isClock } from './time.ts';

export interface WebConfig {
  service: QueueService;
  password: string;
  cookieSecret: string;
  kioskToken: string;
  codeSecret: string;
  botUsername: string;
  publicDir: string;
}

const SESSION_COOKIE = 'session';

class BadInput extends Error {}

function int(body: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = Number(body[key]);
  if (!Number.isInteger(value) || value < min || value > max) throw new BadInput(`${key} must be a whole number from ${min} to ${max}`);
  return value;
}

const id = (body: Record<string, unknown>, key: string) => int(body, key, 1, Number.MAX_SAFE_INTEGER);

function text(body: Record<string, unknown>, key: string, max: number): string {
  const value = typeof body[key] === 'string' ? (body[key] as string).trim() : '';
  if (!value || value.length > max) throw new BadInput(`${key} is required (max ${max} characters)`);
  return value;
}

function optionalText(body: Record<string, unknown>, key: string, max: number): string | null {
  const value = typeof body[key] === 'string' ? (body[key] as string).trim() : '';
  if (value.length > max) throw new BadInput(`${key} is too long`);
  return value || null;
}

const SETTING_RANGES: Record<Exclude<keyof Settings, 'openTime' | 'closeTime'>, [number, number]> = {
  tourMinutes: [5, 240],
  bufferMinutes: [0, 120],
  batchThreshold: [1, 100],
  reminderLeadMinutes: [0, 120],
};

function parseSettings(body: Record<string, unknown>): Partial<Settings> {
  const patch: Partial<Settings> = {};
  for (const [key, [min, max]] of Object.entries(SETTING_RANGES) as [keyof typeof SETTING_RANGES, [number, number]][]) {
    if (key in body) patch[key] = int(body, key, min, max);
  }
  for (const key of ['openTime', 'closeTime'] as const) {
    if (!(key in body)) continue;
    const value = body[key];
    if (typeof value !== 'string' || !isClock(value)) throw new BadInput(`${key} must look like 15:00`);
    patch[key] = value;
  }
  return patch;
}

const COMMANDS: Record<string, (service: QueueService, body: Record<string, unknown>) => unknown> = {
  call: (s, b) => {
    const ids = Array.isArray(b.groupIds) ? b.groupIds.map(Number) : [];
    if (ids.length === 0 || ids.some((id) => !Number.isInteger(id))) throw new BadInput('Pick groups to call');
    s.callBatch(id(b, 'facilitatorId'), ids);
  },
  move: (s, b) => s.moveGroup(id(b, 'groupId'), id(b, 'targetId')),
  unpin: (s, b) => s.unpin(id(b, 'groupId')),
  'facilitator-add': (s) => s.addFacilitator(s.nextFacilitatorName()),
  'facilitator-rename': (s, b) => s.renameFacilitator(id(b, 'id'), text(b, 'name', 40)),
  'facilitator-remove': (s, b) => s.removeFacilitator(id(b, 'id')),
  start: (s, b) => s.startBatch(id(b, 'batchId')),
  back: (s, b) => s.markBack(id(b, 'batchId')),
  'no-show': (s, b) => s.noShow(id(b, 'groupId')),
  restore: (s, b) => s.restore(id(b, 'groupId')),
  remove: (s, b) => s.remove(id(b, 'groupId')),
  add: (s, b) =>
    s.addManual({ leaderName: text(b, 'leaderName', 50), pax: int(b, 'pax', 1, 100), phone: optionalText(b, 'phone', 20) }),
  settings: (s, b) => s.updateSettings(parseSettings(b)),
  registration: (s, b) => s.setRegistrationOpen(b.open === true),
  broadcast: (s, b) => ({ sent: s.broadcast(text(b, 'text', 1000)) }),
};

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createApp(config: WebConfig): Hono {
  const { service, publicDir } = config;
  const page = (name: string) => readFileSync(`${publicDir}/${name}`, 'utf8');
  const app = new Hono();
  const authed = async (c: Context) => (await getSignedCookie(c, config.cookieSecret, SESSION_COOKIE)) === 'reception';

  app.use('/assets/*', serveStatic({ root: publicDir, rewriteRequestPath: (p) => p.replace(/^\/assets/, '') }));

  app.get('/login', (c) => c.html(page('login.html')));
  app.post('/login', async (c) => {
    const form = await c.req.parseBody();
    if (typeof form.password !== 'string' || !sameSecret(form.password, config.password)) {
      return c.redirect('/login?error=1', 303);
    }
    await setSignedCookie(c, SESSION_COOKIE, 'reception', config.cookieSecret, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
    return c.redirect('/', 303);
  });
  app.post('/logout', (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/login', 303);
  });

  app.use('/api/*', async (c, next) => ((await authed(c)) ? next() : c.json({ error: 'Signed out' }, 401)));
  app.get('/', async (c) => ((await authed(c)) ? c.html(page('dashboard.html')) : c.redirect('/login')));

  const dashboardPayload = () => JSON.stringify({ ...service.dashboard(), kioskPath: `/kiosk/${config.kioskToken}` });
  app.get('/api/state', (c) => c.body(dashboardPayload(), 200, { 'content-type': 'application/json' }));
  app.get('/api/stream', (c) =>
    streamSSE(c, async (stream) => {
      const push = () => void stream.writeSSE({ event: 'state', data: dashboardPayload() });
      const unsubscribe = service.subscribe(push);
      const heartbeat = setInterval(push, 15_000);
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
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      return c.json({ ok: true, result: command(service, body) ?? null });
    } catch (error) {
      if (error instanceof BadInput || error instanceof CommandError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  const kiosk = new Hono();
  kiosk.use('*', async (c, next) => (sameSecret(c.req.param('token') ?? '', config.kioskToken) ? next() : c.notFound()));
  const kioskPayload = () => {
    const now = Date.now();
    const state = service.publicState();
    const { registration } = state;
    const code = registration.kind === 'open' ? currentCode(config.codeSecret, now) : null;
    const closed =
      registration.kind === 'open'
        ? null
        : {
            full: { title: kioskText.full, sub: kioskText.fullSub },
            manual: { title: kioskText.closed, sub: kioskText.closedSub },
            before_hours: { title: kioskText.closed, sub: kioskText.beforeHours(state.openTime) },
            after_hours: { title: kioskText.closed, sub: kioskText.afterHours },
          }[registration.reason];
    return JSON.stringify({
      ...state,
      code,
      closed,
      text: { title: kioskText.title, steps: kioskText.steps(config.botUsername), nowCalling: kioskText.nowCalling, wait: kioskText.wait },
    });
  };
  kiosk.get('/', (c) => c.html(page('kiosk.html')));
  kiosk.get('/qr.svg', async (c) => {
    const svg = await QRCode.toString(`https://t.me/${config.botUsername}`, { type: 'svg', margin: 0, color: { dark: '#000000', light: '#ffffff' } });
    return c.body(svg, 200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=3600' });
  });
  kiosk.get('/stream', (c) =>
    streamSSE(c, async (stream) => {
      const push = () => void stream.writeSSE({ event: 'state', data: kioskPayload() });
      const unsubscribe = service.subscribe(push);
      let timer: NodeJS.Timeout;
      const schedule = () => {
        timer = setTimeout(() => {
          push();
          schedule();
        }, CODE_WINDOW_MS - (Date.now() % CODE_WINDOW_MS) + 50);
      };
      schedule();
      const refresh = setInterval(push, 10_000);
      stream.onAbort(() => {
        unsubscribe();
        clearTimeout(timer);
        clearInterval(refresh);
      });
      push();
      while (!stream.aborted) await stream.sleep(60_000);
    }),
  );
  app.route('/kiosk/:token', kiosk);

  return app;
}
