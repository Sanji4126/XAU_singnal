import type { SetupCandidate, StrategyContext } from '../types.ts';
import { ema } from '../indicators.ts';
import { inWindow, UTC, zonedParts } from '../time.ts';

/**
 * Asian Morning Trend Pullback (00:00–07:00 UTC / 07:00–14:00 GMT+7).
 * Looks for H1 trend alignment + M5 EMA9/EMA21 momentum + candle rejection off EMA9.
 * Evaluates only the last closed M5 candle.
 */
export function detectAsiaPullback(ctx: StrategyContext): SetupCandidate | null {
  const { m5, indicators, cfg, now } = ctx;
  const ap = cfg.asiaPullback;
  if (!ap.enabled) return null;
  if (!indicators || indicators.atr === null || indicators.atr <= 0) return null;
  if (indicators.h1Trend !== 'UP' && indicators.h1Trend !== 'DOWN') return null;

  const utcMin = zonedParts(now, UTC).minutes;
  if (!inWindow(utcMin, ap.startUtc, ap.endUtc)) return null;

  if (m5.length < Math.max(ap.emaSlow + 2, 24)) return null;

  const closes = m5.map((c) => c.close);
  const fast = ema(closes, ap.emaFast);
  const slow = ema(closes, ap.emaSlow);
  const i = m5.length - 1;
  const f = fast[i];
  const s = slow[i];
  if (!Number.isFinite(f) || !Number.isFinite(s)) return null;

  const atr = indicators.atr;
  const gap = Math.abs(f - s);
  // Require meaningful short-term trend separation so dead sideways markets don't trigger
  if (gap < 0.15 * atr) return null;

  const last = m5[i];
  const rsi = indicators.rsi;

  const recent3 = m5.slice(-3);
  const swingLow3 = Math.min(...recent3.map((c) => c.low));
  const swingHigh3 = Math.max(...recent3.map((c) => c.high));

  // BUY: H1 UP, M5 EMA9 > EMA21, pullback wick touched <= EMA9, bullish close back > EMA9
  if (indicators.h1Trend === 'UP' && f > s) {
    if (rsi !== null && rsi >= 72) return null;
    if (last.low <= f && last.close > f && last.close > last.open && last.close > s) {
      const entry = last.close;
      const stopLoss = Math.min(swingLow3 - 0.35 * atr, entry - Math.max(1.8, ap.slAtrMult) * atr);
      const r = entry - stopLoss;
      if (r > 0) {
        const tp1 = entry + r;
        const tp2 = entry + Math.max(2 * r, ap.tp2AtrMult * atr);
        if (stopLoss < entry && entry < tp1 && tp1 < tp2) {
          const conf = Math.min(100, Math.round(68 + Math.min(16, (gap / atr) * 20)));
          return {
            setup: 'ASIA_PULLBACK',
            side: 'BUY',
            entry,
            stopLoss,
            tp1,
            tp2,
            confidence: conf,
            reasons: [
              `H1 trend UP with M5 EMA${ap.emaFast} (${f.toFixed(2)}) > EMA${ap.emaSlow} (${s.toFixed(2)})`,
              `Asian pullback tested EMA${ap.emaFast} and closed bullish at ${entry.toFixed(2)}`,
              `Wick-buffered SL ${stopLoss.toFixed(2)}, TP2 ${tp2.toFixed(2)}`,
            ],
          };
        }
      }
    }
  }

  // SELL: H1 DOWN, M5 EMA9 < EMA21, pullback wick touched >= EMA9, bearish close back < EMA9
  if (indicators.h1Trend === 'DOWN' && f < s) {
    if (rsi !== null && rsi <= 28) return null;
    if (last.high >= f && last.close < f && last.close < last.open && last.close < s) {
      const entry = last.close;
      const stopLoss = Math.max(swingHigh3 + 0.35 * atr, entry + Math.max(1.8, ap.slAtrMult) * atr);
      const r = stopLoss - entry;
      if (r > 0) {
        const tp1 = entry - r;
        const tp2 = entry - Math.max(2 * r, ap.tp2AtrMult * atr);
        if (stopLoss > entry && entry > tp1 && tp1 > tp2) {
          const conf = Math.min(100, Math.round(68 + Math.min(16, (gap / atr) * 20)));
          return {
            setup: 'ASIA_PULLBACK',
            side: 'SELL',
            entry,
            stopLoss,
            tp1,
            tp2,
            confidence: conf,
            reasons: [
              `H1 trend DOWN with M5 EMA${ap.emaFast} (${f.toFixed(2)}) < EMA${ap.emaSlow} (${s.toFixed(2)})`,
              `Asian pullback tested EMA${ap.emaFast} and closed bearish at ${entry.toFixed(2)}`,
              `Wick-buffered SL ${stopLoss.toFixed(2)}, TP2 ${tp2.toFixed(2)}`,
            ],
          };
        }
      }
    }
  }

  return null;
}
