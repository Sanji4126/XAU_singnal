import { overlappingNews } from './macro/calendar.ts';
import type { NewsWindow } from './macro/calendar.ts';
import type { Candle, MarketStructure, Side } from './types.ts';
import { aggregateCandles, bucketStart, timeframeMs } from './candles.ts';
import { atr, ema, rsi } from './indicators.ts';
import { isRollover, isWeekendClosed } from './time.ts';
import { analyzeStructure } from './structure.ts';
import { buildLearningProfile } from './learner.ts';
import { assessCandleQuality } from './candleQuality.ts';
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
  trigger?: StructureTrigger;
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

export type CandleSignalItem = StructureSignalItem;

export type StructureProfile = 'v1' | 'v2';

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

interface CausalZone {
  side: 'BULLISH' | 'BEARISH';
  low: number;
  high: number;
  startIdx: number;
  startTime: number;
  createdAt: number;
  mitigatedAt: number;
  strength: number;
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
): StructureSignalItem | null {
  const minSl = Math.max(2.2, refAtr * 0.8);
  const maxSl = Math.max(8.5, refAtr * 2.35);
  const rawDist = side === 'BUY' ? entry - rawSl : rawSl - entry;
  if (!Number.isFinite(rawDist) || rawDist <= 0 || rawDist > maxSl) return null;
  const slDist = r2(Math.max(minSl, rawDist));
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

/**
 * Precomputes causal Order Blocks and Fair Value Gaps with exact `createdAt` and `mitigatedAt`
 * bar indices so historical evaluation at bar `i` ONLY sees zones that existed and were still
 * unmitigated at bar `i - 1` (zero look-ahead, zero retroactive erasure of losing OB/FVG trades).
 */
function buildCausalZones(
  candles: Candle[],
  atrArr: number[],
  fallbackAtr: number,
  closedEnd: number,
): { obs: CausalZone[]; fvgs: CausalZone[] } {
  const obs: CausalZone[] = [];
  const fvgs: CausalZone[] = [];
  const start = Math.max(2, closedEnd - 240);

  for (let i = start; i < closedEnd - 2; i++) {
    const ob = candles[i]!;
    const n1 = candles[i + 1]!;
    const n2 = candles[i + 2]!;
    const locAtr = Number.isFinite(atrArr[i]) && atrArr[i]! > 0 ? atrArr[i]! : fallbackAtr;

    if (ob.close < ob.open && n1.close > ob.high) {
      for (const off of [1, 2] as const) {
        const endBar = off === 1 ? n1 : n2;
        const disp = endBar.close - ob.high;
        if (disp >= 1.25 * locAtr) {
          const low = r2(ob.low);
          const high = r2(Math.max(ob.open, ob.high));
          if (high > low) {
            let mit = Infinity;
            for (let j = i + off + 1; j < closedEnd; j++) {
              if (candles[j]!.close < low) {
                mit = j;
                break;
              }
            }
            obs.push({
              side: 'BULLISH',
              low,
              high,
              startIdx: i,
              startTime: ob.time,
              createdAt: i + off,
              mitigatedAt: mit,
              strength: disp / locAtr,
            });
          }
          break;
        }
      }
    }

    if (ob.close > ob.open && n1.close < ob.low) {
      for (const off of [1, 2] as const) {
        const endBar = off === 1 ? n1 : n2;
        const disp = ob.low - endBar.close;
        if (disp >= 1.25 * locAtr) {
          const low = r2(Math.min(ob.open, ob.low));
          const high = r2(ob.high);
          if (high > low) {
            let mit = Infinity;
            for (let j = i + off + 1; j < closedEnd; j++) {
              if (candles[j]!.close > high) {
                mit = j;
                break;
              }
            }
            obs.push({
              side: 'BEARISH',
              low,
              high,
              startIdx: i,
              startTime: ob.time,
              createdAt: i + off,
              mitigatedAt: mit,
              strength: disp / locAtr,
            });
          }
          break;
        }
      }
    }
  }

  for (let i = start; i < closedEnd; i++) {
    const c0 = candles[i - 2]!;
    const c2 = candles[i]!;
    const locAtr = Number.isFinite(atrArr[i]) && atrArr[i]! > 0 ? atrArr[i]! : fallbackAtr;
    if (c2.low > c0.high && c2.low - c0.high >= 0.28 * locAtr) {
      let mit = Infinity;
      for (let j = i + 1; j < closedEnd; j++) {
        if (candles[j]!.low <= c0.high) {
          mit = j;
          break;
        }
      }
      fvgs.push({
        side: 'BULLISH',
        low: r2(c0.high),
        high: r2(c2.low),
        startIdx: i - 1,
        startTime: candles[i - 1]!.time,
        createdAt: i,
        mitigatedAt: mit,
        strength: (c2.low - c0.high) / locAtr,
      });
    }
    if (c2.high < c0.low && c0.low - c2.high >= 0.28 * locAtr) {
      let mit = Infinity;
      for (let j = i + 1; j < closedEnd; j++) {
        if (candles[j]!.high >= c0.low) {
          mit = j;
          break;
        }
      }
      fvgs.push({
        side: 'BEARISH',
        low: r2(c2.high),
        high: r2(c0.low),
        startIdx: i - 1,
        startTime: candles[i - 1]!.time,
        createdAt: i,
        mitigatedAt: mit,
        strength: (c0.low - c2.high) / locAtr,
      });
    }
  }

  return { obs, fvgs };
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
 * Live Candle-Structure Signal Analyzer (Zero Look-Ahead).
 * Evaluates causal Order Blocks, 8-bar Swing Liquidity Sweeps, Trend-Aligned FVGs,
 * and Pullback Engulfing Break-of-Structure shifts with rollover/exhaustion/opposing-OB guards.
 */
export function analyzeCandleSignals(
  candles: Candle[],
  opts: {
    timeframe?: '5m' | '15m' | '1h';
    spotPrice?: number | null;
    chartStructure?: MarketStructure | null;
    confirmSweeps?: boolean;
    profile?: StructureProfile;
    newsWindows?: NewsWindow[];
    h1Trend?: 'UP' | 'DOWN' | 'FLAT' | null;
    m15Trend?: 'UP' | 'DOWN' | 'FLAT' | null;
  } = {},
): StructureAnalysis {
  const tf = opts.timeframe ?? '5m';
  const v2 = opts.profile === 'v2';
  const tfMs = timeframeMs(tf);
  const structure = opts.chartStructure ?? analyzeStructure(candles, opts.spotPrice ?? null);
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
  const ema50Arr = ema(closes, 50);
  const rsiArr = rsi(closes, 14);
  const atrArr = atr(candles, 14);

  const closedEnd = candles.length - 1;
  const lastIdx = Math.max(0, closedEnd - 1); // last closed candle (stable, zero mid-candle repainting)
  const liveClose = candles[closedEnd]!.close;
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

  const { obs: causalObs, fvgs: causalFvgs } = buildCausalZones(candles, atrArr, lastAtr, closedEnd);

  // Completed higher-timeframe candles are timestamped by when they became available.
  const trendSeries = (target: '15m' | '1h') => {
    const targetMs = timeframeMs(target);
    if (targetMs < tfMs) return [];
    const closed = candles.slice(0, closedEnd);
    let bars = target === tf ? closed : aggregateCandles(closed, target, true);
    if (v2 && targetMs > tfMs) {
      const counts = new Map<number, number>();
      for (const candle of closed) {
        const bucket = bucketStart(candle.time, target);
        counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
      }
      bars = bars.filter((bar) => counts.get(bar.time) === targetMs / tfMs);
    }
    const averages = ema(bars.map((b) => b.close), 9);
    return bars.map((b, index) => ({
      availableAt: b.time + targetMs,
      trend: index < 9 ? null : b.close > averages[index] && averages[index] > averages[index - 1]
        ? 'UP' as const : b.close < averages[index] && averages[index] < averages[index - 1]
          ? 'DOWN' as const : 'FLAT' as const,
    }));
  };
  const hourlyTrends = trendSeries('1h');
  const quarterHourTrends = trendSeries('15m');
  function trendAt(series: typeof hourlyTrends, closeTime: number, maxAge: number) {
    const point = series.findLast((trend) => trend.availableAt <= closeTime);
    if (!point || (v2 && closeTime - point.availableAt >= maxAge)) return null;
    return point.trend;
  }
  const recentSignals: StructureSignalItem[] = [];
  const completedLog: Array<{
    sig: StructureSignalItem;
    entryIdx: number;
    closedIdx: number;
    h1TrendAtEntry: 'UP' | 'DOWN' | 'FLAT' | null;
  }> = [];
  let blockedByLearning = 0;
  let latestRejection: string[] = [];
  const scanStart = Math.max(8, closedEnd - 180);
  let lockedUntilIdx = -1;
  let pendingSweep: StructureSignalItem | null = null;

  for (let i = scanStart; i < closedEnd; i++) {
    if (i <= lockedUntilIdx) continue; // strict one-by-one lock: wait until previous trade finishes!
    const pending = pendingSweep;
    pendingSweep = null;
    const c = candles[i]!;
    const prev = candles[i - 1]!;
    const barCloseTime = c.time + tfMs;
    if (isWeekendClosed(barCloseTime) || isRollover(barCloseTime)) continue;

    const event = overlappingNews(opts.newsWindows ?? [], c.time, barCloseTime);
    if (event) {
      if (i === lastIdx) latestRejection = [
        `Candle overlapped ${event.title}. Waiting for a full candle outside the news window.`,
      ];
      continue;
    }

    const rng = c.high - c.low;
    const locAtr = Number.isFinite(atrArr[i]) && atrArr[i]! > 0 ? atrArr[i]! : lastAtr;
    if (rng <= 0 || rng < 0.3 * locAtr || rng > 2.6 * locAtr) continue;

    const body = Math.abs(c.close - c.open);
    const locE9 = ema9Arr[i];
    const locE21 = ema21Arr[i];
    const locE9Prev = ema9Arr[i - 1];
    const locE21Prev = ema21Arr[i - 1];
    const locE50 = ema50Arr[i];
    const locE50Prev = i >= 6 ? ema50Arr[i - 6] : undefined;
    const locRsi = rsiArr[i];

    // Current external trend snapshots never alter historical candidates.
    const barHtfTrend = trendAt(hourlyTrends, barCloseTime, timeframeMs('1h'));
    const barM15Trend = trendAt(quarterHourTrends, barCloseTime, timeframeMs('15m'));

    const upperWick = c.high - Math.max(c.open, c.close);
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const closePosBuy = (c.close - c.low) / rng;
    const closePosSell = (c.high - c.close) / rng;

    // Active causal zones strictly known & unmitigated BEFORE bar i
    const activeObs = causalObs.filter((z) => z.createdAt < i && z.mitigatedAt >= i && i - z.startIdx <= 140);
    const activeFvgs = causalFvgs.filter((z) => z.createdAt < i && z.mitigatedAt >= i && i - z.startIdx <= 45);

    let found: StructureSignalItem | null = null;
    let foundTrigger: StructureTrigger = 'OB_REJECTION';

    // 1. Order Block Touch & Rejection (trend-aligned or neutral — never catch a falling knife into opposing trend)
    const ema50Up = Number.isFinite(locE50) && Number.isFinite(locE50Prev) && c.close >= locE50! && locE50! >= locE50Prev!;
    const ema50Down = Number.isFinite(locE50) && Number.isFinite(locE50Prev) && c.close <= locE50! && locE50! <= locE50Prev!;
    for (const ob of activeObs.slice(-6).reverse()) {
      if (
        ob.side === 'BULLISH' &&
        barHtfTrend !== 'DOWN' &&
        barM15Trend !== 'DOWN' &&
        !ema50Down &&
        c.low <= ob.high &&
        c.low >= ob.low - 0.35 * locAtr &&
        c.close > c.open &&
        c.close > ob.low &&
        closePosBuy >= 0.6 &&
        (lowerWick >= 0.3 * rng || body >= 0.48 * rng) &&
        (!Number.isFinite(locRsi) || locRsi! < 66)
      ) {
        let conf = 76;
        const reasons = [
          `Price tapped Bullish Order Block (${ob.low.toFixed(2)}–${ob.high.toFixed(2)}) and rejected upward`,
        ];
        if (lowerWick >= 0.32 * rng) {
          conf += 5;
          reasons.push('Clear lower rejection wick shows buyers defending the block');
        }
        if (barHtfTrend === 'UP' || ema50Up) {
          conf += 6;
          reasons.push('Aligned with higher-timeframe UP trend');
        }
        if (Number.isFinite(locRsi) && locRsi! < 64) {
          conf += 3;
          reasons.push(`Healthy RSI (${locRsi!.toFixed(1)}) with room to rise`);
        }
        foundTrigger = 'OB_REJECTION';
        found = makePlan(
          c.time,
          'BUY',
          'OB_REJECTION',
          'Bullish OB Bounce',
          c.close,
          Math.min(c.low, ob.low) - 0.3 * locAtr,
          locAtr,
          conf,
          reasons,
        );
        break;
      }
      if (
        ob.side === 'BEARISH' &&
        barHtfTrend !== 'UP' &&
        barM15Trend !== 'UP' &&
        !ema50Up &&
        c.high >= ob.low &&
        c.high <= ob.high + 0.35 * locAtr &&
        c.close < c.open &&
        c.close < ob.high &&
        closePosSell >= 0.6 &&
        (upperWick >= 0.3 * rng || body >= 0.48 * rng) &&
        (!Number.isFinite(locRsi) || locRsi! > 34)
      ) {
        let conf = 76;
        const reasons = [
          `Price rallied into Bearish Order Block (${ob.low.toFixed(2)}–${ob.high.toFixed(2)}) and rejected downward`,
        ];
        if (upperWick >= 0.32 * rng) {
          conf += 5;
          reasons.push('Clear upper rejection wick shows sellers defending the block');
        }
        if (barHtfTrend === 'DOWN' || ema50Down) {
          conf += 6;
          reasons.push('Aligned with higher-timeframe DOWN trend');
        }
        if (Number.isFinite(locRsi) && locRsi! > 36) {
          conf += 3;
          reasons.push(`Healthy RSI (${locRsi!.toFixed(1)}) with room to drop`);
        }
        foundTrigger = 'OB_REJECTION';
        found = makePlan(
          c.time,
          'SELL',
          'OB_REJECTION',
          'Bearish OB Rejection',
          c.close,
          Math.max(c.high, ob.high) + 0.3 * locAtr,
          locAtr,
          conf,
          reasons,
        );
        break;
      }
    }

    // 2. 8-Bar Swing Liquidity Sweep (stop-hunt & strong wick snap-back, aligned with HTF or deep oversold/overbought spring)
    if (!found) {
      const prev8 = candles.slice(i - 8, i);
      const prev8High = Math.max(...prev8.map((b) => b.high));
      const prev8Low = Math.min(...prev8.map((b) => b.low));
      const lowSweep = prev8Low - c.low;
      const highSweep = c.high - prev8High;
      const oversoldSpring = Number.isFinite(locRsi) && locRsi! <= 36;
      const overboughtSpring = Number.isFinite(locRsi) && locRsi! >= 64;

      if (
        lowSweep >= 0.12 * locAtr &&
        lowSweep <= 1.5 * locAtr &&
        c.close > prev8Low &&
        lowerWick >= 0.5 * rng &&
        closePosBuy >= 0.58 &&
        (barHtfTrend === 'UP' || (barHtfTrend !== 'DOWN' && oversoldSpring)) &&
        (!Number.isFinite(locRsi) || locRsi! < 62)
      ) {
        let conf = 75;
        const reasons = [`Swept liquidity below 8-bar swing low (${prev8Low.toFixed(2)}) and snapped back above`];
        if (barHtfTrend === 'UP') {
          conf += 7;
          reasons.push('Aligned with higher-timeframe UP trend');
        }
        if (Number.isFinite(locRsi) && locRsi! <= 44) {
          conf += 4;
          reasons.push(`Oversold liquidity spring (RSI ${locRsi!.toFixed(1)})`);
        }
        foundTrigger = 'LIQUIDITY_SWEEP';
        found = makePlan(c.time, 'BUY', 'LIQUIDITY_SWEEP', 'Sweep ↑ Reversal', c.close, c.low - 0.3 * locAtr, locAtr, conf, reasons);
      } else if (
        highSweep >= 0.12 * locAtr &&
        highSweep <= 1.5 * locAtr &&
        c.close < prev8High &&
        upperWick >= 0.5 * rng &&
        closePosSell >= 0.58 &&
        (barHtfTrend === 'DOWN' || (barHtfTrend !== 'UP' && overboughtSpring)) &&
        (!Number.isFinite(locRsi) || locRsi! > 38)
      ) {
        let conf = 75;
        const reasons = [`Swept liquidity above 8-bar swing high (${prev8High.toFixed(2)}) and snapped back below`];
        if (barHtfTrend === 'DOWN') {
          conf += 7;
          reasons.push('Aligned with higher-timeframe DOWN trend');
        }
        if (Number.isFinite(locRsi) && locRsi! >= 56) {
          conf += 4;
          reasons.push(`Extended high rejection (RSI ${locRsi!.toFixed(1)})`);
        }
        foundTrigger = 'LIQUIDITY_SWEEP';
        found = makePlan(c.time, 'SELL', 'LIQUIDITY_SWEEP', 'Sweep ↓ Reversal', c.close, c.high + 0.3 * locAtr, locAtr, conf, reasons);
      }
    }

    // 3. Trend-Aligned Fair Value Gap (FVG) Retest Continuation
    if (!found && Number.isFinite(locE9) && Number.isFinite(locE21)) {
      for (const fvg of activeFvgs.slice(-4).reverse()) {
        if (
          fvg.side === 'BULLISH' &&
          barHtfTrend !== 'DOWN' &&
          locE9! > locE21! &&
          c.low <= fvg.high &&
          c.low >= fvg.low - 0.2 * locAtr &&
          (v2 ? c.close > fvg.high : c.close > fvg.low) &&
          c.close > c.open &&
          closePosBuy >= 0.6 &&
          (!Number.isFinite(locRsi) || (locRsi! >= 42 && locRsi! <= 67))
        ) {
          const conf = 74 + (barHtfTrend === 'UP' ? 6 : 0);
          foundTrigger = 'FVG_RETEST';
          found = makePlan(
            c.time,
            'BUY',
            'FVG_RETEST',
            'Bullish FVG Bounce',
            c.close,
            Math.min(c.low, fvg.low) - 0.3 * locAtr,
            locAtr,
            conf,
            [
              `Price retraced into Bullish FVG (${fvg.low.toFixed(2)}–${fvg.high.toFixed(2)}) and rejected upward`,
              `Trend-aligned EMA9 (${locE9!.toFixed(2)}) > EMA21 (${locE21!.toFixed(2)})`,
            ],
          );
          break;
        }
        if (
          fvg.side === 'BEARISH' &&
          barHtfTrend !== 'UP' &&
          locE9! < locE21! &&
          c.high >= fvg.low &&
          c.high <= fvg.high + 0.2 * locAtr &&
          (v2 ? c.close < fvg.low : c.close < fvg.high) &&
          c.close < c.open &&
          closePosSell >= 0.6 &&
          (!Number.isFinite(locRsi) || (locRsi! >= 33 && locRsi! <= 58))
        ) {
          const conf = 74 + (barHtfTrend === 'DOWN' ? 6 : 0);
          foundTrigger = 'FVG_RETEST';
          found = makePlan(
            c.time,
            'SELL',
            'FVG_RETEST',
            'Bearish FVG Reject',
            c.close,
            Math.max(c.high, fvg.high) + 0.3 * locAtr,
            locAtr,
            conf,
            [
              `Price retraced into Bearish FVG (${fvg.low.toFixed(2)}–${fvg.high.toFixed(2)}) and rejected downward`,
              `Trend-aligned EMA9 (${locE9!.toFixed(2)}) < EMA21 (${locE21!.toFixed(2)})`,
            ],
          );
          break;
        }
      }
    }

    // 4. Trend-Pullback Engulfing Break of Structure (never chases unaligned mid-chop spikes)
    if (
      !found &&
      body >= 0.55 * locAtr &&
      body <= 1.65 * locAtr &&
      Number.isFinite(locE9) &&
      Number.isFinite(locE21) &&
      Number.isFinite(locE9Prev) &&
      Number.isFinite(locE21Prev)
    ) {
      const prev5 = candles.slice(i - 5, i);
      const p5High = Math.max(...prev5.map((b) => b.high));
      const p5Low = Math.min(...prev5.map((b) => b.low));
      const minLow2 = Math.min(c.low, prev.low);
      const maxHigh2 = Math.max(c.high, prev.high);

      const bullBos =
        barHtfTrend === 'UP' &&
        locE9! > locE21! &&
        locE9! > locE9Prev! &&
        locE21! >= locE21Prev! &&
        c.close > c.open &&
        prev.close < prev.open &&
        minLow2 <= locE9! + 0.15 * locAtr &&
        minLow2 >= locE21! - 0.35 * locAtr &&
        c.close > prev.high &&
        (v2 ? c.close > p5High : c.close >= p5High - 0.15 * locAtr) &&
        closePosBuy >= 0.68 &&
        (!Number.isFinite(locRsi) || (locRsi! >= 45 && locRsi! <= 66));

      const bearBos =
        barHtfTrend === 'DOWN' &&
        locE9! < locE21! &&
        locE9! < locE9Prev! &&
        locE21! <= locE21Prev! &&
        c.close < c.open &&
        prev.close > prev.open &&
        maxHigh2 >= locE9! - 0.15 * locAtr &&
        maxHigh2 <= locE21! + 0.35 * locAtr &&
        c.close < prev.low &&
        (v2 ? c.close < p5Low : c.close <= p5Low + 0.15 * locAtr) &&
        closePosSell >= 0.68 &&
        (!Number.isFinite(locRsi) || (locRsi! >= 34 && locRsi! <= 55));

      if (bullBos) {
        foundTrigger = 'ENGULFING_BOS';
        found = makePlan(c.time, 'BUY', 'ENGULFING_BOS', 'Bullish Pullback BOS', c.close, minLow2 - 0.25 * locAtr, locAtr, 78, [
          'Pullback into rising EMA9/21 engulfed prior bar and broke structure higher',
          'Aligned with higher-timeframe UP trend and momentum slope',
        ]);
      } else if (bearBos) {
        foundTrigger = 'ENGULFING_BOS';
        found = makePlan(c.time, 'SELL', 'ENGULFING_BOS', 'Bearish Pullback BOS', c.close, maxHigh2 + 0.25 * locAtr, locAtr, 78, [
          'Pullback into falling EMA9/21 engulfed prior bar and broke structure lower',
          'Aligned with higher-timeframe DOWN trend and momentum slope',
        ]);
      }
    }

    // A sweep is a watch condition until the next close confirms follow-through.
    let confirmedSweep = false;
    if (pending && c.time === pending.time + tfMs) {
      const buy = pending.side === 'BUY';
      const held = buy ? c.low > prev.low : c.high < prev.high;
      const followed = buy ? c.close > prev.high : c.close < prev.low;
      if (held && followed) {
        const confirmed = makePlan(c.time, pending.side, 'LIQUIDITY_SWEEP', 'Confirmed sweep',
          c.close, pending.stopLoss, locAtr, pending.confidence,
          [...pending.reasons, 'Next candle held the sweep extreme and closed beyond the reversal candle']);
        if (confirmed) {
          confirmedSweep = true;
          found = confirmed;
          foundTrigger = 'LIQUIDITY_SWEEP';
        }
      } else if (i === lastIdx) {
        latestRejection = ['Sweep expired without a confirming close'];
      }
    }

    if (found) {
      const priorAtr = atrArr[i - 1];
      const continuation = foundTrigger === 'FVG_RETEST' || foundTrigger === 'ENGULFING_BOS';
      const quality = assessCandleQuality(candles, i, found.side, priorAtr, continuation, tfMs);
      if (!quality.allowed) {
        if (i === lastIdx) latestRejection = quality.reasons;
        continue;
      }
      if (v2 && continuation) {
        const trend = found.side === 'BUY' ? 'UP' : 'DOWN';
        if (barHtfTrend !== trend || barM15Trend !== trend) {
          if (i === lastIdx) latestRejection = ['Continuation needs aligned closed 15M and 1H trends'];
          continue;
        }
        found.reasons.push('Continuation confirmed by both the closed 15M and 1H trends');
      }
      // An aligned sweep already has multi-timeframe support. For other sweeps,
      // wait for follow-through, so the extra candle does not delay every entry.
      const sweepNeedsConfirmation = opts.confirmSweeps || (v2 &&
        (barHtfTrend !== (found.side === 'BUY' ? 'UP' : 'DOWN') || barM15Trend !== barHtfTrend));
      if (sweepNeedsConfirmation && foundTrigger === 'LIQUIDITY_SWEEP' && !confirmedSweep) {
        pendingSweep = found;
        const level = found.side === 'BUY' ? c.high : c.low;
        if (i === lastIdx) latestRejection = [
          `Watching ${found.side} sweep. Next candle must close ${found.side === 'BUY' ? 'above' : 'below'} ${level.toFixed(2)} and hold the sweep extreme.`,
        ];
        continue;
      }
      found.reasons.push(`Candle close strength ${(quality.closeLocation * 100).toFixed(0)}%, range ${quality.rangeAtr.toFixed(2)} times prior ATR`);
      if (barHtfTrend) found.reasons.push(`Closed 1H candle trend at entry: ${barHtfTrend}`);
      if (barM15Trend) found.reasons.push(`Closed 15M candle trend at entry: ${barM15Trend}`);
      // Opposing Order Block wall clearance check: never buy straight into an unmitigated Bearish OB ceiling (or sell into Bullish OB floor)
      const wallClearance = found.slDistance * (v2 ? 1 : 0.65);
      const blockedByWall =
        found.side === 'BUY'
          ? activeObs.some((z) => z.side === 'BEARISH' && (v2 ? z.high >= found!.entry : z.low > found!.entry)
            && z.low - found!.entry < wallClearance)
          : activeObs.some((z) => z.side === 'BULLISH' && (v2 ? z.low <= found!.entry : z.high < found!.entry)
            && found!.entry - z.high < wallClearance);
      if (blockedByWall) {
        if (v2 && i === lastIdx) latestRejection = ['Opposing order block is too close to the entry'];
        continue;
      }

      // Apply chronological lessons learned ONLY from trades that finished before bar i
      const pastCompleted = completedLog.filter((item) => item.closedIdx < i);
      const lp = buildLearningProfile(pastCompleted, candles, blockedByLearning, !v2);
      const rawConf = found.confidence;

      const isCounterH1 =
        (found.side === 'BUY' && barHtfTrend === 'DOWN') ||
        (found.side === 'SELL' && barHtfTrend === 'UP');
      const isCounterM15 =
        (found.side === 'BUY' && barM15Trend === 'DOWN') ||
        (found.side === 'SELL' && barM15Trend === 'UP');
      const isDualAligned =
        (found.side === 'BUY' && barHtfTrend === 'UP' && barM15Trend === 'UP') ||
        (found.side === 'SELL' && barHtfTrend === 'DOWN' && barM15Trend === 'DOWN');

      const patDelta = lp.patternAdjustments[`${found.side}:${foundTrigger}`] ?? 0;
      const counterDelta = isCounterH1 ? -lp.counterTrendPenalty : 0;
      const htfDelta =
        isCounterH1 && isCounterM15 ? -12 : isCounterH1 ? -8 : isDualAligned ? 4 : 0;
      const adaptedConf = Math.max(40, Math.min(96, Math.round(rawConf + patDelta + counterDelta + htfDelta)));

      if (rawConf >= 74 && adaptedConf < 74) {
        blockedByLearning++;
        continue;
      }
      if (adaptedConf < 74) continue;

      found.confidence = adaptedConf;
      if (isDualAligned) found.reasons.push('Higher timeframes align with the signal (+4 score points)');
      if (lp.extraSlAtrBuffer > 0) {
        const extra = r2(lp.extraSlAtrBuffer * locAtr);
        const newSlDist = r2(Math.max(found.slDistance, Math.min(Math.max(8.5, locAtr * 2.6), found.slDistance + extra)));
        found.slDistance = newSlDist;
        found.stopLoss = r2(found.side === 'BUY' ? found.entry - newSlDist : found.entry + newSlDist);
        found.tp1 = r2(found.side === 'BUY' ? found.entry + newSlDist : found.entry - newSlDist);
        found.tp2 = r2(found.side === 'BUY' ? found.entry + newSlDist * 1.8 : found.entry - newSlDist * 1.8);
        found.reasons.push(`SL Wick Shield applied (+$${extra.toFixed(2)} cushion from past SL lesson)`);
      }
      if (patDelta < 0) found.reasons.push(`Recent pattern performance adjustment (${patDelta} confidence points)`);
      if (counterDelta < 0) found.reasons.push(`Recent counter-trend losses (${counterDelta} confidence points)`);

      const ev = evaluateOutcome(found, candles, i + 1);
      found.outcome = ev.outcome;
      found.closedAtIndex = ev.closedAtIndex;
      recentSignals.push(found);
      if (ev.closedAtIndex !== null) {
        completedLog.push({ sig: found, entryIdx: i, closedIdx: ev.closedAtIndex, h1TrendAtEntry: barHtfTrend });
      }
      lockedUntilIdx = ev.closedAtIndex !== null ? ev.closedAtIndex + 1 : closedEnd;
    }
  }

  const finalLearning = buildLearningProfile(completedLog, candles, blockedByLearning, !v2);
  recentSignals.reverse(); // newest first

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

  const waitReasons: string[] = [...latestRejection];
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
  waitReasons.push(v2
    ? 'Waiting for a confirmed setup on closed candles. Minimum setup score is 74/100.'
    : 'One-by-one rule active: bot waits for a confirmed closed-candle setup (≥74% confidence) and will not spam.');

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
