import type { Candle, CandleTag, FairValueGap, MarketStructure, OrderBlock } from './types.ts';
import { atr } from './indicators.ts';

const r2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * Pure, mechanical chart-structure analyzer (Order Blocks, Fair Value Gaps,
 * Bullish+/Bearish displacement markers, and 24H range).
 * Zero dependencies; runs in < 1ms on 200+ M5 candles.
 */
export function analyzeStructure(candles: Candle[], spotPrice?: number | null): MarketStructure {
  if (candles.length < 10) {
    return {
      orderBlocks: [],
      nearestAbove: null,
      nearestBelow: null,
      fvgs: [],
      tags: [],
      range24h: null,
      summary: 'Warming up candles to map Order Blocks and structure zones…',
    };
  }

  const last = candles[candles.length - 1]!;
  const price = typeof spotPrice === 'number' && Number.isFinite(spotPrice) ? spotPrice : last.close;
  const atrArr = atr(candles, 14);
  const lastAtr = atrArr[atrArr.length - 1];
  const fallbackAtr =
    candles.slice(-20).reduce((acc, c) => acc + (c.high - c.low), 0) / Math.min(20, candles.length);
  const refAtr = Number.isFinite(lastAtr) && lastAtr > 0 ? lastAtr : Math.max(fallbackAtr, 1.5);

  // 1. 24H Range (up to last 288 M5 bars = 24h, or all available)
  const slice24 = candles.slice(-288);
  let h24 = -Infinity;
  let l24 = Infinity;
  for (const c of slice24) {
    if (c.high > h24) h24 = c.high;
    if (c.low < l24) l24 = c.low;
  }
  const rng24 = h24 > l24 ? h24 - l24 : 0;
  const posPct = rng24 > 0 ? Math.max(0, Math.min(100, Math.round(((price - l24) / rng24) * 100))) : 50;
  const range24h = rng24 > 0 ? { high: r2(h24), low: r2(l24), range: r2(rng24), posPct } : null;

  // 2. Mechanical Order Blocks (last opposing candle before >= 1.35x ATR displacement)
  const rawObs: OrderBlock[] = [];
  const lookbackStart = Math.max(1, candles.length - 160);
  for (let i = lookbackStart; i < candles.length - 2; i++) {
    const ob = candles[i]!;
    const n1 = candles[i + 1]!;
    const n2 = candles[i + 2]!;
    const localAtr = Number.isFinite(atrArr[i]) && atrArr[i]! > 0 ? atrArr[i]! : refAtr;

    // Bullish Order Block: bearish candle followed by strong upward displacement
    if (ob.close < ob.open) {
      const disp = Math.max(n1.close, n2.close) - ob.high;
      if (disp >= 1.25 * localAtr && n1.close > ob.high) {
        let mitigated = false;
        for (let j = i + 2; j < candles.length; j++) {
          if (candles[j]!.close < ob.low) {
            mitigated = true;
            break;
          }
        }
        const low = r2(ob.low);
        const high = r2(Math.max(ob.open, ob.high));
        if (!mitigated && high > low) {
          rawObs.push({
            side: 'BULLISH',
            low,
            high,
            startTime: ob.time,
            mitigated: false,
            strength: Math.round((disp / localAtr) * 10) / 10,
            label: `Order block ${low.toFixed(2)} – ${high.toFixed(2)}`,
            tip: 'Bullish Order Block (Buyers Zone): Big buyers stepped in here before a sharp rally. Watch for price to dip into this zone and bounce.',
          });
        }
      }
    }

    // Bearish Order Block: bullish candle followed by strong downward displacement
    if (ob.close > ob.open) {
      const disp = ob.low - Math.min(n1.close, n2.close);
      if (disp >= 1.25 * localAtr && n1.close < ob.low) {
        let mitigated = false;
        for (let j = i + 2; j < candles.length; j++) {
          if (candles[j]!.close > ob.high) {
            mitigated = true;
            break;
          }
        }
        const low = r2(Math.min(ob.open, ob.low));
        const high = r2(ob.high);
        if (!mitigated && high > low) {
          rawObs.push({
            side: 'BEARISH',
            low,
            high,
            startTime: ob.time,
            mitigated: false,
            strength: Math.round((disp / localAtr) * 10) / 10,
            label: `Order block ${low.toFixed(2)} – ${high.toFixed(2)}`,
            tip: 'Bearish Order Block (Sellers Zone): Big sellers stepped in here before a sharp drop. Watch for price to rally into this zone and reject.',
          });
        }
      }
    }
  }

  // Pick nearest Bearish OB above price (or containing price) and nearest Bullish OB below price (or containing price)
  const aboveCandidates = rawObs
    .filter((z) => z.side === 'BEARISH' && z.high >= price)
    .sort((a, b) => Math.abs(a.low - price) - Math.abs(b.low - price));
  const belowCandidates = rawObs
    .filter((z) => z.side === 'BULLISH' && z.low <= price)
    .sort((a, b) => Math.abs(price - a.high) - Math.abs(price - b.high));

  const nearestAbove = aboveCandidates[0] ?? null;
  const nearestBelow = belowCandidates[0] ?? null;

  // Keep up to 2 above + 2 below, deduplicated & non-overlapping
  const orderBlocks: OrderBlock[] = [];
  const pushClean = (list: OrderBlock[], limit: number) => {
    let added = 0;
    for (const z of list) {
      if (added >= limit) break;
      const overlaps = orderBlocks.some((e) => Math.min(e.high, z.high) > Math.max(e.low, z.low));
      if (!overlaps) {
        orderBlocks.push(z);
        added++;
      }
    }
  };
  pushClean(aboveCandidates, 2);
  pushClean(belowCandidates, 2);

  // 3. Unfilled Fair Value Gaps (FVG) in last 60 bars
  const fvgs: FairValueGap[] = [];
  const fvgStart = Math.max(2, candles.length - 60);
  for (let i = fvgStart; i < candles.length; i++) {
    const c0 = candles[i - 2]!;
    const c2 = candles[i]!;
    // Bullish FVG: gap between c0.high and c2.low
    if (c2.low > c0.high && c2.low - c0.high >= 0.25 * refAtr) {
      let filled = false;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j]!.low <= c0.high) {
          filled = true;
          break;
        }
      }
      if (!filled) {
        fvgs.push({
          side: 'BULLISH',
          low: r2(c0.high),
          high: r2(c2.low),
          startTime: candles[i - 1]!.time,
          label: `Bullish FVG ${c0.high.toFixed(2)} – ${c2.low.toFixed(2)}`,
          tip: 'Bullish Fair Value Gap (Imbalance): Price shot up so fast it left an unfilled gap. Price often dips back here before continuing up.',
        });
      }
    }
    // Bearish FVG: gap between c2.high and c0.low
    if (c2.high < c0.low && c0.low - c2.high >= 0.25 * refAtr) {
      let filled = false;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j]!.high >= c0.low) {
          filled = true;
          break;
        }
      }
      if (!filled) {
        fvgs.push({
          side: 'BEARISH',
          low: r2(c2.high),
          high: r2(c0.low),
          startTime: candles[i - 1]!.time,
          label: `Bearish FVG ${c2.high.toFixed(2)} – ${c0.low.toFixed(2)}`,
          tip: 'Bearish Fair Value Gap (Imbalance): Price dropped so fast it left an unfilled gap. Price often bounces back here before dropping again.',
        });
      }
    }
  }
  const recentFvgs = fvgs.slice(-3);

  // 4. Candle Structure Tags (Bullish+, Bearish, Liquidity Sweeps) on last 70 bars
  const tags: CandleTag[] = [];
  const tagStart = Math.max(6, candles.length - 70);
  let lastTagIdx = -10;
  for (let i = tagStart; i < candles.length; i++) {
    if (i - lastTagIdx < 4) continue; // keep chart clean, no label pile-ups
    const c = candles[i]!;
    const rng = c.high - c.low;
    if (rng <= 0) continue;
    const body = Math.abs(c.close - c.open);
    const prev5 = candles.slice(i - 5, i);
    const prevHigh = Math.max(...prev5.map((b) => b.high));
    const prevLow = Math.min(...prev5.map((b) => b.low));

    // Bullish+ strong displacement breakout
    if (c.close > c.open && c.close > prevHigh && body >= 0.9 * refAtr) {
      tags.push({
        time: c.time,
        price: r2(c.low),
        kind: 'BULLISH_PLUS',
        text: 'Bullish+',
        tip: 'Bullish+ Structure Shift: Strong green candle broke above the last 5 candles with momentum — buyers took control.',
      });
      lastTagIdx = i;
      continue;
    }

    // Bearish strong displacement breakdown
    if (c.close < c.open && c.close < prevLow && body >= 0.9 * refAtr) {
      tags.push({
        time: c.time,
        price: r2(c.high),
        kind: 'BEARISH',
        text: 'Bearish',
        tip: 'Bearish Structure Shift: Strong red candle broke below the last 5 candles with momentum — sellers took control.',
      });
      lastTagIdx = i;
      continue;
    }

    // Liquidity Sweep Low (wicked below 5-bar low, snapped back above)
    const lowerWick = Math.min(c.open, c.close) - c.low;
    if (c.low < prevLow && c.close > prevLow && lowerWick >= 0.55 * rng) {
      tags.push({
        time: c.time,
        price: r2(c.low),
        kind: 'SWEEP_LOW',
        text: 'Sweep ↑',
        tip: 'Liquidity Sweep (Bottom): Price dipped below recent lows to grab stop-losses, then snapped right back up — bullish rejection.',
      });
      lastTagIdx = i;
      continue;
    }

    // Liquidity Sweep High (wicked above 5-bar high, snapped back below)
    const upperWick = c.high - Math.max(c.open, c.close);
    if (c.high > prevHigh && c.close < prevHigh && upperWick >= 0.55 * rng) {
      tags.push({
        time: c.time,
        price: r2(c.high),
        kind: 'SWEEP_HIGH',
        text: 'Sweep ↓',
        tip: 'Liquidity Sweep (Top): Price spiked above recent highs to grab stop-losses, then snapped right back down — bearish rejection.',
      });
      lastTagIdx = i;
    }
  }

  // Plain-English summary for the bottom status bar
  const parts: string[] = [];
  if (nearestAbove) {
    parts.push(`Above: order block ${nearestAbove.low.toFixed(2)}–${nearestAbove.high.toFixed(2)}`);
  }
  if (nearestBelow) {
    parts.push(`Below: order block ${nearestBelow.low.toFixed(2)}–${nearestBelow.high.toFixed(2)}`);
  }
  if (!parts.length) {
    parts.push('No fresh unmitigated order blocks near spot — watching for new displacement.');
  }

  return {
    orderBlocks,
    nearestAbove,
    nearestBelow,
    fvgs: recentFvgs,
    tags: tags.slice(-10),
    range24h,
    summary: parts.join(' · '),
  };
}
