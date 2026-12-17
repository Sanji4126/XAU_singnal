import type { Candle, MarketStructure, Side } from './types.ts';
import { atr, ema, rsi } from './indicators.ts';
import { analyzeStructure } from './structure.ts';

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
  outcome?: 'OPEN' | 'TP1' | 'TP2' | 'SL';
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

function evaluateOutcome(sig: StructureSignalItem, laterBars: Candle[]): 'OPEN' | 'TP1' | 'TP2' | 'SL' {
  let hitTp1 = false;
  for (const b of laterBars) {
    if (sig.side === 'BUY') {
      if (!hitTp1 && b.low <= sig.stopLoss) return 'SL';
      if (b.high >= sig.tp2) return 'TP2';
      if (b.high >= sig.tp1) hitTp1 = true;
    } else {
      if (!hitTp1 && b.high >= sig.stopLoss) return 'SL';
      if (b.low <= sig.tp2) return 'TP2';
      if (b.low <= sig.tp1) hitTp1 = true;
    }
  }
  return hitTp1 ? 'TP1' : 'OPEN';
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
  } = {},
): StructureAnalysis {
  const tf = opts.timeframe ?? '5m';
  const structure = analyzeStructure(candles, opts.spotPrice ?? null);
  const h1Trend = opts.h1Trend ?? null;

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

  // Scan CLOSED candles only (exclude last forming candle so signals NEVER flash & vanish mid-candle!)
  const closedEnd = candles.length - 1;
  const recentSignals: StructureSignalItem[] = [];
  const scanStart = Math.max(6, closedEnd - 48);
  let lastSigBar = -10;

  for (let i = scanStart; i < closedEnd; i++) {
    if (i - lastSigBar < 3) continue; // avoid back-to-back duplicate clutter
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
      found.outcome = evaluateOutcome(found, candles.slice(i + 1));
      recentSignals.push(found);
      lastSigBar = i;
    }
  }

  recentSignals.reverse(); // newest first

  // Keep any confirmed closed-candle signal pinned while it is still OPEN (up to 6 bars = 30m on M5)
  const latestFresh = recentSignals.find((s) => {
    const idx = candles.findIndex((c) => c.time === s.time);
    return idx >= closedEnd - 6 && s.outcome === 'OPEN';
  });

  if (latestFresh) {
    return {
      timeframe: tf,
      generatedAt: Date.now(),
      price,
      action: latestFresh.side,
      strength: latestFresh.confidence >= 78 ? 'STRONG' : 'MODERATE',
      confidence: latestFresh.confidence,
      headline: `${latestFresh.side} — ${latestFresh.label} active on ${tf.toUpperCase()}`,
      reasons: latestFresh.reasons,
      activeSetup: latestFresh,
      recentSignals: recentSignals.slice(0, 12),
      structure,
      metrics: { rsi: lastRsi, atr: r2(lastAtr), ema9: e9, ema21: e21, emaBias, h1Trend },
    };
  }

  // Otherwise score current live candle position (OB proximity + EMA + RSI + 1H + last candle close)
  let buyPts = 0;
  let sellPts = 0;
  const reasons: string[] = [];

  if (h1Trend === 'UP') {
    buyPts += 20;
    reasons.push('1H big-picture trend is UP (+BUY)');
  } else if (h1Trend === 'DOWN') {
    sellPts += 20;
    reasons.push('1H big-picture trend is DOWN (+SELL)');
  }

  if (emaBias === 'UP') {
    buyPts += 18;
    reasons.push(`${tf.toUpperCase()} EMA9 (${e9?.toFixed(2)}) > EMA21 (${e21?.toFixed(2)}) (+BUY)`);
  } else if (emaBias === 'DOWN') {
    sellPts += 18;
    reasons.push(`${tf.toUpperCase()} EMA9 (${e9?.toFixed(2)}) < EMA21 (${e21?.toFixed(2)}) (+SELL)`);
  }

  // Order Block position check
  if (structure.nearestAbove && price >= structure.nearestAbove.low - 1.2 * lastAtr && price <= structure.nearestAbove.high + 0.5 * lastAtr) {
    sellPts += 26;
    reasons.push(`Price is testing Bearish Order Block ${structure.nearestAbove.low.toFixed(2)}–${structure.nearestAbove.high.toFixed(2)} (+SELL)`);
  }
  if (structure.nearestBelow && price <= structure.nearestBelow.high + 1.2 * lastAtr && price >= structure.nearestBelow.low - 0.5 * lastAtr) {
    buyPts += 26;
    reasons.push(`Price is testing Bullish Order Block ${structure.nearestBelow.low.toFixed(2)}–${structure.nearestBelow.high.toFixed(2)} (+BUY)`);
  }

  // Last candle momentum
  if (last.close > last.open) {
    buyPts += 12;
  } else if (last.close < last.open) {
    sellPts += 12;
  }

  // RSI position
  if (lastRsi !== null) {
    if (lastRsi <= 36) {
      buyPts += 14;
      reasons.push(`RSI is low (${lastRsi.toFixed(1)}) — watch for bounce (+BUY)`);
    } else if (lastRsi >= 64) {
      sellPts += 14;
      reasons.push(`RSI is high (${lastRsi.toFixed(1)}) — watch for pullback (+SELL)`);
    }
  }

  const diff = Math.abs(buyPts - sellPts);
  let action: 'BUY' | 'SELL' | 'WAIT' = 'WAIT';
  let activeSetup: StructureSignalItem | null = null;
  let confidence = 50 + Math.min(35, diff);

  if (buyPts >= sellPts + 16) {
    action = 'BUY';
    const recentLow = Math.min(...candles.slice(-4).map((c) => c.low));
    const slRef = structure.nearestBelow && price - structure.nearestBelow.low < lastAtr * 2.5 ? structure.nearestBelow.low - 0.25 * lastAtr : recentLow - 0.3 * lastAtr;
    activeSetup = makePlan(last.time, 'BUY', 'POSITION_BIAS', 'Bullish Candle Position', price, slRef, lastAtr, confidence, reasons);
  } else if (sellPts >= buyPts + 16) {
    action = 'SELL';
    const recentHigh = Math.max(...candles.slice(-4).map((c) => c.high));
    const slRef = structure.nearestAbove && structure.nearestAbove.high - price < lastAtr * 2.5 ? structure.nearestAbove.high + 0.25 * lastAtr : recentHigh + 0.3 * lastAtr;
    activeSetup = makePlan(last.time, 'SELL', 'POSITION_BIAS', 'Bearish Candle Position', price, slRef, lastAtr, confidence, reasons);
  } else {
    reasons.push('Buyers and sellers are balanced right here — wait for a candle to reject an Order Block or sweep a high/low.');
  }

  const strength: 'STRONG' | 'MODERATE' | 'WEAK' =
    action === 'WAIT' ? 'WEAK' : confidence >= 74 ? 'STRONG' : 'MODERATE';

  const headline =
    action === 'BUY'
      ? `LEAN BUY (${strength}) — Candle structure favors upside here`
      : action === 'SELL'
        ? `LEAN SELL (${strength}) — Candle structure favors downside here`
        : 'NEUTRAL / WAIT — Mixed candle structure right now';

  return {
    timeframe: tf,
    generatedAt: Date.now(),
    price,
    action,
    strength,
    confidence: Math.round(confidence),
    headline,
    reasons,
    activeSetup,
    recentSignals: recentSignals.slice(0, 12),
    structure,
    metrics: { rsi: lastRsi, atr: r2(lastAtr), ema9: e9, ema21: e21, emaBias, h1Trend },
  };
}
