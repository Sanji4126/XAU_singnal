import type { SetupCandidate, StrategyContext } from '../types.ts';
import { inWindow, UTC, zonedParts } from '../time.ts';

/**
 * Previous Day High / Low (PDH / PDL) Liquidity Sweep ("Sweep & Reject").
 * Captures institutional stop-hunts beyond PDH or PDL during London/NY hours (07:00–16:00 UTC),
 * with bonus confluence when PDH/PDL aligns near a $50 or $100 psychological level.
 * Evaluates only the last closed M5 candle.
 */
export function detectPdhPdlSweep(ctx: StrategyContext): SetupCandidate | null {
  const { m5, indicators, levels, cfg, now } = ctx;
  const pCfg = cfg.pdhPdl ?? {
    enabled: true,
    startUtc: '07:00',
    endUtc: '16:00',
    minSweepUsd: 0.5,
    maxSweepUsd: 10,
    slAtrBuffer: 0.3,
  };
  if (!pCfg.enabled) return null;
  if (m5.length < 3 || !indicators || indicators.atr === null || indicators.atr <= 0) return null;

  const utcMin = zonedParts(now, UTC).minutes;
  if (!inWindow(utcMin, pCfg.startUtc, pCfg.endUtc)) return null;

  const last = m5[m5.length - 1];
  const recent = m5.slice(-4); // look for sweep within last 20m that rejects now
  const atr = indicators.atr;
  const psychDist = (lvl: number): number => Math.abs(lvl - Math.round(lvl / 50) * 50);

  // SELL: Sweep above PDH then bearish close back below PDH
  if (levels.pdh !== null && levels.pdh !== undefined) {
    const pdh = levels.pdh;
    let sweepHigh = -Infinity;
    for (const c of recent) {
      if (c.high > sweepHigh) sweepHigh = c.high;
    }
    const depth = sweepHigh - pdh;
    if (
      depth >= pCfg.minSweepUsd &&
      depth <= pCfg.maxSweepUsd &&
      last.close < pdh &&
      last.close < last.open
    ) {
      const entry = last.close;
      const stopLoss = Math.max(sweepHigh + pCfg.slAtrBuffer * atr, entry + 1.0 * atr);
      const r = stopLoss - entry;
      if (r > 0) {
        const tp1 = entry - 1.0 * r;
        const tp2 = entry - 2.2 * r;
        if (stopLoss > entry && entry > tp1 && tp1 > tp2) {
          const nearPsych = psychDist(pdh) <= 5;
          const h1Bonus = indicators.h1Trend === 'DOWN' ? 10 : indicators.h1Trend === 'FLAT' ? 4 : -6;
          const conf = Math.max(50, Math.min(100, Math.round(70 + h1Bonus + (nearPsych ? 8 : 0))));
          const reasons = [
            `Swept Previous Day High (${pdh.toFixed(2)}) to ${sweepHigh.toFixed(2)} (+$${depth.toFixed(2)}) and closed back below`,
            `Bearish rejection candle at ${entry.toFixed(2)}; SL above sweep wick (${stopLoss.toFixed(2)})`,
          ];
          if (nearPsych) reasons.push(`Psychological $50/$100 confluence near ${Math.round(pdh / 50) * 50}`);
          return {
            setup: 'PDH_PDL_SWEEP',
            side: 'SELL',
            entry,
            stopLoss,
            tp1,
            tp2,
            confidence: conf,
            reasons,
          };
        }
      }
    }
  }

  // BUY: Sweep below PDL then bullish close back above PDL
  if (levels.pdl !== null && levels.pdl !== undefined) {
    const pdl = levels.pdl;
    let sweepLow = Infinity;
    for (const c of recent) {
      if (c.low < sweepLow) sweepLow = c.low;
    }
    const depth = pdl - sweepLow;
    if (
      depth >= pCfg.minSweepUsd &&
      depth <= pCfg.maxSweepUsd &&
      last.close > pdl &&
      last.close > last.open
    ) {
      const entry = last.close;
      const stopLoss = Math.min(sweepLow - pCfg.slAtrBuffer * atr, entry - 1.0 * atr);
      const r = entry - stopLoss;
      if (r > 0) {
        const tp1 = entry + 1.0 * r;
        const tp2 = entry + 2.2 * r;
        if (stopLoss < entry && entry < tp1 && tp1 < tp2) {
          const nearPsych = psychDist(pdl) <= 5;
          const h1Bonus = indicators.h1Trend === 'UP' ? 10 : indicators.h1Trend === 'FLAT' ? 4 : -6;
          const conf = Math.max(50, Math.min(100, Math.round(70 + h1Bonus + (nearPsych ? 8 : 0))));
          const reasons = [
            `Swept Previous Day Low (${pdl.toFixed(2)}) to ${sweepLow.toFixed(2)} (-$${depth.toFixed(2)}) and closed back above`,
            `Bullish rejection candle at ${entry.toFixed(2)}; SL below sweep wick (${stopLoss.toFixed(2)})`,
          ];
          if (nearPsych) reasons.push(`Psychological $50/$100 confluence near ${Math.round(pdl / 50) * 50}`);
          return {
            setup: 'PDH_PDL_SWEEP',
            side: 'BUY',
            entry,
            stopLoss,
            tp1,
            tp2,
            confidence: conf,
            reasons,
          };
        }
      }
    }
  }

  return null;
}
