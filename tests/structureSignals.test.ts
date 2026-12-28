import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYahooChart } from '../src/feed/yahoo.ts';
import { analyzeCandleSignals } from '../src/structureSignals.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureJson = JSON.parse(readFileSync(join(here, 'fixtures', 'yahoo-gc-5m.json'), 'utf8'));
const { candles: realM5 } = parseYahooChart(fixtureJson);

test('analyzeCandleSignals detects multiple recent candle-structure signals with valid geometry on real M5 bars', () => {
  const res = analyzeCandleSignals(realM5, { timeframe: '5m', h1Trend: 'UP' });
  assert.equal(res.timeframe, '5m');
  assert.ok(['BUY', 'SELL', 'WAIT'].includes(res.action));
  assert.ok(res.reasons.length >= 1);
  assert.ok(res.recentSignals.length >= 1, 'expected at least 1 recent candle-structure signal');

  for (const s of res.recentSignals) {
    if (s.side === 'BUY') {
      assert.ok(s.stopLoss < s.entry && s.entry < s.tp1 && s.tp1 < s.tp2, 'invalid BUY geometry');
    } else {
      assert.ok(s.stopLoss > s.entry && s.entry > s.tp1 && s.tp1 > s.tp2, 'invalid SELL geometry');
    }
    assert.ok(['OPEN', 'TP1', 'TP2', 'BE', 'SL'].includes(s.outcome ?? 'OPEN'));
    assert.ok(s.confidence >= 74, `expected high-conviction >= 74%, got ${s.confidence}`);
  }
  // Strict one-by-one rule: at most 1 signal can be active (OPEN or TP1) at a time
  const activeCount = res.recentSignals.filter((s) => s.outcome === 'OPEN' || s.outcome === 'TP1').length;
  assert.ok(activeCount <= 1, `expected at most 1 active signal, got ${activeCount}`);
});

test('analyzeCandleSignals handles short candle arrays gracefully', () => {
  const res = analyzeCandleSignals(realM5.slice(0, 10), { timeframe: '15m' });
  assert.equal(res.action, 'WAIT');
  assert.equal(res.activeSetup, null);
  assert.deepEqual(res.recentSignals, []);
});

test('analyzeCandleSignals preserves historical completed trades without retroactive look-ahead erasure', () => {
  // Find a sub-slice of realM5 that produces at least one completed (TP2/BE/SL) signal
  const sliceA = realM5.slice(0, 320);
  const resA = analyzeCandleSignals(sliceA, { timeframe: '5m' });
  const completedA = resA.recentSignals.filter((s) => s.outcome === 'TP2' || s.outcome === 'BE' || s.outcome === 'SL');
  assert.ok(completedA.length >= 1, 'expected at least 1 completed signal in sliceA');
  const target = completedA[completedA.length - 1]!;

  // Advance 25 bars forward (inside the 180-bar scan window) — even if price later mitigates the zone,
  // causal tracking must preserve the exact historical signal ID and outcome without erasing it!
  const sliceB = realM5.slice(0, 345);
  const resB = analyzeCandleSignals(sliceB, { timeframe: '5m' });
  const match = resB.recentSignals.find((s) => s.id === target.id);
  assert.ok(match, `historical signal ${target.id} (${target.outcome}) must not be retroactively erased`);
  assert.equal(match.outcome, target.outcome);
});


test('external current trend snapshots cannot repaint historical entries', () => {
  const up = analyzeCandleSignals(realM5, { timeframe: '5m', h1Trend: 'UP', m15Trend: 'UP' });
  const down = analyzeCandleSignals(realM5, { timeframe: '5m', h1Trend: 'DOWN', m15Trend: 'DOWN' });
  assert.deepEqual(up.recentSignals, down.recentSignals);
});
