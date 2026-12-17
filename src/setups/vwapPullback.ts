import type { SetupCandidate, StrategyContext } from '../types.ts';
import { inWindow, LONDON, NY, zonedParts } from '../time.ts';

/**
 * Session VWAP Pullback (trend continuation after +1σ/-1σ impulse).
 * Evaluates only the last closed M5 candle.
 */
export function detectVwapPullback(ctx: StrategyContext): SetupCandidate | null {
  const { m5, indicators, levels, cfg, now } = ctx;
  if (m5.length === 0 || !indicators || indicators.atr === null || indicators.atr <= 0) return null;
  if (
    levels.vwap === null ||
    levels.vwapUpper1 === null ||
    levels.vwapLower1 === null ||
    levels.vwapUpper2 === null ||
    levels.vwapLower2 === null ||
    levels.vwapAnchor === null ||
    levels.vwapAnchorTime === null
  ) {
    return null;
  }

  // Active only inside the anchored session's window
  if (levels.vwapAnchor === 'LONDON') {
    if (!inWindow(zonedParts(now, LONDON).minutes, cfg.vwap.londonAnchor, cfg.vwap.activeEndLondon)) return null;
  } else {
    if (!inWindow(zonedParts(now, NY).minutes, cfg.vwap.nyAnchor, cfg.vwap.activeEndNy)) return null;
  }

  const sinceAnchor = m5.filter((c) => c.time >= levels.vwapAnchorTime!);
  if (sinceAnchor.length === 0) return null;

  const last = m5[m5.length - 1];
  const { vwap, vwapUpper1, vwapLower1, vwapUpper2, vwapLower2 } = levels;
  const atr = indicators.atr;

  const recent3 = m5.slice(-3);
  const swingLow3 = Math.min(...recent3.map((c) => c.low));
  const swingHigh3 = Math.max(...recent3.map((c) => c.high));

  // BUY: H1 trend UP, prior impulse >= vwapUpper1 since anchor, last candle dips to <= vwap and closes > vwap
  if (indicators.h1Trend === 'UP') {
    const hadImpulse = sinceAnchor.some((c) => c.high >= vwapUpper1);
    if (hadImpulse && last.low <= vwap && last.close > vwap) {
      const entry = last.close;
      const stopLoss = Math.min(swingLow3 - 0.35 * atr, entry - Math.max(1.8, cfg.vwap.slAtrMult) * atr);
      const r = entry - stopLoss;
      if (r > 0) {
        const tp1 = entry + r;
        const tp2 = Math.max(vwapUpper2, entry + 2 * r);
        if (stopLoss < entry && entry < tp1 && tp1 < tp2) {
          return {
            setup: 'VWAP_PULLBACK',
            side: 'BUY',
            entry,
            stopLoss,
            tp1,
            tp2,
            confidence: 74,
            reasons: [
              `H1 trend UP with ${levels.vwapAnchor} VWAP +1σ impulse (${vwapUpper1.toFixed(2)})`,
              `Pullback touched VWAP ${vwap.toFixed(2)} and closed above at ${entry.toFixed(2)}`,
              `Wick-buffered SL ${stopLoss.toFixed(2)} (3-bar swing + 0.35x ATR), TP2 ${tp2.toFixed(2)}`,
            ],
          };
        }
      }
    }
  }

  // SELL: H1 trend DOWN, prior impulse <= vwapLower1 since anchor, last candle bounces to >= vwap and closes < vwap
  if (indicators.h1Trend === 'DOWN') {
    const hadImpulse = sinceAnchor.some((c) => c.low <= vwapLower1);
    if (hadImpulse && last.high >= vwap && last.close < vwap) {
      const entry = last.close;
      const stopLoss = Math.max(swingHigh3 + 0.35 * atr, entry + Math.max(1.8, cfg.vwap.slAtrMult) * atr);
      const r = stopLoss - entry;
      if (r > 0) {
        const tp1 = entry - r;
        const tp2 = Math.min(vwapLower2, entry - 2 * r);
        if (stopLoss > entry && entry > tp1 && tp1 > tp2) {
          return {
            setup: 'VWAP_PULLBACK',
            side: 'SELL',
            entry,
            stopLoss,
            tp1,
            tp2,
            confidence: 74,
            reasons: [
              `H1 trend DOWN with ${levels.vwapAnchor} VWAP -1σ impulse (${vwapLower1.toFixed(2)})`,
              `Pullback touched VWAP ${vwap.toFixed(2)} and closed below at ${entry.toFixed(2)}`,
              `Wick-buffered SL ${stopLoss.toFixed(2)} (3-bar swing + 0.35x ATR), TP2 ${tp2.toFixed(2)}`,
            ],
          };
        }
      }
    }
  }

  return null;
}
