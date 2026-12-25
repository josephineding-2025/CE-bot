# Exhibition Slot Booking System - Spec (v2)

Guests book a timed slot to enter the exhibition, either online before they arrive (pre-booked) or at the venue (walk-in). Both kinds share one slot grid. Reminders go out through a Telegram bot. Guests prove they are at the venue by entering a per-slot check-in code shown on the kiosk. Reception runs the day from a dashboard.

v2 replaces the v1 model (a live FIFO queue with facilitators who Call, Start and Back batches). Section 15 lists what is removed and what is kept.

## 1. Roles

- **Guest**: books, cancels and checks in through the guest web app, and gets reminders through the Telegram bot.
- **Reception**: uses the dashboard, protected by one shared password.
- **Kiosk**: a read-only display opened via a secret-token link. It runs full screen on an iPad at reception and faces guests.

## 2. Slots and capacity

| Setting | Default |
|---|---|
| Slot length | 20 min |
| Slot spacing | Every 20 min, no buffer |
| Seats per slot | 15 pax |
| Pre-book seats per slot | 9 |
| Walk-in seats per slot | 6 |
| Pre-booking cutoff | `T-80` |
| Check-in window | `T-5` to `T+5` |
| Open time | 15:00 |
| Close time (the last slot must end by this time) | 22:00 |

All settings are editable from the dashboard. Pre-book and walk-in seats must add up to the seats per slot.

- One slot runs at a time (single entrance). Parallel tracks are out of scope for v2.
- The slot grid is generated from the open time to the close time. Slot `T` runs from `T` to `T+20`.
- A booking is one group. Its size depends on the seats left (see "Group size" in section 3). A group is never split across slots.
- **Seat accounting**: seats in use by a slot are the pax of its active bookings.
- **Quota conversion**: at `T-80`, pre-book seats of that slot that are still unsold become open to walk-ins. After `T-80`, a cancelled pre-booked seat also becomes open to walk-ins. Before `T-80`, it returns to the pre-book pool.
- Changing settings affects future slots only. A slot's seats cannot be reduced below what is already booked.

## 3. Booking

One Telegram account can hold several bookings, on the same day or on different days. Every message names the booking's `#N` so the guest can tell them apart.

**Pre-booked (online, from the social media link)**
1. The guest opens the booking page. It lists every slot with the pre-book seats left, for example "17:40, 6 left". A slot that is full, or whose cutoff (`T-80`) has passed, cannot be picked.
2. The guest enters a leader name and pax, and optionally a phone number. Pax is limited as described under "Group size" below.
3. The guest taps "Open Telegram" to link their chat. **The booking is confirmed only after the Telegram link is made**, because reminders need it. Until then the booking holds its seats for 10 minutes, and is released if the guest does not link in time. The hold never runs past the slot's check-in close (`T+5`), so a late walk-in booking gets a shorter hold, and the page shows the exact deadline.
   - **Walk-in without Telegram**: on the unconfirmed page a walk-in guest has a small "Don't have access to Telegram?" choice. It confirms the booking without Telegram. The guest gets a number and a slot but no messages, so their booking page shows their number, the estimated slot and the numbers now entering (refreshing every 10 seconds), tells them to watch the reception screen, and shows the check-in form when their slot opens. Pre-bookings cannot skip Telegram. These guests cannot be flagged or blocked, since there is no account behind them.

**Walk-in (at the venue)**
1. The guest scans the QR on the reception iPad. The QR opens the walk-in link (see "Walk-in link" below).
2. The guest enters a leader name, pax and optionally a phone number, then links Telegram as above.
3. The guest gets a queue number `#N` and an estimated slot time.

**Group size**
- **Pre-booked**: 1 to 9 pax, and never more than the pre-book seats left in the chosen slot. If a slot has 6 pre-book seats left, the guest can pick 1 to 6.
- **Walk-in**: 1 to 10 pax, and never more than the **open capacity** of a slot. The open capacity of a slot is its walk-in seats left, plus its unsold pre-book seats once pre-booking for that slot has closed (`T-80`).
  - Example: a slot has all 6 walk-in seats free and 4 unsold pre-book seats. Its open capacity is 10, so a walk-in can book up to 10 pax.
  - Example: pre-booking for the slot is full. The open capacity is the walk-in seats left, at most 6, so a walk-in can book up to 6 pax.
  - The page offers pax choices up to the largest open capacity among eligible slots, capped at 10. When the guest picks a pax value, the page shows the slot time they would get.
- **Reception**: manual entry accepts any pax.

**Assigning a walk-in to a slot.** The group goes to the closest eligible slot whose open capacity holds the whole group.
- A slot is eligible only while it has not begun. It has begun once the clock reaches its start `T`, or earlier if reception pressed **Start now** on it in the dashboard. A walk-in at 17:24 therefore gets the 17:40 slot, not the 17:20 slot that is already running. A walk-in booked in the check-in window before `T` (from `T-5`) checks in right away.
- **Start now**: reception can start an upcoming slot early, for example when the room is full and the group is already inside. The slot stops taking walk-ins at once. Guests already booked in it can still check in until `T+5`.
- Example: pre-booking is full and the group is 6 pax. It goes to the closest slot with all 6 walk-in seats free.
- Example: the group is 2 pax. It goes to the closest slot with 2 seats open, which may be a partly filled slot earlier than that.
- The queue number `#N` follows booking time. The slot is first-fit, so a small group can land in an earlier slot than a larger group that booked before it.

**Estimate.** The walk-in estimate is the start of the slot assigned at booking, shown as a time. It does not change unprompted. It moves earlier only when the guest accepts an offer for freed seats (section 8). The slot becomes firm at `T-10`, when the reminder goes out. The web app says "Estimated, confirmed 10 minutes before".

**Queue numbers.** Every booking, pre-booked or walk-in, takes the next `#N` from one sequence per day. The sequence resets each day.

**Walk-in link**
- The walk-in page lives only at `/w/<token>`. The token is 12 or more random characters, generated on the server and stored in the database.
- The pre-booking page at `/book` is public and never offers walk-in booking.
- The kiosk QR encodes the full `/w/<token>` link. It stays the same until reception rotates it.
- The server checks the token on every walk-in request, not only when the page loads. A valid token sets a short-lived session cookie, and booking needs that cookie.
- A wrong or expired token shows a plain page: "Please scan the QR code at the venue."
- **Rotation is manual.** The dashboard has a "Rotate walk-in link" button. It generates a new token. The old token stops working for new walk-in bookings immediately, and the iPad shows the new QR straight away. A guest who is already filling in the form keeps a 2 minute grace period.
- Existing bookings are not affected by rotation. Each booking has its own booking link tied to the guest's Telegram chat.
- Reception rotates when ghost walk-ins appear or when the link is posted outside the venue. The dashboard shows walk-ins booked in the last 10 minutes and the walk-in no-show rate to help with the decision.
- The page is `noindex`, and no public page links to it.
- This is friction, not security. A guest at the venue can still photograph the QR and share it. The per-slot check-in code is the real gate.

## 4. Timeline of one booking (slot time `T`)

Example for the 17:40 slot:

| Time | Event |
|---|---|
| 16:20 (`T-80`) | Pre-booking for this slot closes. Unsold pre-book seats become open to walk-ins. |
| 16:40 (`T-60`) | **Pre-booked only**: reconfirm request, "Still coming? Tap Yes". No answer within 10 min releases the booking. |
| 17:30 (`T-10`) | Reminder to all. A walk-in's slot becomes firm. |
| 17:35 (`T-5`) | "Go to the venue now and check in." Check-in opens. |
| 17:35 to 17:45 | The guest enters the 17:40 check-in code. |
| 17:45 (`T+5`) | The door closes. Anyone not checked in becomes a no-show and their seats are released. |
| 18:00 (`T+20`) | The slot ends on the clock. |

- **Late bookings**: a booking made after a reminder's time skips that reminder. Example: a walk-in booked at 17:33 for 17:40 gets the "go now and check in" message immediately.
- A walk-in booked into a slot already inside its window gets the check-in message immediately.

## 5. Check-in

- Each slot has its own 4-digit code, derived from an HMAC of a secret and the slot id. It is not stored, so a restart never changes it.
- The kiosk shows the code only while that slot's check-in window is open (`T-5` to `T+5`).
- The kiosk only displays the code. The guest enters it on their own booking page (`/b/<link>`), which they open from the link in their Telegram messages (confirmation, reminder, check-in, and `/status`) or from the page they were sent to after booking. The check-in message also carries an "Open my booking" button when the site address is https. The site address comes from `PUBLIC_URL`. On a correct code the booking becomes **checked in**.
- **Brute-force guard**: 5 wrong attempts puts that booking in a 1 minute cooldown.
- A guest who checks in at `T+5` gets only the time until `T+20`. Slots end on the clock, so a late start never pushes later slots back.
- Reception does a headcount at the entrance. That is the final check.
- **Staff admit**: when the door closes at `T+5`, reception may admit guests who are physically waiting into seats freed by no-shows, using the dashboard "Admit" action. This is the only entry after the window.

## 6. Early entry for pre-booked guests

A pre-booked guest who arrives early and wants to go in sooner is not moved. Staff tell them to:

1. Cancel their pre-booking.
2. Scan the walk-in QR and book the earliest available slot. If the next slot has not begun and has open capacity, they get it, and walk straight in once its check-in window opens.

## 7. Cancel, no-show and restore

- **Cancel**: any time before the slot, from the web app or with `/cancel` in the bot. Seats are released as in section 2 and the walk-in queue is re-estimated.
- **Late cancel**: a cancel after `T-15` is allowed but logged as late.
- **No-show**: not checked in by `T+5`. Seats are released and the guest is notified.
- **Restore**: reception may restore a no-show once, if the seats are still free.
- **Strikes**: each no-show, late cancel (guest cancels after `T-15`) and missed reconfirm adds one strike to the guest's Telegram account. Restoring a no-show takes its strike back. Cancels by reception never count. Strikes carry across days.
- **Flagging**: an account at the strike limit (setting `flagStrikes`, default 2) shows in the dashboard's "Flagged accounts" list, and its bookings carry a strike mark.
- **Blocking**: reception can block an account from any of its bookings. Its unconfirmed and waiting bookings are cancelled and the seats offered on, and the guest is told. A blocked account cannot confirm a new booking: opening the Telegram link releases the booking and tells the guest to see reception. Unblocking lifts the block and clears the strikes. Only guests with Telegram can be blocked, and a guest can get round it with another Telegram account, so reception judgement still matters.
- **Manual entry**: reception can add a booking without Telegram. These take `#N` too and are tagged "no Telegram".

## 8. Filling freed seats

Seats are freed before a slot starts by a cancel, a missed reconfirm or a no-show. Guests never leave halfway. If they do, the exhibition continues with the remaining attendees and no seats are reassigned.

- **Offer**: freed seats are offered to the walk-in queue in order, to a group that fits. The offer reads "An earlier slot is available at HH:MM. Accept?". The guest has 5 minutes, or until the end of that slot's check-in window if that comes first.
- If the guest accepts, the booking moves to that slot. If they ignore or decline, the offer goes to the next group. Nobody is moved earlier without a yes.
- **Standby pool**: the next 2 or 3 walk-in groups are the standby pool. Offers go to them in order.
- A pre-booked guest never loses their seat to a walk-in unless they miss the check-in window or cancel.

## 9. Notifications (bot)

Every bot message, button and status line is Chinese first and English second, in one message. The booking, kiosk and dashboard pages follow the poster theme.

| When | To | Message |
|---|---|---|
| Booking confirmed | All | `#N`, slot time (estimated for walk-ins) and a link to the booking page |
| `T-60` | Pre-booked | Reconfirm request |
| `T-10` | All | Slot reminder |
| `T-5` | All | Go to the venue and check in |
| Moved | Walk-in | The guest accepted an offer, and the new slot is confirmed |
| Offer | Walk-in standby | An earlier slot is available, accept within 5 min |
| Released | Pre-booked | Booking released after a missed reconfirm |
| No-show | All | The door closed and seats were released |
| Broadcast | Everyone with an active booking today | Free text from the dashboard, prefixed with "[Broadcasted message to all]" |

Each notification is sent once, and the sent flag is persisted so a restart never sends it twice. The bot also supports `/status` and `/cancel`.

## 10. Kiosk

The kiosk is a page opened full screen on an iPad at reception. It updates live, so a rotated QR or a new slot code appears at once.

- **QR code**: the walk-in link QR, the same until reception rotates it.
- **Check-in code**: the current slot's code, large, with a countdown to `T+5`, shown only during that slot's window. Between windows, it shows "Next check-in opens at HH:MM".
- **Now entering**: the queue numbers `#N` of the groups in the slot that is checking in.
- **Status**: replaced by "Full" or "Closed" when walk-in booking is not open.
- **Estimated slot if you join now**: the start time of the slot a new walk-in would get.

## 11. Dashboard

- **Slot grid**: every slot of the day with its pre-book and walk-in seats, booked pax, checked-in pax and status (upcoming, check-in open, running, done).
- **Walk-in queue**: groups with their estimated slots, and the standby pool.
- **Check-in monitor**: for the slot in its window, who has checked in and who has not, with live counts.
- **Walk-in link**: the "Rotate walk-in link" button, walk-ins booked in the last 10 minutes and the walk-in no-show rate.
- **Actions**: add a manual booking, cancel, mark no-show, restore, admit at the door, block or unblock an account, broadcast, open or close registration.
- **Add booking**: after reception adds a guest, a box shows their number, slot and a QR code of their booking page, with the link to copy. Added guests are listed in the walk-in queue panel, tagged "added by reception". They get no messages: reception tells them their number and slot, or they scan the QR to follow their status.
- **Flagged accounts**: accounts at the strike limit and every blocked account, with a breakdown of their strikes.
- **Settings**: slot length, seats, pre-book split, cutoff, open and close times.
- **Event log**: an append-only timeline, as in v1.
- **Registration**: reception can open or close walk-in booking and pre-booking by hand. Walk-in booking shows "Full" on the kiosk while no walk-in capacity remains in the slots left today, and reopens by itself when seats come back. Walk-in booking is also closed before the open time and after the last check-in window.

## 12. Days and logging

- **Three-day event**: every booking is stamped with its event day (Asia/Kuala_Lumpur). Each day starts fresh and nothing carries over.
- **Settings** persist across days.
- **Event log**: append-only. It records booked, confirmed, reconfirmed, released, cancelled, no_show, checked_in, admitted, restored, offered, moved, settings changed, walk-in link rotated, broadcast, and registration opened or closed.

## 13. Stack and deployment

- **Process**: one Node.js process using TypeScript, Hono, grammY (long polling), SQLite and SSE for live updates, as in v1.
- **Deployment**: the whole app is deployed as one server instance, with SQLite on a persistent disk. The booking page is public. The dashboard (password) and the kiosk (secret link) are opened at reception, so both depend on the venue internet.
- **Restart-safe**: all state lives in SQLite. Check-in codes are derived from the slot id and a secret, so a restart changes nothing.
- **Timezone**: pinned to `Asia/Kuala_Lumpur` (GMT+8).
- **Secrets**: `BOT_TOKEN`, the dashboard password, the kiosk token, the code secret and a cookie secret live in the environment or the database. The walk-in token lives in the database so it can be rotated.

## 14. Risks and open points

1. **Walk-in booking is gated by a link, not by presence.** In v1 the rotating venue code stopped remote sign-ups. In v2 the walk-in link only keeps casual outsiders away, and anyone at the venue can share a photo of the QR. A ghost walk-in holds seats until `T+5`. Mitigations in this spec: the secret link with manual rotation, a mandatory Telegram link, no-show flags, and "Full" when no seats remain. One account can book many groups, so repeat no-shows are the main way to spot misuse. Automatic rotation on a timer can be added later if ghost bookings show up.
2. **Venue internet.** The dashboard and the kiosk run from the deployed server, so a connection loss stops reception. Keep a phone hotspot ready as a backup.
3. **Single entrance.** v2 assumes one slot at a time. Parallel tours need a track dimension in the slot grid.
4. **Seat split.** 9 pre-book and 6 walk-in is a starting point. Watch the pre-book no-show rate on day one and tune it.
5. **First-fit walk-ins.** A small group can be placed ahead of a larger group that booked earlier. This keeps seats full, but a large group may wait longer than the queue number suggests.

## 15. From v1 to v2

**Removed**: facilitators, the Call, Start and Back cycle, FIFO batch planning, pinned batches, the capacity forecast and the rotating 30 second venue code.

**Kept**: the Telegram bot with long polling, SQLite, Hono, SSE, the password dashboard, the kiosk token link, the event log, three-day handling, per-day `#N`, no-show and restore, broadcast, and the "closed" and "full" states.

**New**: the slot grid and booking model, pre-booking with reconfirm, per-slot check-in codes, the guest web app, the rotatable walk-in link, walk-in offers and the standby pool.

## 16. Ops checklist

- Keep a phone hotspot ready as a backup connection at reception.
- iPad kiosk: open the kiosk link full screen (Add to Home Screen, or Safari full screen), turn on Guided Access, set Auto-Lock to Never and keep it plugged in.
- Keep the dashboard device plugged in with sleep disabled.
- Test the kiosk code, the QR scan, link rotation and the Telegram reminders before opening.
- Export or copy the database at the end of each day.
