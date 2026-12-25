import { createHmac } from 'node:crypto';
import { atClock } from './time.ts';

const MINUTE = 60_000;

export interface SlotSettings {
  slotMinutes: number;
  seatsPerSlot: number;
  prebookSeats: number;
  maxPrebookPax: number;
  maxWalkinPax: number;
  prebookCutoffMinutes: number;
  reconfirmLeadMinutes: number;
  reconfirmGraceMinutes: number;
  reminderLeadMinutes: number;
  checkInLeadMinutes: number;
  checkInGraceMinutes: number;
  lateCancelMinutes: number;
  offerMinutes: number;
  /** Strikes (no-shows, late cancels, missed reconfirms) after which an account is flagged for reception. */
  flagStrikes: number;
  openTime: string;
  closeTime: string;
}

export const DEFAULT_SLOT_SETTINGS: SlotSettings = {
  slotMinutes: 20,
  seatsPerSlot: 15,
  prebookSeats: 9,
  maxPrebookPax: 9,
  maxWalkinPax: 10,
  prebookCutoffMinutes: 80,
  reconfirmLeadMinutes: 60,
  reconfirmGraceMinutes: 10,
  reminderLeadMinutes: 10,
  checkInLeadMinutes: 5,
  checkInGraceMinutes: 5,
  lateCancelMinutes: 15,
  offerMinutes: 5,
  flagStrikes: 2,
  openTime: '15:00',
  closeTime: '22:00',
};

export type SlotPhase = 'upcoming' | 'check_in' | 'running' | 'done';

/** Pax already holding seats in one slot, split by the pool they were booked from. */
export interface SeatUse {
  prebook: number;
  other: number;
}

export const NO_USE: SeatUse = { prebook: 0, other: 0 };

export interface SlotUse {
  startsAt: number;
  use: SeatUse;
  /** Reception pressed Start before the clock reached the slot. */
  started?: boolean;
}

export const walkinSeats = (s: SlotSettings): number => s.seatsPerSlot - s.prebookSeats;
export const slotEnd = (start: number, s: SlotSettings): number => start + s.slotMinutes * MINUTE;
export const prebookClosesAt = (start: number, s: SlotSettings): number => start - s.prebookCutoffMinutes * MINUTE;
export const checkInOpensAt = (start: number, s: SlotSettings): number => start - s.checkInLeadMinutes * MINUTE;
export const checkInClosesAt = (start: number, s: SlotSettings): number => start + s.checkInGraceMinutes * MINUTE;

/** Every slot start of one event day. The last slot must end by the close time. */
export function slotStarts(day: string, s: SlotSettings): number[] {
  const step = s.slotMinutes * MINUTE;
  const close = atClock(day, s.closeTime);
  const starts: number[] = [];
  for (let t = atClock(day, s.openTime); t + step <= close; t += step) starts.push(t);
  return starts;
}

export function slotPhase(start: number, now: number, s: SlotSettings): SlotPhase {
  if (now < checkInOpensAt(start, s)) return 'upcoming';
  if (now < checkInClosesAt(start, s)) return 'check_in';
  if (now < slotEnd(start, s)) return 'running';
  return 'done';
}

/** Pre-book seats still on sale. Online booking stops at the cutoff. */
export function prebookLeft(use: SeatUse, start: number, now: number, s: SlotSettings): number {
  if (now >= prebookClosesAt(start, s)) return 0;
  return Math.max(0, s.prebookSeats - use.prebook);
}

/**
 * Seats a walk-in can still take. Before the pre-booking cutoff only the walk-in pool counts.
 * After it, unsold pre-book seats are open to walk-ins too.
 */
export function openCapacity(use: SeatUse, start: number, now: number, s: SlotSettings): number {
  const free = Math.max(0, s.seatsPerSlot - use.prebook - use.other);
  if (now >= prebookClosesAt(start, s)) return free;
  return Math.min(free, Math.max(0, walkinSeats(s) - use.other));
}

/** A walk-in can only be placed in a slot that has not begun: not yet on the clock and not started early by reception. */
export const walkinEligible = (start: number, now: number, started = false): boolean => !started && now < start;

/** Largest group a walk-in can book right now: the roomiest eligible slot, capped by the per-group limit. */
export function maxWalkinPax(slots: readonly SlotUse[], now: number, s: SlotSettings): number {
  let best = 0;
  for (const { startsAt, use, started } of slots) {
    if (walkinEligible(startsAt, now, started)) best = Math.max(best, openCapacity(use, startsAt, now, s));
  }
  return Math.min(best, s.maxWalkinPax);
}

/** First fit: the closest eligible slot whose open capacity holds the whole group. */
export function walkinSlotFor(slots: readonly SlotUse[], pax: number, now: number, s: SlotSettings): number | null {
  for (const { startsAt, use, started } of slots) {
    if (walkinEligible(startsAt, now, started) && openCapacity(use, startsAt, now, s) >= pax) return startsAt;
  }
  return null;
}

/** The 4-digit check-in code of one slot. Derived from the secret, so it survives restarts. */
export function checkInCode(secret: string, startsAt: number): string {
  const digest = createHmac('sha256', secret).update(`slot:${startsAt}`).digest();
  return String(digest.readUInt32BE(0) % 10_000).padStart(4, '0');
}
