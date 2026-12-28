import type { Candle, RiskConfig, Side, SignalStatus } from './types.ts';
import type { CandleSignalItem } from './structureSignals.ts';
import { positionSize } from './risk.ts';

const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;

export function checkStructureEntry(
  setup: CandleSignalItem, entry: number, balance: number, risk: RiskConfig,
  spread = 0.25, minRR = 1.5,
) {
  const direction = setup.side === 'BUY' ? 1 : -1;
  const distance = direction * (entry - setup.stopLoss);
  const first = direction * (setup.tp1 - entry);
  const final = direction * (setup.tp2 - entry);
  const budget = balance * risk.riskPct / 100;
  const reject = (reason: string) => ({ allowed: false as const, reason });
  if (![entry, distance, first, final, spread, budget].every(Number.isFinite) ||
      entry <= 0 || distance <= 0 || first <= 0 || final <= first || spread < 0) {
    return reject('Quote outside the entry range');
  }
  if (direction * (setup.entry - entry) >= setup.slDistance * 0.85) {
    return reject('Quote too close to the original stop');
  }
  const netRR = (final - spread) / (distance + spread);
  if (netRR < minRR) return reject(`After costs, TP2 offers ${netRR.toFixed(2)}R. Minimum ${minRR}R`);
  // Include the round-trip cost in the loss budget while preserving the chart stop.
  const sizing = positionSize(entry, setup.stopLoss - direction * spread, budget, risk);
  if (sizing.overRisk || sizing.lots * risk.contractSize * (distance + spread) > budget + 1e-8) {
    return reject('Minimum lot exceeds the risk budget including spread');
  }
  return { allowed: true as const, sizing, netRR, entry, spread };
}

export interface StructurePaperPosition {
  id: string;
  label: string;
  side: Side;
  openedAt: number;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  initialLots: number;
  remainingLots: number;
  spreadCostUsd: number;
  tp1Hit: boolean;
  realizedPnlUsd: number;
  floatingPnlUsd: number;
  lastPrice: number;
}

export interface StructurePaperTrade {
  id: string;
  label: string;
  side: Side;
  openedAt: number;
  closedAt: number;
  entry: number;
  exitPrice: number;
  lots: number;
  status: 'TP2' | 'BE' | 'SL';
  pnlUsd: number;
  balanceAfter: number;
}

export interface StructurePaperSnapshot {
  dayKey: string;
  startBalance: number;
  balance: number;
  floatingPnlUsd: number;
  equity: number;
  netProfitUsd: number;
  netProfitPct: number;
  todayPnlUsd: number;
  tradesCount: number;
  wins: number;
  losses: number;
  winRatePct: number;
  startedAt: number;
  openPosition: StructurePaperPosition | null;
  todayTrades: StructurePaperTrade[];
}

export interface StructurePaperTracker {
  onLiveSetup(setup: CandleSignalItem | null, now: number, price?: number, cost?: number, riskPct?: number): void;
  onTick(price: number, now: number): void;
  snapshot(now?: number): StructurePaperSnapshot;
  reset(startBalance?: number, now?: number): StructurePaperSnapshot;
}

/** Local GMT+7 calendar day key (YYYY-MM-DD) so 1-day duration matches the user's day. */
export function localDayKeyGmt7(ms: number): string {
  const d = new Date(ms + 7 * 3600_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function calcPnl(side: Side, entry: number, price: number, lots: number, cs: number): number {
  const diff = side === 'BUY' ? price - entry : entry - price;
  return r2(diff * lots * cs);
}

/**
 * 100% live forward-only 1-day $20 paper tracker for /analyzer signals.
 * NEVER backfills historical past candles — only records signals that fire live after startedAt today.
 */
export function createStructurePaperTracker(opts: {
  startBalance?: number;
  risk: RiskConfig;
  defaultSpreadUsd?: number;
  minRR?: number;
  now?: () => number;
}): StructurePaperTracker {
  const nowFn = opts.now ?? (() => Date.now());
  const defaultStart = r2(opts.startBalance ?? 20);
  const cs = opts.risk.contractSize > 0 ? opts.risk.contractSize : 1;
  const spread = opts.defaultSpreadUsd ?? 0.25;
  const tp1Frac = opts.risk.tp1ClosePct / 100;

  let dayKey = localDayKeyGmt7(nowFn());
  let startBalance = defaultStart;
  let balance = defaultStart;
  let dayStartBalance = defaultStart;
  let wins = 0;
  let losses = 0;
  let startedAt = nowFn();
  let openPosition: StructurePaperPosition | null = null;
  let todayTrades: StructurePaperTrade[] = [];
  const seenIds = new Set<string>();

  const fullReset = (newBal: number, now: number): void => {
    dayKey = localDayKeyGmt7(now);
    startBalance = r2(newBal);
    balance = r2(newBal);
    dayStartBalance = r2(newBal);
    wins = 0;
    losses = 0;
    startedAt = now;
    openPosition = null;
    todayTrades = [];
    seenIds.clear();
  };

  /**
   * On a new day (GMT+7): KEEP the real running balance & open position (never resets $20!),
   * and ONLY clear the 1-day trade record list + daily win/loss counters.
   */
  const ensureSameDay = (now: number): void => {
    const k = localDayKeyGmt7(now);
    if (k !== dayKey) {
      dayKey = k;
      dayStartBalance = balance;
      wins = 0;
      losses = 0;
      todayTrades = [];
    }
  };

  const buildSnapshot = (now: number): StructurePaperSnapshot => {
    ensureSameDay(now);
    const floatingPnlUsd = openPosition ? openPosition.floatingPnlUsd : 0;
    const equity = r2(balance + floatingPnlUsd);
    const netProfitUsd = r2(equity - startBalance);
    const netProfitPct = startBalance > 0 ? r2((netProfitUsd / startBalance) * 100) : 0;
    const todayPnlUsd = r2(equity - dayStartBalance);
    const tradesCount = todayTrades.length;
    const winRatePct = tradesCount > 0 ? r2((wins / tradesCount) * 100) : 0;
    return {
      dayKey,
      startBalance,
      balance,
      floatingPnlUsd,
      equity,
      netProfitUsd,
      netProfitPct,
      todayPnlUsd,
      tradesCount,
      wins,
      losses,
      winRatePct,
      startedAt,
      openPosition: openPosition ? { ...openPosition } : null,
      todayTrades: todayTrades.map((t) => ({ ...t })),
    };
  };

  return {
    onLiveSetup(setup: CandleSignalItem | null, now: number, price?: number, cost = spread, riskPct = opts.risk.riskPct): void {
      ensureSameDay(now);
      if (!setup) return;
      // Only accept brand-new live OPEN signals whose candle closed AFTER startedAt (never backfill past history)
      if (setup.outcome !== 'OPEN') return;
      if (setup.time > now || now - setup.time > 10 * 60_000) return;
      if (setup.time < startedAt - 5 * 60_000) {
        seenIds.add(setup.id);
        return;
      }
      if (seenIds.has(setup.id)) return;
      if (openPosition) return; // strict 1 live trade at a time
      if (balance <= 0.1) return;

      const entry = price ?? setup.entry;
      const decision = checkStructureEntry(setup, entry, balance, { ...opts.risk, riskPct }, cost, opts.minRR);
      if (!decision.allowed) return;
      const sizing = decision.sizing;
      seenIds.add(setup.id);
      const spreadCostUsd = r2(cost * sizing.lots * cs);

      balance = r2(balance - spreadCostUsd);
      openPosition = {
        id: setup.id,
        label: setup.label,
        side: setup.side,
        openedAt: now,
        entry,
        stopLoss: setup.stopLoss,
        tp1: setup.tp1,
        tp2: setup.tp2,
        initialLots: sizing.lots,
        remainingLots: sizing.lots,
        spreadCostUsd,
        tp1Hit: false,
        realizedPnlUsd: r2(-spreadCostUsd),
        floatingPnlUsd: 0,
        lastPrice: entry,
      };
    },

    onTick(price: number, now: number): void {
      ensureSameDay(now);
      if (!openPosition || !Number.isFinite(price)) return;

      const pos = openPosition;
      pos.lastPrice = price;

      const hitSL = pos.side === 'BUY' ? price <= pos.stopLoss : price >= pos.stopLoss;
      const hitTP2 = pos.side === 'BUY' ? price >= pos.tp2 : price <= pos.tp2;
      const hitTP1 = !pos.tp1Hit && (pos.side === 'BUY' ? price >= pos.tp1 : price <= pos.tp1);

      if (hitSL) {
        const exitPrice = pos.stopLoss;
        const legPnl = calcPnl(pos.side, pos.entry, exitPrice, pos.remainingLots, cs);
        const totalPnl = r2(pos.realizedPnlUsd + legPnl);
        balance = r2(balance + legPnl);
        const status: 'BE' | 'SL' = pos.tp1Hit ? 'BE' : 'SL';
        if (totalPnl > 0) wins += 1;
        else if (totalPnl < 0) losses += 1;
        todayTrades.unshift({
          id: pos.id,
          label: pos.label,
          side: pos.side,
          openedAt: pos.openedAt,
          closedAt: now,
          entry: pos.entry,
          exitPrice: r2(exitPrice),
          lots: pos.initialLots,
          status,
          pnlUsd: totalPnl,
          balanceAfter: balance,
        });
        openPosition = null;
        return;
      }

      if (hitTP2) {
        let legPnl = 0;
        if (!pos.tp1Hit) {
          const l1 = r3(pos.initialLots * tp1Frac);
          const l2 = Math.max(0, r3(pos.initialLots - l1));
          legPnl = r2(calcPnl(pos.side, pos.entry, pos.tp1, l1, cs) + calcPnl(pos.side, pos.entry, pos.tp2, l2, cs));
        } else {
          legPnl = calcPnl(pos.side, pos.entry, pos.tp2, pos.remainingLots, cs);
        }
        const totalPnl = r2(pos.realizedPnlUsd + legPnl);
        balance = r2(balance + legPnl);
        if (totalPnl > 0) wins += 1;
        else if (totalPnl < 0) losses += 1;
        todayTrades.unshift({
          id: pos.id,
          label: pos.label,
          side: pos.side,
          openedAt: pos.openedAt,
          closedAt: now,
          entry: pos.entry,
          exitPrice: r2(pos.tp2),
          lots: pos.initialLots,
          status: 'TP2',
          pnlUsd: totalPnl,
          balanceAfter: balance,
        });
        openPosition = null;
        return;
      }

      if (hitTP1) {
        const closeLots = r3(pos.initialLots * tp1Frac);
        const partialPnl = calcPnl(pos.side, pos.entry, pos.tp1, closeLots, cs);
        pos.tp1Hit = true;
        pos.remainingLots = Math.max(0, r3(pos.initialLots - closeLots));
        pos.stopLoss = pos.entry; // move SL to breakeven
        pos.realizedPnlUsd = r2(pos.realizedPnlUsd + partialPnl);
        balance = r2(balance + partialPnl);
      }

      pos.floatingPnlUsd = calcPnl(pos.side, pos.entry, price, pos.remainingLots, cs);
    },

    snapshot(now?: number): StructurePaperSnapshot {
      return buildSnapshot(now ?? nowFn());
    },

    reset(startBal?: number, now?: number): StructurePaperSnapshot {
      fullReset(startBal ?? defaultStart, now ?? nowFn());
      return buildSnapshot(now ?? nowFn());
    },
  };
}
