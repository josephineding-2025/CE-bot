// Staging entry for v2: the booking service, guest bot and guest web pages.
// Booking pages, kiosk and dashboard. v1's `main.ts` stays the app that runs until v1 is removed.
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { createBot } from './bot.ts';
import { BookingService, openBookingDatabase } from './bookings.ts';
import { GuestConversation, startGuestBot, telegramNotifier } from './guestbot.ts';
import { createDashboardApp } from './dashweb.ts';
import { createGuestApp } from './guestweb.ts';
import { createKioskApp } from './kioskweb.ts';
import { secret } from './queue.ts';

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('BOT_TOKEN is missing. Put it in .env');
  process.exit(1);
}

const dbPath = resolve(process.env.DB_PATH ?? 'data/v2.db');
mkdirSync(dirname(dbPath), { recursive: true });
const db = openBookingDatabase(dbPath);

const bot = createBot(token);
await bot.init();
const botUsername = bot.botInfo.username;

const hostname = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
// Guests get links to their booking page in Telegram, so this must be the address guests' phones can reach.
const publicUrl = process.env.PUBLIC_URL ?? `http://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${port}`;
if (!process.env.PUBLIC_URL) console.warn(`PUBLIC_URL is not set. Booking links in Telegram point to ${publicUrl}, which guests' phones cannot open. Set PUBLIC_URL in .env.`);
const service = new BookingService(db, telegramNotifier(bot), secret(db, 'code_secret', process.env.CODE_SECRET), Date.now, publicUrl);
await startGuestBot(bot, new GuestConversation(service, botUsername));
setInterval(() => service.tick(), 5_000);

const cookieSecret = secret(db, 'cookie_secret', process.env.COOKIE_SECRET, 32);
const publicDir = resolve(import.meta.dirname, '../public');
const app = new Hono();
app.route('/', createGuestApp({ service, botUsername, publicDir, cookieSecret }));

const kioskToken = secret(db, 'kiosk_token', process.env.KIOSK_TOKEN, 12);
app.route('/', createKioskApp({ service, kioskToken, publicDir, publicUrl }));

const password = secret(db, 'dashboard_password', process.env.DASHBOARD_PASSWORD, 9);
app.route('/', createDashboardApp({ service, password, kioskToken, publicDir, cookieSecret, publicUrl }));

serve({ fetch: app.fetch, hostname, port }, () => {
  const base = `http://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${port}`;
  console.log(`Bot       @${botUsername}`);
  console.log(`Dashboard ${base}/   password: ${password}`);
  console.log(`Booking   ${base}/book`);
  console.log(`Kiosk     ${base}/kiosk/${kioskToken}`);
  console.log(`Walk-in   ${base}/w/${service.walkinToken()}`);
  console.log(`Database  ${dbPath}`);
});

const shutdown = async () => {
  await bot.stop();
  db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
