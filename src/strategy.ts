import type { Candle, SetupCandidate, StrategyContext } from './types.ts';
import { detectAsianSweep } from './setups/asianSweep.ts';
import { detectNyOrb } from './setups/nyOrb.ts';
import { detectVwapPullback } from './setups/vwapPullback.ts';
import { detectAsiaPullback } from './setups/asiaPullback.ts';
import { detectPdhPdlSweep } from './setups/pdhPdlSweep.ts';
import { detectEmaScalp } from './setups/emaScalp.ts';
import { analyzeStructure } from './structure.ts';

const r2 = (x: number): number => Math.round(x * 100) / 100;

/** Returns nearest $100 major psychological level strictly ahead of entry in trade direction. */
function nextMajor100(entry: number, side: 'BUY' | 'SELL'): number {
  return side === 'BUY' ? Math.ceil((entry + 0.01) / 100) * 100 : Math.floor((entry - 0.01) / 100) * 100;
}

/**
 * Checks trigger candle quality & exhaustion:
 * - Blocks giant exhaustion spikes (range > 2.8x M5 ATR)
 * - Blocks buying into a heavy upper rejection wick or selling into a heavy lower wick
 * - Awards confidence bonus for clean strong closes
 */
function checkCandleQuality(
  last: Candle | undefined,
  atr: number | null,
  side: 'BUY' | 'SELL',
): { ok: boolean; bonus: number; note?: string } {
  if (!last) return { ok: true, bonus: 0 };
  const range = last.high - last.low;
  const body = Math.abs(last.close - last.open);
  if (atr !== null && atr > 0 && (body > 2.5 * atr || range > 3.8 * atr)) {
    return { ok: false, bonus: 0 }; // late-stage exhaustion climax candle
  }
  if (range <= 0) return { ok: true, bonus: 0 };

  const closePos = side === 'BUY' ? (last.close - last.low) / range : (last.high - last.close) / range;
  if (closePos < 0.35) {
    return { ok: false, bonus: 0 }; // opposing rejection wick against our direction
  }
  if (closePos >= 0.75) {
    return { ok: true, bonus: 6, note: 'Strong directional candle close' };
  }
  return { ok: true, bonus: 0 };
}

/**
 * Institutional key-level clearance & confluence:
 * - Blocks BUY right into PDH or major $100 wall (< 0.5x SL distance overhead)
 * - Blocks SELL right into PDL or major $100 floor (< 0.5x SL distance below)
 * - Boosts confidence when entry bounces off PDL / PDH / $50-$100 support/resistance
 */
function checkKeyLevelClearance(
  cand: SetupCandidate,
  slDist: number,
  pdh: number | null | undefined,
  pdl: number | null | undefined,
): { ok: boolean; bonus: number; note?: string } {
  const minRoom = slDist * 0.5;
  const major100 = nextMajor100(cand.entry, cand.side);
  const dist100 = Math.abs(major100 - cand.entry);
  if (dist100 > 0 && dist100 < minRoom) {
    return { ok: false, bonus: 0 };
  }

  // For non-PDH/PDL sweep setups, don't buy directly into PDH or sell directly into PDL
  if (cand.setup !== 'PDH_PDL_SWEEP') {
    if (cand.side === 'BUY' && typeof pdh === 'number' && pdh > cand.entry && pdh - cand.entry < minRoom) {
      return { ok: false, bonus: 0 };
    }
    if (cand.side === 'SELL' && typeof pdl === 'number' && pdl < cand.entry && cand.entry - pdl < minRoom) {
      return { ok: false, bonus: 0 };
    }
  }

  // Confluence bonus if entering near a supportive $50/$100 level behind entry
  const nearest50 = Math.round(cand.entry / 50) * 50;
  const behindDist = cand.side === 'BUY' ? cand.entry - nearest50 : nearest50 - cand.entry;
  if (behindDist >= 0 && behindDist <= 4) {
    return { ok: true, bonus: 6, note: `Psychological $${nearest50} level supporting entry` };
  }
  return { ok: true, bonus: 0 };
}

/**
 * Evaluate all enabled, regime-appropriate setups on the latest closed M5 candle.
 * Applies candle quality/exhaustion filter, key-level wall checks, M15 confluence,
 * `usedSetups`, `minRR`, and valid price geometry, rounding prices to 2dp.
 */
export function evaluateSetups(ctx: StrategyContext): SetupCandidate[] {
  const state = ctx.regime.state;
  if (state === 'UNKNOWN' || state === 'DEAD' || state === 'EXHAUSTED') {
    return [];
  }

  const raw: SetupCandidate[] = [];

  if (
    ctx.cfg.asian.enabled &&
    !ctx.usedSetups.includes('ASIAN_SWEEP') &&
    (state === 'RANGING' || state === 'NEUTRAL')
  ) {
    const c = detectAsianSweep(ctx);
    if (c) raw.push(c);
  }

  if (
    ctx.cfg.orb.enabled &&
    !ctx.usedSetups.includes('NY_ORB') &&
    state === 'TRENDING'
  ) {
    const c = detectNyOrb(ctx);
    if (c) raw.push(c);
  }

  if (
    ctx.cfg.vwap.enabled &&
    !ctx.usedSetups.includes('VWAP_PULLBACK') &&
    state === 'TRENDING'
  ) {
    const c = detectVwapPullback(ctx);
    if (c) raw.push(c);
  }

  if (
    ctx.cfg.asiaPullback.enabled &&
    !ctx.usedSetups.includes('ASIA_PULLBACK')
  ) {
    const c = detectAsiaPullback(ctx);
    if (c) raw.push(c);
  }

  if (
    (ctx.cfg.pdhPdl?.enabled ?? true) &&
    !ctx.usedSetups.includes('PDH_PDL_SWEEP')
  ) {
    const c = detectPdhPdlSweep(ctx);
    if (c) raw.push(c);
  }

  if (
    (ctx.cfg.scalp?.enabled ?? true) &&
    !ctx.usedSetups.includes('EMA_SCALP') &&
    state === 'TRENDING'
  ) {
    const c = detectEmaScalp(ctx);
    if (c) raw.push(c);
  }

  if (raw.length === 0) return [];

  const lastCandle = ctx.m5[ctx.m5.length - 1];
  const atr = ctx.indicators?.atr ?? null;
  const rsi = ctx.indicators?.rsi ?? null;
  const m15Trend = ctx.indicators?.m15Trend ?? null;
  const minConf = ctx.cfg.minConfidence ?? 68;
  const structure = ctx.m5.length >= 20 ? analyzeStructure(ctx.m5, lastCandle?.close ?? null) : null;

  const out: SetupCandidate[] = [];
  for (const cand of raw) {
    const entry = r2(cand.entry);
    const stopLoss = r2(cand.stopLoss);
    const tp1 = r2(cand.tp1);
    const tp2 = r2(cand.tp2);

    const validGeom =
      cand.side === 'BUY'
        ? stopLoss < entry && entry < tp1 && tp1 < tp2
        : stopLoss > entry && entry > tp1 && tp1 > tp2;
    if (!validGeom) continue;

    const slDist = Math.abs(entry - stopLoss);
    const tp2Dist = Math.abs(tp2 - entry);
    if (slDist <= 0) continue;

    const rr = tp2Dist / slDist;
    if (rr < ctx.cfg.minRR) continue;

    // Anti-chasing RSI guard for pullback setups (never buy overbought >= 75 or sell oversold <= 25)
    const isPullback = cand.setup === 'VWAP_PULLBACK' || cand.setup === 'ASIA_PULLBACK' || cand.setup === 'EMA_SCALP';
    if (isPullback && rsi !== null) {
      if (cand.side === 'BUY' && rsi >= 75) continue;
      if (cand.side === 'SELL' && rsi <= 25) continue;
    }

    const cq = checkCandleQuality(lastCandle, atr, cand.side);
    if (!cq.ok) continue;

    const kl = checkKeyLevelClearance({ ...cand, entry }, slDist, ctx.levels.pdh, ctx.levels.pdl);
    if (!kl.ok) continue;

    // Order Block institutional filter: block entries directly into an opposing OB wall, boost OB-backed entries
    let obBonus = 0;
    let obNote: string | null = null;
    if (structure) {
      const minObRoom = slDist * 0.5;
      const supportTol = Math.max(2, (atr ?? 3) * 0.8);
      if (cand.side === 'BUY') {
        if (
          structure.nearestAbove &&
          structure.nearestAbove.low > entry &&
          structure.nearestAbove.low - entry < minObRoom
        ) {
          continue; // buying directly into an opposing Bearish Order Block wall
        }
        if (
          structure.nearestBelow &&
          entry >= structure.nearestBelow.low &&
          entry - structure.nearestBelow.high <= supportTol
        ) {
          obBonus = 8;
          obNote = `Bullish Order Block (${structure.nearestBelow.low.toFixed(2)}–${structure.nearestBelow.high.toFixed(2)}) supporting entry`;
        }
      } else {
        if (
          structure.nearestBelow &&
          structure.nearestBelow.high < entry &&
          entry - structure.nearestBelow.high < minObRoom
        ) {
          continue; // selling directly into an opposing Bullish Order Block floor
        }
        if (
          structure.nearestAbove &&
          entry <= structure.nearestAbove.high &&
          structure.nearestAbove.low - entry <= supportTol
        ) {
          obBonus = 8;
          obNote = `Bearish Order Block (${structure.nearestAbove.low.toFixed(2)}–${structure.nearestAbove.high.toFixed(2)}) supporting entry`;
        }
      }
    }

    // Block trend-continuation entries when M15 actively opposes the trade
    const isTrendSetup =
      cand.setup === 'NY_ORB' ||
      cand.setup === 'VWAP_PULLBACK' ||
      cand.setup === 'ASIA_PULLBACK' ||
      cand.setup === 'EMA_SCALP';
    if (isTrendSetup && (m15Trend === 'UP' || m15Trend === 'DOWN')) {
      const opposed = (cand.side === 'BUY' && m15Trend === 'DOWN') || (cand.side === 'SELL' && m15Trend === 'UP');
      if (opposed) continue;
    }

    let conf = cand.confidence + cq.bonus + kl.bonus + obBonus;
    const extraReasons: string[] = [];
    if (cq.note) extraReasons.push(cq.note);
    if (kl.note) extraReasons.push(kl.note);
    if (obNote) extraReasons.push(obNote);

    if (m15Trend === 'UP' || m15Trend === 'DOWN') {
      const aligned = (cand.side === 'BUY' && m15Trend === 'UP') || (cand.side === 'SELL' && m15Trend === 'DOWN');
      if (aligned) {
        conf += 6;
        extraReasons.push(`M15 trend aligned (${m15Trend})`);
      }
    }

    const finalConf = Math.max(0, Math.min(100, Math.round(conf)));
    if (finalConf < minConf) continue;

    out.push({
      ...cand,
      entry,
      stopLoss,
      tp1,
      tp2,
      confidence: finalConf,
      reasons: [...cand.reasons, ...extraReasons],
    });
  }

  out.sort((a, b) => b.confidence - a.confidence);
  return out;
}
