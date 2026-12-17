import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLearningProfile } from '../src/learner.ts';
import type { StructureSignalItem } from '../src/structureSignals.ts';

const makeSig = (over: Partial<StructureSignalItem>): StructureSignalItem => ({
  id: '1-LIQUIDITY_SWEEP-BUY',
  time: 1000,
  side: 'BUY',
  trigger: 'LIQUIDITY_SWEEP',
  label: 'Sweep ↑ Reversal',
  entry: 3670,
  stopLoss: 3666,
  tp1: 3674,
  tp2: 3677.2,
  rr: 1.8,
  slDistance: 4,
  confidence: 76,
  reasons: ['test'],
  outcome: 'SL',
  ...over,
});

test('buildLearningProfile widens SL wick shield after quick-wick SLs and penalizes counter-trend SLs', () => {
  const lp = buildLearningProfile(
    [
      { sig: makeSig({ side: 'BUY', outcome: 'SL' }), entryIdx: 10, closedIdx: 11, h1TrendAtEntry: 'UP' },
      { sig: makeSig({ side: 'SELL', trigger: 'OB_REJECTION', outcome: 'SL' }), entryIdx: 15, closedIdx: 20, h1TrendAtEntry: 'UP' },
    ],
    [],
    1,
  );
  assert.equal(lp.slReviewed, 2);
  assert.equal(lp.blockedByLearning, 1);
  assert.ok(lp.extraSlAtrBuffer >= 0.25, 'expected extra SL wick buffer after 1-bar quick-wick SL');
  assert.ok(lp.counterTrendPenalty >= 8, 'expected counter-trend penalty after SELL against 1H UP hit SL');
  assert.ok(lp.mistakes.length === 2);
  assert.ok(lp.activeRules.length >= 2);
});

test('buildLearningProfile penalizes consecutive SLs on the same pattern and boosts proven streaks', () => {
  const lp = buildLearningProfile(
    [
      { sig: makeSig({ side: 'BUY', trigger: 'ENGULFING_BOS', outcome: 'SL' }), entryIdx: 10, closedIdx: 14, h1TrendAtEntry: 'UP' },
      { sig: makeSig({ side: 'BUY', trigger: 'ENGULFING_BOS', outcome: 'SL' }), entryIdx: 20, closedIdx: 25, h1TrendAtEntry: 'UP' },
      { sig: makeSig({ side: 'SELL', trigger: 'OB_REJECTION', outcome: 'TP2' }), entryIdx: 30, closedIdx: 36, h1TrendAtEntry: 'DOWN' },
      { sig: makeSig({ side: 'SELL', trigger: 'OB_REJECTION', outcome: 'TP2' }), entryIdx: 40, closedIdx: 45, h1TrendAtEntry: 'DOWN' },
    ],
    [],
  );
  assert.equal(lp.patternAdjustments['BUY:ENGULFING_BOS'], -12);
  assert.equal(lp.patternAdjustments['SELL:OB_REJECTION'], 4);
});
