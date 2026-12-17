import type { SetupCandidate, StrategyContext } from '../types.ts';
import { inWindow, LONDON, UTC, zonedParts, zonedTimeToMs } from '../time.ts';

/**
 * Asian Range Sweep (London morning mean-reversion).
 * Evaluates only the last closed M5 candle.
 */
export function detectAsianSweep(ctx: StrategyContext): SetupCandidate | null {
  const { m5, levels, cfg, now } = ctx;
  if (m5.length === 0) return null;
  if (levels.asianHigh === null || levels.asianLow === null || levels.asianDayKey === null) return null;

  const lonMin = zonedParts(now, LONDON).minutes;
  if (!inWindow(lonMin, cfg.asian.triggerStartLondon, cfg.asian.triggerEndLondon)) return null;

  const asianHigh = levels.asianHigh;
  const asianLow = levels.asianLow;
  const width = asianHigh - asianLow;
  if (width < cfg.asian.minWidthUsd || width > cfg.asian.maxWidthUsd) return null;

  const rangeEndMs = zonedTimeToMs(levels.asianDayKey, cfg.asian.rangeEndUtc, UTC);
  const sinceEnd = m5.filter((c) => c.time >= rangeEndMs);
  if (sinceEnd.length === 0) return null;

  const last = m5[m5.length - 1];
  const mid = (asianHigh + asianLow) / 2;

  // BUY: sweep below asianLow within [minSweepUsd, maxSweepUsd], last candle closes back > asianLow
  let sweepLow = Infinity;
  for (const c of sinceEnd) {
    if (c.low < sweepLow) sweepLow = c.low;
  }
  const lowSweepDepth = asianLow - sweepLow;
  if (
    lowSweepDepth > cfg.asian.minSweepUsd &&
    lowSweepDepth <= cfg.asian.maxSweepUsd &&
    last.close > asianLow &&
    last.close < mid
  ) {
    const entry = last.close;
    const stopLoss = sweepLow - cfg.asian.slBufferUsd;
    const tp1 = mid;
    const tp2 = asianHigh;
    if (stopLoss < entry && entry < tp1 && tp1 < tp2) {
      const conf = Math.min(100, Math.round(65 + Math.min(15, lowSweepDepth * 3) + (last.close > last.open ? 5 : 0)));
      return {
        setup: 'ASIAN_SWEEP',
        side: 'BUY',
        entry,
        stopLoss,
        tp1,
        tp2,
        confidence: conf,
        reasons: [
          `Asian low ${asianLow.toFixed(2)} swept to ${sweepLow.toFixed(2)} (-$${lowSweepDepth.toFixed(2)})`,
          `Closed back inside Asian box (${asianLow.toFixed(2)}..${asianHigh.toFixed(2)}, width $${width.toFixed(2)})`,
          `Targets: TP1 mid ${tp1.toFixed(2)}, TP2 Asian high ${tp2.toFixed(2)}`,
        ],
      };
    }
  }

  // SELL: sweep above asianHigh within [minSweepUsd, maxSweepUsd], last candle closes back < asianHigh
  let sweepHigh = -Infinity;
  for (const c of sinceEnd) {
    if (c.high > sweepHigh) sweepHigh = c.high;
  }
  const highSweepDepth = sweepHigh - asianHigh;
  if (
    highSweepDepth > cfg.asian.minSweepUsd &&
    highSweepDepth <= cfg.asian.maxSweepUsd &&
    last.close < asianHigh &&
    last.close > mid
  ) {
    const entry = last.close;
    const stopLoss = sweepHigh + cfg.asian.slBufferUsd;
    const tp1 = mid;
    const tp2 = asianLow;
    if (stopLoss > entry && entry > tp1 && tp1 > tp2) {
      const conf = Math.min(100, Math.round(65 + Math.min(15, highSweepDepth * 3) + (last.close < last.open ? 5 : 0)));
      return {
        setup: 'ASIAN_SWEEP',
        side: 'SELL',
        entry,
        stopLoss,
        tp1,
        tp2,
        confidence: conf,
        reasons: [
          `Asian high ${asianHigh.toFixed(2)} swept to ${sweepHigh.toFixed(2)} (+$${highSweepDepth.toFixed(2)})`,
          `Closed back inside Asian box (${asianLow.toFixed(2)}..${asianHigh.toFixed(2)}, width $${width.toFixed(2)})`,
          `Targets: TP1 mid ${tp1.toFixed(2)}, TP2 Asian low ${tp2.toFixed(2)}`,
        ],
      };
    }
  }

  return null;
}
