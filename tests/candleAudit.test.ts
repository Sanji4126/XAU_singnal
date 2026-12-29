import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditCandleSignals } from '../src/candleAudit.ts';
import { parseYahooChart } from '../src/feed/yahoo.ts';
import { localDayKeyGmt7, STRUCTURE_STOP_PAUSE_MS } from '../src/structurePaper.ts';
const candles = parseYahooChart(JSON.parse(readFileSync('tests/fixtures/yahoo-gc-5m.json', 'utf8'))).candles;

test('forward audit preserves earlier outcomes and separates unresolved positions', () => {
  const early = auditCandleSignals(candles.slice(0, 400));
  const full = auditCandleSignals(candles);
  assert.ok(early.closed > 0);
  assert.deepEqual(full.results.slice(0, early.closed), early.results);
  assert.equal(full.issued, full.closed + full.unresolved);
});
test('execution costs reduce replay returns without changing signal selection', () => {
  const free = auditCandleSignals(candles.slice(0, 400), 0);
  const paid = auditCandleSignals(candles.slice(0, 400), 0.3);
  assert.equal(paid.closed, free.closed);
  assert.ok(paid.totalR < free.totalR);
  assert.throws(() => auditCandleSignals(candles, -1));
});

test('v2 uses the cost-aware quote gate and respects the cooldown after a full stop', () => {
  const options = { profile: 'v2', netEntryCheck: true, stopPauseThreshold: 1 } as const;
  const report = auditCandleSignals(candles, 0.3, false, [], options);
  const exits = report.results.filter((trade) => trade.outcome === 'SL');
  assert.ok(exits.length > 0);
  assert.equal(report.stopLosses, exits.length);
  for (const stop of exits) {
    const day = localDayKeyGmt7(stop.exitTime - 300_000);
    assert.ok(report.results.every(({ entryTime }) => {
      return localDayKeyGmt7(entryTime) !== day || entryTime < stop.exitTime ||
        entryTime >= stop.exitTime + STRUCTURE_STOP_PAUSE_MS;
    }));
  }
  assert.equal(auditCandleSignals(candles, 20, false, [], options).issued, 0);
});
