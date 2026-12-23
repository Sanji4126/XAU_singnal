import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSetups } from '../src/strategy.ts';
import { computeLevels } from '../src/indicators.ts';
import { CFG } from './helpers.ts';
import { LONDON, NY, UTC, zonedTimeToMs } from '../src/time.ts';
import type { Candle, Indicators, Regime, StrategyContext } from '../src/types.ts';

function makeInd(time: number, close: number, h1Trend: 'UP' | 'DOWN' | 'FLAT' = 'UP', atr = 2): Indicators {
  return {
    time,
    close,
    atr,
    atrM15: atr * 1.5,
    adx: 28,
    plusDi: 25,
    minusDi: 15,
    rsi: 55,
    ema50H1: close - 10,
    h1Trend,
  };
}

describe('strategy & setups', () => {
  it('detects London-morning Asian Sweep BUY on 2026-12-15 and respects RANGING regime', () => {
    const tAsia0 = zonedTimeToMs('2026-12-15', '00:00', UTC);
    const tLon0830 = zonedTimeToMs('2026-12-15', '08:30', LONDON);
    const m5: Candle[] = [
      { time: tAsia0, open: 3705, high: 3710, low: 3700, close: 3706, volume: 100 },
      { time: tAsia0 + 3_600_000, open: 3706, high: 3712, low: 3701, close: 3704, volume: 100 },
      // Sweep below 3700 (to 3698, depth $2) then close back inside > 3700 and < mid (3706)
      { time: tLon0830 - 300_000, open: 3702, high: 3703, low: 3698, close: 3699, volume: 120 },
      { time: tLon0830, open: 3699, high: 3703, low: 3698.5, close: 3702, volume: 120 },
    ];
    const now = tLon0830 + 300_000;
    const levels = computeLevels(m5, now, CFG);
    const regime: Regime = { state: 'RANGING', adx: 15, atrM15: 3, atrRatio: 1, note: 'ranging' };

    const ctx: StrategyContext = {
      now,
      m5,
      m15: [],
      h1: [],
      indicators: makeInd(tLon0830, 3702, 'FLAT', 2),
      levels,
      regime,
      cfg: CFG,
      usedSetups: [],
      tier1NewsToday: false,
    };

    const cands = evaluateSetups(ctx);
    assert.equal(cands.length, 1);
    const s = cands[0];
    assert.equal(s.setup, 'ASIAN_SWEEP');
    assert.equal(s.side, 'BUY');
    assert.ok(s.stopLoss < s.entry && s.entry < s.tp1 && s.tp1 < s.tp2);
    assert.equal(s.stopLoss, 3697.5);
    assert.equal(s.tp1, 3706);
    assert.equal(s.tp2, 3712);

    // Blocked when already in usedSetups
    assert.equal(evaluateSetups({ ...ctx, usedSetups: ['ASIAN_SWEEP'] }).length, 0);
    // Blocked in DEAD regime
    assert.equal(evaluateSetups({ ...ctx, regime: { ...regime, state: 'DEAD' } }).length, 0);
  });

  it('detects NY ORB on non-news day in TRENDING regime, skips on Tier1 news, and handles July DST', () => {
    // Test July DST (NY = UTC-4)
    const orStart = zonedTimeToMs('2026-07-15', '08:20', NY);
    const tBreak = zonedTimeToMs('2026-07-15', '08:40', NY);
    const m5: Candle[] = [
      { time: orStart, open: 3700, high: 3706, low: 3698, close: 3704, volume: 100 },
      { time: orStart + 300_000, open: 3704, high: 3708, low: 3700, close: 3705, volume: 100 },
      { time: orStart + 600_000, open: 3705, high: 3707, low: 3701, close: 3706, volume: 100 },
      { time: tBreak, open: 3706, high: 3712, low: 3705, close: 3711, volume: 150 },
    ];
    const now = tBreak + 300_000;
    const levels = computeLevels(m5, now, CFG);
    const regime: Regime = { state: 'TRENDING', adx: 30, atrM15: 4, atrRatio: 1.1, note: 'trending' };

    const ctx: StrategyContext = {
      now,
      m5,
      m15: [],
      h1: [],
      indicators: makeInd(tBreak, 3711, 'UP', 2),
      levels,
      regime,
      cfg: CFG,
      usedSetups: [],
      tier1NewsToday: false,
    };

    const cands = evaluateSetups(ctx);
    const s = cands.find((c) => c.setup === 'NY_ORB');
    assert.ok(s);
    assert.equal(s.side, 'BUY');
    assert.ok(s.stopLoss < s.entry && s.entry < s.tp1 && s.tp1 < s.tp2);
    assert.equal(s.stopLoss, 3703); // midpoint of 3698..3708

    // Skipped on tier1 news day
    assert.equal(evaluateSetups({ ...ctx, tier1NewsToday: true }).some((c) => c.setup === 'NY_ORB'), false);

    // Blocked when counter-trend (BUY into H1 DOWN)
    assert.equal(
      evaluateSetups({ ...ctx, indicators: makeInd(tBreak, 3711, 'DOWN', 2) }).some((c) => c.setup === 'NY_ORB'),
      false,
    );

    // Rejected when OR box is news-stretched (> $15) or micro-narrow (< $3)
    const wideLevels = { ...levels, orHigh: 3720, orLow: 3697 }; // $23 width
    const wideM5 = [...m5.slice(0, -1), { time: tBreak, open: 3718, high: 3724, low: 3717, close: 3723, volume: 30 }];
    assert.equal(
      evaluateSetups({ ...ctx, m5: wideM5, levels: wideLevels }).some((c) => c.setup === 'NY_ORB'),
      false,
    );
    const tinyLevels = { ...levels, orHigh: 3702, orLow: 3700.2 }; // $1.80 micro width
    const tinyM5 = [...m5.slice(0, -1), { time: tBreak, open: 3701.8, high: 3703.2, low: 3701.5, close: 3703.0, volume: 60 }];
    assert.equal(
      evaluateSetups({ ...ctx, m5: tinyM5, levels: tinyLevels }).some((c) => c.setup === 'NY_ORB'),
      false,
    );

    // Blocked when M15 directional movement (+DI/-DI) opposes the breakout
    assert.equal(
      evaluateSetups({
        ...ctx,
        indicators: { ...makeInd(tBreak, 3711, 'UP', 2), plusDi: 14, minusDi: 28 },
      }).some((c) => c.setup === 'NY_ORB'),
      false,
    );

    // Blocked when Yesterday's High (PDH) sits directly in front of TP1
    assert.equal(
      evaluateSetups({
        ...ctx,
        levels: { ...levels, pdh: 3715 }, // only $4 above entry 3711 on a $10 OR box
      }).some((c) => c.setup === 'NY_ORB'),
      false,
    );
  });

  it('detects VWAP Pullback BUY in an up-trend after +1sigma impulse', () => {
    const anchor = zonedTimeToMs('2026-12-15', '08:00', LONDON);
    // Construct bars after London anchor so +1sigma is reached, then pullback touches VWAP and closes above
    const m5: Candle[] = [
      { time: anchor, open: 3700, high: 3702, low: 3698, close: 3700, volume: 100 },
      { time: anchor + 300_000, open: 3700, high: 3714, low: 3700, close: 3712, volume: 100 }, // impulse above +1sigma
      { time: anchor + 600_000, open: 3712, high: 3712, low: 3701, close: 3706, volume: 100 }, // dip <= vwap, close > vwap
    ];
    const now = anchor + 900_000;
    const levels = computeLevels(m5, now, CFG);
    assert.ok(levels.vwap !== null);
    assert.ok(levels.vwapUpper1 !== null);
    assert.ok(m5[1].high >= levels.vwapUpper1!);
    assert.ok(m5[2].low <= levels.vwap! && m5[2].close > levels.vwap!);

    const regime: Regime = { state: 'TRENDING', adx: 32, atrM15: 4, atrRatio: 1.1, note: 'trending' };
    const ctx: StrategyContext = {
      now,
      m5,
      m15: [],
      h1: [],
      indicators: makeInd(anchor + 600_000, 3706, 'UP', 3),
      levels,
      regime,
      cfg: CFG,
      usedSetups: [],
      tier1NewsToday: false,
    };

    const cands = evaluateSetups(ctx);
    assert.equal(cands.length, 1);
    const s = cands[0];
    assert.equal(s.setup, 'VWAP_PULLBACK');
    assert.equal(s.side, 'BUY');
    assert.ok(s.stopLoss < s.entry && s.entry < s.tp1 && s.tp1 < s.tp2);
  });

  it('detects Asian Morning Trend Pullback SELL during 00:00–07:00 UTC and ignores outside window', () => {
    const t0 = Date.parse('2026-12-16T00:00:00Z'); // 07:00 GMT+7
    const m5: Candle[] = [];
    // 29 falling M5 bars so EMA9 < EMA21 clearly
    for (let i = 0; i < 29; i++) {
      const base = 3730 - i * 1.6;
      m5.push({
        time: t0 + i * 300_000,
        open: base + 0.5,
        high: base + 1.0,
        low: base - 1.2,
        close: base - 0.8,
        volume: 50,
      });
    }
    // Bar 29: pulls back up to touch EMA9 (~3691) and closes bearish below EMA9 and EMA21
    const lastTime = t0 + 29 * 300_000;
    const prevClose = m5[m5.length - 1].close; // ~3684.4
    m5.push({
      time: lastTime,
      open: prevClose + 1.5,
      high: prevClose + 12.0, // pierces EMA9
      low: prevClose - 2.0,
      close: prevClose - 1.5, // bearish rejection below EMA9
      volume: 80,
    });
    const now = lastTime + 300_000; // 02:30 UTC (09:30 GMT+7)
    const regime: Regime = { state: 'RANGING', adx: 19, atrM15: 6, atrRatio: 1.1, note: 'ramping' };
    const ctx: StrategyContext = {
      now,
      m5,
      m15: [],
      h1: [],
      indicators: makeInd(lastTime, prevClose - 1.5, 'DOWN', 4),
      levels: computeLevels(m5, now, CFG),
      regime,
      cfg: CFG,
      usedSetups: [],
      tier1NewsToday: false,
    };

    const cands = evaluateSetups(ctx);
    const s = cands.find((c) => c.setup === 'ASIA_PULLBACK');
    assert.ok(s);
    assert.equal(s.side, 'SELL');
    assert.ok(s.stopLoss > s.entry && s.entry > s.tp1 && s.tp1 > s.tp2);

    // Outside Asian window (12:00 UTC) -> not triggered
    const late = Date.parse('2026-12-16T12:00:00Z');
    assert.equal(evaluateSetups({ ...ctx, now: late }).some((c) => c.setup === 'ASIA_PULLBACK'), false);

    // Already used today -> skipped
    assert.equal(evaluateSetups({ ...ctx, usedSetups: ['ASIA_PULLBACK'] }).some((c) => c.setup === 'ASIA_PULLBACK'), false);
  });

  it('detects PDH/PDL Liquidity Sweep SELL, blocks exhaustion candles, and blocks buying into $100 wall', () => {
    const t0 = Date.parse('2026-12-16T09:00:00Z'); // London session (07:00–16:00 UTC)
    const pdh = 3698.5; // near $3700 psychological level!
    const m5: Candle[] = [
      { time: t0, open: 3694, high: 3697, low: 3693, close: 3696, volume: 40 },
      { time: t0 + 300_000, open: 3696, high: 3702.0, low: 3695.5, close: 3699.0, volume: 60 }, // sweeps PDH by $3.50
      { time: t0 + 600_000, open: 3699.0, high: 3699.5, low: 3694.5, close: 3695.0, volume: 70 }, // bearish close back below PDH
    ];
    const now = t0 + 900_000;
    const regime: Regime = { state: 'TRENDING', adx: 28, atrM15: 6, atrRatio: 1.1, note: 'trending' };
    const levels = { ...computeLevels(m5, now, CFG), pdh, pdl: 3620 };
    const ctx: StrategyContext = {
      now,
      m5,
      m15: [],
      h1: [],
      indicators: { ...makeInd(t0 + 600_000, 3695.0, 'DOWN', 3), m15Trend: 'DOWN' },
      levels,
      regime,
      cfg: CFG,
      usedSetups: [],
      tier1NewsToday: false,
    };

    const cands = evaluateSetups(ctx);
    const s = cands.find((c) => c.setup === 'PDH_PDL_SWEEP');
    assert.ok(s);
    assert.equal(s.side, 'SELL');
    assert.ok(s.confidence >= 85, `expected A+ confluence grade, got ${s.confidence}`);
    assert.ok(s.stopLoss > s.entry && s.entry > s.tp1 && s.tp1 > s.tp2);

    // Exhaustion climax candle (body > 2.5x ATR = 7.5) is vetoed
    const climaxM5 = [
      ...m5.slice(0, -1),
      { time: t0 + 600_000, open: 3701.0, high: 3702.0, low: 3691.0, close: 3692.0, volume: 120 }, // body $9 > 7.5
    ];
    assert.equal(evaluateSetups({ ...ctx, m5: climaxM5 }).some((c) => c.setup === 'PDH_PDL_SWEEP'), false);

    // BUY right below $3700 major psychological wall (< 0.5 * SL distance) is blocked
    const wallM5: Candle[] = [
      { time: t0, open: 3695, high: 3697, low: 3694, close: 3696, volume: 40 },
      { time: t0 + 300_000, open: 3696, high: 3698.5, low: 3691.0, close: 3698.0, volume: 50 },
      { time: t0 + 600_000, open: 3697.0, high: 3699.2, low: 3696.8, close: 3699.0, volume: 50 },
    ];
    const wallLevels = { ...levels, pdh: 3730, pdl: 3696.0 };
    assert.equal(
      evaluateSetups({
        ...ctx,
        m5: wallM5,
        levels: wallLevels,
        indicators: { ...makeInd(t0 + 600_000, 3699.0, 'UP', 4), m15Trend: 'UP' },
      }).some((c) => c.side === 'BUY'),
      false,
    );
  });

  it('detects M5 EMA Momentum Scalp BUY in TRENDING London/NY, enforces maxSlUsd, and respects window & M15', () => {
    const t0 = Date.parse('2026-12-16T08:00:00Z'); // London session (07:00–19:00 UTC)
    const m5: Candle[] = [];
    // 29 steady uptrending M5 bars so EMA9 > EMA21 and rising cleanly
    for (let i = 0; i < 29; i++) {
      const base = 3640 + i * 0.6;
      m5.push({
        time: t0 + i * 300_000,
        open: base - 0.3,
        high: base + 0.6,
        low: base - 0.5,
        close: base + 0.3,
        volume: 50,
      });
    }
    // Bar 29: pulls back into EMA9..EMA21 zone and closes bullish strongly above EMA9
    const lastTime = t0 + 29 * 300_000;
    const prevClose = m5[m5.length - 1]!.close; // ~3657.1
    m5.push({
      time: lastTime,
      open: prevClose - 1.2,
      high: prevClose + 1.2,
      low: prevClose - 2.4, // dips cleanly into EMA9 (~3655.3)
      close: prevClose + 0.9, // strong bullish body above EMA9
      volume: 70,
    });
    const now = lastTime + 300_000; // 10:30 UTC
    const regime: Regime = { state: 'TRENDING', adx: 31, atrM15: 5, atrRatio: 1.1, note: 'trending' };
    const ctx: StrategyContext = {
      now,
      m5,
      m15: [],
      h1: [],
      indicators: { ...makeInd(lastTime, prevClose + 0.9, 'UP', 3), rsi: 58, m15Trend: 'UP' },
      levels: computeLevels(m5, now, CFG),
      regime,
      cfg: CFG,
      usedSetups: [],
      tier1NewsToday: false,
    };

    const cands = evaluateSetups(ctx);
    const s = cands.find((c) => c.setup === 'EMA_SCALP');
    assert.ok(s, 'expected EMA_SCALP BUY signal');
    assert.equal(s.side, 'BUY');
    const slDist = s.entry - s.stopLoss;
    assert.ok(slDist >= 3.0 && slDist <= 6.0, `expected tight SL in [3.0, 6.0], got ${slDist}`);
    assert.ok(Math.abs((s.tp1 - s.entry) / slDist - 1.0) < 0.05, 'expected TP1 ~= 1.0R');
    assert.ok(Math.abs((s.tp2 - s.entry) / slDist - 2.0) < 0.05, 'expected TP2 ~= 2.0R');

    // Outside window (02:00 UTC) -> not triggered
    const asiaTime = Date.parse('2026-12-16T02:00:00Z');
    assert.equal(evaluateSetups({ ...ctx, now: asiaTime }).some((c) => c.setup === 'EMA_SCALP'), false);

    // M15 actively opposing -> blocked
    assert.equal(
      evaluateSetups({
        ...ctx,
        indicators: { ...ctx.indicators!, m15Trend: 'DOWN' },
      }).some((c) => c.setup === 'EMA_SCALP'),
      false,
    );

    // Borderline weak ADX (< 27) -> blocked for EMA_SCALP
    assert.equal(
      evaluateSetups({
        ...ctx,
        regime: { ...regime, adx: 26 },
      }).some((c) => c.setup === 'EMA_SCALP'),
      false,
    );

    // Huge wick making SL > maxSlUsd ($6) -> skipped
    const wideM5 = [
      ...m5.slice(0, -1),
      { time: lastTime, open: prevClose - 1.0, high: prevClose + 1.0, low: prevClose - 8.5, close: prevClose + 0.8, volume: 80 },
    ];
    assert.equal(evaluateSetups({ ...ctx, m5: wideM5 }).some((c) => c.setup === 'EMA_SCALP'), false);

    // Winter 07:30 UTC pre-London dead hour (session === 'OFF') -> blocked by DST-safe liquidity gate
    const winterPreLondon = Date.parse('2026-12-16T07:30:00Z');
    assert.equal(evaluateSetups({ ...ctx, now: winterPreLondon }).some((c) => c.setup === 'EMA_SCALP'), false);

    // Opposing M15 directional movement (+DI < -DI on BUY) -> blocked
    assert.equal(
      evaluateSetups({
        ...ctx,
        indicators: { ...ctx.indicators!, plusDi: 12, minusDi: 29 },
      }).some((c) => c.setup === 'EMA_SCALP'),
      false,
    );
  });
});
