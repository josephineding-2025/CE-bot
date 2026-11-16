# Tour Queue

A queueing system for a guided tour with a limited number of facilitators. Visitors join the queue on Telegram, reception runs it from a web dashboard, and a kiosk screen shows the venue code and who is being called. Full design and rules: `SPEC.md`.

## The problem

A guided tour at a busy venue can only take a few groups at a time. Without a system, visitors stand in a physical line for a long time, reception tracks names on paper, and nobody knows how long the wait is or when to stop accepting people.

Tour Queue solves this by:

- **Letting visitors wait anywhere.** They register on Telegram and get a message when their turn is near, so nobody has to stand in line.
- **Only accepting people who are actually there.** Registration needs a 4-digit code shown on the kiosk screen, and the code changes every 30 seconds. A screenshot shared outside the venue stops working almost at once.
- **Grouping visitors into tours.** Groups are batched first-come-first-served up to a batch size (10 pax by default). Reception can drag groups together into one batch and call it with one click.
- **Knowing when the day is full.** The app compares the tours the queue needs with the tours the facilitators can still run before closing time. It closes registration on its own when there is no room left.
- **Keeping visitors informed.** Visitors get messages when they register, before their turn, when they are called, if they are delayed, and when reception sends a broadcast.

## Infrastructure

Everything runs as **one Node.js process on one laptop** at the venue. There is no cloud server, no public URL and no separate database server.

```mermaid
flowchart LR
    subgraph laptop["Venue laptop"]
        direction TB
        App["Node.js process<br/>(npm start)"]
        DB[("SQLite<br/>data/queue.db")]
        App <--> DB
    end

    TG["Telegram Bot API"]
    Visitor["Visitor's phone<br/>(Telegram app)"]
    Dashboard["Reception dashboard<br/>(browser)"]
    Kiosk["Kiosk screen<br/>(browser, fullscreen)"]

    App -- "long polling (outbound only)" --> TG
    TG <--> Visitor
    Dashboard -- "HTTP + live updates (SSE)" --> App
    Kiosk -- "HTTP + live updates (SSE)" --> App
```

| Part | Technology | Notes |
|---|---|---|
| Runtime | Node.js 24+, TypeScript | Node runs the `.ts` files directly. There is no build step. |
| Telegram bot | [grammY](https://grammy.dev) with long polling | The app connects out to Telegram, so it needs no public URL, domain or open port. |
| Web server | [Hono](https://hono.dev) | Serves the dashboard, the kiosk and a small JSON API. |
| Live updates | Server-Sent Events | The dashboard and kiosk update the moment anything changes. |
| Storage | SQLite (`node:sqlite`) | All state lives in one file, so a restart loses nothing and never sends a message twice. |
| Venue code | HMAC of a secret and the time | Worked out from the clock rather than stored, so the kiosk and the bot always agree, even across a restart. |

**Network.** By default the server only listens on `127.0.0.1`. That fits the usual setup: one laptop running the dashboard, with an external monitor facing visitors as the kiosk. To put the kiosk on a separate device on the same Wi-Fi, set `HOST=0.0.0.0` and open the kiosk URL using the laptop's LAN IP address.

**Internet.** Only the bot needs internet access.

## How people use it

- **Visitors** join, check and leave the queue through the Telegram bot.
- **Reception** runs the queue from the password-protected dashboard.
- **Kiosk** screen faces visitors and shows the venue code and who is being called.

See [docs/USAGE.md](docs/USAGE.md) for the flows, with diagrams.

## Getting started

### 1. Create the Telegram bot

1. Open Telegram and start a chat with [@BotFather](https://t.me/BotFather), the official bot for creating bots. Check for the blue verified tick.
2. Send `/newbot`.
3. Enter a **display name**, for example `Museum Tour Queue`.
4. Enter a **username**. It must be unique and end in `bot`, for example `museum_tour_queue_bot`. Visitors will search for this name, and the kiosk shows it with a QR code.
5. BotFather replies with a **token** that looks like `123456789:AAH...`. Copy it.

> **Warning:** The token gives full control of the bot. Do not share it, commit it or post it in chats. If it leaks, send `/revoke` to @BotFather to get a new one.

Optional, also through @BotFather:

- `/setdescription` sets the text people see before they press Start.
- `/setuserpic` sets the bot's profile picture.

You don't need to set up the command menu: the app registers `/register`, `/status` and `/cancel` itself when it starts.

### 2. Install

Install [Node.js](https://nodejs.org) 24 or later, then:

```sh
git clone <this repository>
cd queueing-bot
npm install
```

### 3. Configure

```sh
cp .env.example .env
```

Open `.env` and paste the token from step 1:

```sh
BOT_TOKEN=123456789:AAH...
```

Everything else is optional:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Set to `0.0.0.0` so a kiosk on another device can connect over the LAN |
| `DB_PATH` | `data/queue.db` | SQLite database file |
| `DASHBOARD_PASSWORD` | generated once and stored in the database | Reception password |
| `KIOSK_TOKEN` | generated once and stored in the database | Secret part of the kiosk URL |
| `CODE_SECRET` | generated once and stored in the database | Seed for the rotating venue code |
| `COOKIE_SECRET` | generated once and stored in the database | Signs the reception login cookie |

### 4. Start the server

```sh
npm start
```

The app prints what you need:

```
Bot      @museum_tour_queue_bot
Dashboard http://127.0.0.1:3000/   password: <generated>
Kiosk     http://127.0.0.1:3000/kiosk/<token>
Database  /path/to/queueing-bot/data/queue.db
```

1. Open the **Dashboard** URL and sign in with the password shown.
2. Open the **Kiosk** URL fullscreen on the screen facing visitors. You can also open it from the dashboard: **Settings** → kiosk link.
3. In the **Facilitators** panel, set up today's facilitators: add, rename or remove as needed.
4. Check the opening hours and tour length under **Settings**.
5. Test it end to end: register from your own phone using the code on the kiosk.

Run only one instance per bot token. Telegram allows a single long-polling connection, so a second instance would fight the first for messages.

### Event-day checklist

- Turn off laptop sleep, and keep the laptop plugged in.
- Keep a phone hotspot ready as a backup connection.
- Copy `data/queue.db` at the end of each day as a backup. Each day starts with a fresh queue, while settings and facilitators carry over.

## Develop

```sh
npm test
npm run typecheck
```

| Path | Contents |
|---|---|
| `src/main.ts` | Entry point: loads config, wires the bot, service and web server |
| `src/domain.ts` | Pure logic: batching, capacity forecast, venue code |
| `src/queue.ts` | `QueueService`: SQLite storage, commands, notifications, event log |
| `src/bot.ts` | Telegram conversation flow |
| `src/web.ts` | Dashboard, kiosk and API routes |
| `src/strings.ts` | All visitor-facing text, in one place for future translations |
| `public/` | Dashboard, kiosk and login pages |
| `test/` | Tests |

## License

[MIT](LICENSE)
