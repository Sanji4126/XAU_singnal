import type { SetupCandidate, StrategyContext } from '../types.ts';
import { ema } from '../indicators.ts';
import { inWindow, NY, zonedParts } from '../time.ts';

const MIN_OR_WIDTH_USD = 3.0;
const MAX_OR_WIDTH_USD = 15.0;

/**
 * New York Opening Range Breakout (08:20–08:35 NY range).
 * Evaluates only the last closed M5 candle (and previous close for first breakout).
 * Enforces spread-safe box width ($3–$15), 1H & M15 +DI/-DI directional alignment,
 * M5 EMA9/21 momentum support, anti-spike-chase extension cap, and PDH/PDL path to TP1.
 */
export function detectNyOrb(ctx: StrategyContext): SetupCandidate | null {
  const { m5, indicators, levels, cfg, now, tier1NewsToday } = ctx;
  if (cfg.orb.skipOnTier1News && tier1NewsToday) return null;
  if (m5.length < 2) return null;
  if (levels.orHigh === null || levels.orLow === null) return null;

  const nyMin = zonedParts(now, NY).minutes;
  if (!inWindow(nyMin, cfg.orb.rangeEndNy, cfg.orb.triggerEndNy)) return null;

  const orHigh = levels.orHigh;
  const orLow = levels.orLow;
  const width = orHigh - orLow;
  if (width < MIN_OR_WIDTH_USD || width > MAX_OR_WIDTH_USD) return null;

  const mid = (orHigh + orLow) / 2;
  const last = m5[m5.length - 1]!;
  const prev = m5[m5.length - 2]!;
  const h1Trend = indicators?.h1Trend ?? null;
  const atr = indicators?.atr ?? null;
  const plusDi = indicators?.plusDi ?? null;
  const minusDi = indicators?.minusDi ?? null;
  const hasDi = plusDi !== null && minusDi !== null;

  // When enough M5 history exists, require M5 EMA9/21 momentum not inverted against breakout
  let m5EmaUp = true;
  let m5EmaDown = true;
  if (m5.length >= 21) {
    const closes = m5.map((c) => c.close);
    const e9 = ema(closes, 9)[m5.length - 1]!;
    const e21 = ema(closes, 21)[m5.length - 1]!;
    if (Number.isFinite(e9) && Number.isFinite(e21)) {
      m5EmaUp = e9 >= e21;
      m5EmaDown = e9 <= e21;
    }
  }

  const maxExt = atr !== null && atr > 0 ? Math.max(width * 0.65, atr * 1.25) : width * 0.75;

  // BUY: first M5 close above orHigh (aligned with H1, +DI > -DI, and M5 EMA9 >= EMA21)
  if (
    last.close > orHigh &&
    prev.close <= orHigh &&
    last.close >= last.open &&
    h1Trend !== 'DOWN' &&
    (!hasDi || plusDi! > minusDi!) &&
    m5EmaUp
  ) {
    const entry = last.close;
    const ext = entry - orHigh;
    if (ext < 0.1 || ext > maxExt) return null;

    // Don't buy a wide breakout straight into Yesterday's High (PDH) blocking TP1
    if (
      typeof levels.pdh === 'number' &&
      levels.pdh > entry &&
      levels.pdh - entry < cfg.orb.tp1Mult * width * 0.75
    ) {
      return null;
    }

    const stopLoss = mid;
    const tp1 = entry + cfg.orb.tp1Mult * width;
    const tp2 = entry + cfg.orb.tp2Mult * width;
    if (stopLoss < entry && entry < tp1 && tp1 < tp2) {
      const conf = Math.min(100, Math.round(70 + (h1Trend === 'UP' ? 10 : 0) + (hasDi && plusDi! - minusDi! >= 10 ? 4 : 0)));
      return {
        setup: 'NY_ORB',
        side: 'BUY',
        entry,
        stopLoss,
        tp1,
        tp2,
        confidence: conf,
        reasons: [
          `NY OR breakout above ${orHigh.toFixed(2)} (+$${ext.toFixed(2)}, box width $${width.toFixed(2)})`,
          `SL at OR midpoint ${stopLoss.toFixed(2)} with M5 EMA9/21 & M15 +DI aligned`,
          `Targets: ${cfg.orb.tp1Mult}x / ${cfg.orb.tp2Mult}x OR width`,
        ],
      };
    }
  }

  // SELL: first M5 close below orLow (aligned with H1, -DI > +DI, and M5 EMA9 <= EMA21)
  if (
    last.close < orLow &&
    prev.close >= orLow &&
    last.close <= last.open &&
    h1Trend !== 'UP' &&
    (!hasDi || minusDi! > plusDi!) &&
    m5EmaDown
  ) {
    const entry = last.close;
    const ext = orLow - entry;
    if (ext < 0.1 || ext > maxExt) return null;

    // Don't sell a wide breakdown straight into Yesterday's Low (PDL) blocking TP1
    if (
      typeof levels.pdl === 'number' &&
      levels.pdl < entry &&
      entry - levels.pdl < cfg.orb.tp1Mult * width * 0.75
    ) {
      return null;
    }

    const stopLoss = mid;
    const tp1 = entry - cfg.orb.tp1Mult * width;
    const tp2 = entry - cfg.orb.tp2Mult * width;
    if (stopLoss > entry && entry > tp1 && tp1 > tp2) {
      const conf = Math.min(100, Math.round(70 + (h1Trend === 'DOWN' ? 10 : 0) + (hasDi && minusDi! - plusDi! >= 10 ? 4 : 0)));
      return {
        setup: 'NY_ORB',
        side: 'SELL',
        entry,
        stopLoss,
        tp1,
        tp2,
        confidence: conf,
        reasons: [
          `NY OR breakdown below ${orLow.toFixed(2)} (-$${ext.toFixed(2)}, box width $${width.toFixed(2)})`,
          `SL at OR midpoint ${stopLoss.toFixed(2)} with M5 EMA9/21 & M15 -DI aligned`,
          `Targets: ${cfg.orb.tp1Mult}x / ${cfg.orb.tp2Mult}x OR width`,
        ],
      };
    }
  }

  return null;
}
