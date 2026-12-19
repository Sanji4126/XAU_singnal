import type { Candle, MarketStructure, Side } from './types.ts';
import { atr, ema, rsi } from './indicators.ts';
import { analyzeStructure } from './structure.ts';
import { buildLearningProfile } from './learner.ts';
import type { LearningProfile } from './learner.ts';

export type StructureTrigger =
  | 'OB_REJECTION'
  | 'LIQUIDITY_SWEEP'
  | 'FVG_RETEST'
  | 'ENGULFING_BOS'
  | 'POSITION_BIAS';

export interface StructureSignalItem {
  id: string;
  time: number;
  side: Side;
  trigger: StructureTrigger;
  label: string;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  rr: number;
  slDistance: number;
  confidence: number;
  reasons: string[];
  outcome?: 'OPEN' | 'TP1' | 'TP2' | 'BE' | 'SL';
  closedAtIndex?: number | null;
}

export interface StructureAnalysis {
  timeframe: '5m' | '15m' | '1h';
  generatedAt: number;
  price: number | null;
  action: 'BUY' | 'SELL' | 'WAIT';
  strength: 'STRONG' | 'MODERATE' | 'WEAK';
  confidence: number;
  headline: string;
  reasons: string[];
  activeSetup: StructureSignalItem | null;
  recentSignals: StructureSignalItem[];
  structure: MarketStructure;
  learning?: LearningProfile;
  metrics: {
    rsi: number | null;
    atr: number | null;
    ema9: number | null;
    ema21: number | null;
    emaBias: 'UP' | 'DOWN' | 'FLAT';
    h1Trend: 'UP' | 'DOWN' | 'FLAT' | null;
  };
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

function makePlan(
  time: number,
  side: Side,
  trigger: StructureTrigger,
  label: string,
  entry: number,
  rawSl: number,
  refAtr: number,
  confidence: number,
  reasons: string[],
): StructureSignalItem {
  const minSl = Math.max(2.0, refAtr * 0.75);
  const maxSl = Math.max(8.0, refAtr * 2.4);
  const rawDist = side === 'BUY' ? entry - rawSl : rawSl - entry;
  const slDist = r2(Math.max(minSl, Math.min(maxSl, rawDist > 0 ? rawDist : refAtr * 1.15)));
  const stopLoss = r2(side === 'BUY' ? entry - slDist : entry + slDist);
  const tp1 = r2(side === 'BUY' ? entry + slDist : entry - slDist);
  const tp2 = r2(side === 'BUY' ? entry + slDist * 1.8 : entry - slDist * 1.8);
  return {
    id: `${time}-${trigger}-${side}`,
    time,
    side,
    trigger,
    label,
    entry: r2(entry),
    stopLoss,
    tp1,
    tp2,
    rr: 1.8,
    slDistance: slDist,
    confidence: Math.max(40, Math.min(96, Math.round(confidence))),
    reasons,
  };
}

function evaluateOutcome(
  sig: StructureSignalItem,
  candles: Candle[],
  startIdx: number,
): { outcome: 'OPEN' | 'TP1' | 'TP2' | 'BE' | 'SL'; closedAtIndex: number | null } {
  let hitTp1 = false;
  for (let j = startIdx; j < candles.length; j++) {
    const b = candles[j]!;
    if (sig.side === 'BUY') {
      if (!hitTp1) {
        if (b.low <= sig.stopLoss) return { outcome: 'SL', closedAtIndex: j };
        if (b.high >= sig.tp2) return { outcome: 'TP2', closedAtIndex: j };
        if (b.high >= sig.tp1) hitTp1 = true;
      } else {
        if (b.low <= sig.entry) return { outcome: 'BE', closedAtIndex: j };
        if (b.high >= sig.tp2) return { outcome: 'TP2', closedAtIndex: j };
      }
    } else {
      if (!hitTp1) {
        if (b.high >= sig.stopLoss) return { outcome: 'SL', closedAtIndex: j };
        if (b.low <= sig.tp2) return { outcome: 'TP2', closedAtIndex: j };
        if (b.low <= sig.tp1) hitTp1 = true;
      } else {
        if (b.high >= sig.entry) return { outcome: 'BE', closedAtIndex: j };
        if (b.low <= sig.tp2) return { outcome: 'TP2', closedAtIndex: j };
      }
    }
  }
  return { outcome: hitTp1 ? 'TP1' : 'OPEN', closedAtIndex: null };
}

/**
 * Live Candle-Structure Signal Analyzer.
 * Reads Order Blocks, Liquidity Sweeps, FVGs, Engulfing structure shifts, and EMA/RSI
 * directly from the chart candles to provide more frequent, explainable BUY/SELL setups
 * completely separate from the main Proven-Edge Day Trader engine.
 */
export function analyzeCandleSignals(
  candles: Candle[],
  opts: {
    timeframe?: '5m' | '15m' | '1h';
    spotPrice?: number | null;
    h1Trend?: 'UP' | 'DOWN' | 'FLAT' | null;
    m15Trend?: 'UP' | 'DOWN' | 'FLAT' | null;
  } = {},
): StructureAnalysis {
  const tf = opts.timeframe ?? '5m';
  const structure = analyzeStructure(candles, opts.spotPrice ?? null);
  const h1Trend = opts.h1Trend ?? null;
  const m15Trend = opts.m15Trend ?? null;

  if (candles.length < 22) {
    return {
      timeframe: tf,
      generatedAt: Date.now(),
      price: opts.spotPrice ?? candles[candles.length - 1]?.close ?? null,
      action: 'WAIT',
      strength: 'WEAK',
      confidence: 0,
      headline: 'Warming up candles for structure analysis…',
      reasons: ['Waiting for at least 22 candles on this timeframe.'],
      activeSetup: null,
      recentSignals: [],
      structure,
      metrics: { rsi: null, atr: null, ema9: null, ema21: null, emaBias: 'FLAT', h1Trend },
    };
  }

  const closes = candles.map((c) => c.close);
  const ema9Arr = ema(closes, 9);
  const ema21Arr = ema(closes, 21);
  const rsiArr = rsi(closes, 14);
  const atrArr = atr(candles, 14);

  const lastIdx = Math.max(0, candles.length - 2); // last closed candle (stable, zero mid-candle repainting)
  const last = candles[lastIdx]!;
  const liveClose = candles[candles.length - 1]!.close;
  const price = typeof opts.spotPrice === 'number' && Number.isFinite(opts.spotPrice) ? opts.spotPrice : liveClose;
  const lastAtr = Number.isFinite(atrArr[lastIdx]) && atrArr[lastIdx]! > 0 ? atrArr[lastIdx]! : 3.5;
  const lastRsi = Number.isFinite(rsiArr[lastIdx]) ? r2(rsiArr[lastIdx]!) : null;
  const e9 = Number.isFinite(ema9Arr[lastIdx]) ? r2(ema9Arr[lastIdx]!) : null;
  const e21 = Number.isFinite(ema21Arr[lastIdx]) ? r2(ema21Arr[lastIdx]!) : null;
  const emaBias: 'UP' | 'DOWN' | 'FLAT' =
    e9 !== null && e21 !== null
      ? e9 - e21 > 0.1 * lastAtr
        ? 'UP'
        : e21 - e9 > 0.1 * lastAtr
          ? 'DOWN'
          : 'FLAT'
      : 'FLAT';

  // Scan CLOSED candles chronologically in STRICT ONE-BY-ONE MODE with LIVE SELF-LEARNING:
  // Every completed SL immediately updates the adaptive learner for all subsequent trades (zero look-ahead).
  const closedEnd = candles.length - 1;
  const recentSignals: StructureSignalItem[] = [];
  const completedLog: Array<{
    sig: StructureSignalItem;
    entryIdx: number;
    closedIdx: number;
    h1TrendAtEntry: 'UP' | 'DOWN' | 'FLAT' | null;
  }> = [];
  let blockedByLearning = 0;
  const scanStart = Math.max(6, closedEnd - 180);
  let lockedUntilIdx = -1;

  for (let i = scanStart; i < closedEnd; i++) {
    if (i <= lockedUntilIdx) continue; // strict one-by-one lock: wait until previous trade finishes!
    const c = candles[i]!;
    const prev = candles[i - 1]!;
    const rng = c.high - c.low;
    if (rng <= 0) continue;
    const body = Math.abs(c.close - c.open);
    const locAtr = Number.isFinite(atrArr[i]) && atrArr[i]! > 0 ? atrArr[i]! : lastAtr;
    const locE9 = ema9Arr[i];
    const locE21 = ema21Arr[i];
    const locRsi = rsiArr[i];
    const prev5 = candles.slice(i - 5, i);
    const prev5High = Math.max(...prev5.map((b) => b.high));
    const prev5Low = Math.min(...prev5.map((b) => b.low));
    const upperWick = c.high - Math.max(c.open, c.close);
    const lowerWick = Math.min(c.open, c.close) - c.low;

    let found: StructureSignalItem | null = null;

    // 1. Order Block Touch & Rejection
    for (const ob of structure.orderBlocks) {
      if (ob.startTime >= c.time) continue;
      if (ob.side === 'BULLISH' && c.low <= ob.high && c.low >= ob.low - 0.5 * locAtr && c.close > c.open && c.close >= ob.low) {
        let conf = 74;
        const reasons = [
          `Price tapped Bullish Order Block (${ob.low.toFixed(2)}–${ob.high.toFixed(2)}) and rejected upward`,
        ];
        if (lowerWick >= 0.3 * rng) {
          conf += 6;
          reasons.push('Clear lower rejection wick shows buyers defending the block');
        }
        if (h1Trend === 'UP') {
          conf += 6;
          reasons.push('Aligned with 1H UP trend');
        }
        if (Number.isFinite(locRsi) && locRsi! < 68) {
          conf += 4;
          reasons.push(`Healthy RSI (${locRsi!.toFixed(1)}) with room to rise`);
        }
        found = makePlan(c.time, 'BUY', 'OB_REJECTION', 'Bullish OB Bounce', c.close, ob.low - 0.3 * locAtr, locAtr, conf, reasons);
        break;
      }
      if (ob.side === 'BEARISH' && c.high >= ob.low && c.high <= ob.high + 0.5 * locAtr && c.close < c.open && c.close <= ob.high) {
        let conf = 74;
        const reasons = [
          `Price rallied into Bearish Order Block (${ob.low.toFixed(2)}–${ob.high.toFixed(2)}) and rejected downward`,
        ];
        if (upperWick >= 0.3 * rng) {
          conf += 6;
          reasons.push('Clear upper rejection wick shows sellers defending the block');
        }
        if (h1Trend === 'DOWN') {
          conf += 6;
          reasons.push('Aligned with 1H DOWN trend');
        }
        if (Number.isFinite(locRsi) && locRsi! > 32) {
          conf += 4;
          reasons.push(`Healthy RSI (${locRsi!.toFixed(1)}) with room to drop`);
        }
        found = makePlan(c.time, 'SELL', 'OB_REJECTION', 'Bearish OB Rejection', c.close, ob.high + 0.3 * locAtr, locAtr, conf, reasons);
        break;
      }
    }

    // 2. Liquidity Sweep Reversal (wicked past 5-bar high/low and snapped back)
    if (!found && c.low < prev5Low && c.close > prev5Low && lowerWick >= 0.45 * rng) {
      let conf = 72;
      const reasons = [`Swept liquidity below 5-bar low (${prev5Low.toFixed(2)}) and snapped back up`];
      if (h1Trend === 'UP') {
        conf += 8;
        reasons.push('With 1H UP trend');
      }
      if (Number.isFinite(locRsi) && locRsi! <= 45) {
        conf += 5;
        reasons.push(`Oversold bounce (RSI ${locRsi!.toFixed(1)})`);
      }
      found = makePlan(c.time, 'BUY', 'LIQUIDITY_SWEEP', 'Sweep ↑ Reversal', c.close, c.low - 0.25 * locAtr, locAtr, conf, reasons);
    } else if (!found && c.high > prev5High && c.close < prev5High && upperWick >= 0.45 * rng) {
      let conf = 72;
      const reasons = [`Swept liquidity above 5-bar high (${prev5High.toFixed(2)}) and snapped back down`];
      if (h1Trend === 'DOWN') {
        conf += 8;
        reasons.push('With 1H DOWN trend');
      }
      if (Number.isFinite(locRsi) && locRsi! >= 55) {
        conf += 5;
        reasons.push(`Extended high rejection (RSI ${locRsi!.toFixed(1)})`);
      }
      found = makePlan(c.time, 'SELL', 'LIQUIDITY_SWEEP', 'Sweep ↓ Reversal', c.close, c.high + 0.25 * locAtr, locAtr, conf, reasons);
    }

    // 3. Fair Value Gap (FVG) Retest Bounce
    if (!found) {
      for (const fvg of structure.fvgs) {
        if (fvg.startTime >= c.time) continue;
        if (fvg.side === 'BULLISH' && c.low <= fvg.high && c.close > fvg.low && c.close > c.open) {
          const conf = 70 + (h1Trend === 'UP' ? 8 : 0);
          found = makePlan(c.time, 'BUY', 'FVG_RETEST', 'Bullish FVG Bounce', c.close, fvg.low - 0.3 * locAtr, locAtr, conf, [
            `Price retraced into Bullish FVG (${fvg.low.toFixed(2)}–${fvg.high.toFixed(2)}) and closed green`,
            `EMA structure ${Number.isFinite(locE9) && Number.isFinite(locE21) && locE9! > locE21! ? 'bullish' : 'turning'}`,
          ]);
          break;
        }
        if (fvg.side === 'BEARISH' && c.high >= fvg.low && c.close < fvg.high && c.close < c.open) {
          const conf = 70 + (h1Trend === 'DOWN' ? 8 : 0);
          found = makePlan(c.time, 'SELL', 'FVG_RETEST', 'Bearish FVG Reject', c.close, fvg.high + 0.3 * locAtr, locAtr, conf, [
            `Price retraced into Bearish FVG (${fvg.low.toFixed(2)}–${fvg.high.toFixed(2)}) and closed red`,
            `EMA structure ${Number.isFinite(locE9) && Number.isFinite(locE21) && locE9! < locE21! ? 'bearish' : 'turning'}`,
          ]);
          break;
        }
      }
    }

    // 4. Engulfing Structure Shift (strong candle engulfs previous opposing candle + breaks momentum)
    if (!found && body >= 0.75 * locAtr) {
      const bullEngulf = c.close > c.open && prev.close < prev.open && c.close > prev.high && c.open <= prev.close + 0.2 * locAtr;
      const bearEngulf = c.close < c.open && prev.close > prev.open && c.close < prev.low && c.open >= prev.close - 0.2 * locAtr;
      if (bullEngulf && (!Number.isFinite(locRsi) || locRsi! < 72)) {
        let conf = 68;
        const reasons = ['Bullish engulfing candle broke above previous bar high'];
        if (Number.isFinite(locE9) && Number.isFinite(locE21) && locE9! > locE21!) {
          conf += 7;
          reasons.push('M5 EMA9 above EMA21 supports upside');
        }
        if (h1Trend === 'UP') {
          conf += 7;
          reasons.push('Aligned with 1H UP trend');
        }
        found = makePlan(c.time, 'BUY', 'ENGULFING_BOS', 'Bullish Engulfing Shift', c.close, Math.min(c.low, prev.low) - 0.25 * locAtr, locAtr, conf, reasons);
      } else if (bearEngulf && (!Number.isFinite(locRsi) || locRsi! > 28)) {
        let conf = 68;
        const reasons = ['Bearish engulfing candle broke below previous bar low'];
        if (Number.isFinite(locE9) && Number.isFinite(locE21) && locE9! < locE21!) {
          conf += 7;
          reasons.push('M5 EMA9 below EMA21 supports downside');
        }
        if (h1Trend === 'DOWN') {
          conf += 7;
          reasons.push('Aligned with 1H DOWN trend');
        }
        found = makePlan(c.time, 'SELL', 'ENGULFING_BOS', 'Bearish Engulfing Shift', c.close, Math.max(c.high, prev.high) + 0.25 * locAtr, locAtr, conf, reasons);
      }
    }

    if (found) {
      // Apply chronological lessons learned ONLY from trades that finished before bar i
      const pastCompleted = completedLog.filter((item) => item.closedIdx < i);
      const lp = buildLearningProfile(pastCompleted, candles, blockedByLearning);
      const rawConf = found.confidence;

      const isCounterH1 =
        (found.side === 'BUY' && h1Trend === 'DOWN') ||
        (found.side === 'SELL' && h1Trend === 'UP');
      const isCounterM15 =
        (found.side === 'BUY' && m15Trend === 'DOWN') ||
        (found.side === 'SELL' && m15Trend === 'UP');
      const isDualAligned =
        (found.side === 'BUY' && h1Trend === 'UP' && m15Trend === 'UP') ||
        (found.side === 'SELL' && h1Trend === 'DOWN' && m15Trend === 'DOWN');

      const patDelta = lp.patternAdjustments[`${found.side}:${found.trigger}`] ?? 0;
      const counterDelta = isCounterH1 ? -lp.counterTrendPenalty : 0;
      // Strict HTF protection: strongly penalize fighting 1H trend (-12% if both 1H & 15M oppose, -8% if 1H opposes), reward dual alignment (+4%)
      const htfDelta =
        isCounterH1 && isCounterM15 ? -12 : isCounterH1 ? -8 : isDualAligned ? 4 : 0;
      const adaptedConf = Math.max(40, Math.min(96, Math.round(rawConf + patDelta + counterDelta + htfDelta)));

      if (rawConf >= 74 && adaptedConf < 74) {
        blockedByLearning++;
        continue; // Self-learning or dual-HTF filter blocked a counter-trend / repeat mistake!
      }
      if (adaptedConf < 74) continue;

      found.confidence = adaptedConf;
      if (isDualAligned) found.reasons.push('1H + 15M both aligned with trade direction (+4% conf)');
      // Apply learned SL wick cushion if recent SLs were quick-wick stop-outs
      if (lp.extraSlAtrBuffer > 0) {
        const extra = r2(lp.extraSlAtrBuffer * locAtr);
        const newSlDist = r2(Math.min(Math.max(8.5, locAtr * 2.6), found.slDistance + extra));
        found.slDistance = newSlDist;
        found.stopLoss = r2(found.side === 'BUY' ? found.entry - newSlDist : found.entry + newSlDist);
        found.tp1 = r2(found.side === 'BUY' ? found.entry + newSlDist : found.entry - newSlDist);
        found.tp2 = r2(found.side === 'BUY' ? found.entry + newSlDist * 1.8 : found.entry - newSlDist * 1.8);
        found.reasons.push(`SL Wick Shield applied (+$${extra.toFixed(2)} cushion from past SL lesson)`);
      }
      if (patDelta > 0) found.reasons.push(`Pattern hot streak bonus (+${patDelta}% conf)`);

      const ev = evaluateOutcome(found, candles, i + 1);
      found.outcome = ev.outcome;
      found.closedAtIndex = ev.closedAtIndex;
      recentSignals.push(found);
      if (ev.closedAtIndex !== null) {
        completedLog.push({ sig: found, entryIdx: i, closedIdx: ev.closedAtIndex, h1TrendAtEntry: h1Trend });
      }
      // Lock ALL new signals until this trade finishes (TP2/BE/SL), or forever if still OPEN/TP1!
      lockedUntilIdx = ev.closedAtIndex !== null ? ev.closedAtIndex + 1 : closedEnd;
    }
  }

  const finalLearning = buildLearningProfile(completedLog, candles, blockedByLearning);
  recentSignals.reverse(); // newest first

  // If a confirmed signal is currently OPEN or riding TP1 -> TP2, keep it strictly locked as the ONLY active trade!
  const activeLocked = recentSignals.find((s) => s.outcome === 'OPEN' || s.outcome === 'TP1');

  if (activeLocked) {
    const isTp1 = activeLocked.outcome === 'TP1';
    return {
      timeframe: tf,
      generatedAt: Date.now(),
      price,
      action: activeLocked.side,
      strength: activeLocked.confidence >= 80 ? 'STRONG' : 'MODERATE',
      confidence: activeLocked.confidence,
      headline: isTp1
        ? `${activeLocked.side} — TP1 HIT! Move SL to Entry (${activeLocked.entry.toFixed(2)}) & ride to TP2`
        : `${activeLocked.side} — ${activeLocked.label} locked on ${tf.toUpperCase()} (1 trade at a time)`,
      reasons: activeLocked.reasons,
      activeSetup: activeLocked,
      recentSignals: recentSignals.slice(0, 12),
      structure,
      learning: finalLearning,
      metrics: { rsi: lastRsi, atr: r2(lastAtr), ema9: e9, ema21: e21, emaBias, h1Trend },
    };
  }

  // Otherwise: NO clear confirmed setup right now — stay calmly on WAIT (never spam weak guesses!)
  const waitReasons: string[] = [];
  if (h1Trend) waitReasons.push(`1H trend is ${h1Trend} · ${tf.toUpperCase()} EMA9/21 is ${emaBias}`);
  if (structure.nearestAbove) {
    waitReasons.push(
      `Watching Bearish OB above (${structure.nearestAbove.low.toFixed(2)}–${structure.nearestAbove.high.toFixed(2)}) for a clean SELL rejection`,
    );
  }
  if (structure.nearestBelow) {
    waitReasons.push(
      `Watching Bullish OB below (${structure.nearestBelow.low.toFixed(2)}–${structure.nearestBelow.high.toFixed(2)}) for a clean BUY bounce`,
    );
  }
  waitReasons.push('One-by-one rule active: bot waits for a confirmed closed-candle setup (≥74% confidence) and will not spam.');

  return {
    timeframe: tf,
    generatedAt: Date.now(),
    price,
    action: 'WAIT',
    strength: 'WEAK',
    confidence: 0,
    headline: 'WAIT — Waiting for a clear closed-candle setup (no spam)',
    reasons: waitReasons,
    activeSetup: null,
    recentSignals: recentSignals.slice(0, 12),
    structure,
    learning: finalLearning,
    metrics: { rsi: lastRsi, atr: r2(lastAtr), ema9: e9, ema21: e21, emaBias, h1Trend },
  };
}
