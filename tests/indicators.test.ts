import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  adx,
  atr,
  computeIndicators,
  computeLevels,
  computeRegime,
  ema,
  rsi,
  sessionVwap,
} from '../src/indicators.ts';
import { CFG, fromCloses, rangingCandles, trendingCandles } from './helpers.ts';
import { LONDON, NY, UTC, zonedTimeToMs } from '../src/time.ts';
import type { Candle } from '../src/types.ts';

describe('indicators', () => {
  it('ema, rsi, atr have NaN warm-up and valid values after', () => {
    const c = fromCloses(Array.from({ length: 30 }, (_, i) => 3700 + i));
    const e = ema(c.map((x) => x.close), 5);
    assert.ok(Number.isNaN(e[3]));
    assert.ok(Number.isFinite(e[4]));

    const r = rsi(c.map((x) => x.close), 14);
    assert.ok(Number.isNaN(r[13]));
    assert.ok(r[14] > 90);

    const a = atr(c, 14);
    assert.ok(Number.isNaN(a[12]));
    assert.ok(Number.isFinite(a[13]));
  });

  it('Wilder adx rises in a strong trend and stays low in a range', () => {
    const trend = trendingCandles(60, 0, 3600, 1.5, 900_000);
    const adxTrend = adx(trend, 14);
    assert.ok(Number.isNaN(adxTrend.adx[26]));
    assert.ok(adxTrend.adx[59] > 25);
    assert.ok(adxTrend.plusDi[59] > adxTrend.minusDi[59]);

    const range = rangingCandles(60, 0, 3700, 1.0, 900_000);
    const adxRange = adx(range, 14);
    assert.ok(adxRange.adx[59] < 20);
  });

  it('sessionVwap computes typical-price volume-weighted mean and sd from anchor', () => {
    const anchor = 1_000_000;
    const candles: Candle[] = [
      { time: anchor - 300_000, open: 3500, high: 3500, low: 3500, close: 3500, volume: 1000 }, // before anchor
      { time: anchor, open: 3700, high: 3703, low: 3697, close: 3700, volume: 100 }, // tp=3700
      { time: anchor + 300_000, open: 3710, high: 3713, low: 3707, close: 3710, volume: 100 }, // tp=3710
    ];
    const res = sessionVwap(candles, anchor);
    assert.ok(res);
    assert.equal(res.vwap, 3705);
    assert.equal(res.sd, 5);
  });

  it('computeRegime classifies UNKNOWN, TRENDING, RANGING, DEAD, EXHAUSTED', () => {
    assert.equal(computeRegime(trendingCandles(10, 0), CFG).state, 'UNKNOWN');
    assert.equal(computeRegime(trendingCandles(80, 0, 3600, 1.5, 900_000), CFG).state, 'TRENDING');
    assert.equal(computeRegime(rangingCandles(80, 0, 3700, 1.0, 900_000), CFG).state, 'RANGING');

    // DEAD: sudden drop in bar range below 0.5x mean
    const dead = rangingCandles(64, 0, 3700, 5.0, 900_000);
    for (let i = 40; i <= 45; i++) {
      dead[i] = { ...dead[i], high: 3720, low: 3680, close: 3700 };
    }
    for (let i = 46; i < 64; i++) {
      dead[i] = { ...dead[i], open: 3700, high: 3700.01, low: 3699.99, close: 3700 };
    }
    assert.equal(computeRegime(dead, CFG).state, 'DEAD');

    // EXHAUSTED: sudden spike > 2.5x mean
    const exh = rangingCandles(60, 0, 3700, 1.0, 900_000);
    exh[59] = { ...exh[59], high: 3750, low: 3650, close: 3700 };
    assert.equal(computeRegime(exh, CFG).state, 'EXHAUSTED');
  });

  it('computeIndicators computes h1Trend UP/DOWN', () => {
    const m5 = trendingCandles(40, 0, 3700, 0.5, 300_000);
    const m15 = trendingCandles(40, 0, 3700, 1.0, 900_000);
    const h1Up = trendingCandles(60, 0, 3600, 2.0, 3_600_000);
    const indUp = computeIndicators(m5, m15, h1Up, CFG);
    assert.ok(indUp);
    assert.equal(indUp.h1Trend, 'UP');

    const h1Down = trendingCandles(60, 0, 3800, -2.0, 3_600_000);
    const indDown = computeIndicators(m5, m15, h1Down, CFG);
    assert.ok(indDown);
    assert.equal(indDown.h1Trend, 'DOWN');
  });

  it('computeLevels handles Asian box, NY OR box, and DST-aware VWAP anchors (winter Dec & summer July)', () => {
    // Winter: 2026-12-15 (NY = UTC-5, London = UTC+0)
    const asianStart = zonedTimeToMs('2026-12-15', '00:00', UTC);
    const orStart = zonedTimeToMs('2026-12-15', '08:20', NY);
    const m5: Candle[] = [
      { time: asianStart, open: 3700, high: 3708, low: 3698, close: 3705, volume: 50 },
      { time: asianStart + 3_600_000, open: 3705, high: 3710, low: 3700, close: 3702, volume: 50 },
      { time: orStart, open: 3712, high: 3718, low: 3710, close: 3715, volume: 100 },
      { time: orStart + 300_000, open: 3715, high: 3720, low: 3711, close: 3719, volume: 100 },
    ];

    const londonMorning = zonedTimeToMs('2026-12-15', '08:30', LONDON);
    const lvLon = computeLevels(m5, londonMorning, CFG);
    assert.equal(lvLon.asianHigh, 3710);
    assert.equal(lvLon.asianLow, 3698);
    assert.equal(lvLon.orHigh, null); // before 08:35 NY
    assert.equal(lvLon.vwapAnchor, 'LONDON');

    const nyMorning = zonedTimeToMs('2026-12-15', '08:40', NY);
    const lvNy = computeLevels(m5, nyMorning, CFG);
    assert.equal(lvNy.orHigh, 3720);
    assert.equal(lvNy.orLow, 3710);
    assert.equal(lvNy.vwapAnchor, 'NY');

    // Summer DST: 2026-07-15 (NY = UTC-4, London = UTC+1)
    const julyLonAnchor = zonedTimeToMs('2026-07-15', '08:00', LONDON); // 07:00 UTC
    const julyOrStart = zonedTimeToMs('2026-07-15', '08:20', NY); // 12:20 UTC
    const m5July: Candle[] = [
      { time: julyLonAnchor, open: 3700, high: 3705, low: 3695, close: 3702, volume: 50 },
      { time: julyOrStart, open: 3710, high: 3716, low: 3708, close: 3714, volume: 80 },
    ];
    const julyNyCheck = zonedTimeToMs('2026-07-15', '08:40', NY);
    const lvJuly = computeLevels(m5July, julyNyCheck, CFG);
    assert.equal(lvJuly.orHigh, 3716);
    assert.equal(lvJuly.vwapAnchor, 'NY');
    assert.equal(lvJuly.vwapAnchorTime, zonedTimeToMs('2026-07-15', '08:30', NY));
  });
});
