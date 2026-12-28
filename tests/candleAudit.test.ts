import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { auditCandleSignals } from '../src/candleAudit.ts';
import { parseYahooChart } from '../src/feed/yahoo.ts';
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
