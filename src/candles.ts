import type { Candle, Tick, Timeframe } from './types.ts';

const TF_MS: Record<Timeframe, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
};

export function timeframeMs(tf: Timeframe): number {
  return TF_MS[tf] ?? TF_MS['1m'];
}

export function bucketStart(time: number, tf: Timeframe): number {
  const ms = timeframeMs(tf);
  return Math.floor(time / ms) * ms;
}

export interface CandleBuilder {
  push(tick: Tick): { current: Candle; closed: Candle | null };
  candles(): Candle[];
  current(): Candle | null;
  seed(candles: Candle[], preserveCurrent?: boolean): void;
}

export function createCandleBuilder(tf: Timeframe, cap: number = 1500): CandleBuilder {
  let closedList: Candle[] = [];
  let cur: Candle | null = null;

  return {
    push(tick: Tick) {
      const start = bucketStart(tick.time, tf);
      let closed: Candle | null = null;
      if (cur === null) {
        cur = { time: start, open: tick.price, high: tick.price, low: tick.price, close: tick.price, volume: 1 };
      } else if (start > cur.time) {
        closed = cur;
        closedList.push(closed);
        if (closedList.length > cap) closedList = closedList.slice(closedList.length - cap);
        cur = { time: start, open: tick.price, high: tick.price, low: tick.price, close: tick.price, volume: 1 };
      } else {
        if (tick.price > cur.high) cur.high = tick.price;
        if (tick.price < cur.low) cur.low = tick.price;
        cur.close = tick.price;
        cur.volume += 1;
      }
      return { current: { ...cur }, closed: closed ? { ...closed } : null };
    },
    candles() {
      return closedList.map((c) => ({ ...c }));
    },
    current() {
      return cur ? { ...cur } : null;
    },
    seed(candles: Candle[], preserveCurrent = false) {
      closedList = candles.slice(-cap).map((c) => ({ ...c }));
      if (!preserveCurrent) cur = null;
    },
  };
}

/**
 * Aggregate lower-timeframe candles (oldest first) into target timeframe `tf`.
 * When `closedOnly` is true (default), drops the trailing bucket if incomplete.
 */
export function aggregateCandles(candles: Candle[], tf: Timeframe, closedOnly: boolean = true): Candle[] {
  if (candles.length === 0) return [];
  const targetMs = timeframeMs(tf);

  // Infer source candle duration from minimum positive spacing
  let srcStep = 0;
  for (let i = 1; i < candles.length; i++) {
    const diff = candles[i].time - candles[i - 1].time;
    if (diff > 0 && (srcStep === 0 || diff < srcStep)) srcStep = diff;
  }

  const out: Candle[] = [];
  let curBucket = -1;
  let agg: Candle | null = null;
  let lastSrcTime = 0;

  for (const c of candles) {
    const b = bucketStart(c.time, tf);
    const vol = c.volume > 0 ? c.volume : 1;
    if (agg === null || b > curBucket) {
      if (agg !== null) out.push(agg);
      curBucket = b;
      agg = { time: b, open: c.open, high: c.high, low: c.low, close: c.close, volume: vol };
    } else if (b === curBucket) {
      if (c.high > agg.high) agg.high = c.high;
      if (c.low < agg.low) agg.low = c.low;
      agg.close = c.close;
      agg.volume += vol;
    }
    lastSrcTime = c.time;
  }

  if (agg !== null) {
    if (!closedOnly || (srcStep > 0 && lastSrcTime + srcStep >= curBucket + targetMs)) {
      out.push(agg);
    }
  }

  return out;
}
