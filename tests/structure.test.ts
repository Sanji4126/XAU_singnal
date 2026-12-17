import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYahooChart } from '../src/feed/yahoo.ts';
import { analyzeStructure } from '../src/structure.ts';
import { answerCopilotQuestion } from '../src/assistant.ts';
import type { AppState } from '../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureJson = JSON.parse(readFileSync(join(here, 'fixtures', 'yahoo-gc-5m.json'), 'utf8'));
const { candles: realM5 } = parseYahooChart(fixtureJson);

test('analyzeStructure detects Order Blocks, 24H range, and candle tags on real M5 bars', () => {
  const t0 = performance.now();
  const s = analyzeStructure(realM5);
  const dt = performance.now() - t0;

  assert.ok(dt < 50, `expected < 50ms, took ${dt.toFixed(1)}ms`);
  assert.ok(s.range24h && s.range24h.high > s.range24h.low);
  assert.ok(s.orderBlocks.length >= 1, 'expected at least 1 active Order Block');
  assert.ok(s.tags.length >= 1, 'expected at least 1 candle structure tag');
  assert.ok(s.summary.length > 0);
});

test('analyzeStructure handles short candle arrays safely', () => {
  const s = analyzeStructure(realM5.slice(0, 5));
  assert.deepEqual(s.orderBlocks, []);
  assert.equal(s.nearestAbove, null);
  assert.equal(s.nearestBelow, null);
});

test('answerCopilotQuestion responds cleanly to !ob, !levels, !scalp, !news, and !guide', () => {
  const structure = analyzeStructure(realM5);
  const last = realM5[realM5.length - 1]!;
  const state: AppState = {
    feed: 'spot',
    priceSource: 'spot',
    hasRealSpread: false,
    connected: true,
    symbol: 'XAUUSDc',
    timeframe: '5m',
    lastTick: { time: last.time, bid: last.close - 0.25, ask: last.close + 0.25, price: last.close, spread: 0.5 },
    candles: realM5.slice(-200),
    context: {
      time: last.time,
      indicators: {
        time: last.time,
        close: last.close,
        atr: 4.5,
        atrM15: 7.2,
        adx: 30,
        plusDi: 28,
        minusDi: 14,
        rsi: 56,
        ema50H1: last.close - 10,
        h1Trend: 'UP',
        m15Trend: 'UP',
      },
      levels: {
        asianHigh: last.close + 12,
        asianLow: last.close - 15,
        asianDayKey: '2026-12-17',
        orHigh: null,
        orLow: null,
        orDayKey: null,
        vwap: last.close - 2,
        vwapUpper1: null,
        vwapLower1: null,
        vwapUpper2: null,
        vwapLower2: null,
        vwapAnchor: null,
        vwapAnchorTime: null,
        pdh: last.close + 20,
        pdl: last.close - 25,
      },
      regime: { state: 'TRENDING', adx: 30, atrM15: 7.2, atrRatio: 1.1, note: 'trending' },
      dxy: null,
      dxyVerdictLong: 'NEUTRAL',
      dxyVerdictShort: 'NEUTRAL',
      guard: {
        allowed: true,
        reasons: [],
        warnings: [],
        session: 'LONDON',
        rollover: false,
        weekend: false,
        news: { locked: false, active: null, next: null, minutesToNext: null, source: 'live', stale: false },
        spread: 0.5,
        spreadOk: true,
        daily: { dayKey: '2026-12-17', pnlR: 0, pnlUsd: 0, wins: 0, losses: 0, consecutiveLosses: 0, riskPctNow: 1, locked: false, usedSetups: [] },
      },
      structure,
    },
    signals: [],
    risk: { accountBalance: 10, riskPct: 1, pointSize: 0.01, contractSize: 1 },
    warnings: [],
    historyLoaded: true,
    structure,
  };

  for (const cmd of ['!ob', '!levels', '!scalp', '!news', '!guide']) {
    const r = answerCopilotQuestion(cmd, state);
    assert.ok(r.title.length > 0, `expected title for ${cmd}`);
    assert.ok(r.bullets.length >= 2, `expected bullets for ${cmd}`);
  }
});
