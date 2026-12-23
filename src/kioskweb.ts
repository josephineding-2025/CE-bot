import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import QRCode from 'qrcode';
import type { BookingService } from './bookings.ts';
import { expoKioskText as k } from './strings.ts';

export interface KioskWebConfig {
  service: BookingService;
  kioskToken: string;
  publicDir: string;
  /** Public address of the site, for the QR code. Falls back to the address the kiosk itself was opened on. */
  publicUrl?: string;
}

const FILES: Record<string, string> = {
  'theme.css': 'text/css; charset=utf-8',
  'kiosk.css': 'text/css; charset=utf-8',
  'kiosk.js': 'text/javascript; charset=utf-8',
};

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The iPad page at `/kiosk/<token>`. It shows the walk-in QR, the slot's check-in code and who is entering. */
export function createKioskApp(config: KioskWebConfig): Hono {
  const { service } = config;
  const dir = `${config.publicDir}/v2`;
  const kiosk = new Hono();
  kiosk.use('*', async (c, next) => {
    if (!sameSecret(c.req.param('token') ?? '', config.kioskToken)) return c.notFound();
    c.header('cache-control', 'no-store');
    c.header('x-robots-tag', 'noindex');
    await next();
  });

  const payload = () => {
    const state = service.kiosk();
    const closed = state.registration.kind === 'closed' ? k.closed[state.registration.reason] : null;
    return JSON.stringify({
      ...state,
      // Changes whenever reception rotates the walk-in link, so the page reloads the QR image.
      walkinKey: createHash('sha256').update(service.walkinToken()).digest('hex').slice(0, 8),
      closed,
      text: { ...k, maxGroup: k.maxGroup(state.maxWalkinPax) },
    });
  };

  kiosk.get('/', (c) => {
    const base = `/kiosk/${c.req.param('token')}/`;
    return c.html(readFileSync(`${dir}/kiosk.html`, 'utf8').replace('__BASE__', base));
  });
  kiosk.get('/qr.svg', async (c) => {
    const origin = config.publicUrl ?? new URL(c.req.url).origin;
    const svg = await QRCode.toString(`${origin.replace(/\/$/, '')}/w/${service.walkinToken()}`, { type: 'svg', margin: 0, color: { dark: '#14181a', light: '#f4efe2' } });
    return c.body(svg, 200, { 'content-type': 'image/svg+xml' });
  });
  kiosk.get('/stream', (c) =>
    streamSSE(c, async (stream) => {
      const push = () => void stream.writeSSE({ event: 'state', data: payload() });
      const unsubscribe = service.subscribe(push);
      // The check-in code and countdown change with the clock, not only with bookings.
      const refresh = setInterval(push, 2_000);
      stream.onAbort(() => {
        unsubscribe();
        clearInterval(refresh);
      });
      push();
      while (!stream.aborted) await stream.sleep(60_000);
    }),
  );
  kiosk.get('/:file', (c) => {
    const type = FILES[c.req.param('file')];
    if (!type) return c.notFound();
    return c.body(readFileSync(`${dir}/${c.req.param('file')}`, 'utf8'), 200, { 'content-type': type });
  });

  return new Hono().route('/kiosk/:token', kiosk);
}
