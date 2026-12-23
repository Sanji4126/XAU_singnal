import type { Candle, Side, TimeMachineStats } from './types.ts';

interface BarRatio {
  o: number;
  h: number;
  l: number;
  c: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * Replays the next `horizonBars` (default 48 M5 bars = 4 hours) `replays` times
 * by block-bootstrapping Gold's own recent 5-minute return ratios (inspired by trader-timemachine).
 * Pessimistic ordering: if SL and TP are touched in the same simulated bar, SL wins.
 * Pure, deterministic given `seed`, zero dependencies.
 */
export function runTimeMachine(
  m5: Candle[],
  plan: {
    side: Side;
    entry: number;
    stopLoss: number;
    tp1: number;
    tp2: number;
    tp1ClosePct?: number;
  },
  opts: {
    replays?: number;
    horizonBars?: number;
    blockSize?: number;
    seed?: number;
  } = {},
): TimeMachineStats | null {
  if (m5.length < 30) return null;

  const dir = plan.side === 'BUY' ? 1 : -1;
  const slDist = (plan.entry - plan.stopLoss) * dir;
  if (!(slDist > 0)) return null;
  if (!((plan.tp1 - plan.entry) * dir > 0) || !((plan.tp2 - plan.entry) * dir > 0)) return null;

  // Build clean relative bar ratios from recent ~24h (up to 288 M5 bars; skip overnight/weekend gaps > 1.5%)
  const recent = m5.length > 288 ? m5.slice(-288) : m5;
  const pool: BarRatio[] = [];
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1]!;
    const cur = recent[i]!;
    if (!(prev.close > 0) || !(cur.close > 0)) continue;
    const o = cur.open / prev.close;
    const h = cur.high / prev.close;
    const l = cur.low / prev.close;
    const c = cur.close / prev.close;
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) continue;
    if (Math.abs(o - 1) > 0.015 || Math.abs(c - 1) > 0.025) continue;
    pool.push({ o, h, l, c });
  }
  if (pool.length < 20) return null;

  const replays = opts.replays ?? 2000;
  const horizonBars = opts.horizonBars ?? 48; // 4 hours of M5 bars
  const blockSize = Math.max(1, opts.blockSize ?? 2);
  const seed = opts.seed ?? (Math.round(plan.entry * 100) ^ (m5.length * 2654435761)) >>> 0;
  const rand = mulberry32(seed || 19);

  const isBuy = plan.side === 'BUY';
  const pClose = (plan.tp1ClosePct ?? 50) / 100;
  const r1Val = Math.abs(plan.tp1 - plan.entry) / slDist;
  const r2Val = Math.abs(plan.tp2 - plan.entry) / slDist;

  let hitTp1 = 0;
  let hitTp2 = 0;
  let hitSl = 0;
  let neither = 0;
  let sumR = 0;

  const maxStart = Math.max(1, pool.length - blockSize);

  for (let rep = 0; rep < replays; rep++) {
    let price = plan.entry;
    let reachedTp1 = false;
    let done = false;

    for (let step = 0; step < horizonBars && !done; ) {
      const start = Math.floor(rand() * maxStart);
      const len = Math.min(blockSize, horizonBars - step);
      for (let b = 0; b < len; b++, step++) {
        const ratio = pool[start + b];
        const barHigh = price * ratio.h;
        const barLow = price * ratio.l;
        const barClose = price * ratio.c;

        if (!reachedTp1) {
          const slHit = isBuy ? barLow <= plan.stopLoss : barHigh >= plan.stopLoss;
          const tp1Hit = isBuy ? barHigh >= plan.tp1 : barLow <= plan.tp1;
          const tp2Hit = isBuy ? barHigh >= plan.tp2 : barLow <= plan.tp2;
          if (slHit) {
            hitSl++;
            sumR += -1;
            done = true;
            break;
          }
          if (tp2Hit) {
            hitTp1++;
            hitTp2++;
            sumR += pClose * r1Val + (1 - pClose) * r2Val;
            done = true;
            break;
          }
          if (tp1Hit) {
            reachedTp1 = true;
            hitTp1++;
          }
        } else {
          // After TP1, SL is moved to entry (breakeven)
          const beHit = isBuy ? barLow <= plan.entry : barHigh >= plan.entry;
          const tp2Hit = isBuy ? barHigh >= plan.tp2 : barLow <= plan.tp2;
          if (beHit) {
            sumR += pClose * r1Val;
            done = true;
            break;
          }
          if (tp2Hit) {
            hitTp2++;
            sumR += pClose * r1Val + (1 - pClose) * r2Val;
            done = true;
            break;
          }
        }
        price = barClose;
      }
    }

    if (!done) {
      if (reachedTp1) {
        const remR = (isBuy ? price - plan.entry : plan.entry - price) / slDist;
        sumR += pClose * r1Val + (1 - pClose) * Math.max(0, remR);
      } else {
        neither++;
        const mtmR = (isBuy ? price - plan.entry : plan.entry - price) / slDist;
        sumR += Math.max(-1, Math.min(r2Val, mtmR));
      }
    }
  }

  const tp1Pct = r1((hitTp1 / replays) * 100);
  const tp2Pct = r1((hitTp2 / replays) * 100);
  const slPct = r1((hitSl / replays) * 100);
  const neitherPct = r1((neither / replays) * 100);
  const avgR = r2(sumR / replays);

  let verdict: 'FAVORABLE' | 'COIN_FLIP' | 'UNFAVORABLE' = 'COIN_FLIP';
  if (avgR >= 0.15 && tp1Pct >= 45) verdict = 'FAVORABLE';
  else if (avgR <= -0.15 || slPct >= 60) verdict = 'UNFAVORABLE';

  return {
    replays,
    horizonMin: horizonBars * 5,
    tp1Pct,
    tp2Pct,
    slPct,
    neitherPct,
    avgR,
    verdict,
  };
}
