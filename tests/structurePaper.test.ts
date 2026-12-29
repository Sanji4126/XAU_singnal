import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkStructureEntry, createStructurePaperTracker, STRUCTURE_STOP_PAUSE_MS } from '../src/structurePaper.ts';
import { DEFAULT_RISK } from '../src/config.ts';
import type { CandleSignalItem } from '../src/structureSignals.ts';

const RISK = { ...DEFAULT_RISK, accountBalance: 20, riskPct: 1, contractSize: 1, minLot: 0.01 };

function makeSetup(overrides: Partial<CandleSignalItem> = {}): CandleSignalItem {
  return {
    id: 'm5-1',
    time: 1_797_823_000_000,
    side: 'BUY',
    label: 'Sweep ↑ Reversal',
    confidence: 78,
    entry: 3650.0,
    stopLoss: 3646.0,
    tp1: 3654.0,
    tp2: 3657.2,
    slDistance: 4.0,
    rr: 1.8,
    outcome: 'OPEN',
    reasons: ['Swept low'],
    ...overrides,
  };
}

describe('structurePaper (live forward-only 1-day $20 tracker)', () => {
  it('ignores old historical signals and records only real live signals that fire today', () => {
    const t0 = Date.parse('2026-12-21T03:00:00Z'); // 10:00 GMT+7
    const tracker = createStructurePaperTracker({ startBalance: 20, risk: RISK, now: () => t0 });

    // Historical candle from 2 hours before start -> MUST be ignored
    tracker.onLiveSetup(makeSetup({ id: 'old-1', time: t0 - 2 * 3600_000 }), t0);
    assert.equal(tracker.snapshot(t0).tradesCount, 0);
    assert.equal(tracker.snapshot(t0).openPosition, null);
    assert.equal(tracker.snapshot(t0).balance, 20);

    // Real live signal fires now -> opens 1 position
    tracker.onLiveSetup(makeSetup({ id: 'live-1', time: t0 }), t0);
    assert.ok(tracker.snapshot(t0).openPosition);
    assert.equal(tracker.snapshot(t0).tradesCount, 0);

    // Price hits TP1 (3654) then TP2 (3657.2) -> records 1 real trade!
    tracker.onTick(3654.0, t0 + 60_000);
    assert.equal(tracker.snapshot(t0 + 60_000).openPosition?.tp1Hit, true);
    tracker.onTick(3657.2, t0 + 120_000);
    const snap = tracker.snapshot(t0 + 120_000);
    assert.equal(snap.openPosition, null);
    assert.equal(snap.tradesCount, 1);
    assert.equal(snap.wins, 1);
    assert.ok(snap.balance > 20);
  });

  it('keeps running balance across days (never resets $20) while clearing only the 1-day trade record', () => {
    const day1 = Date.parse('2026-12-21T10:00:00Z'); // Dec 21 17:00 GMT+7
    const day2 = Date.parse('2026-12-21T17:05:00Z'); // Dec 22 00:05 GMT+7
    const tracker = createStructurePaperTracker({ startBalance: 20, risk: RISK, now: () => day1 });

    tracker.onLiveSetup(makeSetup({ id: 'd1-1', time: day1 }), day1);
    tracker.onTick(3646.0, day1 + 60_000); // SL
    const endDay1Bal = tracker.snapshot(day1 + 60_000).balance;
    assert.ok(endDay1Bal < 20);
    assert.equal(tracker.snapshot(day1 + 60_000).tradesCount, 1);
    assert.equal(tracker.snapshot(day1 + 60_000).losses, 1);

    // Next day -> balance CARRIES OVER (no reset!), ONLY the 1-day trade list resets to 0!
    const snap2 = tracker.snapshot(day2);
    assert.equal(snap2.balance, endDay1Bal);
    assert.equal(snap2.tradesCount, 0);
    assert.equal(snap2.losses, 0);
    assert.equal(snap2.todayTrades.length, 0);
  });
  it('uses the current entry and charges spread once in opening equity', () => {
    const now = Date.parse('2026-12-21T03:00:00Z');
    const tracker = createStructurePaperTracker({ startBalance: 20, risk: RISK, now: () => now });
    tracker.onLiveSetup(makeSetup({ time: now }), now, 3650.1);
    const state = tracker.snapshot(now);
    assert.equal(state.openPosition?.entry, 3650.1);
    assert.equal(state.equity, state.balance);
  });
  it('rejects stale entries, chased targets and unaffordable minimum lots', () => {
    const now = Date.parse('2026-12-21T03:00:00Z');
    const tracker = createStructurePaperTracker({ risk: RISK, now: () => now });
    tracker.onLiveSetup(makeSetup({ time: now }), now, 3655);
    assert.equal(tracker.snapshot(now).openPosition, null);
    tracker.onLiveSetup(makeSetup({ time: now }), now + 900000, 3650);
    assert.equal(tracker.snapshot(now).openPosition, null);
    const small = createStructurePaperTracker({ startBalance: 1, risk: RISK, now: () => now });
    small.onLiveSetup(makeSetup({ time: now }), now, 3650);
    assert.equal(small.snapshot(now).openPosition, null);
  });

});

it('checks net reward, adverse moves and round-trip cost for both sides', () => {
  const buy = makeSetup();
  const sell = makeSetup({ side: 'SELL', stopLoss: 3654, tp1: 3646, tp2: 3642.8 });
  for (const setup of [buy, sell]) {
    const direction = setup.side === 'BUY' ? 1 : -1;
    const live = checkStructureEntry(setup, 3650, 20, RISK);
    assert.ok(live.allowed);
    assert.equal(live.sizing.lots, 0.04);
    assert.equal(checkStructureEntry(setup, 3650, 20, RISK, 0.6).allowed, false);
    assert.equal(checkStructureEntry(setup, 3650 - direction * 1.9, 20, RISK).allowed, true);
    assert.equal(checkStructureEntry(setup, 3650 - direction * 2, 20, RISK).allowed, false);
    assert.equal(checkStructureEntry(setup, 3650 - direction * 3.6, 20, RISK).allowed, false);
    assert.equal(checkStructureEntry(setup, 3650, 4, RISK).allowed, false);
  }
});

it('pauses after two full stops in the same day, even with a winner between them', () => {
  const start = Date.parse('2026-12-21T03:00:00Z');
  const tracker = createStructurePaperTracker({ risk: RISK, now: () => start, stopPauseThreshold: 2 });
  const open = (id: string, time: number) => tracker.onLiveSetup(makeSetup({ id, time }), time, 3650);
  open('first', start);
  tracker.onTick(3651, start + 1000);
  tracker.onTick(3646, start + 2000);
  assert.equal(tracker.snapshot(start + 2000).todayTrades[0]?.bestR, 0.25);
  open('winner', start + 3000);
  tracker.onTick(3657.2, start + 4000);
  open('second', start + 5000);
  tracker.onTick(3646, start + 6000);
  open('blocked', start + 7000);
  const paused = tracker.snapshot(start + 7000);
  assert.equal(paused.stopLosses, 2);
  assert.equal(paused.openPosition, null);
  assert.match(paused.entryLock ?? '', /2 stop-loss/);
  const resume = start + 6000 + STRUCTURE_STOP_PAUSE_MS;
  open('after-pause', resume);
  assert.equal(tracker.snapshot(resume).entryLock, null);
  assert.equal(tracker.snapshot(resume).openPosition?.id, 'after-pause');
  tracker.onTick(3657.2, resume + 1000);
  const nextDay = start + 24 * 3600_000;
  open('new-day', nextDay);
  assert.equal(tracker.snapshot(nextDay).entryLock, null);
  assert.equal(tracker.snapshot(nextDay).openPosition?.id, 'new-day');
});

it('keeps the configured paper loss lock active after the stop cooldown would expire', () => {
  const start = Date.parse('2026-12-21T03:00:00Z');
  const tracker = createStructurePaperTracker({
    risk: { ...RISK, dailyLossLimitPct: 0.5 }, now: () => start, stopPauseThreshold: 2,
  });
  tracker.onLiveSetup(makeSetup({ time: start }), start, 3650);
  tracker.onTick(3646, start + 1000);
  const later = start + 2 * STRUCTURE_STOP_PAUSE_MS;
  tracker.onLiveSetup(makeSetup({ id: 'later', time: later }), later, 3650);
  const snapshot = tracker.snapshot(later);
  assert.equal(snapshot.stopLosses, 1);
  assert.equal(snapshot.openPosition, null);
  assert.match(snapshot.entryLock ?? '', /daily paper loss limit/i);
});
