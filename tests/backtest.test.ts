import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { backtest } from '../src/backtest.ts';
import { CFG, RISK } from './helpers.ts';
import { parseYahooChart } from '../src/feed/yahoo.ts';
import { NY, zonedTimeToMs } from '../src/time.ts';
import type { Candle } from '../src/types.ts';

describe('backtest', () => {
  it('runs on real yahoo-gc-5m.json fixture without throwing and enforces geometry', () => {
    const raw = JSON.parse(readFileSync('tests/fixtures/yahoo-gc-5m.json', 'utf8')) as unknown;
    const { candles } = parseYahooChart(raw);
    assert.ok(candles.length > 100);

    const res = backtest(candles, CFG, RISK);
    assert.ok(res.trades.length >= 0);
    assert.ok(res.winRate >= 0 && res.winRate <= 1);
    for (const t of res.trades) {
      if (t.side === 'BUY') {
        assert.ok(t.entry < t.tp1 && t.tp1 < t.tp2);
      } else {
        assert.ok(t.entry > t.tp1 && t.tp1 > t.tp2);
      }
    }
  });

  it('resolves SL first when both SL and TP hit in the same later candle, and applies adverse spread/slippage', () => {
    const orStart = zonedTimeToMs('2026-12-15', '08:20', NY);
    const m5: Candle[] = [];
    for (let i = 120; i >= 1; i--) {
      const t = orStart - i * 300_000;
      const base = 3650 + (120 - i) * 0.4;
      m5.push({ time: t, open: base, high: base + 1.2, low: base - 0.5, close: base + 0.5, volume: 100 });
    }
    m5.push(
      { time: orStart, open: 3700, high: 3705, low: 3695, close: 3702, volume: 100 },
      { time: orStart + 300_000, open: 3702, high: 3704, low: 3696, close: 3703, volume: 100 },
      { time: orStart + 600_000, open: 3703, high: 3704, low: 3697, close: 3703, volume: 100 },
      // Signal candle at 08:35 NY: breakout close at 3707 (RR = 20/7 >= 1.5)
      { time: orStart + 900_000, open: 3703, high: 3708, low: 3702, close: 3707, volume: 150 },
      // Next candle hits BOTH SL (3700) and TP2 (3727) -> SL must win (pessimistic)
      { time: orStart + 1_200_000, open: 3707, high: 3735, low: 3690, close: 3730, volume: 200 },
    );

    const res = backtest(m5, CFG, { ...RISK, accountBalance: 2000 }, { spreadUsd: 0.4, slippageUsd: 0.1 });
    assert.equal(res.trades.length, 1);
    const t = res.trades[0];
    assert.equal(t.entry, 3707.3); // 3707 + (0.4/2 + 0.1) adverse
    assert.equal(t.status, 'SL');
    assert.equal(t.resultR, -1);
    assert.equal(res.losses, 1);
    assert.equal(res.totalR, -1);
    const news = [{ time: orStart - 12 * 60000, title: 'CPI', currency: 'USD', impact: 'High' }];
    // The lock ends at 08:38, inside the 08:35-08:40 trigger candle.
    const blocked = backtest(m5, CFG, { ...RISK, accountBalance: 2000 }, { news });
    assert.equal(blocked.trades.length, 0);
  });
});
