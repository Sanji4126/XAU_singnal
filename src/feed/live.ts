import type { PriceFeed, Tick } from '../types.ts';

function toNum(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Tolerant extraction of {bid, ask, price} from assorted public price JSON shapes. */
export function extractPrice(json: unknown): { bid: number; ask: number; price: number } | null {
  const mk = (bid: number | null, ask: number | null, price: number | null) => {
    if (bid !== null && ask !== null) return { bid, ask, price: price ?? (bid + ask) / 2 };
    const p = price ?? ask ?? bid;
    return p === null ? null : { bid: bid ?? p, ask: ask ?? p, price: p };
  };
  const fromObj = (o: Record<string, unknown>) => {
    const price = toNum(o.price) ?? toNum(o.last) ?? toNum(o.rate) ?? toNum(o.regularMarketPrice) ?? toNum(o.xauPrice) ?? toNum(o.value);
    const bid = toNum(o.bid);
    const ask = toNum(o.ask) ?? toNum(o.offer);
    return mk(bid, ask, price);
  };

  if (Array.isArray(json)) {
    for (const item of json) {
      const r = extractPrice(item);
      if (r) return r;
    }
    return null;
  }
  const o = rec(json);
  if (!o) {
    const n = toNum(json);
    return n === null ? null : { bid: n, ask: n, price: n };
  }
  const direct = fromObj(o);
  if (direct) return direct;

  // chart.result[0].meta.regularMarketPrice (Yahoo style)
  const chart = rec(o.chart);
  if (chart && Array.isArray(chart.result)) {
    const meta = rec(rec(chart.result[0])?.meta);
    const p = meta ? toNum(meta.regularMarketPrice) : null;
    if (p !== null) return { bid: p, ask: p, price: p };
  }
  // rates: { XAUUSD: 2650 } / { XAU: 0.000377 (skip: inverse) } / [ ... ]
  const rates = o.rates;
  if (rates !== undefined) {
    const ro = rec(rates);
    if (ro) {
      const v = toNum(ro.XAUUSD) ?? toNum(ro.USDXAU === undefined ? undefined : 1 / (toNum(ro.USDXAU) ?? NaN));
      if (v !== null) return { bid: v, ask: v, price: v };
      const x = toNum(ro.XAU);
      if (x !== null) {
        const p = x < 1 ? 1 / x : x; // XAU rate is usually ounces per USD
        return { bid: p, ask: p, price: p };
      }
    } else {
      const r = extractPrice(rates);
      if (r) return r;
    }
  }
  for (const k of ['data', 'result', 'quote', 'prices', 'items']) {
    if (o[k] !== undefined) {
      const r = extractPrice(o[k]);
      if (r) return r;
    }
  }
  return null;
}

export function createLiveFeed(opts: {
  url: string;
  pollMs: number;
  fetchFn?: typeof fetch;
  onStatus?: (connected: boolean) => void;
}): PriceFeed {
  const fetchFn: typeof fetch = opts.fetchFn ?? ((...a) => fetch(...a));
  const pollMs = opts.pollMs > 0 ? opts.pollMs : 2000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let connected: boolean | null = null;
  let fails = 0;
  let generation = 0; // bumped on start/stop so a stale in-flight poll cannot reschedule after a restart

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
    name: 'live',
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
          const ctrl = new AbortController();
          const to = setTimeout(() => ctrl.abort(), Math.max(5000, pollMs * 2));
          try {
            const res = await fetchFn(opts.url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const p = extractPrice(await res.json());
            if (!p) throw new Error('no price in response');
            ok = true;
            fails = 0;
            setStatus(true);
            if (live()) onTick({ time: Date.now(), bid: p.bid, ask: p.ask, price: p.price });
          } finally {
            clearTimeout(to);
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
  };
}
