import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, CalendarSource, NewsEvent, NewsStatus } from '../types.ts';
import { NY, nyDayKey, zonedParts } from '../time.ts';

const DEFAULT_CACHE_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'calendar-cache.json');

const FED_RE = /FOMC|Federal Funds Rate|Fed Chair|Powell|Monetary Policy/i;
const USER_AGENT = 'Mozilla/5.0';

/** Parse ForexFactory weekly JSON array into sorted NewsEvent[]. */
export function parseForexFactory(json: unknown): NewsEvent[] {
  if (!Array.isArray(json)) return [];
  const out: NewsEvent[] = [];
  for (const item of json) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (
      typeof o.title !== 'string' ||
      typeof o.country !== 'string' ||
      typeof o.date !== 'string' ||
      typeof o.impact !== 'string'
    ) {
      continue;
    }
    const time = Date.parse(o.date);
    if (!Number.isFinite(time)) continue;
    out.push({
      time,
      title: o.title,
      currency: o.country,
      impact: o.impact,
    });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** Parse a local news JSON file (supports ForexFactory array OR `{ events: [{ time, title, currency, impact }] }`). */
export function parseNewsFile(json: unknown): NewsEvent[] {
  if (Array.isArray(json)) return parseForexFactory(json);
  if (!json || typeof json !== 'object') return [];
  const events = (json as Record<string, unknown>).events;
  if (!Array.isArray(events)) return [];

  const out: NewsEvent[] = [];
  for (const item of events) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.title !== 'string' || typeof o.currency !== 'string' || typeof o.impact !== 'string') continue;
    const time = typeof o.time === 'number' ? o.time : typeof o.time === 'string' ? Date.parse(o.time) : NaN;
    if (!Number.isFinite(time)) continue;
    out.push({
      time,
      title: o.title,
      currency: o.currency,
      impact: o.impact,
    });
  }
  return out.sort((a, b) => a.time - b.time);
}

/** True when an event title indicates an FOMC / Fed rate / Chair Powell monetary policy event. */
export function isFedEvent(title: string): boolean {
  return FED_RE.test(title);
}

export interface NewsPolicy {
  preMin: number;
  postMin: number;
  currencies: string[];
  impacts: string[];
}

export function configuredNewsPolicy(cfg: AppConfig): NewsPolicy {
  return {
    preMin: cfg.newsPreMin, postMin: cfg.newsPostMin,
    currencies: cfg.newsCurrencies, impacts: cfg.newsImpacts,
  };
}

export const defaultNewsPolicy: NewsPolicy = {
  preMin: 30, postMin: 30, currencies: ['USD'], impacts: ['High'],
};

/** Build once per replay so every bar uses the same event windows as live alerts. */
export function newsWindows(events: NewsEvent[], policy: NewsPolicy = defaultNewsPolicy) {
  const currencies = new Set(policy.currencies.map(value => value.toUpperCase()));
  const impacts = new Set(policy.impacts.map(value => value.toUpperCase()));
  return events
    .filter(e => currencies.has(e.currency.toUpperCase()) && impacts.has(e.impact.toUpperCase()))
    .sort((a, b) => a.time - b.time)
    .map(event => {
      const fed = isFedEvent(event.title);
      return {
        event,
        start: event.time - (fed ? 15 : policy.preMin) * 60_000,
        end: event.time + (fed ? 60 : policy.postMin) * 60_000,
      };
    });
}

export type NewsWindow = ReturnType<typeof newsWindows>[number];

export function overlappingNews(windows: NewsWindow[], start: number, end: number) {
  // The previous lock may end exactly at the opening of a clean new candle.
  return windows.find(w => w.start <= end && (w.end > start || w.event.time === start))?.event;
}

export function newsStatus(
  events: NewsEvent[],
  now: number,
  opts: NewsPolicy & { source: 'live' | 'file' | 'none'; stale: boolean },
): NewsStatus {
  let active: NewsEvent | null = null;
  let next: NewsEvent | null = null;

  for (const { event, start, end } of newsWindows(events, opts)) {
    if (!active && now >= start && now <= end) active = event;
    if (!next && event.time > now) next = event;
  }

  return {
    locked: active !== null,
    active,
    next,
    minutesToNext: next ? Math.round((next.time - now) / 60_000) : null,
    source: opts.source,
    stale: opts.stale,
  };
}

/** True if any filtered event occurs at 08:30 America/New_York on `now`'s NY calendar date. */
export function hasTier1At0830(
  events: NewsEvent[],
  now: number,
  currencies: string[],
  impacts: string[],
): boolean {
  const todayNy = nyDayKey(now);
  for (const e of events) {
    if (!currencies.some(c => c.toUpperCase() === e.currency.toUpperCase()) ||
        !impacts.some(i => i.toUpperCase() === e.impact.toUpperCase())) continue;
    const p = zonedParts(e.time, NY);
    if (p.dateKey === todayNy && p.minutes === 8 * 60 + 30) {
      return true;
    }
  }
  return false;
}

/** Create a CalendarSource that polls ForexFactory JSON with optional local file fallback. */
export function createCalendar(opts: {
  url: string;
  file: string | null;
  refreshMs: number;
  fetchFn?: typeof fetch;
  cacheFile?: string | null;
}): CalendarSource {
  const fetchFn: typeof fetch = opts.fetchFn ?? ((...a) => fetch(...a));
  const cacheFile = opts.cacheFile !== undefined ? opts.cacheFile : opts.fetchFn ? null : DEFAULT_CACHE_FILE;
  const refreshMs = opts.refreshMs > 0 ? opts.refreshMs : 6 * 3_600_000;
  let currentEvents: NewsEvent[] = [];
  let currentSource: 'live' | 'file' | 'none' = 'none';
  let lastSuccessMs: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let generation = 0;

  const refresh = async (gen: number): Promise<void> => {
    try {
      const res = await fetchFn(opts.url, {
        signal: AbortSignal.timeout(10_000),
        headers: { 'User-Agent': USER_AGENT, accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`Calendar HTTP ${res.status}`);
      const json: unknown = await res.json();
      const parsed = parseForexFactory(json);
      if (!parsed.length) throw new Error('Empty or invalid weekly calendar');
      if (gen !== generation) return;
      currentEvents = parsed;
      currentSource = 'live';
      lastSuccessMs = Date.now();
      if (cacheFile) {
        writeFile(cacheFile, JSON.stringify(json), 'utf8').catch(() => {});
      }
      return;
    } catch {
      // fall through to file / cache fallback
    }

    const fallbacks = [opts.file, cacheFile].filter((p): p is string => Boolean(p));
    for (const path of fallbacks) {
      try {
        const raw = await readFile(path, 'utf8');
        const parsed = parseNewsFile(JSON.parse(raw));
        if (!parsed.length) continue;
        if (gen !== generation) return;
        currentEvents = parsed;
        currentSource = 'file';
        lastSuccessMs = Date.now();
        return;
      } catch {
        // try next fallback or keep last good events
      }
    }
  };

  return {
    async start(): Promise<void> {
      if (running) return;
      running = true;
      const gen = ++generation;
      const live = (): boolean => running && gen === generation;

      const schedule = (): void => {
        if (!live()) return;
        timer = setTimeout(() => {
          tick().catch(() => {});
        }, refreshMs);
        timer.unref?.();
      };

      const tick = async (): Promise<void> => {
        if (!live()) return;
        await refresh(gen);
        schedule();
      };

      await tick();
    },
    stop() {
      running = false;
      generation++;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    events(): NewsEvent[] {
      return currentEvents;
    },
    source(): 'live' | 'file' | 'none' {
      return currentSource;
    },
    stale(): boolean {
      return lastSuccessMs === null || Date.now() - lastSuccessMs > refreshMs * 2;
    },
  };
}
