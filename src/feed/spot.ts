import type { Candle, PriceFeed, Tick, Timeframe } from '../types.ts';
import { extractPrice } from './live.ts';
import { fetchYahooCandles } from './yahoo.ts';

const r2 = (n: number): number => Math.round(n * 100) / 100;

export interface SpotQuote {
  bid: number;
  ask: number;
  price: number;
  spread: number | null;
}

/**
 * Extracts a spot XAUUSD quote from Swissquote BBO JSON or generic price JSON (e.g. gold-api.com).
 */
export function extractSpotQuote(json: unknown): SpotQuote | null {
  if (Array.isArray(json)) {
    for (const item of json) {
      if (!item || typeof item !== 'object') continue;
      const profiles = (item as { spreadProfilePrices?: unknown }).spreadProfilePrices;
      if (!Array.isArray(profiles) || profiles.length === 0) continue;
      const picked =
        profiles.find((p) => p && typeof p === 'object' && (p as { spreadProfile?: unknown }).spreadProfile === 'elite') ??
        profiles.find((p) => p && typeof p === 'object' && (p as { spreadProfile?: unknown }).spreadProfile === 'prime') ??
        profiles[0];
      if (!picked || typeof picked !== 'object') continue;
      const bid = Number((picked as { bid?: unknown }).bid);
      const ask = Number((picked as { ask?: unknown }).ask);
      if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask >= bid) {
        return {
          bid: r2(bid),
          ask: r2(ask),
          price: r2((bid + ask) / 2),
          spread: r2(ask - bid),
        };
      }
    }
  }
  const p = extractPrice(json);
  if (p && Number.isFinite(p.price)) {
    return { bid: p.price, ask: p.price, price: p.price, spread: null };
  }
  return null;
}

/**
 * Create the default spot XAUUSD feed: polls real-time spot quotes (Swissquote BBO or gold-api.com)
 * and uses basis-adjusted Yahoo futures (GC=F) candles for historical warm-up.
 */
export function createSpotFeed(opts: {
  url: string;
  pollMs: number;
  yahooSymbol: string;
  fetchFn?: typeof fetch;
  onStatus?: (c: boolean) => void;
}): PriceFeed {
  const fetchFn: typeof fetch = opts.fetchFn ?? ((...a) => fetch(...a));
  const pollMs = opts.pollMs > 0 ? opts.pollMs : 3000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let connected: boolean | null = null;
  let fails = 0;
  let generation = 0;

  const setStatus = (c: boolean): void => {
    if (connected === c) return;
    connected = c;
    try {
      opts.onStatus?.(c);
    } catch {
      // ignore
    }
  };

  const fetchSpotQuote = async (): Promise<SpotQuote> => {
    const res = await fetchFn(opts.url, {
      signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) throw new Error(`Spot HTTP ${res.status}`);
    const q = extractSpotQuote(await res.json());
    if (!q || !Number.isFinite(q.price)) throw new Error('no spot price');
    return q;
  };

  return {
    name: 'spot',
    priceSource: 'spot',
    hasRealSpread: false,
    start(onTick: (tick: Tick) => void) {
      if (running) return;
      running = true;
      const gen = ++generation;
      const live = (): boolean => running && gen === generation;

      const poll = async (): Promise<void> => {
        if (!live()) return;
        let ok = false;
        try {
          const q = await fetchSpotQuote();
          ok = true;
          fails = 0;
          setStatus(true);
          if (live()) {
            try {
              onTick({ time: Date.now(), bid: q.bid, ask: q.ask, price: q.price, spread: q.spread });
            } catch {
              // ignore callback errors
            }
          }
        } catch {
          ok = false;
        }
        if (!ok) {
          fails++;
          setStatus(false);
        }
        if (live()) {
          const delay = ok ? pollMs : Math.min(60_000, pollMs * 2 ** Math.min(fails, 6));
          timer = setTimeout(() => {
            poll().catch(() => {});
          }, delay);
          timer.unref?.();
        }
      };

      poll().catch(() => {});
    },
    stop() {
      running = false;
      generation++;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    async history(tf: Timeframe, count: number): Promise<Candle[]> {
      if (count <= 0) return [];
      const [yahoo, spot] = await Promise.all([
        fetchYahooCandles(opts.yahooSymbol, tf, count, fetchFn),
        fetchSpotQuote(),
      ]);
      if (yahoo.candles.length === 0) return [];
      const futuresLast = yahoo.lastPrice ?? yahoo.candles[yahoo.candles.length - 1].close;
      const basis = futuresLast - spot.price;
      return yahoo.candles.map((c) => ({
        time: c.time,
        open: r2(c.open - basis),
        high: r2(c.high - basis),
        low: r2(c.low - basis),
        close: r2(c.close - basis),
        volume: c.volume,
      }));
    },
  };
}
