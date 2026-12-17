import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSignalBus } from '../src/signalBus.ts';
import type { TrackedSignal } from '../src/types.ts';

function makeSig(id: string, status: TrackedSignal['status'] = 'OPEN'): TrackedSignal {
  return {
    id,
    time: 1000,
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
    expiresAt: 2000,
    status,
    resultR: 0,
    updatedAt: 1000,
  };
}

describe('signalBus', () => {
  it('publishes newest-first, caps history, isolates listener errors, and replaces in place', () => {
    const bus = createSignalBus(2);
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    const unsub = bus.subscribe((s) => seen.push(s.id));

    bus.publish(makeSig('a'));
    bus.publish(makeSig('b'));
    bus.publish(makeSig('c'));

    assert.deepEqual(seen, ['a', 'b', 'c']);
    assert.deepEqual(
      bus.history().map((s) => s.id),
      ['c', 'b'],
    );

    bus.replace(makeSig('b', 'TP1'));
    assert.equal(bus.history()[1].status, 'TP1');
    assert.equal(seen.length, 3); // replace does not re-emit publish

    unsub();
  });
});
