import type { SetupCandidate, StrategyContext } from '../types.ts';
import { ema } from '../indicators.ts';
import { inWindow, sessionOf, UTC, zonedParts } from '../time.ts';

/**
 * M5 Trend Pullback (London + NY Overlap + NY prime institutional liquidity).
 * Trend-aligned entry: H1 trend + M15 directional movement (+DI/-DI) +
 * M5 EMA9/EMA21 slope & separation + 1-bar or 2-bar pullback into the EMA9-EMA21 zone +
 * strong directional rejection close, avoiding broken OR walls & VWAP exhaustion extremes.
 * Spread-safe SL ($3.00–$6.00) and clean 1.0R / 2.0R targets.
 */
export function detectEmaScalp(ctx: StrategyContext): SetupCandidate | null {
  const { m5, indicators, levels, cfg, now } = ctx;
  const sc = cfg.scalp ?? {
    enabled: true,
    startUtc: '07:00',
    endUtc: '16:30',
    emaFast: 9,
    emaSlow: 21,
    minSlUsd: 3.0,
    maxSlUsd: 6.0,
    slAtrBuffer: 0.25,
    tp1R: 1.0,
    tp2R: 2.0,
  };
  if (!sc.enabled) return null;
  if (!indicators || indicators.atr === null || indicators.atr <= 0) return null;
  if (indicators.h1Trend !== 'UP' && indicators.h1Trend !== 'DOWN') return null;

  // Require real trend strength (ADX >= 27) — 71-day Gold math showed 0% WR on borderline ADX 25-26.9
  if (ctx.regime.adx !== null && ctx.regime.adx < 27) return null;

  const utcMin = zonedParts(now, UTC).minutes;
  if (!inWindow(utcMin, sc.startUtc, sc.endUtc)) return null;
  // DST-safe liquidity check: skip the winter 07:00–07:55 UTC pre-London dead hour (session === 'OFF')
  if (sessionOf(now) === 'OFF') return null;

  if (m5.length < Math.max(sc.emaSlow + 3, 25)) return null;

  const closes = m5.map((c) => c.close);
  const fast = ema(closes, sc.emaFast);
  const slow = ema(closes, sc.emaSlow);
  const i = m5.length - 1;
  const f = fast[i];
  const fPrev = fast[i - 1];
  const s = slow[i];
  const sPrev = slow[i - 1];
  if (!Number.isFinite(f) || !Number.isFinite(fPrev) || !Number.isFinite(s) || !Number.isFinite(sPrev)) return null;

  const atr = indicators.atr;
  const gap = Math.abs(f - s);
  // Require clear EMA separation so flat choppy markets don't trigger pullbacks
  if (gap < 0.18 * atr) return null;

  const last = m5[i]!;
  const prev = m5[i - 1]!;
  const range = last.high - last.low;
  if (range <= 0) return null;
  const bodyRatio = Math.abs(last.close - last.open) / range;
  if (bodyRatio < 0.35) return null; // skip weak doji/indecision candles

  const rsi = indicators.rsi;
  const plusDi = indicators.plusDi;
  const minusDi = indicators.minusDi;
  const hasDi = plusDi !== null && minusDi !== null;
  const microLow = Math.min(prev.low, last.low);
  const microHigh = Math.max(prev.high, last.high);

  // BUY Trend Pullback: H1 UP, M15 +DI > -DI, rising EMA9 > EMA21 (EMA21 not rolling down)
  if (indicators.h1Trend === 'UP' && (!hasDi || plusDi! > minusDi!) && f > s && f > fPrev && s >= sPrev) {
    if (rsi !== null && (rsi < 45 || rsi > 70)) return null;
    const entry = last.close;

    // Anti-trap: don't buy directly underneath a broken NY Opening Range floor
    if (levels.orLow !== null && entry < levels.orLow && levels.orLow - entry <= 0.8 * atr) return null;

    const touchedZone = last.low <= f && last.low >= s - 0.35 * atr;

    if (touchedZone && entry > f && last.close > last.open) {
      const rawSl = microLow - sc.slAtrBuffer * atr;
      const rawDist = entry - rawSl;
      if (rawDist > sc.maxSlUsd) return null; // too wide for a tight pullback stop
      const slDist = Math.max(sc.minSlUsd, rawDist);
      const stopLoss = entry - slDist;
      const tp1 = entry + slDist * sc.tp1R;
      const tp2 = entry + slDist * sc.tp2R;
      if (stopLoss < entry && entry < tp1 && tp1 < tp2) {
        const conf = Math.min(100, Math.round(70 + Math.min(14, (gap / atr) * 20)));
        return {
          setup: 'EMA_SCALP',
          side: 'BUY',
          entry,
          stopLoss,
          tp1,
          tp2,
          confidence: conf,
          reasons: [
            `M5 Trend Pullback with H1 UP, M15 +DI & rising EMA${sc.emaFast} (${f.toFixed(2)}) > EMA${sc.emaSlow} (${s.toFixed(2)})`,
            `Pullback bounced off EMA${sc.emaFast} zone with strong bullish close at ${entry.toFixed(2)}`,
            `Protected SL $${slDist.toFixed(2)} · Targets ${sc.tp1R.toFixed(1)}R / ${sc.tp2R.toFixed(1)}R`,
          ],
        };
      }
    }
  }

  // SELL Trend Pullback: H1 DOWN, M15 -DI > +DI, falling EMA9 < EMA21 (EMA21 not rolling up)
  if (indicators.h1Trend === 'DOWN' && (!hasDi || minusDi! > plusDi!) && f < s && f < fPrev && s <= sPrev) {
    if (rsi !== null && (rsi < 30 || rsi > 55)) return null;
    const entry = last.close;

    // Anti-trap: don't sell directly above a reclaimed NY Opening Range ceiling
    if (levels.orHigh !== null && entry > levels.orHigh && entry - levels.orHigh <= 0.8 * atr) return null;

    const touchedZone = last.high >= f && last.high <= s + 0.35 * atr;

    if (touchedZone && entry < f && last.close < last.open) {
      const rawSl = microHigh + sc.slAtrBuffer * atr;
      const rawDist = rawSl - entry;
      if (rawDist > sc.maxSlUsd) return null; // too wide for a tight pullback stop
      const slDist = Math.max(sc.minSlUsd, rawDist);
      const stopLoss = entry + slDist;
      const tp1 = entry - slDist * sc.tp1R;
      const tp2 = entry - slDist * sc.tp2R;
      if (stopLoss > entry && entry > tp1 && tp1 > tp2) {
        const conf = Math.min(100, Math.round(70 + Math.min(14, (gap / atr) * 20)));
        return {
          setup: 'EMA_SCALP',
          side: 'SELL',
          entry,
          stopLoss,
          tp1,
          tp2,
          confidence: conf,
          reasons: [
            `M5 Trend Pullback with H1 DOWN, M15 -DI & falling EMA${sc.emaFast} (${f.toFixed(2)}) < EMA${sc.emaSlow} (${s.toFixed(2)})`,
            `Pullback rejected EMA${sc.emaFast} zone with strong bearish close at ${entry.toFixed(2)}`,
            `Protected SL $${slDist.toFixed(2)} · Targets ${sc.tp1R.toFixed(1)}R / ${sc.tp2R.toFixed(1)}R`,
          ],
        };
      }
    }
  }

  return null;
}
