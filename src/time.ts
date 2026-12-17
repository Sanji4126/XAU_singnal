// Timezone & trading-session helpers (shared). Pure, zero-dependency (uses Node's built-in ICU via Intl).
// Owner: lead. All times are epoch ms. DST is handled by the IANA zones.
import type { SessionName } from './types.ts';

export const NY = 'America/New_York';
export const LONDON = 'Europe/London';
export const UTC = 'UTC';

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  second: number;
  weekday: number; // 0=Sun … 6=Sat
  minutes: number; // hour*60 + minute
  dateKey: string; // 'YYYY-MM-DD' in that zone
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function zonedParts(ms: number, tz: string): ZonedParts {
  const p: Record<string, string> = {};
  for (const part of fmt(tz).formatToParts(new Date(ms))) p[part.type] = part.value;
  const year = Number(p.year);
  const month = Number(p.month);
  const day = Number(p.day);
  const hour = Number(p.hour) % 24;
  const minute = Number(p.minute);
  const second = Number(p.second);
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday: WD[p.weekday] ?? 0,
    minutes: hour * 60 + minute,
    dateKey: `${year}-${pad(month)}-${pad(day)}`,
  };
}

/** Offset of `tz` from UTC at instant `ms`, in ms (e.g. New York winter = -5h). */
export function tzOffsetMs(ms: number, tz: string): number {
  const z = zonedParts(ms, tz);
  const asUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** 'HH:MM' → minutes since midnight. */
export function hhmmToMin(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) throw new Error(`invalid HH:MM: ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Is `minutes` inside [start, end)? Supports windows that wrap midnight. */
export function inWindow(minutes: number, start: string, end: string): boolean {
  const s = hhmmToMin(start);
  const e = hhmmToMin(end);
  return s <= e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

/** Epoch ms for local wall-clock `dateKey` + `hhmm` in `tz` (DST-safe). */
export function zonedTimeToMs(dateKey: string, hhmm: string, tz: string): number {
  const [y, mo, d] = dateKey.split('-').map(Number);
  const mins = hhmmToMin(hhmm);
  const guess = Date.UTC(y, mo - 1, d, Math.floor(mins / 60), mins % 60);
  let ms = guess - tzOffsetMs(guess, tz);
  const off2 = tzOffsetMs(ms, tz);
  ms = guess - off2;
  return ms;
}

export const utcDayKey = (ms: number): string => zonedParts(ms, UTC).dateKey;
export const nyDayKey = (ms: number): string => zonedParts(ms, NY).dateKey;

/** Trading day key: New York date, rolling over at 17:00 NY (FX/Gold convention). */
export function tradingDayKey(ms: number): string {
  return zonedParts(ms + 7 * 3_600_000, NY).dateKey;
}

/** Daily CME maintenance / rollover blackout: 16:45–18:15 New York. */
export function isRollover(ms: number): boolean {
  return inWindow(zonedParts(ms, NY).minutes, '16:45', '18:15');
}

/** Gold market closed: Fri 17:00 NY → Sun 18:00 NY. */
export function isWeekendClosed(ms: number): boolean {
  const z = zonedParts(ms, NY);
  if (z.weekday === 6) return true;
  if (z.weekday === 5 && z.minutes >= 17 * 60) return true;
  if (z.weekday === 0 && z.minutes < 18 * 60) return true;
  return false;
}

/**
 * Session label:
 *  LONDON  08:00–16:30 London local, NY 08:00–17:00 New York local, OVERLAP when both,
 *  ASIA    00:00–07:00 UTC (when neither), else OFF.
 */
export function sessionOf(ms: number): SessionName {
  const lon = inWindow(zonedParts(ms, LONDON).minutes, '08:00', '16:30');
  const ny = inWindow(zonedParts(ms, NY).minutes, '08:00', '17:00');
  if (lon && ny) return 'OVERLAP';
  if (lon) return 'LONDON';
  if (ny) return 'NY';
  if (inWindow(zonedParts(ms, UTC).minutes, '00:00', '07:00')) return 'ASIA';
  return 'OFF';
}
