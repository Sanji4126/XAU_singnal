import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDailyRiskTracker, positionSize, trackSignalOnTick } from '../src/risk.ts';
import { RISK } from './helpers.ts';
import { NY, zonedTimeToMs } from '../src/time.ts';
import type { TrackedSignal } from '../src/types.ts';

describe('risk', () => {
  it('positionSize computes exact lot math and overRisk flag', () => {
    // $1000 * 0.5% = $5 risk, SL = $5 -> 5 * 100 = $500/lot -> 5 / 500 = 0.01 lots
    const s1 = positionSize(3700, 3695, 5, RISK);
    assert.equal(s1.lots, 0.01);
    assert.equal(s1.riskUsd, 5);
    assert.equal(s1.slDistance, 5);
    assert.equal(s1.slPoints, 500);
    assert.equal(s1.overRisk, false);

    // $50 risk, SL = $2 -> $200/lot -> 0.25 lots
    const s2 = positionSize(3700, 3698, 50, RISK);
    assert.equal(s2.lots, 0.25);
    assert.equal(s2.riskUsd, 50);
    assert.equal(s2.overRisk, false);

    // $5 risk, SL = $10 -> minLot 0.01 risks $10 > $5 -> overRisk=true
    const s3 = positionSize(3700, 3690, 5, RISK);
    assert.equal(s3.lots, 0.01);
    assert.equal(s3.riskUsd, 10);
    assert.equal(s3.overRisk, true);
  });

  it('DailyRiskTracker halves risk after 2 losses, locks on maxConsecutiveLosses and dailyLossLimitPct, resets at 17:00 NY', () => {
    const tracker = createDailyRiskTracker(RISK);
    const t1 = zonedTimeToMs('2026-12-15', '10:00', NY);

    assert.equal(tracker.state(t1).riskPctNow, 0.5);
    tracker.recordSignal('ASIAN_SWEEP', t1);
    tracker.recordOutcome(-1, 5, t1);
    assert.equal(tracker.state(t1).consecutiveLosses, 1);
    assert.equal(tracker.state(t1).riskPctNow, 0.5);

    // BE does not reset or increment consecutiveLosses
    tracker.recordOutcome(0, 5, t1);
    assert.equal(tracker.state(t1).consecutiveLosses, 1);

    tracker.recordOutcome(-1, 5, t1);
    assert.equal(tracker.state(t1).consecutiveLosses, 2);
    assert.equal(tracker.state(t1).riskPctNow, 0.25);
    assert.equal(tracker.state(t1).locked, false);

    tracker.recordOutcome(-1, 5, t1);
    assert.equal(tracker.state(t1).locked, true);

    // After 17:00 NY -> new trading day, unlocked
    const nextDay = zonedTimeToMs('2026-12-15', '17:05', NY);
    assert.equal(tracker.state(nextDay).locked, false);
    assert.equal(tracker.state(nextDay).consecutiveLosses, 0);
    assert.equal(tracker.state(nextDay).usedSetups.length, 0);
  });

  it('trackSignalOnTick transitions OPEN -> TP1 -> BE / TP2, SL, and EXPIRED on day roll', () => {
    const t0 = zonedTimeToMs('2026-12-15', '09:00', NY);
    const base: TrackedSignal = {
      id: 'sig-1',
      time: t0,
      symbol: 'XAUUSD',
      side: 'BUY',
      setup: 'NY_ORB',
      entry: 3700,
      stopLoss: 3695,
      tp1: 3705,
      tp2: 3710,
      takeProfit: 3710,
      rr: 2,
      slDistance: 5,
      slPoints: 500,
      lots: 0.01,
      riskUsd: 5,
      riskPct: 0.5,
      confidence: 75,
      reasons: [],
      timeframe: '5m',
      regime: 'TRENDING',
      adx: 30,
      session: 'OVERLAP',
      dxy: 'CONFIRMS',
      feed: 'spot',
      priceSource: 'spot',
      spread: null,
      warnings: [],
      expiresAt: t0 + 1_800_000,
      status: 'OPEN',
      resultR: 0,
      updatedAt: t0,
    };

    assert.equal(trackSignalOnTick(base, 3702, t0 + 60_000, RISK), null);

    const tp1 = trackSignalOnTick(base, 3705, t0 + 120_000, RISK);
    assert.ok(tp1);
    assert.equal(tp1.status, 'TP1');
    assert.equal(tp1.stopLoss, 3700);
    assert.equal(tp1.resultR, 0.5);

    const be = trackSignalOnTick(tp1, 3700, t0 + 180_000, RISK);
    assert.ok(be);
    assert.equal(be.status, 'BE');
    assert.equal(be.resultR, 0.5);

    const tp2 = trackSignalOnTick(tp1, 3710, t0 + 180_000, RISK);
    assert.ok(tp2);
    assert.equal(tp2.status, 'TP2');
    assert.equal(tp2.resultR, 1.5);

    const sl = trackSignalOnTick(base, 3695, t0 + 120_000, RISK);
    assert.ok(sl);
    assert.equal(sl.status, 'SL');
    assert.equal(sl.resultR, -1);

    const exp = trackSignalOnTick(base, 3701, zonedTimeToMs('2026-12-15', '17:05', NY), RISK);
    assert.ok(exp);
    assert.equal(exp.status, 'EXPIRED');
    assert.equal(exp.resultR, 0);
  });
});
