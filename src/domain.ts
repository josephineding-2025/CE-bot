import { createHmac } from 'node:crypto';

export interface Settings {
  tourMinutes: number;
  bufferMinutes: number;
  batchThreshold: number;
  reminderLeadMinutes: number;
  openTime: string;
  closeTime: string;
}

export const DEFAULT_SETTINGS: Settings = {
  tourMinutes: 30,
  bufferMinutes: 5,
  batchThreshold: 10,
  reminderLeadMinutes: 10,
  openTime: '15:00',
  closeTime: '22:00',
};

export const MAX_BOT_PAX = 10;

export const DEFAULT_FACILITATOR_COUNT = 5;

export interface Facilitator {
  id: number;
  name: string;
}

export type GroupStatus = 'waiting' | 'called' | 'touring' | 'done' | 'no_show' | 'cancelled';

export interface Group {
  id: number;
  day: string;
  number: number;
  leaderName: string;
  pax: number;
  phone: string | null;
  chatId: number | null;
  status: GroupStatus;
  sortKey: number;
  batchId: number | null;
  bundle: number | null;
  reminderSent: boolean;
  createdAt: number;
}

export type BatchStatus = 'called' | 'touring' | 'done';

export interface Batch {
  id: number;
  day: string;
  facilitatorId: number;
  status: BatchStatus;
  calledAt: number;
  startedAt: number | null;
  endedAt: number | null;
}

export type RegistrationStatus =
  | { kind: 'open' }
  | { kind: 'closed'; reason: 'before_hours' | 'after_hours' | 'full' | 'manual' };

const MINUTE = 60_000;

/**
 * Groups sharing a bundle were put together by reception and always form exactly one batch,
 * placed where its earliest member sits in the queue. Everyone else fills batches in strict FIFO order.
 */
export function planBatches<G extends Pick<Group, 'pax' | 'bundle'>>(waiting: readonly G[], threshold: number): G[][] {
  const batches: G[][] = [];
  const bundles = new Map<number, G[]>();
  let current: G[] = [];
  let pax = 0;
  const flush = () => {
    if (current.length > 0) batches.push(current);
    current = [];
    pax = 0;
  };
  for (const group of waiting) {
    if (group.bundle !== null) {
      const pinned = bundles.get(group.bundle);
      if (pinned) {
        pinned.push(group);
        continue;
      }
      flush();
      const fresh = [group];
      bundles.set(group.bundle, fresh);
      batches.push(fresh);
      continue;
    }
    if (current.length > 0 && pax + group.pax > threshold) flush();
    current.push(group);
    pax += group.pax;
  }
  flush();
  return batches;
}

export function facilitatorFreeAt(batch: Batch | undefined, now: number, settings: Settings): number {
  const tour = settings.tourMinutes * MINUTE;
  const buffer = settings.bufferMinutes * MINUTE;
  if (!batch || batch.status === 'done') return now;
  if (batch.status === 'called') return now + tour + buffer;
  return Math.max((batch.startedAt ?? now) + tour + buffer, now);
}

export interface ForecastInput {
  now: number;
  settings: Settings;
  facilitators: readonly Pick<Facilitator, 'id'>[];
  openAt: number;
  closeAt: number;
  activeBatches: readonly Batch[];
  waiting: readonly Group[];
}

export interface Forecast {
  tourStarts: number[];
  plan: Group[][];
  etaByGroupId: Map<number, number | null>;
  joinEta: number | null;
}

export function forecast({ now, settings, facilitators, openAt, closeAt, activeBatches, waiting }: ForecastInput): Forecast {
  const tour = settings.tourMinutes * MINUTE;
  const step = tour + settings.bufferMinutes * MINUTE;
  const lastStart = closeAt - tour;
  const tourStarts: number[] = [];
  for (const facilitator of facilitators) {
    const batch = activeBatches.find((b) => b.facilitatorId === facilitator.id && b.status !== 'done');
    for (let t = Math.max(facilitatorFreeAt(batch, now, settings), openAt); t <= lastStart; t += step) {
      tourStarts.push(t);
    }
  }
  tourStarts.sort((a, b) => a - b);

  const plan = planBatches(waiting, settings.batchThreshold);
  const etaByGroupId = new Map<number, number | null>();
  plan.forEach((batch, index) => {
    for (const group of batch) etaByGroupId.set(group.id, tourStarts[index] ?? null);
  });
  return { tourStarts, plan, etaByGroupId, joinEta: tourStarts[plan.length] ?? null };
}

export function hasRoomFor(f: Forecast): boolean {
  return f.plan.length < f.tourStarts.length;
}

export function fitsWith(f: Forecast, waiting: readonly Group[], pax: number, threshold: number): boolean {
  return planBatches([...waiting, { pax, bundle: null }], threshold).length <= f.tourStarts.length;
}

export const CODE_WINDOW_MS = 30_000;

export function venueCode(secret: string, window: number): string {
  const digest = createHmac('sha256', secret).update(String(window)).digest();
  return String(digest.readUInt32BE(0) % 10_000).padStart(4, '0');
}

export function currentCode(secret: string, now: number): { code: string; expiresAt: number } {
  const window = Math.floor(now / CODE_WINDOW_MS);
  return { code: venueCode(secret, window), expiresAt: (window + 1) * CODE_WINDOW_MS };
}

export function acceptsCode(secret: string, input: string, now: number): boolean {
  const window = Math.floor(now / CODE_WINDOW_MS);
  const typed = input.replace(/\s+/g, '');
  return typed === venueCode(secret, window) || typed === venueCode(secret, window - 1);
}
