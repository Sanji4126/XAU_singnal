import type { Candle, PriceFeed, Tick, Timeframe } from '../types.ts';

const GRANULARITY: Record<Timeframe, string> = {
  '1m': 'M1',
  '5m': 'M5',
  '15m': 'M15',
  '1h': 'H1',
};

const r6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

/** Parse a single NDJSON line from OANDA v20 price stream. Returns null for HEARTBEAT or invalid lines. */
export function parseOandaPriceLine(line: string): Tick | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  if (obj.type !== 'PRICE') return null;
  const bids = Array.isArray(obj.bids) ? obj.bids : [];
  const asks = Array.isArray(obj.asks) ? obj.asks : [];
  const bidRaw = bids[0] && typeof bids[0] === 'object' ? (bids[0] as Record<string, unknown>).price : undefined;
  const askRaw = asks[0] && typeof asks[0] === 'object' ? (asks[0] as Record<string, unknown>).price : undefined;
  const bid = Number(bidRaw);
  const ask = Number(askRaw);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return null;

  const parsedTime = typeof obj.time === 'string' ? Date.parse(obj.time) : NaN;
  const time = Number.isFinite(parsedTime) ? parsedTime : Date.now();
  const price = r6((bid + ask) / 2);
  const spread = r6(ask - bid);
  return { time, bid, ask, price, spread };
}

/** Parse OANDA v20 candles REST response (`price=M`). Keeps only `complete === true` bars, sorted oldest first. */
export function parseOandaCandles(json: unknown): Candle[] {
  if (!json || typeof json !== 'object') return [];
  const rawCandles = (json as Record<string, unknown>).candles;
  if (!Array.isArray(rawCandles)) return [];

  const out: Candle[] = [];
  for (const item of rawCandles) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (c.complete !== true) continue;
    const time = typeof c.time === 'string' ? Date.parse(c.time) : NaN;
    if (!Number.isFinite(time)) continue;
    const mid = c.mid && typeof c.mid === 'object' ? (c.mid as Record<string, unknown>) : null;
    if (!mid) continue;
    const open = Number(mid.o);
    const high = Number(mid.h);
    const low = Number(mid.l);
    const close = Number(mid.c);
    if (!Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) continue;
    const vol = typeof c.volume === 'number' && Number.isFinite(c.volume) && c.volume >= 1 ? c.volume : 1;
    out.push({ time, open, high, low, close, volume: vol });
  }

  return out.sort((a, b) => a.time - b.time);
}

/** Create an OANDA v20 PriceFeed for XAU_USD with real bid/ask spread and REST candle history. */
export function createOandaFeed(opts: {
  apiKey: string;
  accountId: string;
  env: 'practice' | 'live';
  fetchFn?: typeof fetch;
  onStatus?: (c: boolean) => void;
}): PriceFeed {
  const fetchFn: typeof fetch = opts.fetchFn ?? ((...a) => fetch(...a));
  const restHost = opts.env === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
  const streamHost = opts.env === 'live' ? 'https://stream-fxtrade.oanda.com' : 'https://stream-fxpractice.oanda.com';
  const authHeaders = {
    Authorization: `Bearer ${opts.apiKey}`,
    Accept: 'application/json',
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let streamCtrl: AbortController | null = null;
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
    name: 'oanda',
    priceSource: 'spot',
    hasRealSpread: true,
    start(onTick: (tick: Tick) => void) {
      if (running) return;
      running = true;
      const gen = ++generation;
      const live = (): boolean => running && gen === generation;

      const connect = async (): Promise<void> => {
        if (!live()) return;
        const ctrl = new AbortController();
        streamCtrl = ctrl;
        try {
          const url = `${streamHost}/v3/accounts/${encodeURIComponent(opts.accountId)}/streams/prices?instruments=XAU_USD`;
          const res = await fetchFn(url, { signal: ctrl.signal, headers: authHeaders });
          if (!res.ok || !res.body) throw new Error(`OANDA stream HTTP ${res.status}`);

          fails = 0;
          setStatus(true);

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          try {
            while (live()) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split(/\r?\n/);
              buf = lines.pop() ?? '';
              for (const line of lines) {
                const tick = parseOandaPriceLine(line);
                if (tick && live()) {
                  try {
                    onTick(tick);
                  } catch {
                    // ignore callback errors
                  }
                }
              }
            }
          } finally {
            reader.releaseLock();
          }
        } catch {
          // stream failed or aborted
        } finally {
          if (streamCtrl === ctrl) streamCtrl = null;
        }

        if (!live()) return;
        fails++;
        setStatus(false);
        const delay = Math.min(60_000, 1000 * 2 ** Math.min(fails - 1, 6));
        timer = setTimeout(() => {
          connect().catch(() => {});
        }, delay);
        timer.unref?.();
      };

      connect().catch(() => {});
    },
    stop() {
      running = false;
      generation++;
      if (streamCtrl) {
        streamCtrl.abort();
        streamCtrl = null;
      }
      if (timer) clearTimeout(timer);
      timer = null;
    },
    async history(tf: Timeframe, count: number): Promise<Candle[]> {
      if (count <= 0) return [];
      const gran = GRANULARITY[tf] ?? 'M5';
      const n = Math.min(5000, Math.max(1, Math.floor(count)));
      const url = `${restHost}/v3/instruments/XAU_USD/candles?granularity=${gran}&count=${n}&price=M`;
      const res = await fetchFn(url, {
        signal: AbortSignal.timeout(10_000),
        headers: authHeaders,
      });
      if (!res.ok) throw new Error(`OANDA history HTTP ${res.status}`);
      return parseOandaCandles(await res.json());
    },
  };
}
