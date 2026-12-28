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

test('buildLearningProfile keeps adjustments neutral with insufficient evidence', () => {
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
  assert.equal(lp.extraSlAtrBuffer, 0);
  assert.equal(lp.counterTrendPenalty, 0);
  assert.ok(lp.mistakes.length === 2);
  assert.ok(lp.activeRules.length >= 1);
});

test('buildLearningProfile does not adapt to two wins or two losses', () => {
  const lp = buildLearningProfile(
    [
      { sig: makeSig({ side: 'BUY', trigger: 'ENGULFING_BOS', outcome: 'SL' }), entryIdx: 10, closedIdx: 14, h1TrendAtEntry: 'UP' },
      { sig: makeSig({ side: 'BUY', trigger: 'ENGULFING_BOS', outcome: 'SL' }), entryIdx: 20, closedIdx: 25, h1TrendAtEntry: 'UP' },
      { sig: makeSig({ side: 'SELL', trigger: 'OB_REJECTION', outcome: 'TP2' }), entryIdx: 30, closedIdx: 36, h1TrendAtEntry: 'DOWN' },
      { sig: makeSig({ side: 'SELL', trigger: 'OB_REJECTION', outcome: 'TP2' }), entryIdx: 40, closedIdx: 45, h1TrendAtEntry: 'DOWN' },
    ],
    [],
  );
  assert.equal(lp.patternAdjustments['BUY:ENGULFING_BOS'], undefined);
  assert.equal(lp.patternAdjustments['SELL:OB_REJECTION'], undefined);
});

 test('learner applies penalties with sufficient history and ages out old losses', () => {
  const losses = Array.from({ length: 8 }, (_, i) => ({
    sig: makeSig({ outcome: 'SL' }), entryIdx: i * 4, closedIdx: i * 4 + 3,
    h1TrendAtEntry: 'DOWN' as const,
  }));
  const profile = buildLearningProfile(losses, []);
  assert.equal(profile.patternAdjustments['BUY:LIQUIDITY_SWEEP'], -12);
  assert.equal(profile.counterTrendPenalty, 8);
  assert.equal(profile.extraSlAtrBuffer, 0);
  const wins = Array.from({ length: 50 }, (_, i) => ({
    sig: makeSig({ outcome: 'TP2' }), entryIdx: 100 + i * 4, closedIdx: 103 + i * 4,
    h1TrendAtEntry: 'UP' as const,
  }));
  const recovered = buildLearningProfile([...losses, ...wins], []);
  assert.equal(recovered.tradesReviewed, 50);
  assert.equal(recovered.counterTrendPenalty, 0);
  assert.deepEqual(recovered.patternAdjustments, {});
 });
