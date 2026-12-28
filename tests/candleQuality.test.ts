import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessCandleQuality } from '../src/candleQuality.ts';
import type { Candle } from '../src/types.ts';

const bars = (): Candle[] => Array.from({ length: 11 }, (_, i) => ({
  time: i * 300000, open: 2000 + i, high: 2001.2 + i,
  low: 1999.8 + i, close: 2001 + i, volume: 10,
}));
test('quality accepts directional candles and ignores future candles', () => {
  const input = bars();
  const result = assessCandleQuality(input, 10, 'BUY', 2, true, 300000);
  assert.equal(result.allowed, true);
  assert.deepEqual(assessCandleQuality([...input, { ...input[0], close: 1 }], 10, 'BUY', 2, true, 300000), result);
});
test('quality rejects exhaustion, weak closes, invalid data and feed gaps', () => {
  const input = bars();
  assert.equal(assessCandleQuality(input, 10, 'SELL', 2, true, 300000).allowed, false);
  assert.equal(assessCandleQuality(input, 10, 'BUY', 0.1, true, 300000).allowed, false);
  input[10].time += 300000;
  assert.equal(assessCandleQuality(input, 10, 'BUY', 2, true, 300000).allowed, false);
  input[10].close = NaN;
  assert.equal(assessCandleQuality(input, 10, 'BUY', 2, true, 300000).allowed, false);
});
test('quality rejects choppy continuation while allowing a directional reversal candle', () => {
  const input = bars().map((b, i) => ({ ...b, open: 2000, close: i % 2 ? 1999 : 2001, high: 2001.2, low: 1998.8 }));
  assert.equal(assessCandleQuality(input, 10, 'BUY', 2, true, 300000).allowed, false);
  assert.equal(assessCandleQuality(input, 10, 'BUY', 2, false, 300000).allowed, true);
});
