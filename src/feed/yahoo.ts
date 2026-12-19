import type { Candle, PriceFeed, Tick, Timeframe } from '../types.ts';

const TF_INTERVAL: Record<Timeframe, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1h': '60m',
};

const USER_AGENT = 'Mozilla/5.0';

function toFinite(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function toPosNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/** Parse Yahoo v8 chart JSON into sorted, de-duplicated candles (skipping null OHLC bars) and lastPrice. */
export function parseYahooChart(json: unknown): { candles: Candle[]; lastPrice: number | null } {
  if (!json || typeof json !== 'object') return { candles: [], lastPrice: null };
  const chart = (json as Record<string, unknown>).chart;
  if (!chart || typeof chart !== 'object') return { candles: [], lastPrice: null };
  const results = (chart as Record<string, unknown>).result;
  if (!Array.isArray(results) || results.length === 0) return { candles: [], lastPrice: null };

  const first = results[0];
  if (!first || typeof first !== 'object') return { candles: [], lastPrice: null };
  const resObj = first as Record<string, unknown>;

  const meta = resObj.meta && typeof resObj.meta === 'object' ? (resObj.meta as Record<string, unknown>) : null;
  let lastPrice = meta ? toPosNum(meta.regularMarketPrice) : null;

  const timestamps = Array.isArray(resObj.timestamp) ? resObj.timestamp : [];
  const indicators =
    resObj.indicators && typeof resObj.indicators === 'object' ? (resObj.indicators as Record<string, unknown>) : null;
  const quotes = indicators && Array.isArray(indicators.quote) ? indicators.quote : [];
  const q = quotes[0] && typeof quotes[0] === 'object' ? (quotes[0] as Record<string, unknown>) : null;

  if (!q || timestamps.length === 0) return { candles: [], lastPrice };

  const opens = Array.isArray(q.open) ? q.open : [];
  const highs = Array.isArray(q.high) ? q.high : [];
  const lows = Array.isArray(q.low) ? q.low : [];
  const closes = Array.isArray(q.close) ? q.close : [];
  const volumes = Array.isArray(q.volume) ? q.volume : [];

  const byTime = new Map<number, Candle>();
  for (let i = 0; i < timestamps.length; i++) {
    const ts = toFinite(timestamps[i]);
    const open = toFinite(opens[i]);
    const high = toFinite(highs[i]);
    const low = toFinite(lows[i]);
    const close = toFinite(closes[i]);
    if (ts === null || open === null || high === null || low === null || close === null) continue;
    const v = toFinite(volumes[i]);
    const volume = v !== null && v >= 1 ? v : 1;
    const time = Math.round(ts * 1000);
    byTime.set(time, { time, open, high, low, close, volume });
  }

  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  if (lastPrice === null && candles.length > 0) {
    lastPrice = candles[candles.length - 1].close;
  }
  return { candles, lastPrice };
}

/** Build a Yahoo Finance v8 chart URL for the given symbol, timeframe, and range. */
export function yahooChartUrl(symbol: string, tf: Timeframe, range: string): string {
  const interval = TF_INTERVAL[tf] ?? '5m';
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${encodeURIComponent(range)}`;
}

function pickYahooRange(tf: Timeframe, count: number): string {
  if (tf === '1m') {
    if (count <= 600) return '1d';
    if (count <= 3500) return '5d';
    return '7d';
  }
  if (tf === '5m') {
    if (count <= 150) return '1d';
    if (count <= 800) return '5d';
    if (count <= 4000) return '1mo';
    return '60d';
  }
  if (tf === '15m') {
    if (count <= 60) return '1d';
    if (count <= 300) return '5d';
    if (count <= 1500) return '1mo';
    return '60d';
  }
  // 1h (60m)
  if (count <= 80) return '5d';
  if (count <= 400) return '1mo';
  if (count <= 1200) return '3mo';
  if (count <= 2500) return '6mo';
  if (count <= 5000) return '1y';
  return '2y';
}

/** Fetch historical candles from Yahoo v8 chart API, picking the smallest valid range covering `count`. */
export async function fetchYahooCandles(
  symbol: string,
  tf: Timeframe,
  count: number,
  fetchFn: typeof fetch = (...a) => fetch(...a),
): Promise<{ candles: Candle[]; lastPrice: number | null }> {
  if (count <= 0) return { candles: [], lastPrice: null };
  const range = pickYahooRange(tf, count);
  const url = yahooChartUrl(symbol, tf, range);
  const res = await fetchFn(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'User-Agent': USER_AGENT, accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const parsed = parseYahooChart(await res.json());
  return {
    candles: parsed.candles.slice(-count),
    lastPrice: parsed.lastPrice,
  };
}

/** Create a PriceFeed polling Yahoo Finance v8 chart meta.regularMarketPrice (COMEX futures). */
export function createYahooFeed(opts: {
  symbol: string;
  pollMs: number;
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

  return {
    name: 'yahoo',
    priceSource: 'futures',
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
          const url = yahooChartUrl(opts.symbol, '1m', '1d');
          const res = await fetchFn(url, {
            signal: AbortSignal.timeout(10_000),
            headers: { 'User-Agent': USER_AGENT, accept: 'application/json' },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const parsed = parseYahooChart(await res.json());
          if (parsed.lastPrice === null || !Number.isFinite(parsed.lastPrice)) {
            throw new Error('no regularMarketPrice');
          }
          ok = true;
          fails = 0;
          setStatus(true);
          if (live()) {
            const p = parsed.lastPrice;
            try {
              onTick({ time: Date.now(), bid: p, ask: p, price: p, spread: null });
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
      const { candles } = await fetchYahooCandles(opts.symbol, tf, count, fetchFn);
      return candles;
    },
  };
}
