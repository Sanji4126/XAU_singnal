import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGatekeeper } from '../src/gatekeeper.ts';
import { buildEdgeScorecard } from '../src/scorecard.ts';
import { parseYahooChart } from '../src/feed/yahoo.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureJson = JSON.parse(readFileSync(join(here, 'fixtures', 'yahoo-gc-5m.json'), 'utf8'));
const { candles: realM5 } = parseYahooChart(fixtureJson);

test('evaluateGatekeeper returns TAKE for strong 5-pillar alignment', () => {
  const v = evaluateGatekeeper({
    side: 'BUY',
    entry: 3675,
    slDistance: 4,
    rr: 2.0,
    confidence: 82,
    h1Trend: 'UP',
    m15Trend: 'UP',
    session: 'OVERLAP',
    dxy: 'CONFIRMS',
    newsLocked: false,
    timeMachine: {
      replays: 2000,
      horizonMin: 240,
      tp1Pct: 60,
      tp2Pct: 38,
      slPct: 35,
      neitherPct: 5,
      avgR: 0.35,
      verdict: 'FAVORABLE',
    },
    structure: null,
  });
  assert.equal(v.action, 'TAKE');
  assert.ok(v.score >= 85, `expected score >= 85, got ${v.score}`);
  assert.equal(v.pillars.length, 5);
});

test('evaluateGatekeeper forces SKIP when Time Machine is UNFAVORABLE or newsLocked', () => {
  const badTm = evaluateGatekeeper({
    side: 'SELL',
    entry: 3675,
    slDistance: 4,
    rr: 2.0,
    confidence: 85,
    h1Trend: 'DOWN',
    m15Trend: 'DOWN',
    session: 'LONDON',
    dxy: 'CONFIRMS',
    newsLocked: false,
    timeMachine: {
      replays: 2000,
      horizonMin: 240,
      tp1Pct: 25,
      tp2Pct: 12,
      slPct: 70,
      neitherPct: 5,
      avgR: -0.4,
      verdict: 'UNFAVORABLE',
    },
    structure: null,
  });
  assert.equal(badTm.action, 'SKIP');

  const locked = evaluateGatekeeper({
    side: 'BUY',
    entry: 3675,
    slDistance: 4,
    rr: 2.0,
    confidence: 85,
    h1Trend: 'UP',
    m15Trend: 'UP',
    session: 'OVERLAP',
    dxy: 'CONFIRMS',
    newsLocked: true,
    timeMachine: null,
    structure: null,
  });
  assert.equal(locked.action, 'SKIP');
});

test('buildEdgeScorecard grades all 6 setups on real M5 Gold fixture', () => {
  const sc = buildEdgeScorecard(realM5);
  assert.equal(sc.bars, realM5.length);
  assert.equal(sc.setups.length, 6);
  assert.ok(sc.recommendation.length > 0);
  assert.ok(sc.winRatePct >= 0 && sc.winRatePct <= 100);
});
