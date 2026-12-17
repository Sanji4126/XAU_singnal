import type { SetupCandidate, StrategyContext } from '../types.ts';
import { inWindow, NY, zonedParts } from '../time.ts';

const MAX_OR_WIDTH_USD = 16;

/**
 * New York Opening Range Breakout (08:20–08:35 NY range).
 * Evaluates only the last closed M5 candle (and previous close for first breakout).
 * Blocks counter-trend breakouts (against H1 trend) and news-stretched boxes (> $16).
 */
export function detectNyOrb(ctx: StrategyContext): SetupCandidate | null {
  const { m5, levels, cfg, now, tier1NewsToday } = ctx;
  if (cfg.orb.skipOnTier1News && tier1NewsToday) return null;
  if (m5.length < 2) return null;
  if (levels.orHigh === null || levels.orLow === null) return null;

  const nyMin = zonedParts(now, NY).minutes;
  if (!inWindow(nyMin, cfg.orb.rangeEndNy, cfg.orb.triggerEndNy)) return null;

  const orHigh = levels.orHigh;
  const orLow = levels.orLow;
  const width = orHigh - orLow;
  if (width <= 0 || width > MAX_OR_WIDTH_USD) return null;

  const mid = (orHigh + orLow) / 2;
  const last = m5[m5.length - 1];
  const prev = m5[m5.length - 2];
  const h1Trend = ctx.indicators?.h1Trend ?? null;

  // BUY: first M5 close above orHigh (never buy into a 1H downtrend)
  if (last.close > orHigh && prev.close <= orHigh && h1Trend !== 'DOWN') {
    const entry = last.close;
    const stopLoss = mid;
    const tp1 = entry + cfg.orb.tp1Mult * width;
    const tp2 = entry + cfg.orb.tp2Mult * width;
    if (stopLoss < entry && entry < tp1 && tp1 < tp2) {
      const conf = Math.min(100, Math.round(68 + (h1Trend === 'UP' ? 10 : 0)));
      return {
        setup: 'NY_ORB',
        side: 'BUY',
        entry,
        stopLoss,
        tp1,
        tp2,
        confidence: conf,
        reasons: [
          `NY OR breakout above ${orHigh.toFixed(2)} (width $${width.toFixed(2)})`,
          `SL at OR midpoint ${stopLoss.toFixed(2)}`,
          `Targets: ${cfg.orb.tp1Mult}x / ${cfg.orb.tp2Mult}x OR width`,
        ],
      };
    }
  }

  // SELL: first M5 close below orLow (never sell into a 1H uptrend)
  if (last.close < orLow && prev.close >= orLow && h1Trend !== 'UP') {
    const entry = last.close;
    const stopLoss = mid;
    const tp1 = entry - cfg.orb.tp1Mult * width;
    const tp2 = entry - cfg.orb.tp2Mult * width;
    if (stopLoss > entry && entry > tp1 && tp1 > tp2) {
      const conf = Math.min(100, Math.round(68 + (h1Trend === 'DOWN' ? 10 : 0)));
      return {
        setup: 'NY_ORB',
        side: 'SELL',
        entry,
        stopLoss,
        tp1,
        tp2,
        confidence: conf,
        reasons: [
          `NY OR breakdown below ${orLow.toFixed(2)} (width $${width.toFixed(2)})`,
          `SL at OR midpoint ${stopLoss.toFixed(2)}`,
          `Targets: ${cfg.orb.tp1Mult}x / ${cfg.orb.tp2Mult}x OR width`,
        ],
      };
    }
  }

  return null;
}
