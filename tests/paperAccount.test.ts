import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperAccount, formatPaperAccountTelegram } from '../src/paperAccount.ts';
import { DEFAULT_RISK } from '../src/config.ts';
import type { RiskConfig, TrackedSignal } from '../src/types.ts';

const CENT_RISK: RiskConfig = {
  ...DEFAULT_RISK,
  accountBalance: 20,
  riskPct: 1,
  contractSize: 1, // Exness Standard Cent XAUUSDc
  minLot: 0.01,
  maxLot: 20,
  volumeStep: 0.01,
  tp1ClosePct: 50,
};

function makeSignal(overrides: Partial<TrackedSignal> = {}): TrackedSignal {
  return {
    id: 'sig-1',
    time: 1_700_000_000_000,
    symbol: 'XAUUSDc',
    setup: 'EMA_SCALP',
    side: 'BUY',
    entry: 3680.0,
    stopLoss: 3676.0, // $4 SL
    tp1: 3684.0, // +1R ($4)
    tp2: 3688.0, // +2R ($8)
    takeProfit: 3688.0,
    rr: 2.0,
    slDistance: 4.0,
    slPoints: 400,
    lots: 0.05,
    riskUsd: 0.2,
    riskPct: 1,
    confidence: 82,
    reasons: ['Trend pullback'],
    timeframe: '5m',
    regime: 'TRENDING',
    adx: 32,
    session: 'NY',
    dxy: 'CONFIRMS',
    feed: 'spot',
    priceSource: 'spot',
    spread: 0.2,
    warnings: [],
    expiresAt: 1_700_000_900_000,
    status: 'OPEN',
    resultR: 0,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('paperAccount ($20 virtual auto-trader)', () => {
  it('opens on signal, updates live floating P&L, books TP1 + TP2 profit, and compounds balance', () => {
    const acc = createPaperAccount({ startBalance: 20, risk: CENT_RISK, now: () => 1_700_000_000_000 });
    assert.equal(acc.snapshot().balance, 20);
    assert.equal(acc.snapshot().equity, 20);

    const sig = makeSignal();
    acc.onSignal(sig);
    let snap = acc.snapshot();
    assert.equal(snap.openPositions.length, 1);
    assert.equal(snap.openPositions[0]!.initialLots, 0.05); // $0.20 risk / ($4 SL * 1) = 0.05 lots
    assert.equal(snap.openPositions[0]!.spreadCostUsd, 0.01); // 0.05 * $0.20 = $0.01
    assert.equal(snap.balance, 19.99);

    // Tick moves up +$2 → 0.05 * $2 = +$0.10 floating
    acc.onTick(3682.0, 1_700_000_060_000);
    snap = acc.snapshot();
    assert.equal(snap.floatingPnlUsd, 0.1);
    assert.equal(snap.equity, 20.09);

    // TP1 hit at 3684 → closes 50% (0.025 lots * $4 = +$0.10), moves SL to entry
    acc.onSignalUpdate({ ...sig, status: 'TP1', resultR: 0.5, updatedAt: 1_700_000_120_000 }, 3684.0);
    snap = acc.snapshot();
    assert.equal(snap.openPositions.length, 1);
    assert.equal(snap.openPositions[0]!.tp1Hit, true);
    assert.equal(snap.openPositions[0]!.stopLoss, 3680.0);
    assert.equal(snap.balance, 20.09); // 19.99 + 0.10

    // TP2 hit at 3688 → closes remaining 0.025 lots * $8 = +$0.20 → total trade PnL = +$0.29 (after $0.01 spread)
    acc.onSignalUpdate({ ...sig, status: 'TP2', resultR: 1.5, updatedAt: 1_700_000_240_000 }, 3688.0);
    snap = acc.snapshot();
    assert.equal(snap.openPositions.length, 0);
    assert.equal(snap.closedTrades.length, 1);
    assert.equal(snap.wins, 1);
    assert.equal(snap.losses, 0);
    assert.equal(snap.winRatePct, 100);
    assert.equal(snap.balance, 20.29);
    assert.equal(snap.netProfitUsd, 0.29);
    assert.equal(snap.closedTrades[0]!.pnlUsd, 0.29);
  });

  it('tracks SL loss, drawdown, persistence to disk, reset, and Telegram HTML formatting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paper-test-'));
    const file = join(dir, 'paper.json');
    try {
      const acc = createPaperAccount({ startBalance: 20, risk: CENT_RISK, filePath: file });
      const sig = makeSignal({ id: 'sig-sl', side: 'SELL', entry: 3680, stopLoss: 3684, tp1: 3676, tp2: 3672 });
      acc.onSignal(sig);
      acc.onSignalUpdate({ ...sig, status: 'SL', resultR: -1, updatedAt: 1_700_000_300_000 }, 3684);

      const snap = acc.snapshot();
      assert.equal(snap.losses, 1);
      assert.equal(snap.balance, 19.79); // -$0.20 SL - $0.01 spread
      assert.ok(snap.maxDrawdownPct > 0);

      // Reload from disk
      const acc2 = createPaperAccount({ startBalance: 20, risk: CENT_RISK, filePath: file });
      assert.equal(acc2.snapshot().balance, 19.79);
      assert.equal(acc2.snapshot().closedTrades.length, 1);

      const html = formatPaperAccountTelegram(acc2.snapshot());
      assert.ok(html.includes('$20 Paper Trading Account'));
      assert.ok(html.includes('$19.79'));

      // Reset back to $20.00
      const resetSnap = acc2.reset(20);
      assert.equal(resetSnap.balance, 20);
      assert.equal(resetSnap.closedTrades.length, 0);
      assert.equal(resetSnap.losses, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
