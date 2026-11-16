import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { Conversation, createBot, startBot, telegramNotifier } from './bot.ts';
import { openDatabase, QueueService, secret } from './queue.ts';
import { createApp } from './web.ts';

const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('BOT_TOKEN is missing. Put it in .env');
  process.exit(1);
}

const dbPath = resolve(process.env.DB_PATH ?? 'data/queue.db');
mkdirSync(dirname(dbPath), { recursive: true });
const db = openDatabase(dbPath);

const bot = createBot(token);
await bot.init();
const botUsername = bot.botInfo.username;

const service = new QueueService(db, telegramNotifier(bot));
const codeSecret = secret(db, 'code_secret', process.env.CODE_SECRET);
const password = secret(db, 'dashboard_password', process.env.DASHBOARD_PASSWORD, 9);
const kioskToken = secret(db, 'kiosk_token', process.env.KIOSK_TOKEN, 12);

await startBot(bot, new Conversation(service, codeSecret, botUsername));
setInterval(() => service.tick(), 5_000);

const app = createApp({
  service,
  password,
  kioskToken,
  codeSecret,
  botUsername,
  cookieSecret: secret(db, 'cookie_secret', process.env.COOKIE_SECRET, 32),
  publicDir: resolve(import.meta.dirname, '../public'),
});

const hostname = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, hostname, port }, () => {
  const base = `http://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${port}`;
  console.log(`Bot      @${botUsername}`);
  console.log(`Dashboard ${base}/   password: ${password}`);
  console.log(`Kiosk     ${base}/kiosk/${kioskToken}`);
  console.log(`Database  ${dbPath}`);
});

const shutdown = async () => {
  await bot.stop();
  db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
