import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateCandles, bucketStart, createCandleBuilder, timeframeMs } from '../src/candles.ts';
import type { Candle } from '../src/types.ts';

describe('candles', () => {
  it('timeframeMs and bucketStart align to timeframe boundaries', () => {
    assert.equal(timeframeMs('1m'), 60_000);
    assert.equal(timeframeMs('5m'), 300_000);
    assert.equal(timeframeMs('15m'), 900_000);
    assert.equal(timeframeMs('1h'), 3_600_000);
    assert.equal(bucketStart(305_123, '5m'), 300_000);
    assert.equal(bucketStart(905_000, '15m'), 900_000);
  });

  it('CandleBuilder closes buckets on boundary and respects default cap 1500', () => {
    const b = createCandleBuilder('5m');
    const r1 = b.push({ time: 0, bid: 3700, ask: 3700, price: 3700 });
    assert.equal(r1.closed, null);
    assert.equal(r1.current.open, 3700);

    const r2 = b.push({ time: 60_000, bid: 3705, ask: 3705, price: 3705 });
    assert.equal(r2.closed, null);
    assert.equal(r2.current.high, 3705);
    assert.equal(r2.current.volume, 2);

    const r3 = b.push({ time: 300_000, bid: 3702, ask: 3702, price: 3702 });
    assert.ok(r3.closed);
    assert.equal(r3.closed.time, 0);
    assert.equal(r3.closed.close, 3705);
    assert.equal(b.candles().length, 1);

    // Seed > 1500 caps at 1500
    const many: Candle[] = Array.from({ length: 1600 }, (_, i) => ({
      time: i * 300_000,
      open: 3700,
      high: 3701,
      low: 3699,
      close: 3700,
      volume: 1,
    }));
    b.seed(many);
    assert.equal(b.candles().length, 1500);
    assert.equal(b.candles()[0].time, 100 * 300_000);
  });

  it('aggregateCandles aggregates M5 to M15/H1 and drops incomplete trailing bucket when closedOnly=true', () => {
    // 5 M5 bars: 00:00, 00:05, 00:10 (complete 15m), 00:15, 00:20 (incomplete 15m)
    const m5: Candle[] = [0, 1, 2, 3, 4].map((i) => ({
      time: i * 300_000,
      open: 3700 + i,
      high: 3702 + i,
      low: 3699 + i,
      close: 3701 + i,
      volume: 10,
    }));

    const m15Closed = aggregateCandles(m5, '15m', true);
    assert.equal(m15Closed.length, 1);
    assert.equal(m15Closed[0].time, 0);
    assert.equal(m15Closed[0].open, 3700);
    assert.equal(m15Closed[0].high, 3704);
    assert.equal(m15Closed[0].low, 3699);
    assert.equal(m15Closed[0].close, 3703);
    assert.equal(m15Closed[0].volume, 30);

    const m15All = aggregateCandles(m5, '15m', false);
    assert.equal(m15All.length, 2);
    assert.equal(m15All[1].time, 900_000);
    assert.equal(m15All[1].volume, 20);
  });
});
