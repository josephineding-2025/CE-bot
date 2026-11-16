export const TIME_ZONE = 'Asia/Kuala_Lumpur';
const OFFSET_MS = 8 * 3_600_000;

export function dayOf(now: number): string {
  return new Date(now + OFFSET_MS).toISOString().slice(0, 10);
}

export function atClock(day: string, hhmm: string): number {
  return Date.parse(`${day}T${hhmm}:00+08:00`);
}

export function clockOf(ms: number): string {
  return new Date(ms + OFFSET_MS).toISOString().slice(11, 16);
}

export function isClock(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}
