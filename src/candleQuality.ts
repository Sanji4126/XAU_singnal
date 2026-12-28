import type { Candle, Side } from './types.ts';

export interface CandleQuality {
  allowed: boolean;
  reasons: string[];
  efficiency: number;
  rangeAtr: number;
  closeLocation: number;
}

/** Uses only candles ending at index. ATR must be known before the trigger candle. */
export function assessCandleQuality(
  candles: Candle[], index: number, side: Side, referenceAtr: number,
  continuation: boolean, timeframeMs: number,
): CandleQuality {
  const bar = candles[index];
  const window = candles.slice(Math.max(0, index - 10), index + 1);
  const reasons: string[] = [];
  if (!bar || !Number.isFinite(referenceAtr) || referenceAtr <= 0 || window.some((c) =>
    ![c.time, c.open, c.high, c.low, c.close].every(Number.isFinite) ||
    c.low <= 0 || c.high < Math.max(c.open, c.close) || c.low > Math.min(c.open, c.close))) {
    return { allowed: false, reasons: ['Invalid candle data or volatility estimate'], efficiency: 0, rangeAtr: 0, closeLocation: 0 };
  }
  let path = 0;
  for (let i = 1; i < window.length; i++) {
    path += Math.abs(window[i].close - window[i - 1].close);
    if (window[i].time - window[i - 1].time !== timeframeMs) {
      reasons.push('Waiting for continuous candles after a data gap');
      break;
    }
  }
  const efficiency = path > 0 ? Math.abs(bar.close - window[0].close) / path : 0;
  const range = bar.high - bar.low;
  const rangeAtr = range / referenceAtr;
  const closeLocation = range > 0
    ? (side === 'BUY' ? bar.close - bar.low : bar.high - bar.close) / range : 0;
  if (rangeAtr > 2.6) reasons.push('Trigger range exceeds 2.6 times prior ATR');
  if (rangeAtr < 0.3) reasons.push('Trigger range is too small relative to prior ATR');
  if (closeLocation < 0.55) reasons.push('Candle closed weakly against the signal direction');
  if (continuation && window.length >= 11 && efficiency < 0.2) {
    reasons.push('Continuation rejected because recent price movement is choppy');
  }
  return { allowed: reasons.length === 0, reasons, efficiency, rangeAtr, closeLocation };
}
