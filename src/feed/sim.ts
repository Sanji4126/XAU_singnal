import type { Candle, PriceFeed, Tick, Timeframe } from '../types.ts';
import { bucketStart, timeframeMs } from '../candles.ts';

const MIN_PRICE = 1500;
const MAX_PRICE = 6000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimModel {
  price(): number;
  /** Advance one step. `scale` > 1 emulates aggregating several ticks into one step. */
  step(scale?: number): number;
}

/** Random walk with volatility regimes and occasional drifting trends. Deterministic per seed. */
export function createSimModel(seed: number = 1, startPrice: number = 3680): SimModel {
  const rnd = mulberry32(seed);
  const gauss = (): number => {
    const u = Math.max(rnd(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  let price = Math.min(MAX_PRICE, Math.max(MIN_PRICE, startPrice));
  let left = 0;
  let vol = 0.2;
  let drift = 0;
  const newRegime = (): void => {
    left = 150 + Math.floor(rnd() * 900);
    vol = 0.08 + rnd() * rnd() * 0.5; // mostly calm, sometimes wild
    drift = rnd() < 0.55 ? (rnd() < 0.5 ? -1 : 1) * (0.01 + rnd() * 0.04) : 0;
  };
  newRegime();
  return {
    price: () => price,
    step(scale = 1) {
      if (--left <= 0) newRegime();
      price += drift * scale + vol * Math.sqrt(scale) * gauss();
      if (price < MIN_PRICE) price = MIN_PRICE;
      if (price > MAX_PRICE) price = MAX_PRICE;
      return price;
    },
  };
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

export function createSimFeed(opts: { seed?: number; startPrice?: number; tickMs?: number } = {}): PriceFeed {
  const tickMs = opts.tickMs && opts.tickMs > 0 ? opts.tickMs : 500;
  const startPrice = opts.startPrice ?? 3680;
  const model = createSimModel(opts.seed ?? (Date.now() & 0x7fffffff), startPrice);
  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    name: 'sim',
    priceSource: 'sim',
    hasRealSpread: false,
    start(onTick: (tick: Tick) => void) {
      if (timer) return;
      timer = setInterval(() => {
        try {
          const p = r2(model.step());
          onTick({ time: Date.now(), bid: r2(p - 0.15), ask: r2(p + 0.15), price: p, spread: null });
        } catch {
          // never throw out of the timer
        }
      }, tickMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    async history(tf: Timeframe, count: number): Promise<Candle[]> {
      if (count <= 0) return [];
      return generateSimCandles(count, tf, { seed: opts.seed, startPrice, tickMs }).candles;
    },
  };
}

/**
 * Quickly generate `count` historical closed candles (deterministic per seed).
 * The last candle ends right before the bucket containing `endTime` (default now).
 */
export function generateSimCandles(
  count: number,
  tf: Timeframe,
  opts: { seed?: number; startPrice?: number; tickMs?: number; endTime?: number } = {},
): { candles: Candle[]; lastPrice: number } {
  const tickMs = opts.tickMs && opts.tickMs > 0 ? opts.tickMs : 500;
  const ms = timeframeMs(tf);
  const model = createSimModel(opts.seed ?? 1, opts.startPrice ?? 3680);
  const ticksPerCandle = Math.max(1, Math.round(ms / tickMs));
  const steps = Math.min(ticksPerCandle, 60);
  const scale = ticksPerCandle / steps;
  const end = bucketStart(opts.endTime ?? Date.now(), tf);
  const candles: Candle[] = [];
  let open = r2(model.price());
  for (let i = 0; i < count; i++) {
    let high = open;
    let low = open;
    let close = open;
    for (let s = 0; s < steps; s++) {
      close = r2(model.step(scale));
      if (close > high) high = close;
      if (close < low) low = close;
    }
    candles.push({ time: end - (count - i) * ms, open, high, low, close, volume: ticksPerCandle });
    open = close;
  }
  return { candles, lastPrice: open };
}
