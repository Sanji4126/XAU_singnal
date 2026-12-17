import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseYahooChart } from '../src/feed/yahoo.ts';
import { runTimeMachine } from '../src/timemachine.ts';
import { formatTelegramMessage } from '../src/notifiers/telegram.ts';
import type { Signal } from '../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, 'fixtures', 'yahoo-gc-5m.json');
const fixtureJson = JSON.parse(readFileSync(fixturePath, 'utf8'));
const { candles: realM5 } = parseYahooChart(fixtureJson);

test('runTimeMachine returns deterministic stats with valid probabilities on real M5 bars', () => {
  assert.ok(realM5.length >= 60, `expected >= 60 fixture bars, got ${realM5.length}`);
  const last = realM5[realM5.length - 1]!;
  const plan = {
    side: 'BUY' as const,
    entry: last.close,
    stopLoss: last.close - 5,
    tp1: last.close + 5,
    tp2: last.close + 10,
    tp1ClosePct: 0.5,
  };

  const a = runTimeMachine(realM5, plan, { replays: 1000, horizonBars: 48, seed: 42 });
  const b = runTimeMachine(realM5, plan, { replays: 1000, horizonBars: 48, seed: 42 });
  assert.ok(a && b);
  assert.deepEqual(a, b);

  assert.equal(a.replays, 1000);
  assert.equal(a.horizonMin, 240);
  assert.ok(a.tp1Pct >= 0 && a.tp1Pct <= 100);
  assert.ok(a.tp2Pct >= 0 && a.tp2Pct <= a.tp1Pct + 0.1);
  assert.ok(a.slPct >= 0 && a.slPct <= 100);
  assert.ok(a.neitherPct >= 0 && a.neitherPct <= 100);

  const sum = a.tp1Pct + a.slPct + a.neitherPct;
  assert.ok(Math.abs(sum - 100) <= 0.4, `expected tp1 + sl + neither ~= 100, got ${sum}`);
  assert.ok(['FAVORABLE', 'COIN_FLIP', 'UNFAVORABLE'].includes(a.verdict));
});

test('runTimeMachine gives higher TP1 probability for closer target than distant target', () => {
  const last = realM5[realM5.length - 1]!;
  const closeTp = runTimeMachine(
    realM5,
    { side: 'BUY', entry: last.close, stopLoss: last.close - 6, tp1: last.close + 4, tp2: last.close + 8 },
    { replays: 1500, seed: 7 },
  );
  const farTp = runTimeMachine(
    realM5,
    { side: 'BUY', entry: last.close, stopLoss: last.close - 6, tp1: last.close + 25, tp2: last.close + 50 },
    { replays: 1500, seed: 7 },
  );
  assert.ok(closeTp && farTp);
  assert.ok(
    closeTp.tp1Pct > farTp.tp1Pct,
    `expected closer TP1 (${closeTp.tp1Pct}%) > distant TP1 (${farTp.tp1Pct}%)`,
  );
});

test('runTimeMachine returns null for insufficient bars or invalid SL/TP geometry', () => {
  const short = realM5.slice(0, 15);
  const last = short[short.length - 1]!;
  assert.equal(
    runTimeMachine(short, { side: 'BUY', entry: last.close, stopLoss: last.close - 5, tp1: last.close + 5, tp2: last.close + 10 }),
    null,
  );
  assert.equal(
    runTimeMachine(realM5, { side: 'BUY', entry: last.close, stopLoss: last.close, tp1: last.close + 5, tp2: last.close + 10 }),
    null,
  );
  assert.equal(
    runTimeMachine(realM5, { side: 'SELL', entry: last.close, stopLoss: last.close - 5, tp1: last.close - 10, tp2: last.close - 20 }),
    null,
  );
});

test('runTimeMachine completes 2,000 replays in under 200ms', () => {
  const last = realM5[realM5.length - 1]!;
  const t0 = performance.now();
  const res = runTimeMachine(realM5, {
    side: 'SELL',
    entry: last.close,
    stopLoss: last.close + 5,
    tp1: last.close - 5,
    tp2: last.close - 10,
  });
  const dt = performance.now() - t0;
  assert.ok(res);
  assert.equal(res.replays, 2000);
  assert.ok(dt < 200, `expected < 200ms, took ${dt.toFixed(1)}ms`);
});

test('formatTelegramMessage includes Time Machine odds line when present', () => {
  const s: Signal = {
    id: '1-NY_ORB-BUY',
    time: 60_000,
    symbol: 'XAUUSDc',
    side: 'BUY',
    setup: 'NY_ORB',
    entry: 3650.0,
    stopLoss: 3645.0,
    tp1: 3655.0,
    tp2: 3660.0,
    takeProfit: 3660.0,
    rr: 2.0,
    slDistance: 5.0,
    slPoints: 500,
    lots: 0.01,
    riskUsd: 0.05,
    riskPct: 1,
    confidence: 78,
    reasons: ['Breakout above OR high'],
    timeframe: '5m',
    regime: 'TRENDING',
    adx: 28,
    session: 'OVERLAP',
    dxy: 'CONFIRMS',
    feed: 'spot',
    priceSource: 'spot',
    spread: 0.25,
    warnings: [],
    expiresAt: 1_860_000,
    timeMachine: {
      replays: 2000,
      horizonMin: 240,
      tp1Pct: 58.4,
      tp2Pct: 34.2,
      slPct: 36.1,
      neitherPct: 5.5,
      avgR: 0.34,
      verdict: 'FAVORABLE',
    },
  };
  const msg = formatTelegramMessage(s);
  assert.match(msg, /Time Machine \(2,000 replays\)/);
  assert.match(msg, /TP1 58\.4% · TP2 34\.2% · SL 36\.1% · Avg \+0\.34R \(<b>FAVORABLE<\/b>\)/);
});
