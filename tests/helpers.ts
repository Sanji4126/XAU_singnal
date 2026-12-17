import type { Candle, RiskConfig, StrategyConfig } from '../src/types.ts';
import { DEFAULT_RISK, DEFAULT_STRATEGY } from '../src/config.ts';

export const CFG: StrategyConfig = {
  ...DEFAULT_STRATEGY,
  asian: { ...DEFAULT_STRATEGY.asian },
  orb: { ...DEFAULT_STRATEGY.orb },
  vwap: { ...DEFAULT_STRATEGY.vwap },
};

export const RISK: RiskConfig = { ...DEFAULT_RISK };

/** Build candles from closes: open = previous close, wicks +-0.5. */
export function fromCloses(closes: number[], t0 = 0, step = 300_000): Candle[] {
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return {
      time: t0 + i * step,
      open: o,
      high: Math.max(o, c) + 0.5,
      low: Math.min(o, c) - 0.5,
      close: c,
      volume: 100,
    };
  });
}

/** Build flat/ranging M5 candles with a sine wave so +DM/-DM balance and ADX stays low. */
export function rangingCandles(count: number, t0: number, base = 3700, amp = 1.5, step = 300_000): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const c = base + Math.sin(i * 0.9) * amp;
    const o = i === 0 ? base : out[i - 1].close;
    out.push({
      time: t0 + i * step,
      open: o,
      high: Math.max(o, c) + 0.5,
      low: Math.min(o, c) - 0.5,
      close: c,
      volume: 100,
    });
  }
  return out;
}

/** Build steadily trending M5 candles. */
export function trendingCandles(count: number, t0: number, start = 3600, stepPrice = 0.8, stepMs = 300_000): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const o = start + i * stepPrice;
    const c = o + stepPrice * 0.9;
    out.push({
      time: t0 + i * stepMs,
      open: Math.min(o, c),
      high: Math.max(o, c) + 0.4,
      low: Math.min(o, c) - 0.2,
      close: c,
      volume: 100,
    });
  }
  return out;
}
