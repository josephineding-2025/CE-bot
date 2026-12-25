import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  checkInClosesAt,
  checkInCode,
  checkInOpensAt,
  DEFAULT_SLOT_SETTINGS,
  maxWalkinPax,
  NO_USE,
  openCapacity,
  prebookClosesAt,
  prebookLeft,
  slotEnd,
  slotPhase,
  slotStarts,
  walkinSeats,
  walkinSlotFor,
  type SeatUse,
  type SlotPhase,
  type SlotSettings,
  type SlotUse,
} from './slots.ts';
import { bookingText as bt, slotLabel } from './strings.ts';
import { atClock, clockOf, dayOf, isClock } from './time.ts';

const MINUTE = 60_000;
const PENDING_MINUTES = 10;
const STANDBY_POOL = 3;
const MAX_CODE_ATTEMPTS = 5;
const LOCKOUT_MS = 60_000;
const TOKEN_GRACE_MS = 2 * MINUTE;

export class BookingError extends Error {}

/** An inline button: either a callback (`data`) or a link (`url`). */
export interface Button {
  text: string;
  data?: string;
  url?: string;
}

export interface Notifier {
  send(chatId: number, text: string, buttons?: Button[][]): void;
}

export type BookingSource = 'prebook' | 'walkin' | 'manual';
export type BookingStatus = 'pending' | 'booked' | 'checked_in' | 'no_show' | 'cancelled' | 'released';

export interface Booking {
  id: number;
  day: string;
  number: number | null;
  slotStart: number;
  source: BookingSource;
  leaderName: string;
  pax: number;
  phone: string | null;
  chatId: number | null;
  status: BookingStatus;
  accessToken: string;
  pendingUntil: number | null;
  reconfirmedAt: number | null;
  restored: boolean;
  createdAt: number;
}

export type Registration =
  | { kind: 'open' }
  | { kind: 'closed'; reason: 'manual' | 'before_hours' | 'after_hours' | 'full' };

export interface BookingInput {
  leaderName: string;
  pax: number;
  phone?: string | null;
}

export type BookResult =
  | { ok: true; booking: Booking }
  | { ok: false; reason: 'closed' | 'full' | 'cutoff' | 'no_such_slot' | 'name' | 'phone' | 'pax'; max?: number };

export type LinkResult =
  | { ok: true; booking: Booking }
  | { ok: false; reason: 'unknown' | 'expired' | 'blocked' };

export type NoTelegramResult =
  | { ok: true; booking: Booking }
  | { ok: false; reason: 'unknown' | 'expired' | 'telegram_required' };

export type CheckInResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'status' | 'window' | 'wrong' | 'locked'; attemptsLeft?: number; retryInSeconds?: number };

export type OfferResult =
  | { ok: true; booking: Booking }
  | { ok: false; reason: 'gone' | 'expired' | 'full' };

export interface PrebookOption {
  startsAt: number;
  left: number;
  maxPax: number;
  closed: 'cutoff' | 'full' | null;
}

export interface SlotView {
  startsAt: number;
  endsAt: number;
  phase: SlotPhase;
  prebookLeft: number;
  openCapacity: number;
  bookedPax: number;
  checkedInPax: number;
  /** Reception started this slot ahead of its time. */
  started: boolean;
}

export type StrikeKind = 'no_show' | 'late_cancel' | 'no_reconfirm';

/** An account (one Telegram chat) that reception may want to look at. `ref` is one of its booking ids. */
export interface AccountFlag {
  ref: number;
  name: string;
  strikes: number;
  noShows: number;
  lateCancels: number;
  missedReconfirms: number;
  blocked: boolean;
}

export interface Offer {
  id: number;
  bookingId: number;
  slotStart: number;
  expiresAt: number;
}

export interface KioskState {
  now: number;
  registration: Registration;
  maxWalkinPax: number;
  walkinEstimate: number | null;
  checkIn: { startsAt: number; code: string; closesAt: number } | null;
  nextCheckInOpensAt: number | null;
  nowEntering: number[];
}

export interface LogEntry {
  id: number;
  at: number;
  type: string;
  message: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  number INTEGER,
  slot_start INTEGER NOT NULL,
  source TEXT NOT NULL,
  leader_name TEXT NOT NULL,
  pax INTEGER NOT NULL,
  phone TEXT,
  chat_id INTEGER,
  status TEXT NOT NULL,
  access_token TEXT NOT NULL UNIQUE,
  pending_until INTEGER,
  reconfirmed_at INTEGER,
  restored INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (day, number)
);
CREATE INDEX IF NOT EXISTS bookings_slot ON bookings (slot_start);
CREATE TABLE IF NOT EXISTS sent (
  booking_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (booking_id, kind)
);
CREATE TABLE IF NOT EXISTS offers (
  id INTEGER PRIMARY KEY,
  booking_id INTEGER NOT NULL,
  slot_start INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  UNIQUE (booking_id, slot_start)
);
CREATE TABLE IF NOT EXISTS strikes (
  id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  booking_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (booking_id, kind)
);
CREATE INDEX IF NOT EXISTS strikes_chat ON strikes (chat_id);
CREATE TABLE IF NOT EXISTS slot_starts (
  slot_start INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blocks (
  chat_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS booking_log (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  message TEXT NOT NULL
);
`;

export function openBookingDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

type Row = Record<string, unknown>;

function toBooking(r: Row): Booking {
  return {
    id: Number(r.id),
    day: String(r.day),
    number: r.number === null ? null : Number(r.number),
    slotStart: Number(r.slot_start),
    source: r.source as BookingSource,
    leaderName: String(r.leader_name),
    pax: Number(r.pax),
    phone: r.phone === null ? null : String(r.phone),
    chatId: r.chat_id === null ? null : Number(r.chat_id),
    status: r.status as BookingStatus,
    accessToken: String(r.access_token),
    pendingUntil: r.pending_until === null ? null : Number(r.pending_until),
    reconfirmedAt: r.reconfirmed_at === null ? null : Number(r.reconfirmed_at),
    restored: Number(r.restored) === 1,
    createdAt: Number(r.created_at),
  };
}

const label = (b: Pick<Booking, 'number' | 'leaderName' | 'pax'>) => `#${b.number ?? '?'} ${b.leaderName} (${b.pax} pax)`;

/** A booking holds seats while it is confirmed, or while its Telegram link is still pending. */
const HOLDING = "(status IN ('booked', 'checked_in') OR (status = 'pending' AND pending_until > ?))";

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const SETTING_RANGES: Record<Exclude<keyof SlotSettings, 'openTime' | 'closeTime'>, [number, number]> = {
  slotMinutes: [5, 240],
  seatsPerSlot: [1, 500],
  prebookSeats: [0, 500],
  maxPrebookPax: [1, 500],
  maxWalkinPax: [1, 500],
  prebookCutoffMinutes: [0, 24 * 60],
  reconfirmLeadMinutes: [0, 24 * 60],
  reconfirmGraceMinutes: [1, 240],
  reminderLeadMinutes: [0, 240],
  checkInLeadMinutes: [0, 120],
  checkInGraceMinutes: [0, 120],
  lateCancelMinutes: [0, 24 * 60],
  offerMinutes: [1, 120],
  flagStrikes: [1, 20],
};

export class BookingService {
  private listeners = new Set<() => void>();
  private outbox: [number, string, Button[][] | undefined][] = [];
  private attempts = new Map<number, { count: number; lockedUntil: number }>();

  private db: DatabaseSync;
  private notifier: Notifier;
  private codeSecret: string;
  private clock: () => number;
  private publicUrl: string;

  constructor(db: DatabaseSync, notifier: Notifier, codeSecret: string, clock: () => number = Date.now, publicUrl = '') {
    this.publicUrl = publicUrl.replace(/\/$/, '');
    this.db = db;
    this.notifier = notifier;
    this.codeSecret = codeSecret;
    this.clock = clock;
  }

  /** The guest's own booking page, where they enter the check-in code. Null when the site address is not known. */
  bookingLink(b: Pick<Booking, 'accessToken'>): string | null {
    return this.publicUrl ? `${this.publicUrl}/b/${b.accessToken}` : null;
  }

  /** Telegram only accepts public https links on buttons, so the link is also written in the text. */
  private linkButtons(link: string | null): Button[][] | undefined {
    return link?.startsWith('https://') ? [[{ text: bt.openBooking, url: link }]] : undefined;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Runs one command atomically, then sends its messages and wakes the live views. */
  private run<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    let result: T;
    try {
      result = fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.outbox = [];
      throw error;
    }
    const messages = this.outbox;
    this.outbox = [];
    for (const [chatId, text, buttons] of messages) this.notifier.send(chatId, text, buttons);
    for (const listener of this.listeners) listener();
    return result;
  }

  private notify(chatId: number | null, text: string, buttons?: Button[][]): void {
    if (chatId !== null) this.outbox.push([chatId, text, buttons]);
  }

  /** True the first time a message kind is claimed for a booking, so each one is sent once and survives restarts. */
  private claim(bookingId: number, kind: string, now: number): boolean {
    const result = this.db.prepare('INSERT OR IGNORE INTO sent (booking_id, kind, at) VALUES (?, ?, ?)').run(bookingId, kind, now);
    return Number(result.changes) === 1;
  }

  private sentAt(bookingId: number, kind: string): number | null {
    const row = this.db.prepare('SELECT at FROM sent WHERE booking_id = ? AND kind = ?').get(bookingId, kind);
    return row ? Number(row.at) : null;
  }

  private log(type: string, message: string, now: number): void {
    this.db.prepare('INSERT INTO booking_log (day, at, type, message) VALUES (?, ?, ?, ?)').run(dayOf(now), now, type, message);
  }

  // ---- settings -----------------------------------------------------------

  settings(): SlotSettings {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'slot_settings'").get();
    if (!row) return DEFAULT_SLOT_SETTINGS;
    const stored = JSON.parse(String(row.value)) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(DEFAULT_SLOT_SETTINGS).map(([key, fallback]) => [key, stored[key] ?? fallback]),
    ) as unknown as SlotSettings;
  }

  updateSettings(patch: Partial<SlotSettings>): void {
    this.run(() => {
      const next = { ...this.settings(), ...patch };
      for (const [key, [min, max]] of Object.entries(SETTING_RANGES) as [keyof typeof SETTING_RANGES, [number, number]][]) {
        const value = next[key];
        if (!Number.isInteger(value) || value < min || value > max) throw new BookingError(`${key} must be a whole number from ${min} to ${max}`);
      }
      for (const key of ['openTime', 'closeTime'] as const) {
        if (!isClock(next[key])) throw new BookingError(`${key} must look like 15:00`);
      }
      if (next.prebookSeats > next.seatsPerSlot) throw new BookingError('Pre-book seats cannot be more than the seats per slot');
      if (slotStarts('2000-01-01', next).length === 0) throw new BookingError('The open and close times leave no room for a slot');

      const now = this.clock();
      const upcoming = this.db
        .prepare(`SELECT * FROM bookings WHERE slot_start > ? AND ${HOLDING}`)
        .all(now, now)
        .map(toBooking);
      const use = new Map<number, SeatUse>();
      for (const b of upcoming) {
        if (!slotStarts(b.day, next).includes(b.slotStart)) throw new BookingError(`A booking at ${clockOf(b.slotStart)} would no longer fit the slot times`);
        const current = use.get(b.slotStart) ?? { prebook: 0, other: 0 };
        if (b.source === 'prebook') current.prebook += b.pax;
        else current.other += b.pax;
        use.set(b.slotStart, current);
      }
      for (const [start, u] of use) {
        const fits = u.prebook <= next.prebookSeats && u.other <= walkinSeats(next) && u.prebook + u.other <= next.seatsPerSlot;
        // Unsold pre-book seats are open to walk-ins after the cutoff, so only the total matters then.
        const afterCutoff = now >= prebookClosesAt(start, next);
        if (afterCutoff ? u.prebook + u.other > next.seatsPerSlot : !fits) {
          throw new BookingError(`The ${clockOf(start)} slot already has more booked than the new seats allow`);
        }
      }
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('slot_settings', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
      this.log('settings', `Settings changed: ${Object.keys(patch).join(', ')}`, now);
    });
  }

  // ---- registration switches and the walk-in link ---------------------------

  private flag(key: string): boolean {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value === '1' : true;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? String(row.value) : null;
  }

  setRegistrationOpen(kind: 'walkin' | 'prebook', open: boolean): void {
    this.run(() => {
      this.setMeta(`${kind}_open`, open ? '1' : '0');
      this.log('registration', `${kind === 'walkin' ? 'Walk-in' : 'Pre-booking'} ${open ? 'opened' : 'closed'}`, this.clock());
    });
  }

  walkinRegistration(now = this.clock()): Registration {
    if (!this.flag('walkin_open')) return { kind: 'closed', reason: 'manual' };
    const s = this.settings();
    const day = dayOf(now);
    const starts = slotStarts(day, s);
    const last = starts.at(-1);
    if (last === undefined || now >= last) return { kind: 'closed', reason: 'after_hours' };
    if (now < atClock(day, s.openTime)) return { kind: 'closed', reason: 'before_hours' };
    if (maxWalkinPax(this.slotUses(day, now), now, s) < 1) return { kind: 'closed', reason: 'full' };
    return { kind: 'open' };
  }

  prebookOpen(): boolean {
    return this.flag('prebook_open');
  }

  /** The walk-in link token. Created on first use and replaced by `rotateWalkinToken`. */
  walkinToken(): string {
    const existing = this.getMeta('walkin_token');
    if (existing) return existing;
    const token = randomBytes(9).toString('base64url');
    this.setMeta('walkin_token', token);
    return token;
  }

  rotateWalkinToken(): string {
    return this.run(() => {
      const now = this.clock();
      this.setMeta('walkin_token_previous', this.walkinToken());
      this.setMeta('walkin_token_previous_until', String(now + TOKEN_GRACE_MS));
      const token = randomBytes(9).toString('base64url');
      this.setMeta('walkin_token', token);
      this.log('link', 'Walk-in link rotated', now);
      return token;
    });
  }

  /** The current token, or the previous one for a short grace period so a guest mid-form is not thrown out. */
  isWalkinToken(token: string, now = this.clock()): boolean {
    if (sameSecret(token, this.walkinToken())) return true;
    const previous = this.getMeta('walkin_token_previous');
    const until = Number(this.getMeta('walkin_token_previous_until') ?? 0);
    return previous !== null && now < until && sameSecret(token, previous);
  }

  // ---- reading seats --------------------------------------------------------

  private seatUse(day: string, now: number): Map<number, SeatUse> {
    const rows = this.db
      .prepare(`SELECT slot_start, source, SUM(pax) AS pax FROM bookings WHERE day = ? AND ${HOLDING} GROUP BY slot_start, source`)
      .all(day, now);
    const use = new Map<number, SeatUse>();
    for (const row of rows) {
      const start = Number(row.slot_start);
      const entry = use.get(start) ?? { prebook: 0, other: 0 };
      if (row.source === 'prebook') entry.prebook += Number(row.pax);
      else entry.other += Number(row.pax);
      use.set(start, entry);
    }
    return use;
  }

  private slotUses(day: string, now: number): SlotUse[] {
    const use = this.seatUse(day, now);
    const started = new Set(this.db.prepare('SELECT slot_start FROM slot_starts').all().map((r) => Number(r.slot_start)));
    return slotStarts(day, this.settings()).map((startsAt) => ({ startsAt, use: use.get(startsAt) ?? NO_USE, started: started.has(startsAt) }));
  }

  /**
   * Reception starts a slot before its time. From then on walk-ins are placed in a later slot.
   * Guests already booked can still check in until the window closes.
   */
  startSlot(slotStart: number): void {
    this.run(() => {
      const now = this.clock();
      const slot = this.slotUses(dayOf(now), now).find((u) => u.startsAt === slotStart);
      if (!slot) throw new BookingError('No such slot today');
      if (slot.started || now >= slotStart) throw new BookingError('This slot has already begun');
      this.db.prepare('INSERT INTO slot_starts (slot_start, at) VALUES (?, ?)').run(slotStart, now);
      this.log('started', `${clockOf(slotStart)} slot started early`, now);
    });
  }

  slots(day = dayOf(this.clock())): SlotView[] {
    const now = this.clock();
    const s = this.settings();
    const rows = this.db
      .prepare("SELECT slot_start, status, SUM(pax) AS pax FROM bookings WHERE day = ? AND status IN ('booked', 'checked_in') GROUP BY slot_start, status")
      .all(day);
    return this.slotUses(day, now).map(({ startsAt, use, started }) => {
      const pax = (status: string) => rows.filter((r) => Number(r.slot_start) === startsAt && r.status === status).reduce((sum, r) => sum + Number(r.pax), 0);
      return {
        startsAt,
        endsAt: slotEnd(startsAt, s),
        phase: slotPhase(startsAt, now, s),
        prebookLeft: prebookLeft(use, startsAt, now, s),
        openCapacity: openCapacity(use, startsAt, now, s),
        bookedPax: pax('booked') + pax('checked_in'),
        checkedInPax: pax('checked_in'),
        started: Boolean(started),
      };
    });
  }

  /** What the online booking page lists for one day. */
  prebookOptions(day: string): PrebookOption[] {
    const now = this.clock();
    const s = this.settings();
    return this.slotUses(day, now).map(({ startsAt, use }) => {
      const left = prebookLeft(use, startsAt, now, s);
      const closed = now >= prebookClosesAt(startsAt, s) ? 'cutoff' : left === 0 ? 'full' : null;
      return { startsAt, left, maxPax: Math.min(s.maxPrebookPax, left), closed };
    });
  }

  /** Largest walk-in group, and the slot a group of `pax` would get (null when nothing fits). */
  walkinOptions(pax = 1): { maxPax: number; estimate: number | null } {
    const now = this.clock();
    const uses = this.slotUses(dayOf(now), now);
    return { maxPax: maxWalkinPax(uses, now, this.settings()), estimate: walkinSlotFor(uses, pax, now, this.settings()) };
  }

  // ---- booking ----------------------------------------------------------------

  private booking(id: number): Booking {
    const row = this.db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
    if (!row) throw new BookingError('Booking not found');
    return toBooking(row);
  }

  bookingById(id: number): Booking | null {
    const row = this.db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
    return row ? toBooking(row) : null;
  }

  bookingByToken(token: string): Booking | null {
    const row = this.db.prepare('SELECT * FROM bookings WHERE access_token = ?').get(token);
    return row ? toBooking(row) : null;
  }

  bookings(day = dayOf(this.clock())): Booking[] {
    return this.db.prepare('SELECT * FROM bookings WHERE day = ? ORDER BY slot_start, COALESCE(number, 1000000), id').all(day).map(toBooking);
  }

  /** Every booking a chat can still act on: confirmed, and its slot has not finished. A chat may hold several. */
  activeBookingsForChat(chatId: number, now = this.clock()): Booking[] {
    const s = this.settings();
    return this.db
      .prepare("SELECT * FROM bookings WHERE chat_id = ? AND status IN ('booked', 'checked_in') AND slot_start + ? > ? ORDER BY slot_start, number")
      .all(chatId, s.slotMinutes * MINUTE, now)
      .map(toBooking);
  }

  private nextNumber(day: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM bookings WHERE day = ?').get(day);
    return Number(row?.n ?? 1);
  }

  private clean(input: BookingInput): { leaderName: string; phone: string | null } | 'name' | 'phone' {
    const leaderName = input.leaderName.trim();
    if (leaderName.length < 1 || leaderName.length > 50) return 'name';
    const phone = (input.phone ?? '').replace(/[\s-]/g, '');
    if (phone && !/^\+?\d{7,15}$/.test(phone)) return 'phone';
    return { leaderName, phone: phone || null };
  }

  private insert(fields: {
    day: string;
    slotStart: number;
    source: BookingSource;
    leaderName: string;
    pax: number;
    phone: string | null;
    status: BookingStatus;
    now: number;
    chatId?: number | null;
  }): Booking {
    const confirmed = fields.status !== 'pending';
    const result = this.db
      .prepare(
        `INSERT INTO bookings (day, number, slot_start, source, leader_name, pax, phone, chat_id, status, access_token, pending_until, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.day,
        confirmed ? this.nextNumber(fields.day) : null,
        fields.slotStart,
        fields.source,
        fields.leaderName,
        fields.pax,
        fields.phone,
        fields.chatId ?? null,
        fields.status,
        randomBytes(16).toString('base64url'),
        // The hold never outlasts the slot's check-in window: confirming after the door closes would be pointless.
        confirmed ? null : Math.min(fields.now + PENDING_MINUTES * MINUTE, checkInClosesAt(fields.slotStart, this.settings())),
        fields.now,
      );
    return this.booking(Number(result.lastInsertRowid));
  }

  /** Starts an online booking. It holds its seats until the guest links Telegram (see `linkTelegram`). */
  prebook(input: BookingInput & { slotStart: number }): BookResult {
    return this.run(() => {
      const now = this.clock();
      const s = this.settings();
      if (!this.flag('prebook_open')) return { ok: false, reason: 'closed' };
      const day = dayOf(input.slotStart);
      if (!slotStarts(day, s).includes(input.slotStart)) return { ok: false, reason: 'no_such_slot' };
      if (now >= prebookClosesAt(input.slotStart, s)) return { ok: false, reason: 'cutoff' };
      const left = prebookLeft(this.seatUse(day, now).get(input.slotStart) ?? NO_USE, input.slotStart, now, s);
      if (left === 0) return { ok: false, reason: 'full' };
      const max = Math.min(s.maxPrebookPax, left);
      if (!Number.isInteger(input.pax) || input.pax < 1 || input.pax > max) return { ok: false, reason: 'pax', max };
      const cleaned = this.clean(input);
      if (typeof cleaned === 'string') return { ok: false, reason: cleaned };
      const booking = this.insert({ day, slotStart: input.slotStart, source: 'prebook', pax: input.pax, status: 'pending', now, ...cleaned });
      return { ok: true, booking };
    });
  }

  /** Starts a walk-in booking in the closest slot that holds the whole group. */
  walkin(input: BookingInput): BookResult {
    return this.run(() => {
      const now = this.clock();
      const s = this.settings();
      if (this.walkinRegistration(now).kind === 'closed') return { ok: false, reason: 'closed' };
      const day = dayOf(now);
      const uses = this.slotUses(day, now);
      const max = maxWalkinPax(uses, now, s);
      if (!Number.isInteger(input.pax) || input.pax < 1 || input.pax > max) return { ok: false, reason: 'pax', max };
      const cleaned = this.clean(input);
      if (typeof cleaned === 'string') return { ok: false, reason: cleaned };
      const slotStart = walkinSlotFor(uses, input.pax, now, s);
      if (slotStart === null) return { ok: false, reason: 'full' };
      const booking = this.insert({ day, slotStart, source: 'walkin', pax: input.pax, status: 'pending', now, ...cleaned });
      return { ok: true, booking };
    });
  }

  /**
   * Reception adds a group without Telegram. It takes the next number and the first slot that fits.
   * With `admit`, the group goes straight into the slot that is open or running, already checked in.
   */
  addManual(input: BookingInput & { admit?: boolean }): Booking {
    return this.run(() => {
      const now = this.clock();
      const s = this.settings();
      const day = dayOf(now);
      const uses = this.slotUses(day, now);
      if (!Number.isInteger(input.pax) || input.pax < 1 || input.pax > s.seatsPerSlot) throw new BookingError(`Pax must be from 1 to ${s.seatsPerSlot}`);
      const cleaned = this.clean(input);
      if (typeof cleaned === 'string') throw new BookingError(cleaned === 'name' ? 'Name is required (max 50 characters)' : 'That phone number does not look right');
      let slotStart: number | null;
      if (input.admit) {
        slotStart = uses.find(({ startsAt }) => now >= checkInOpensAt(startsAt, s) && now < slotEnd(startsAt, s))?.startsAt ?? null;
        const use = uses.find((u) => u.startsAt === slotStart)?.use ?? NO_USE;
        if (slotStart === null) throw new BookingError('No slot is open right now');
        if (openCapacity(use, slotStart, now, s) < input.pax) throw new BookingError('Not enough seats left in this slot');
      } else {
        slotStart = walkinSlotFor(uses, input.pax, now, s);
        if (slotStart === null) throw new BookingError('No slot has room for this group');
      }
      const booking = this.insert({ day, slotStart, source: 'manual', pax: input.pax, status: input.admit ? 'checked_in' : 'booked', now, ...cleaned });
      this.log(input.admit ? 'admitted' : 'added', `${label(booking)} at ${clockOf(slotStart)}`, now);
      return booking;
    });
  }

  /** Confirms a pending booking once the guest has opened the bot from their booking link. */
  linkTelegram(token: string, chatId: number): LinkResult {
    return this.run(() => {
      const now = this.clock();
      const found = this.bookingByToken(token);
      if (!found) return { ok: false, reason: 'unknown' };
      if (found.status === 'booked' && found.chatId === chatId) return { ok: true, booking: found };
      if (found.status !== 'pending') return { ok: false, reason: 'expired' };
      if (found.pendingUntil === null || found.pendingUntil <= now) return { ok: false, reason: 'expired' };
      if (this.isBlocked(chatId)) {
        this.db.prepare("UPDATE bookings SET status = 'released' WHERE id = ?").run(found.id);
        this.log('blocked', `Blocked account tried to confirm ${found.source} booking at ${clockOf(found.slotStart)}`, now);
        this.offerFreed(found.slotStart, now);
        return { ok: false, reason: 'blocked' };
      }
      const number = this.nextNumber(found.day);
      this.db.prepare("UPDATE bookings SET status = 'booked', chat_id = ?, number = ?, pending_until = NULL WHERE id = ?").run(chatId, number, found.id);
      const booking = this.booking(found.id);
      const slot = slotLabel(booking.slotStart, now);
      const link = this.bookingLink(booking);
      this.notify(chatId, booking.source === 'prebook' ? bt.confirmedPrebook(number, slot, link) : bt.confirmedWalkin(number, slot, link), this.linkButtons(link));
      this.log('booked', `${label(booking)} ${booking.source} at ${clockOf(booking.slotStart)}`, now);
      return { ok: true, booking };
    });
  }

  /**
   * A walk-in who cannot use Telegram confirms from their booking page instead. They get a number and a slot, but no
   * messages, so they follow their status on that page. Pre-bookings must still use Telegram.
   */
  confirmWithoutTelegram(token: string): NoTelegramResult {
    return this.run(() => {
      const now = this.clock();
      const found = this.bookingByToken(token);
      if (!found) return { ok: false, reason: 'unknown' };
      if (found.status === 'booked' && found.chatId === null && found.source === 'walkin') return { ok: true, booking: found };
      if (found.status !== 'pending') return { ok: false, reason: 'expired' };
      if (found.pendingUntil === null || found.pendingUntil <= now) return { ok: false, reason: 'expired' };
      if (found.source !== 'walkin') return { ok: false, reason: 'telegram_required' };
      const number = this.nextNumber(found.day);
      this.db.prepare("UPDATE bookings SET status = 'booked', number = ?, pending_until = NULL WHERE id = ?").run(number, found.id);
      const booking = this.booking(found.id);
      this.log('booked', `${label(booking)} walkin at ${clockOf(booking.slotStart)} (no Telegram)`, now);
      return { ok: true, booking };
    });
  }

  reconfirm(bookingId: number): boolean {
    return this.run(() => {
      const now = this.clock();
      const b = this.booking(bookingId);
      if (b.source !== 'prebook' || b.status !== 'booked' || b.reconfirmedAt !== null) return false;
      const number = b.number ?? 0;
      this.db.prepare('UPDATE bookings SET reconfirmed_at = ? WHERE id = ?').run(now, b.id);
      this.notify(b.chatId, bt.reconfirmed(number, slotLabel(b.slotStart, now)));
      this.log('reconfirmed', label(b), now);
      return true;
    });
  }

  /** Cancels a booking that has not checked in yet. Reception cancels also tell the guest. */
  cancel(bookingId: number, by: 'guest' | 'reception' = 'guest'): void {
    this.run(() => {
      const now = this.clock();
      const s = this.settings();
      const b = this.booking(bookingId);
      if (b.status !== 'pending' && b.status !== 'booked') throw new BookingError('This booking can no longer be cancelled');
      this.db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b.id);
      const late = now > b.slotStart - s.lateCancelMinutes * MINUTE;
      this.log('cancelled', `${label(b)}${late ? ' (late)' : ''}${by === 'reception' ? ' by reception' : ''}`, now);
      if (late && by === 'guest' && b.status === 'booked') this.strike(b, 'late_cancel', now);
      if (by === 'reception' && b.number !== null) this.notify(b.chatId, bt.cancelledByReception(b.number));
      this.offerFreed(b.slotStart, now);
    });
  }

  // ---- check-in ---------------------------------------------------------------

  /** The code reception reads off the dashboard or the kiosk for one slot. */
  codeFor(slotStart: number): string {
    return checkInCode(this.codeSecret, slotStart);
  }

  checkIn(bookingId: number, input: string): CheckInResult {
    return this.run(() => {
      const now = this.clock();
      const s = this.settings();
      const b = this.booking(bookingId);
      if (b.status !== 'booked') return { ok: false, reason: 'status' };
      if (now < checkInOpensAt(b.slotStart, s) || now >= checkInClosesAt(b.slotStart, s)) return { ok: false, reason: 'window' };
      const lock = this.attempts.get(b.id);
      if (lock && lock.lockedUntil > now) return { ok: false, reason: 'locked', retryInSeconds: Math.ceil((lock.lockedUntil - now) / 1000) };
      if (!sameSecret(input.trim(), this.codeFor(b.slotStart))) {
        const count = (lock?.count ?? 0) + 1;
        if (count >= MAX_CODE_ATTEMPTS) {
          this.attempts.set(b.id, { count: 0, lockedUntil: now + LOCKOUT_MS });
          return { ok: false, reason: 'locked', retryInSeconds: LOCKOUT_MS / 1000 };
        }
        this.attempts.set(b.id, { count, lockedUntil: 0 });
        return { ok: false, reason: 'wrong', attemptsLeft: MAX_CODE_ATTEMPTS - count };
      }
      this.attempts.delete(b.id);
      this.db.prepare("UPDATE bookings SET status = 'checked_in' WHERE id = ?").run(b.id);
      this.log('checked_in', label(b), now);
      return { ok: true };
    });
  }

  /** Reception ticks a guest in at the counter, for example one without a phone. */
  staffCheckIn(bookingId: number): void {
    this.run(() => {
      const now = this.clock();
      const s = this.settings();
      const b = this.booking(bookingId);
      if (b.status !== 'booked') throw new BookingError('This booking is not waiting to check in');
      if (now < checkInOpensAt(b.slotStart, s) || now >= slotEnd(b.slotStart, s)) throw new BookingError('This slot is not open for check-in');
      this.db.prepare("UPDATE bookings SET status = 'checked_in' WHERE id = ?").run(b.id);
      this.log('checked_in', `${label(b)} by reception`, now);
    });
  }

  /** Puts a no-show back into the running slot, once, if the seats are still free. */
  restore(bookingId: number): void {
    this.run(() => {
      const now = this.clock();
      const s = this.settings();
      const b = this.booking(bookingId);
      if (b.status !== 'no_show') throw new BookingError('Only a no-show can be restored');
      if (b.restored) throw new BookingError('This booking was already restored once');
      if (now >= slotEnd(b.slotStart, s)) throw new BookingError('This slot has already ended');
      const use = this.seatUse(b.day, now).get(b.slotStart) ?? NO_USE;
      if (openCapacity(use, b.slotStart, now, s) < b.pax) throw new BookingError('Not enough seats left in this slot');
      this.db.prepare("UPDATE bookings SET status = 'checked_in', restored = 1 WHERE id = ?").run(b.id);
      this.db.prepare("DELETE FROM strikes WHERE booking_id = ? AND kind = 'no_show'").run(b.id);
      this.log('restored', label(b), now);
    });
  }

  // ---- offers for freed seats ---------------------------------------------------

  openOfferFor(chatId: number): Offer | null {
    const now = this.clock();
    const row = this.db
      .prepare(
        `SELECT o.id, o.booking_id, o.slot_start, o.expires_at FROM offers o JOIN bookings b ON b.id = o.booking_id
         WHERE b.chat_id = ? AND o.status = 'open' AND o.expires_at > ? ORDER BY o.id DESC LIMIT 1`,
      )
      .get(chatId, now);
    return row ? { id: Number(row.id), bookingId: Number(row.booking_id), slotStart: Number(row.slot_start), expiresAt: Number(row.expires_at) } : null;
  }

  /**
   * Offers a freed seat to the walk-in queue. The standby pool is the first few later-slot walk-ins in queue order
   * who have not been asked about this slot yet. The first one whose group fits gets the offer.
   */
  private offerFreed(slotStart: number, now: number): void {
    const s = this.settings();
    const closes = checkInClosesAt(slotStart, s);
    if (now >= closes) return;
    if (this.db.prepare("SELECT 1 FROM offers WHERE slot_start = ? AND status = 'open'").get(slotStart)) return;
    const day = dayOf(slotStart);
    const capacity = openCapacity(this.seatUse(day, now).get(slotStart) ?? NO_USE, slotStart, now, s);
    if (capacity < 1) return;
    const pool = this.db
      .prepare(
        `SELECT * FROM bookings WHERE day = ? AND source = 'walkin' AND status = 'booked' AND chat_id IS NOT NULL AND slot_start > ?
         AND id NOT IN (SELECT booking_id FROM offers WHERE slot_start = ?) ORDER BY number LIMIT ?`,
      )
      .all(day, slotStart, slotStart, STANDBY_POOL)
      .map(toBooking);
    const pick = pool.find((b) => b.pax <= capacity);
    if (!pick) return;
    const expiresAt = Math.min(now + s.offerMinutes * MINUTE, closes);
    const created = this.db.prepare("INSERT INTO offers (booking_id, slot_start, expires_at, status) VALUES (?, ?, ?, 'open')").run(pick.id, slotStart, expiresAt);
    const offerId = Number(created.lastInsertRowid);
    this.notify(pick.chatId, bt.offer(pick.number ?? 0, slotLabel(slotStart, now), Math.max(1, Math.round((expiresAt - now) / MINUTE))), [
      [{ text: bt.moveMe, data: `offer:${offerId}:yes` }],
      [{ text: bt.stay, data: `offer:${offerId}:no` }],
    ]);
    this.log('offered', `${clockOf(slotStart)} offered to ${label(pick)}`, now);
  }

  acceptOffer(offerId: number): OfferResult {
    return this.run(() => {
      const now = this.clock();
      const s = this.settings();
      const offer = this.db.prepare("SELECT * FROM offers WHERE id = ? AND status = 'open'").get(offerId);
      if (!offer) return { ok: false, reason: 'gone' };
      const slotStart = Number(offer.slot_start);
      const b = this.booking(Number(offer.booking_id));
      const close = (status: string) => this.db.prepare('UPDATE offers SET status = ? WHERE id = ?').run(status, offerId);
      if (b.status !== 'booked') {
        close('expired');
        return { ok: false, reason: 'gone' };
      }
      if (now >= Number(offer.expires_at)) {
        close('expired');
        this.offerFreed(slotStart, now);
        return { ok: false, reason: 'expired' };
      }
      const capacity = openCapacity(this.seatUse(b.day, now).get(slotStart) ?? NO_USE, slotStart, now, s);
      if (capacity < b.pax) {
        close('expired');
        return { ok: false, reason: 'full' };
      }
      close('accepted');
      const from = b.slotStart;
      this.db.prepare('UPDATE bookings SET slot_start = ? WHERE id = ?').run(slotStart, b.id);
      // The new slot has its own reminders.
      this.db.prepare("DELETE FROM sent WHERE booking_id = ? AND kind IN ('reminder', 'checkin')").run(b.id);
      this.notify(b.chatId, bt.moved(b.number ?? 0, slotLabel(slotStart, now)));
      this.log('moved', `${label(b)} moved from ${clockOf(from)} to ${clockOf(slotStart)}`, now);
      this.offerFreed(from, now);
      return { ok: true, booking: this.booking(b.id) };
    });
  }

  declineOffer(offerId: number): void {
    this.run(() => {
      const now = this.clock();
      const offer = this.db.prepare("SELECT * FROM offers WHERE id = ? AND status = 'open'").get(offerId);
      if (!offer) return;
      this.db.prepare("UPDATE offers SET status = 'declined' WHERE id = ?").run(offerId);
      this.offerFreed(Number(offer.slot_start), now);
    });
  }

  // ---- strikes and blocks -----------------------------------------------------------

  private strike(b: Booking, kind: StrikeKind, now: number): void {
    if (b.chatId === null) return;
    this.db.prepare('INSERT OR IGNORE INTO strikes (chat_id, booking_id, kind, at) VALUES (?, ?, ?, ?)').run(b.chatId, b.id, kind, now);
  }

  private isBlocked(chatId: number): boolean {
    return this.db.prepare('SELECT 1 FROM blocks WHERE chat_id = ?').get(chatId) !== undefined;
  }

  /** Strike count and block state for each given chat, for the marks on the dashboard rows. */
  accountSummaries(chatIds: number[]): Map<number, { strikes: number; blocked: boolean }> {
    const out = new Map<number, { strikes: number; blocked: boolean }>();
    const strikes = this.db.prepare('SELECT COUNT(*) AS n FROM strikes WHERE chat_id = ?');
    for (const chatId of new Set(chatIds)) out.set(chatId, { strikes: Number(strikes.get(chatId)?.n ?? 0), blocked: this.isBlocked(chatId) });
    return out;
  }

  /** Accounts at or over the strike limit, and every blocked account. */
  flaggedAccounts(): AccountFlag[] {
    const limit = this.settings().flagStrikes;
    const rows = this.db
      .prepare(
        `SELECT chat_id, COUNT(*) AS total, COALESCE(SUM(kind = 'no_show'), 0) AS ns, COALESCE(SUM(kind = 'late_cancel'), 0) AS lc,
                COALESCE(SUM(kind = 'no_reconfirm'), 0) AS nr FROM strikes GROUP BY chat_id`,
      )
      .all();
    const byChat = new Map(rows.map((r) => [Number(r.chat_id), r]));
    const chats = new Set<number>(rows.filter((r) => Number(r.total) >= limit).map((r) => Number(r.chat_id)));
    for (const row of this.db.prepare('SELECT chat_id FROM blocks').all()) chats.add(Number(row.chat_id));
    const latest = this.db.prepare('SELECT id, leader_name FROM bookings WHERE chat_id = ? ORDER BY id DESC LIMIT 1');
    const flags: AccountFlag[] = [];
    for (const chatId of chats) {
      const last = latest.get(chatId);
      if (!last) continue;
      const r = byChat.get(chatId);
      flags.push({
        ref: Number(last.id),
        name: String(last.leader_name),
        strikes: Number(r?.total ?? 0),
        noShows: Number(r?.ns ?? 0),
        lateCancels: Number(r?.lc ?? 0),
        missedReconfirms: Number(r?.nr ?? 0),
        blocked: this.isBlocked(chatId),
      });
    }
    return flags.sort((a, b) => Number(b.blocked) - Number(a.blocked) || b.strikes - a.strikes || b.ref - a.ref);
  }

  /** Blocks the Telegram account behind a booking. Its unconfirmed and waiting bookings are cancelled and its seats offered on. */
  blockAccount(bookingId: number): void {
    this.run(() => {
      const now = this.clock();
      const b = this.booking(bookingId);
      if (b.chatId === null) throw new BookingError('This guest has no Telegram account to block');
      if (this.isBlocked(b.chatId)) throw new BookingError('This account is already blocked');
      this.db.prepare('INSERT INTO blocks (chat_id, at) VALUES (?, ?)').run(b.chatId, now);
      const open = this.db.prepare("SELECT * FROM bookings WHERE chat_id = ? AND status IN ('pending', 'booked')").all(b.chatId).map(toBooking);
      for (const o of open) {
        this.db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(o.id);
        this.offerFreed(o.slotStart, now);
      }
      this.notify(b.chatId, bt.blocked);
      this.log('blocked', `${label(b)} account blocked, ${open.length} open booking(s) cancelled`, now);
    });
  }

  /** Lifts a block and wipes the strikes, so the account starts clean. */
  unblockAccount(bookingId: number): void {
    this.run(() => {
      const now = this.clock();
      const b = this.booking(bookingId);
      if (b.chatId === null || !this.isBlocked(b.chatId)) throw new BookingError('This account is not blocked');
      this.db.prepare('DELETE FROM blocks WHERE chat_id = ?').run(b.chatId);
      this.db.prepare('DELETE FROM strikes WHERE chat_id = ?').run(b.chatId);
      this.log('unblocked', `${label(b)} account unblocked`, now);
    });
  }

  /** Reception marks a guest who is clearly not coming. The seats are released and offered on. */
  noShow(bookingId: number): void {
    this.run(() => {
      const now = this.clock();
      const b = this.booking(bookingId);
      if (b.status !== 'booked') throw new BookingError('Only a confirmed booking that has not checked in can be marked as a no-show');
      this.db.prepare("UPDATE bookings SET status = 'no_show' WHERE id = ?").run(b.id);
      if (this.claim(b.id, 'no_show', now)) this.notify(b.chatId, bt.noShow(b.number ?? 0, slotLabel(b.slotStart, now)));
      this.strike(b, 'no_show', now);
      this.log('no_show', `${label(b)} by reception`, now);
      this.offerFreed(b.slotStart, now);
    });
  }

  // ---- numbers for the dashboard --------------------------------------------------

  /** Booking ids of the standby pool: the next walk-in groups that would be offered a freed seat. */
  standbyIds(now = this.clock()): number[] {
    return this.db
      .prepare("SELECT id FROM bookings WHERE day = ? AND source = 'walkin' AND status = 'booked' AND chat_id IS NOT NULL AND slot_start > ? ORDER BY number LIMIT ?")
      .all(dayOf(now), now, STANDBY_POOL)
      .map((r) => Number(r.id));
  }

  /** Offers waiting for an answer. */
  openOffers(now = this.clock()): Offer[] {
    return this.db
      .prepare("SELECT id, booking_id, slot_start, expires_at FROM offers WHERE status = 'open' AND expires_at > ? ORDER BY id")
      .all(now)
      .map((r) => ({ id: Number(r.id), bookingId: Number(r.booking_id), slotStart: Number(r.slot_start), expiresAt: Number(r.expires_at) }));
  }

  /**
   * Signals for deciding whether to rotate the walk-in link: how many walk-in groups booked in the last 10 minutes,
   * and what share of today's decided walk-ins (checked in or missed) did not show.
   */
  walkinStats(now = this.clock()): { recentGroups: number; recentPax: number; decided: number; noShows: number; noShowRate: number | null } {
    const recent = this.db
      .prepare("SELECT COUNT(*) AS groups, COALESCE(SUM(pax), 0) AS pax FROM bookings WHERE source = 'walkin' AND status != 'pending' AND created_at > ? AND day = ?")
      .get(now - 10 * MINUTE, dayOf(now));
    const decided = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(status = 'no_show'), 0) AS missed FROM bookings WHERE source = 'walkin' AND status IN ('checked_in', 'no_show') AND day = ?")
      .get(dayOf(now));
    const n = Number(decided?.n ?? 0);
    const noShows = Number(decided?.missed ?? 0);
    return {
      recentGroups: Number(recent?.groups ?? 0),
      recentPax: Number(recent?.pax ?? 0),
      decided: n,
      noShows,
      noShowRate: n === 0 ? null : noShows / n,
    };
  }

  // ---- the clock ----------------------------------------------------------------

  /** Sends reminders, releases unanswered or unconfirmed bookings and closes doors. Safe to call as often as you like. */
  tick(): void {
    this.run(() => {
      const now = this.clock();
      const s = this.settings();

      const stale = this.db.prepare("SELECT * FROM bookings WHERE status = 'pending' AND pending_until <= ?").all(now).map(toBooking);
      for (const b of stale) {
        this.db.prepare("UPDATE bookings SET status = 'released' WHERE id = ?").run(b.id);
        this.log('expired', `Unconfirmed ${b.source} booking at ${clockOf(b.slotStart)}`, now);
        this.offerFreed(b.slotStart, now);
      }

      const waiting = this.db.prepare("SELECT * FROM bookings WHERE status = 'booked' ORDER BY slot_start, number").all().map(toBooking);
      for (const b of waiting) {
        const start = b.slotStart;
        const slot = slotLabel(start, now);
        const number = b.number ?? 0;

        if (b.source === 'prebook' && b.chatId !== null && b.reconfirmedAt === null) {
          if (now >= start - s.reconfirmLeadMinutes * MINUTE && this.claim(b.id, 'reconfirm', now)) {
            this.notify(b.chatId, bt.reconfirm(number, slot, s.reconfirmGraceMinutes), [
              [{ text: bt.yesComing, data: `reconfirm:${b.id}` }],
              [{ text: bt.cancelBooking, data: `cancel:${b.id}` }],
            ]);
          }
          const asked = this.sentAt(b.id, 'reconfirm');
          if (asked !== null && now >= asked + s.reconfirmGraceMinutes * MINUTE) {
            this.db.prepare("UPDATE bookings SET status = 'released' WHERE id = ?").run(b.id);
            this.notify(b.chatId, bt.released(number, slot));
            this.strike(b, 'no_reconfirm', now);
            this.log('released', `${label(b)} did not reconfirm`, now);
            this.offerFreed(start, now);
            continue;
          }
        }

        const opens = checkInOpensAt(start, s);
        const closes = checkInClosesAt(start, s);
        if (now >= closes) {
          this.db.prepare("UPDATE bookings SET status = 'no_show' WHERE id = ?").run(b.id);
          if (this.claim(b.id, 'no_show', now)) this.notify(b.chatId, bt.noShow(number, slot));
          this.strike(b, 'no_show', now);
          this.log('no_show', label(b), now);
        } else if (now >= opens) {
          // A booking made this late skips the earlier reminder.
          this.claim(b.id, 'reminder', now);
          if (this.claim(b.id, 'checkin', now)) {
            const link = this.bookingLink(b);
            this.notify(b.chatId, bt.checkIn(number, slot, clockOf(closes), link), this.linkButtons(link));
          }
        } else if (now >= start - s.reminderLeadMinutes * MINUTE) {
          if (this.claim(b.id, 'reminder', now)) {
            const link = this.bookingLink(b);
            this.notify(b.chatId, bt.reminder(number, slot, link), this.linkButtons(link));
          }
        }
      }

      const lapsed = this.db.prepare("SELECT * FROM offers WHERE status = 'open' AND expires_at <= ?").all(now);
      for (const offer of lapsed) {
        this.db.prepare("UPDATE offers SET status = 'expired' WHERE id = ?").run(Number(offer.id));
        this.offerFreed(Number(offer.slot_start), now);
      }
    });
  }

  // ---- views and broadcast ----------------------------------------------------------

  /** What the kiosk iPad shows. The check-in code appears only while that slot's window is open. */
  kiosk(): KioskState {
    const now = this.clock();
    const s = this.settings();
    const day = dayOf(now);
    const starts = slotStarts(day, s);
    const open = starts.find((start) => now >= checkInOpensAt(start, s) && now < checkInClosesAt(start, s));
    const next = starts.find((start) => checkInOpensAt(start, s) > now);
    const entering =
      open === undefined
        ? []
        : this.db
            .prepare("SELECT number FROM bookings WHERE slot_start = ? AND status IN ('booked', 'checked_in') ORDER BY number")
            .all(open)
            .map((r) => Number(r.number));
    const options = this.walkinOptions(1);
    return {
      now,
      registration: this.walkinRegistration(now),
      maxWalkinPax: options.maxPax,
      walkinEstimate: options.estimate,
      checkIn: open === undefined ? null : { startsAt: open, code: this.codeFor(open), closesAt: checkInClosesAt(open, s) },
      nextCheckInOpensAt: next === undefined ? null : checkInOpensAt(next, s),
      nowEntering: entering,
    };
  }

  events(day = dayOf(this.clock())): LogEntry[] {
    return this.db
      .prepare('SELECT id, at, type, message FROM booking_log WHERE day = ? ORDER BY id DESC LIMIT 500')
      .all(day)
      .map((r) => ({ id: Number(r.id), at: Number(r.at), type: String(r.type), message: String(r.message) }));
  }

  /** Sends free text once to every chat with a live booking today, and returns how many groups it reached. */
  broadcast(text: string): number {
    return this.run(() => {
      const now = this.clock();
      const s = this.settings();
      const rows = this.db
        .prepare("SELECT chat_id FROM bookings WHERE day = ? AND chat_id IS NOT NULL AND status IN ('booked', 'checked_in') AND slot_start + ? > ?")
        .all(dayOf(now), s.slotMinutes * MINUTE, now);
      for (const chatId of new Set(rows.map((row) => Number(row.chat_id)))) this.notify(chatId, bt.broadcast(text));
      this.log('broadcast', `${text} (${rows.length} groups)`, now);
      return rows.length;
    });
  }
}
