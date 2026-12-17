import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGuards } from '../src/guards.ts';
import { RISK } from './helpers.ts';
import { NY, zonedTimeToMs } from '../src/time.ts';
import type { DailyRiskState, NewsStatus } from '../src/types.ts';

const cleanNews: NewsStatus = {
  locked: false,
  active: null,
  next: null,
  minutesToNext: null,
  source: 'live',
  stale: false,
};

const cleanDaily: DailyRiskState = {
  dayKey: '2026-12-15',
  signals: 0,
  wins: 0,
  losses: 0,
  consecutiveLosses: 0,
  pnlR: 0,
  pnlUsd: 0,
  locked: false,
  lockReason: null,
  riskPctNow: 0.5,
  usedSetups: [],
};

describe('guards', () => {
  it('allows trading during open NY session when all checks pass', () => {
    const now = zonedTimeToMs('2026-12-15', '10:00', NY);
    const g = evaluateGuards({
      now,
      tick: { time: now, bid: 3700, ask: 3700.2, price: 3700.1, spread: 0.2 },
      hasRealSpread: true,
      priceSource: 'spot',
      news: cleanNews,
      daily: cleanDaily,
      risk: RISK,
      dxy: null,
      dxyEnabled: false,
      historyLoaded: true,
    });
    assert.equal(g.allowed, true);
    assert.equal(g.reasons.length, 0);
    assert.equal(g.warnings.length, 0);
  });

  it('blocks on weekend, rollover, news lock, daily lock, high spread, and warm-up', () => {
    const sat = zonedTimeToMs('2026-12-19', '12:00', NY);
    assert.equal(
      evaluateGuards({
        now: sat,
        tick: null,
        hasRealSpread: false,
        priceSource: 'spot',
        news: cleanNews,
        daily: cleanDaily,
        risk: RISK,
        dxy: null,
        dxyEnabled: false,
        historyLoaded: true,
      }).allowed,
      false,
    );

    const rollover = zonedTimeToMs('2026-12-15', '17:00', NY);
    assert.equal(
      evaluateGuards({
        now: rollover,
        tick: null,
        hasRealSpread: false,
        priceSource: 'spot',
        news: cleanNews,
        daily: cleanDaily,
        risk: RISK,
        dxy: null,
        dxyEnabled: false,
        historyLoaded: true,
      }).rollover,
      true,
    );

    const open = zonedTimeToMs('2026-12-15', '10:00', NY);
    const wideSpread = evaluateGuards({
      now: open,
      tick: { time: open, bid: 3700, ask: 3700.8, price: 3700.4, spread: 0.8 },
      hasRealSpread: true,
      priceSource: 'spot',
      news: { ...cleanNews, locked: true, active: { time: open, title: 'CPI', currency: 'USD', impact: 'High' } },
      daily: { ...cleanDaily, locked: true, lockReason: 'Daily loss' },
      risk: RISK,
      dxy: null,
      dxyEnabled: false,
      historyLoaded: false,
    });
    assert.equal(wideSpread.allowed, false);
    assert.equal(wideSpread.spreadOk, false);
    assert.ok(wideSpread.reasons.length >= 4);
  });

  it('emits non-blocking warnings for unknown spread, sim/futures, stale news/dxy, decoupled dxy', () => {
    const open = zonedTimeToMs('2026-12-15', '10:00', NY);
    const g = evaluateGuards({
      now: open,
      tick: { time: open, bid: 3700, ask: 3700, price: 3700, spread: null },
      hasRealSpread: false,
      priceSource: 'futures',
      news: { ...cleanNews, source: 'none', stale: true },
      daily: cleanDaily,
      risk: RISK,
      dxy: { time: open, price: 105, sma20: 105, bias: 'FLAT', corr: -0.2, decoupled: true, stale: true },
      dxyEnabled: true,
      historyLoaded: true,
    });
    assert.equal(g.allowed, true);
    assert.ok(g.warnings.length >= 4);
  });
});
