import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_FACILITATOR_COUNT,
  DEFAULT_SETTINGS,
  fitsWith,
  forecast,
  hasRoomFor,
  type Batch,
  type BatchStatus,
  type Facilitator,
  type Forecast,
  type Group,
  type GroupStatus,
  type RegistrationStatus,
  type Settings,
} from './domain.ts';
import { t } from './strings.ts';
import { atClock, dayOf } from './time.ts';

export interface Notifier {
  send(chatId: number, text: string): void;
}

export type EventType =
  | 'registered'
  | 'added'
  | 'called'
  | 'started'
  | 'back'
  | 'no_show'
  | 'restored'
  | 'cancelled'
  | 'removed'
  | 'rebatched'
  | 'facilitator'
  | 'reminded'
  | 'settings'
  | 'registration'
  | 'broadcast';

export interface LogEvent {
  id: number;
  at: number;
  type: EventType;
  message: string;
  queueBatches: number;
  capacity: number;
}

export interface WaitingGroup extends Group {
  eta: number | null;
  batchIndex: number;
}

export interface SlotView {
  facilitator: Facilitator;
  batch: (Batch & { groups: Group[] }) | null;
}

export interface DashboardState {
  now: number;
  day: string;
  settings: Settings;
  registration: RegistrationStatus;
  openAt: number;
  closeAt: number;
  queueBatches: number;
  capacity: number;
  reopenBatches: number | null;
  joinEta: number | null;
  waiting: WaitingGroup[];
  proposalIds: number[];
  slots: SlotView[];
  missed: Group[];
  served: { groups: number; pax: number };
  events: LogEvent[];
}

export interface PublicState {
  now: number;
  registration: RegistrationStatus;
  openTime: string;
  closeTime: string;
  nowCalling: number[];
  joinEta: number | null;
}

export type RegisterResult =
  | { ok: true; group: Group; ahead: number; eta: number | null }
  | { ok: false; reason: 'duplicate'; number: number }
  | { ok: false; reason: 'closed'; registration: RegistrationStatus }
  | { ok: false; reason: 'filled' };

export class CommandError extends Error {}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  number INTEGER NOT NULL,
  leader_name TEXT NOT NULL,
  pax INTEGER NOT NULL,
  phone TEXT,
  chat_id INTEGER,
  status TEXT NOT NULL,
  sort_key REAL NOT NULL,
  batch_id INTEGER,
  bundle INTEGER,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (day, number)
);
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  facilitator_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  called_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS facilitators (id INTEGER PRIMARY KEY, name TEXT NOT NULL, removed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS day_state (day TEXT PRIMARY KEY, open INTEGER NOT NULL, closed_reason TEXT, opened_early_at INTEGER);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  queue_batches INTEGER NOT NULL,
  capacity INTEGER NOT NULL
);
`;

type Row = Record<string, unknown>;

function toGroup(r: Row): Group {
  return {
    id: Number(r.id),
    day: String(r.day),
    number: Number(r.number),
    leaderName: String(r.leader_name),
    pax: Number(r.pax),
    phone: r.phone === null ? null : String(r.phone),
    chatId: r.chat_id === null ? null : Number(r.chat_id),
    status: r.status as GroupStatus,
    sortKey: Number(r.sort_key),
    batchId: r.batch_id === null ? null : Number(r.batch_id),
    bundle: r.bundle === null ? null : Number(r.bundle),
    reminderSent: Number(r.reminder_sent) === 1,
    createdAt: Number(r.created_at),
  };
}

function toBatch(r: Row): Batch {
  return {
    id: Number(r.id),
    day: String(r.day),
    facilitatorId: Number(r.facilitator_id),
    status: r.status as BatchStatus,
    calledAt: Number(r.called_at),
    startedAt: r.started_at === null ? null : Number(r.started_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
  };
}

function toFacilitator(r: Row): Facilitator {
  return { id: Number(r.id), name: String(r.name) };
}

const label = (g: Pick<Group, 'number' | 'leaderName' | 'pax'>) => `#${g.number} ${g.leaderName} (${g.pax} pax)`;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name));
  if (!columns('day_state').includes('opened_early_at')) db.exec('ALTER TABLE day_state ADD COLUMN opened_early_at INTEGER');
  if (!columns('groups').includes('bundle')) db.exec('ALTER TABLE groups ADD COLUMN bundle INTEGER');
  if (columns('batches').includes('slot')) db.exec('ALTER TABLE batches RENAME COLUMN slot TO facilitator_id');
  seedFacilitators(db);
  return db;
}

/** Older databases kept a facilitator count in settings, and their batches point at slots 1..N, so ids follow suit. */
function seedFacilitators(db: DatabaseSync): void {
  if (db.prepare('SELECT 1 FROM facilitators LIMIT 1').get()) return;
  const stored = db.prepare("SELECT value FROM meta WHERE key = 'settings'").get();
  const count = Number(stored ? JSON.parse(String(stored.value)).facilitatorCount : undefined) || DEFAULT_FACILITATOR_COUNT;
  const insert = db.prepare('INSERT INTO facilitators (id, name) VALUES (?, ?)');
  for (let id = 1; id <= count; id++) insert.run(id, `Facilitator ${id}`);
}

export function secret(db: DatabaseSync, key: string, fromEnv: string | undefined, bytes = 24): string {
  if (fromEnv) return fromEnv;
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  if (row) return String(row.value);
  const value = randomBytes(bytes).toString('base64url');
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, value);
  return value;
}

export class QueueService {
  private listeners = new Set<() => void>();

  private db: DatabaseSync;
  private notifier: Notifier;
  private clock: () => number;

  constructor(db: DatabaseSync, notifier: Notifier, clock: () => number = Date.now) {
    this.db = db;
    this.notifier = notifier;
    this.clock = clock;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private deliver(outbox: [number, string][]): void {
    for (const [chatId, text] of outbox) this.notifier.send(chatId, text);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  settings(): Settings {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'settings'").get();
    if (!row) return DEFAULT_SETTINGS;
    const stored = JSON.parse(String(row.value)) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(DEFAULT_SETTINGS).map(([key, fallback]) => [key, stored[key] ?? fallback]),
    ) as unknown as Settings;
  }

  facilitators(): Facilitator[] {
    return this.db.prepare('SELECT * FROM facilitators WHERE removed = 0 ORDER BY id').all().map(toFacilitator);
  }

  private facilitator(id: number): Facilitator {
    const row = this.db.prepare('SELECT * FROM facilitators WHERE id = ? AND removed = 0').get(id);
    if (!row) throw new CommandError('No such facilitator');
    return toFacilitator(row);
  }

  private dayState(day: string): { open: boolean; closedReason: 'full' | 'manual' | null; openedEarlyAt: number | null } {
    const row = this.db.prepare('SELECT open, closed_reason, opened_early_at FROM day_state WHERE day = ?').get(day);
    if (!row) return { open: true, closedReason: null, openedEarlyAt: null };
    return {
      open: Number(row.open) === 1,
      closedReason: row.closed_reason === 'full' ? 'full' : row.closed_reason === 'manual' ? 'manual' : null,
      openedEarlyAt: row.opened_early_at === null ? null : Number(row.opened_early_at),
    };
  }

  private today(now = this.clock()) {
    const day = dayOf(now);
    const settings = this.settings();
    const scheduledOpen = atClock(day, settings.openTime);
    const openedEarlyAt = this.dayState(day).openedEarlyAt;
    return {
      now,
      day,
      settings,
      openAt: openedEarlyAt === null ? scheduledOpen : Math.min(openedEarlyAt, scheduledOpen),
      closeAt: atClock(day, settings.closeTime),
    };
  }

  private waiting(day: string): Group[] {
    return this.db
      .prepare("SELECT * FROM groups WHERE day = ? AND status = 'waiting' ORDER BY sort_key, number")
      .all(day)
      .map(toGroup);
  }

  private activeBatches(day: string): Batch[] {
    return this.db
      .prepare("SELECT * FROM batches WHERE day = ? AND status IN ('called', 'touring') ORDER BY facilitator_id")
      .all(day)
      .map(toBatch);
  }

  private group(id: number): Group {
    const row = this.db.prepare('SELECT * FROM groups WHERE id = ?').get(id);
    if (!row) throw new CommandError('Group not found');
    return toGroup(row);
  }

  private batch(id: number): Batch {
    const row = this.db.prepare('SELECT * FROM batches WHERE id = ?').get(id);
    if (!row) throw new CommandError('Batch not found');
    return toBatch(row);
  }

  private facilitatorName(id: number): string {
    const row = this.db.prepare('SELECT name FROM facilitators WHERE id = ?').get(id);
    return row ? String(row.name) : `Facilitator ${id}`;
  }

  private setGroupStatus(id: number, status: GroupStatus, batchId: number | null): void {
    const { bundle } = this.group(id);
    this.db.prepare('UPDATE groups SET status = ?, batch_id = ?, bundle = NULL WHERE id = ?').run(status, batchId, id);
    if (bundle !== null) this.dissolveIfAlone(bundle);
  }

  private forecastNow(): Forecast & ReturnType<QueueService['today']> & { waiting: Group[] } {
    const today = this.today();
    const waiting = this.waiting(today.day);
    const f = forecast({
      ...today,
      facilitators: this.facilitators(),
      activeBatches: this.activeBatches(today.day),
      waiting,
    });
    return { ...today, ...f, waiting };
  }

  registration(now = this.clock()): RegistrationStatus {
    const { day, openAt, closeAt } = this.today(now);
    if (now < openAt) return { kind: 'closed', reason: 'before_hours' };
    if (now >= closeAt) return { kind: 'closed', reason: 'after_hours' };
    const state = this.dayState(day);
    if (!state.open) return { kind: 'closed', reason: state.closedReason ?? 'manual' };
    return { kind: 'open' };
  }

  private log(type: EventType, message: string): void {
    const f = this.forecastNow();
    this.db
      .prepare('INSERT INTO events (day, at, type, message, queue_batches, capacity) VALUES (?, ?, ?, ?, ?, ?)')
      .run(f.day, f.now, type, message, f.plan.length, f.tourStarts.length);
  }

  private writeDayState(open: boolean, reason: 'full' | 'manual' | null, openedEarlyAt: number | null = null): void {
    const { day } = this.today();
    this.db
      .prepare(
        'INSERT INTO day_state (day, open, closed_reason, opened_early_at) VALUES (?, ?, ?, ?) ON CONFLICT (day) DO UPDATE SET open = excluded.open, closed_reason = excluded.closed_reason, opened_early_at = COALESCE(day_state.opened_early_at, excluded.opened_early_at)',
      )
      .run(day, open ? 1 : 0, reason, openedEarlyAt);
  }

  private autoCloseIfFull(): boolean {
    if (this.registration().kind !== 'open') return false;
    if (hasRoomFor(this.forecastNow())) return false;
    this.writeDayState(false, 'full');
    this.log('registration', 'Registration closed automatically: tours are full');
    return true;
  }

  activeGroupForChat(chatId: number): Group | null {
    const row = this.db
      .prepare("SELECT * FROM groups WHERE day = ? AND chat_id = ? AND status IN ('waiting', 'called', 'touring')")
      .get(this.today().day, chatId);
    return row ? toGroup(row) : null;
  }

  positionOf(group: Group): { ahead: number; eta: number | null } {
    const f = this.forecastNow();
    const ahead = f.waiting.findIndex((g) => g.id === group.id);
    return { ahead: Math.max(ahead, 0), eta: f.etaByGroupId.get(group.id) ?? null };
  }

  private insertGroup(input: { leaderName: string; pax: number; phone: string | null; chatId: number | null }): Group {
    const { now, day } = this.today();
    const next = this.db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM groups WHERE day = ?').get(day);
    const number = Number(next?.n);
    const result = this.db
      .prepare(
        "INSERT INTO groups (day, number, leader_name, pax, phone, chat_id, status, sort_key, created_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)",
      )
      .run(day, number, input.leaderName, input.pax, input.phone, input.chatId, number, now);
    return this.group(Number(result.lastInsertRowid));
  }

  register(input: { chatId: number; leaderName: string; pax: number; phone: string | null }): RegisterResult {
    const result = this.tx((): RegisterResult => {
      const existing = this.activeGroupForChat(input.chatId);
      if (existing) return { ok: false, reason: 'duplicate', number: existing.number };
      const registration = this.registration();
      if (registration.kind === 'closed') return { ok: false, reason: 'closed', registration };
      const before = this.forecastNow();
      if (!fitsWith(before, before.waiting, input.pax, before.settings.batchThreshold)) {
        this.autoCloseIfFull();
        return { ok: false, reason: 'filled' };
      }
      const group = this.insertGroup(input);
      const after = this.forecastNow();
      const eta = after.etaByGroupId.get(group.id) ?? null;
      if (eta !== null && eta - after.now <= after.settings.reminderLeadMinutes * 60_000) {
        this.db.prepare('UPDATE groups SET reminder_sent = 1 WHERE id = ?').run(group.id);
      }
      this.log('registered', `${label(group)} registered`);
      this.autoCloseIfFull();
      return { ok: true, group, ahead: after.waiting.length - 1, eta };
    });
    this.changed();
    return result;
  }

  addManual(input: { leaderName: string; pax: number; phone: string | null }): Group {
    const group = this.tx(() => {
      const group = this.insertGroup({ ...input, chatId: null });
      this.log('added', `${label(group)} added at the counter`);
      this.autoCloseIfFull();
      return group;
    });
    this.changed();
    return group;
  }

  callBatch(facilitatorId: number, groupIds: number[]): void {
    const outbox: [number, string][] = [];
    this.tx(() => {
      const f = this.forecastNow();
      const facilitator = this.facilitator(facilitatorId);
      if (this.activeBatches(f.day).some((b) => b.facilitatorId === facilitator.id)) {
        throw new CommandError(`${facilitator.name} is busy`);
      }
      const selected = f.waiting.filter((g) => groupIds.includes(g.id));
      if (selected.length === 0 || selected.length !== new Set(groupIds).size) {
        throw new CommandError('Pick waiting groups to call');
      }
      const result = this.db
        .prepare("INSERT INTO batches (day, facilitator_id, status, called_at) VALUES (?, ?, 'called', ?)")
        .run(f.day, facilitator.id, f.now);
      const batchId = Number(result.lastInsertRowid);
      for (const g of selected) {
        this.setGroupStatus(g.id, 'called', batchId);
        if (g.chatId !== null) outbox.push([g.chatId, t.called(g.number)]);
      }
      for (const g of f.plan[0] ?? []) {
        if (!groupIds.includes(g.id) && g.reminderSent && g.chatId !== null) outbox.push([g.chatId, t.bumped(g.number)]);
      }
      this.log('called', `${facilitator.name} called ${selected.map((g) => `#${g.number}`).join(', ')}`);
    });
    this.deliver(outbox);
    this.changed();
  }

  startBatch(batchId: number): void {
    this.tx(() => {
      const batch = this.batch(batchId);
      if (batch.status !== 'called') throw new CommandError('Batch is not waiting to start');
      const remaining = this.db
        .prepare("SELECT COUNT(*) AS n FROM groups WHERE batch_id = ? AND status = 'called'")
        .get(batchId);
      if (Number(remaining?.n) === 0) throw new CommandError('Batch has no groups left');
      this.db.prepare("UPDATE batches SET status = 'touring', started_at = ? WHERE id = ?").run(this.clock(), batchId);
      this.db.prepare("UPDATE groups SET status = 'touring' WHERE batch_id = ? AND status = 'called'").run(batchId);
      this.log('started', `${this.facilitatorName(batch.facilitatorId)} started a tour`);
    });
    this.changed();
  }

  markBack(batchId: number): void {
    this.tx(() => {
      const batch = this.batch(batchId);
      if (batch.status !== 'touring') throw new CommandError('Batch is not on a tour');
      const now = this.clock();
      this.db.prepare("UPDATE batches SET status = 'done', ended_at = ? WHERE id = ?").run(now, batchId);
      this.db.prepare("UPDATE groups SET status = 'done' WHERE batch_id = ? AND status = 'touring'").run(batchId);
      const minutes = Math.round((now - (batch.startedAt ?? now)) / 60_000);
      this.log('back', `${this.facilitatorName(batch.facilitatorId)} back after ${minutes} min`);
    });
    this.changed();
  }

  private detachFromBatch(group: Group): void {
    if (group.batchId === null) return;
    const left = this.db
      .prepare("SELECT COUNT(*) AS n FROM groups WHERE batch_id = ? AND status = 'called'")
      .get(group.batchId);
    if (Number(left?.n) === 0) this.db.prepare("DELETE FROM batches WHERE id = ? AND status = 'called'").run(group.batchId);
  }

  noShow(groupId: number): void {
    const outbox: [number, string][] = [];
    this.tx(() => {
      const group = this.group(groupId);
      if (group.status !== 'called') throw new CommandError('Only called groups can be marked as no-show');
      this.setGroupStatus(group.id, 'no_show', null);
      this.detachFromBatch(group);
      if (group.chatId !== null) outbox.push([group.chatId, t.noShow(group.number)]);
      this.log('no_show', `${label(group)} did not show up`);
    });
    this.deliver(outbox);
    this.changed();
  }

  restore(groupId: number): void {
    const outbox: [number, string][] = [];
    this.tx(() => {
      const group = this.group(groupId);
      if (group.status !== 'no_show') throw new CommandError('Only no-show groups can skip to the front');
      const front = this.waiting(group.day)[0];
      const sortKey = front ? front.sortKey - 1 : group.number;
      this.db
        .prepare("UPDATE groups SET status = 'waiting', batch_id = NULL, bundle = NULL, sort_key = ?, reminder_sent = 1 WHERE id = ?")
        .run(sortKey, group.id);
      if (group.chatId !== null) outbox.push([group.chatId, t.restored(group.number)]);
      this.log('restored', `${label(group)} skipped to the front`);
    });
    this.deliver(outbox);
    this.changed();
  }

  remove(groupId: number): void {
    const outbox: [number, string][] = [];
    this.tx(() => {
      const group = this.group(groupId);
      if (group.status !== 'waiting' && group.status !== 'no_show') throw new CommandError('Group is not in the queue');
      this.setGroupStatus(group.id, 'cancelled', null);
      if (group.chatId !== null && group.status === 'waiting') outbox.push([group.chatId, t.removedByReception(group.number)]);
      this.log('removed', `${label(group)} removed by reception`);
    });
    this.deliver(outbox);
    this.changed();
  }

  cancelByChat(chatId: number): Group | null {
    const group = this.tx(() => {
      const group = this.activeGroupForChat(chatId);
      if (!group || group.status === 'touring') return null;
      this.setGroupStatus(group.id, 'cancelled', null);
      this.detachFromBatch(group);
      this.log('cancelled', `${label(group)} left the queue`);
      return group;
    });
    if (group) this.changed();
    return group;
  }

  /** Puts a waiting group into the batch that currently holds `targetId`, and pins that batch as one unit. */
  moveGroup(groupId: number, targetId: number): void {
    this.tx(() => {
      const f = this.forecastNow();
      const group = f.waiting.find((g) => g.id === groupId);
      if (!group) throw new CommandError('Only waiting groups can be moved');
      const target = f.plan.find((batch) => batch.some((g) => g.id === targetId));
      if (!target) throw new CommandError('That batch is no longer in the queue');
      if (target.some((g) => g.id === groupId)) return;

      const bundle = target[0]!.bundle ?? this.nextBundle(f.day);
      const update = this.db.prepare('UPDATE groups SET bundle = ? WHERE id = ?');
      for (const member of target) update.run(bundle, member.id);

      const lastKey = Math.max(...target.map((g) => g.sortKey));
      const after = f.waiting.find((g) => g.id !== groupId && g.sortKey > lastKey);
      const sortKey = after ? (lastKey + after.sortKey) / 2 : lastKey + 1;
      this.db.prepare('UPDATE groups SET bundle = ?, sort_key = ? WHERE id = ?').run(bundle, sortKey, groupId);
      if (group.bundle !== null) this.dissolveIfAlone(group.bundle);

      const position = f.plan.indexOf(target) + 1;
      this.log('rebatched', `${label(group)} moved into batch ${position}`);
      this.autoCloseIfFull();
    });
    this.changed();
  }

  /** Returns a pinned batch to automatic batching. */
  unpin(groupId: number): void {
    this.tx(() => {
      const group = this.group(groupId);
      if (group.status !== 'waiting' || group.bundle === null) return;
      this.db.prepare("UPDATE groups SET bundle = NULL WHERE day = ? AND bundle = ?").run(group.day, group.bundle);
      this.log('rebatched', `Batch with ${label(group)} returned to automatic batching`);
      this.autoCloseIfFull();
    });
    this.changed();
  }

  private nextBundle(day: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(bundle), 0) + 1 AS n FROM groups WHERE day = ?').get(day);
    return Number(row?.n);
  }

  /** A pinned batch of one is no arrangement at all, so its last member rejoins automatic batching. */
  private dissolveIfAlone(bundle: number): void {
    const { day } = this.today();
    const members = this.db
      .prepare("SELECT id FROM groups WHERE day = ? AND bundle = ? AND status = 'waiting'")
      .all(day, bundle);
    if (members.length <= 1) this.db.prepare('UPDATE groups SET bundle = NULL WHERE day = ? AND bundle = ?').run(day, bundle);
  }

  addFacilitator(name: string): Facilitator {
    const facilitator = this.tx(() => {
      this.assertUniqueName(name);
      const result = this.db.prepare('INSERT INTO facilitators (name) VALUES (?)').run(name);
      const facilitator = this.facilitator(Number(result.lastInsertRowid));
      this.log('facilitator', `${name} added as a facilitator`);
      return facilitator;
    });
    this.changed();
    return facilitator;
  }

  renameFacilitator(id: number, name: string): void {
    this.tx(() => {
      const before = this.facilitator(id);
      if (before.name === name) return;
      this.assertUniqueName(name, id);
      this.db.prepare('UPDATE facilitators SET name = ? WHERE id = ?').run(name, id);
      this.log('facilitator', `${before.name} renamed to ${name}`);
    });
    this.changed();
  }

  removeFacilitator(id: number): void {
    this.tx(() => {
      const facilitator = this.facilitator(id);
      if (this.activeBatches(this.today().day).some((b) => b.facilitatorId === id)) {
        throw new CommandError(`${facilitator.name} is with a batch. Finish the tour first.`);
      }
      if (this.facilitators().length === 1) throw new CommandError('Keep at least one facilitator');
      this.db.prepare('UPDATE facilitators SET removed = 1 WHERE id = ?').run(id);
      this.log('facilitator', `${facilitator.name} removed as a facilitator`);
      this.autoCloseIfFull();
    });
    this.changed();
  }

  /** Default name for a new facilitator: the next "Facilitator N" not already taken. */
  nextFacilitatorName(): string {
    const taken = new Set(this.facilitators().map((f) => f.name.toLowerCase()));
    let n = this.facilitators().length + 1;
    while (taken.has(`facilitator ${n}`)) n++;
    return `Facilitator ${n}`;
  }

  private assertUniqueName(name: string, exceptId?: number): void {
    const clash = this.facilitators().some((f) => f.id !== exceptId && f.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new CommandError(`There is already a facilitator called ${name}`);
  }

  updateSettings(patch: Partial<Settings>): void {
    this.tx(() => {
      const before = this.settings();
      const next = { ...before, ...patch };
      if (next.openTime >= next.closeTime) throw new CommandError('Open time must be before close time');
      this.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES ('settings', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .run(JSON.stringify(next));
      const changes = (Object.keys(next) as (keyof Settings)[])
        .filter((k) => next[k] !== before[k])
        .map((k) => `${k} ${before[k]} → ${next[k]}`);
      if (changes.length > 0) this.log('settings', `Settings changed: ${changes.join(', ')}`);
      this.autoCloseIfFull();
    });
    this.changed();
  }

  setRegistrationOpen(open: boolean): void {
    this.tx(() => {
      const { now, openAt, closeAt } = this.today();
      if (open && now >= closeAt) throw new CommandError('Past closing time. Change the close time in Settings first.');
      const early = open && now < openAt;
      this.writeDayState(open, open ? null : 'manual', early ? now : null);
      this.log('registration', early ? 'Registration opened early by reception' : open ? 'Registration opened by reception' : 'Registration closed by reception');
      if (open) this.autoCloseIfFull();
    });
    this.changed();
  }

  broadcast(text: string): number {
    const message = text.trim();
    if (!message) throw new CommandError('Message is empty');
    const recipients = this.db
      .prepare("SELECT * FROM groups WHERE day = ? AND status IN ('waiting', 'called') AND chat_id IS NOT NULL")
      .all(this.today().day)
      .map(toGroup);
    this.deliver(recipients.map((g) => [g.chatId as number, t.broadcast(message)]));
    this.tx(() => this.log('broadcast', `Broadcast to ${recipients.length} group${recipients.length === 1 ? '' : 's'}: “${message}”`));
    this.changed();
    return recipients.length;
  }

  tick(): void {
    const outbox: [number, string][] = [];
    const changed = this.tx(() => {
      const f = this.forecastNow();
      const lead = f.settings.reminderLeadMinutes * 60_000;
      for (const g of f.waiting) {
        const eta = f.etaByGroupId.get(g.id) ?? null;
        if (g.reminderSent || g.chatId === null || eta === null || eta - f.now > lead) continue;
        this.db.prepare('UPDATE groups SET reminder_sent = 1 WHERE id = ?').run(g.id);
        outbox.push([g.chatId, t.reminder(g.number, f.settings.reminderLeadMinutes)]);
        this.log('reminded', `${label(g)} reminded`);
      }
      return this.autoCloseIfFull() || outbox.length > 0;
    });
    this.deliver(outbox);
    if (changed) this.changed();
  }

  dashboard(): DashboardState {
    const f = this.forecastNow();
    const registration = this.registration(f.now);
    const groupsOf = (batchId: number) =>
      this.db.prepare('SELECT * FROM groups WHERE batch_id = ? ORDER BY sort_key, number').all(batchId).map(toGroup);
    const active = this.activeBatches(f.day);
    const facilitators = this.facilitators();
    const slots: SlotView[] = facilitators.map((facilitator) => {
      const batch = active.find((b) => b.facilitatorId === facilitator.id);
      return { facilitator, batch: batch ? { ...batch, groups: groupsOf(batch.id) } : null };
    });
    const served = this.db
      .prepare("SELECT COUNT(*) AS groups, COALESCE(SUM(pax), 0) AS pax FROM groups WHERE day = ? AND status = 'done'")
      .get(f.day);
    const room = f.tourStarts.length - f.plan.length;
    return {
      now: f.now,
      day: f.day,
      settings: f.settings,
      registration,
      openAt: f.openAt,
      closeAt: f.closeAt,
      queueBatches: f.plan.length,
      capacity: f.tourStarts.length,
      reopenBatches: registration.kind === 'closed' && registration.reason === 'full' && room > 0 ? room : null,
      joinEta: f.joinEta,
      waiting: f.plan.flatMap((batch, batchIndex) =>
        batch.map((g) => ({ ...g, eta: f.etaByGroupId.get(g.id) ?? null, batchIndex })),
      ),
      proposalIds: (f.plan[0] ?? []).map((g) => g.id),
      slots,
      missed: this.db
        .prepare("SELECT * FROM groups WHERE day = ? AND status = 'no_show' ORDER BY number")
        .all(f.day)
        .map(toGroup),
      served: { groups: Number(served?.groups), pax: Number(served?.pax) },
      events: this.db
        .prepare('SELECT * FROM events WHERE day = ? ORDER BY id DESC LIMIT 300')
        .all(f.day)
        .map((r) => ({
          id: Number(r.id),
          at: Number(r.at),
          type: r.type as EventType,
          message: String(r.message),
          queueBatches: Number(r.queue_batches),
          capacity: Number(r.capacity),
        })),
    };
  }

  publicState(): PublicState {
    const f = this.forecastNow();
    const nowCalling = this.db
      .prepare(
        "SELECT g.number FROM groups g JOIN batches b ON b.id = g.batch_id WHERE b.day = ? AND b.status = 'called' AND g.status = 'called' ORDER BY g.number",
      )
      .all(f.day)
      .map((r) => Number(r.number));
    return {
      now: f.now,
      registration: this.registration(f.now),
      openTime: f.settings.openTime,
      closeTime: f.settings.closeTime,
      nowCalling,
      joinEta: f.joinEta,
    };
  }
}
