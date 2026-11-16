# Tour Queue System - Spec (v1)

A queue for a guided tour with limited facilitators. Visitors register through a Telegram bot only after proving they are physically at the venue. Reception runs the queue from a local web dashboard. A kiosk screen faces visitors.

## Roles

- **Visitor**: uses the Telegram bot only.
- **Reception**: uses the dashboard, protected by one shared password.
- **Kiosk**: a read-only display window opened via a secret-token link.
- **Facilitators**: do not use the system. They are modelled as slots.

## Registration (bot)

Flow: `/register`, then venue code, then leader name, then pax (1 to 10), then phone number (optional, typed, can be skipped), then a confirmation showing queue number `#N` and the estimated wait.

- **Venue code**: 4 digits, TOTP-style (HMAC of a secret and the 30s time window). It rotates every 30s. The bot accepts the current code and the previous one.
- **Brute-force guard**: 5 wrong attempts puts that Telegram account in a 1 minute cooldown.
- **One registration per account**: each Telegram account can hold one active registration per day.
- **Capacity re-check**: capacity is checked again at final submit. If registration closed mid-flow, the bot replies "Sorry, just filled up".
- **Commands**: `/status` shows position and estimated wait. `/cancel` leaves the queue.
- **Closed bot**: while registration is closed, the bot rejects all codes.

## Queue and batching

- **Strict FIFO auto-batching**: the system proposes the next batch from the head of the queue, up to a soft threshold (default 10 pax). It never skips ahead to fill gaps.
- **Overrides**: reception can add or remove groups in the proposed batch. Exceeding the threshold shows a warning but does not block. A group larger than the threshold becomes its own batch, with a warning.
- **Manual batches**: reception can drag a waiting group onto another batch in the queue. That batch is then pinned: it stays together as one batch (even past the threshold) at the position of its earliest member, so it can be called with one click. Everyone else keeps strict FIFO auto-batching around it. **Unpin** returns the batch to auto-batching. A pinned batch left with a single group dissolves on its own. Clicking a batch heading selects that whole batch.
- **Facilitators**: reception adds, renames (click the name), and removes facilitators from the dashboard. A facilitator with a called or touring batch cannot be removed, and at least one must remain. Capacity follows the list immediately.
- **Facilitator cycle**: each facilitator runs the cycle **Call**, then **Start**, then **Back**.
  - **Call** notifies the groups in the batch to come to the counter.
  - Between Call and Start, reception may mark groups **No-show**. The dashboard shows "Called N min ago".
  - **Start** stamps the actual tour start time.
  - **Back** stamps the end time and frees the slot.
- **No-show**: the group is removed and notified. If they turn up later, reception either taps **Skip to front** (restored into the next batch) or tells them to re-register.
- **Partial no-show**: no action needed.
- **Manual entry**: reception can add groups without Telegram. Any pax count is allowed. These groups share the `#N` sequence and are tagged "no Telegram".
- **Queue numbers**: plain `#N`, resetting each day.

## Capacity

Settings, all editable live from the dashboard (facilitators are managed in their own panel and start as 5):

| Setting | Default |
|---|---|
| Tour duration | 30 min |
| Changeover buffer | 5 min |
| Batch soft threshold | 10 pax |
| Reminder lead time | 10 min |
| Open time | 15:00 |
| Close time (all tours must end by) | 22:00 |

Per-slot prediction:

- A busy slot is expected free at `start + duration + buffer`.
- If a tour runs over, the slot is treated as free "now", re-evaluated every minute.
- A slot fits `floor((close - duration - free) / (duration + buffer)) + 1` more tours, provided its free time is no later than `close - duration`.

Total capacity is the sum across all slots. It is compared with the number of batches the current queue needs (a FIFO batching simulation). The dashboard shows "Queue: X batches · Capacity: Y left", coloured green, amber, or red.

- **Auto-close**: when the queue needs more batches than remain, registration closes automatically and the kiosk shows "Full".
- **No auto-reopen**: when capacity comes back (a cancel, a settings change, or an early return), the dashboard prompts reception: "Capacity available for ~N groups. Reopen registration?"
- **Manual toggle**: reception can open or close registration by hand, for example during rain. While closed, the kiosk shows "Closed".
- **Open early**: before the opening time, the toggle reads "Open now". Opening early treats the day's hours as starting at that moment, so tours and capacity are planned from then. Registration cannot be opened after the close time; change the close time instead.
- **Opening hours**: open time and close time are dashboard settings (defaults 15:00 and 22:00), editable at any time, and changes apply immediately. Outside opening hours, registration is closed and the kiosk shows "Closed".

## Notifications (bot)

1. **Registered**: confirms `#N` and the estimated wait.
2. **Reminder**: sent once when the predicted call time is within the reminder lead time.
3. **Called**: "come to the counter now".
4. **Bumped**: "slight delay" if a group is removed from a batch.
5. **No-show**: sent when reception marks the group as a no-show.
6. **Broadcast**: free text from the dashboard, sent to everyone waiting or called, prefixed with "[Broadcasted message to all]". The dashboard warns how many groups it reaches and that it cannot be unsent. Every broadcast is logged.

`/status` is available on demand. Each notification is sent once, and the sent flag is persisted so a restart never double-sends.

## Kiosk

- **Code**: the rotating code, large, with a countdown ring. It is replaced by "Full" or "Closed" when registration is not open.
- **Instructions**: the bot handle, short instructions, and a QR code to `t.me/<bot>` (convenience only, since the code is the gate).
- **Now calling**: the `#N` numbers in the currently called batch.
- **Estimated wait if you join now**: shown as a rounded range, for example "~40-50 min".

## Days and logging

- **Three-day event**: every entry is stamped with its event day (Asia/Kuala_Lumpur). Each day starts with a fresh queue, and nothing carries over.
- **Settings** persist across days.
- **Event log**: append-only. It records registered, called, started, back, no-show, restored, cancelled, rebatched, facilitator changes, settings changed, broadcast sent, and registration opened or closed, with a capacity snapshot on each change. The dashboard shows it as a timeline.

## Stack and runtime

- **Process**: runs locally as one process started with `npm start`. TypeScript, Hono, grammY (long polling, so no public URL is needed), SQLite, and SSE for live updates.
- **Network**: binds to `localhost` by default (laptop plus external monitor for the kiosk). A `HOST` setting enables LAN access so a separate kiosk device can connect.
- **Restart-safe**: all state lives in SQLite. The venue code is derived from time, so a restart does not desync the kiosk and bot.
- **Timezone**: pinned to `Asia/Kuala_Lumpur` (GMT+8).
- **Secrets**: `BOT_TOKEN`, the dashboard password, the kiosk token, and the code secret live in `.env`.

## Ops checklist

- Keep a phone hotspot ready as a backup connection.
- Disable laptop sleep and keep the laptop plugged in.
- Copy the `.db` file at the end of each day.

## TODO (after v1)

- Chinese and Malay translations, with a per-user language choice in the bot and a bilingual kiosk. All user-facing strings already live in one file.
