import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RiskConfig, SetupName, Side, SignalStatus, TrackedSignal } from './types.ts';
import { positionSize } from './risk.ts';

const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;

export interface PaperPosition {
  signalId: string;
  setup: SetupName;
  side: Side;
  openedAt: number;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  initialLots: number;
  remainingLots: number;
  riskUsd: number;
  spreadCostUsd: number;
  tp1Hit: boolean;
  realizedPnlUsd: number;
  floatingPnlUsd: number;
  lastPrice: number;
}

export interface PaperClosedTrade {
  signalId: string;
  setup: SetupName;
  side: Side;
  openedAt: number;
  closedAt: number;
  entry: number;
  exitPrice: number;
  lots: number;
  status: SignalStatus;
  resultR: number;
  pnlUsd: number;
  balanceAfter: number;
}

export interface PaperAccountSnapshot {
  startBalance: number;
  balance: number;
  floatingPnlUsd: number;
  equity: number;
  netProfitUsd: number;
  netProfitPct: number;
  peakEquity: number;
  maxDrawdownPct: number;
  totalTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  profitFactor: number;
  startedAt: number;
  updatedAt: number;
  openPositions: PaperPosition[];
  closedTrades: PaperClosedTrade[];
}

interface PersistedPaperState {
  startBalance: number;
  balance: number;
  peakEquity: number;
  maxDrawdownPct: number;
  wins: number;
  losses: number;
  breakevens: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  startedAt: number;
  updatedAt: number;
  openPositions: PaperPosition[];
  closedTrades: PaperClosedTrade[];
}

export interface PaperAccount {
  onSignal(sig: TrackedSignal): void;
  onTick(price: number, now: number): void;
  onSignalUpdate(sig: TrackedSignal, currentPrice?: number): void;
  snapshot(): PaperAccountSnapshot;
  reset(startBalance?: number, now?: number): PaperAccountSnapshot;
}

export interface PaperAccountOptions {
  startBalance?: number;
  risk: RiskConfig;
  filePath?: string | null;
  defaultSpreadUsd?: number;
  now?: () => number;
}

const MAX_CLOSED_HISTORY = 100;

function calcUnrealizedUsd(
  side: Side,
  entry: number,
  price: number,
  lots: number,
  contractSize: number,
): number {
  const diff = side === 'BUY' ? price - entry : entry - price;
  return r2(diff * lots * contractSize);
}

export function createPaperAccount(opts: PaperAccountOptions): PaperAccount {
  const nowFn = opts.now ?? (() => Date.now());
  const defaultSpread = opts.defaultSpreadUsd ?? 0.25;
  const contractSize = opts.risk.contractSize > 0 ? opts.risk.contractSize : 1;
  const tp1CloseFrac = Math.min(0.9, Math.max(0.1, (opts.risk.tp1ClosePct ?? 50) / 100));

  const makeFresh = (startBal: number, ts: number): PersistedPaperState => ({
    startBalance: r2(startBal),
    balance: r2(startBal),
    peakEquity: r2(startBal),
    maxDrawdownPct: 0,
    wins: 0,
    losses: 0,
    breakevens: 0,
    grossProfitUsd: 0,
    grossLossUsd: 0,
    startedAt: ts,
    updatedAt: ts,
    openPositions: [],
    closedTrades: [],
  });

  let state: PersistedPaperState = makeFresh(opts.startBalance ?? 20, nowFn());

  // Load persisted state if file exists
  if (opts.filePath && existsSync(opts.filePath)) {
    try {
      const raw = JSON.parse(readFileSync(opts.filePath, 'utf8')) as Partial<PersistedPaperState>;
      if (typeof raw.startBalance === 'number' && typeof raw.balance === 'number' && Number.isFinite(raw.balance)) {
        state = {
          ...makeFresh(raw.startBalance, raw.startedAt ?? nowFn()),
          ...raw,
          openPositions: Array.isArray(raw.openPositions) ? raw.openPositions : [],
          closedTrades: Array.isArray(raw.closedTrades) ? raw.closedTrades.slice(0, MAX_CLOSED_HISTORY) : [],
        };
      }
    } catch {
      // ignore corrupted file, start fresh
    }
  }

  const persist = (): void => {
    if (!opts.filePath) return;
    try {
      mkdirSync(dirname(opts.filePath), { recursive: true });
      writeFileSync(opts.filePath, JSON.stringify(state, null, 2), 'utf8');
    } catch {
      // never crash trading engine on disk errors
    }
  };

  const updateDrawdown = (): void => {
    const floating = state.openPositions.reduce((sum, p) => sum + p.floatingPnlUsd, 0);
    const equity = r2(state.balance + floating);
    if (equity > state.peakEquity) state.peakEquity = equity;
    if (state.peakEquity > 0) {
      const ddPct = r2(((state.peakEquity - equity) / state.peakEquity) * 100);
      if (ddPct > state.maxDrawdownPct) state.maxDrawdownPct = ddPct;
    }
  };

  const buildSnapshot = (): PaperAccountSnapshot => {
    const floatingPnlUsd = r2(state.openPositions.reduce((sum, p) => sum + p.floatingPnlUsd, 0));
    const equity = r2(state.balance + floatingPnlUsd);
    const netProfitUsd = r2(equity - state.startBalance);
    const netProfitPct = state.startBalance > 0 ? r2((netProfitUsd / state.startBalance) * 100) : 0;
    const totalTrades = state.wins + state.losses + state.breakevens;
    const decided = state.wins + state.losses;
    const winRatePct = decided > 0 ? r2((state.wins / decided) * 100) : 0;
    const profitFactor =
      state.grossLossUsd > 0
        ? r2(state.grossProfitUsd / state.grossLossUsd)
        : state.grossProfitUsd > 0
          ? 99
          : 0;

    return {
      startBalance: state.startBalance,
      balance: state.balance,
      floatingPnlUsd,
      equity,
      netProfitUsd,
      netProfitPct,
      peakEquity: state.peakEquity,
      maxDrawdownPct: state.maxDrawdownPct,
      totalTrades,
      wins: state.wins,
      losses: state.losses,
      breakevens: state.breakevens,
      winRatePct,
      profitFactor,
      startedAt: state.startedAt,
      updatedAt: state.updatedAt,
      openPositions: state.openPositions.map((p) => ({ ...p })),
      closedTrades: state.closedTrades.map((t) => ({ ...t })),
    };
  };

  return {
    onSignal(sig: TrackedSignal): void {
      if (sig.status !== 'OPEN') return;
      if (state.openPositions.some((p) => p.signalId === sig.id)) return;
      if (state.balance <= 0.1) return; // account depleted

      // Size based on CURRENT paper balance (compounding!)
      const riskPct = sig.riskPct > 0 ? sig.riskPct : opts.risk.riskPct;
      const targetRiskUsd = r2((state.balance * riskPct) / 100);
      const sizing = positionSize(sig.entry, sig.stopLoss, targetRiskUsd, opts.risk);
      const spread = sig.spread !== null && sig.spread > 0 ? sig.spread : defaultSpread;
      const spreadCostUsd = r2(spread * sizing.lots * contractSize);

      const pos: PaperPosition = {
        signalId: sig.id,
        setup: sig.setup,
        side: sig.side,
        openedAt: sig.time,
        entry: sig.entry,
        stopLoss: sig.stopLoss,
        tp1: sig.tp1,
        tp2: sig.tp2,
        initialLots: sizing.lots,
        remainingLots: sizing.lots,
        riskUsd: sizing.riskUsd,
        spreadCostUsd,
        tp1Hit: false,
        realizedPnlUsd: r2(-spreadCostUsd),
        floatingPnlUsd: r2(-spreadCostUsd),
        lastPrice: sig.entry,
      };

      state.balance = r2(state.balance - spreadCostUsd);
      state.openPositions.push(pos);
      state.updatedAt = nowFn();
      updateDrawdown();
      persist();
    },

    onTick(price: number, now: number): void {
      if (state.openPositions.length === 0 || !Number.isFinite(price)) return;
      for (const pos of state.openPositions) {
        pos.lastPrice = price;
        pos.floatingPnlUsd = calcUnrealizedUsd(pos.side, pos.entry, price, pos.remainingLots, contractSize);
      }
      state.updatedAt = now;
      updateDrawdown();
    },

    onSignalUpdate(sig: TrackedSignal, currentPrice?: number): void {
      const idx = state.openPositions.findIndex((p) => p.signalId === sig.id);
      if (idx === -1) return;
      const pos = state.openPositions[idx]!;
      const now = sig.updatedAt || nowFn();

      if (sig.status === 'TP1' && !pos.tp1Hit) {
        // Close partial (e.g. 50%) at TP1 and move SL to entry (BE)
        const closeLots = r3(pos.initialLots * tp1CloseFrac);
        const partialPnl = calcUnrealizedUsd(pos.side, pos.entry, pos.tp1, closeLots, contractSize);
        pos.tp1Hit = true;
        pos.remainingLots = Math.max(0, r3(pos.initialLots - closeLots));
        pos.stopLoss = pos.entry;
        pos.realizedPnlUsd = r2(pos.realizedPnlUsd + partialPnl);
        state.balance = r2(state.balance + partialPnl);
        const px = currentPrice ?? pos.tp1;
        pos.lastPrice = px;
        pos.floatingPnlUsd = calcUnrealizedUsd(pos.side, pos.entry, px, pos.remainingLots, contractSize);
        state.updatedAt = now;
        updateDrawdown();
        persist();
        return;
      }

      if (sig.status === 'TP2' || sig.status === 'SL' || sig.status === 'BE' || sig.status === 'EXPIRED') {
        let exitPrice = pos.lastPrice;
        if (sig.status === 'TP2') exitPrice = pos.tp2;
        else if (sig.status === 'SL') exitPrice = pos.stopLoss;
        else if (sig.status === 'BE') exitPrice = pos.entry;
        else if (currentPrice !== undefined && Number.isFinite(currentPrice)) exitPrice = currentPrice;

        // If TP2 hit straight from OPEN (gap/fast move), close full position at TP2 (or TP1+TP2 split)
        let finalLegPnl = 0;
        if (sig.status === 'TP2' && !pos.tp1Hit) {
          const leg1Lots = r3(pos.initialLots * tp1CloseFrac);
          const leg2Lots = Math.max(0, r3(pos.initialLots - leg1Lots));
          const p1 = calcUnrealizedUsd(pos.side, pos.entry, pos.tp1, leg1Lots, contractSize);
          const p2 = calcUnrealizedUsd(pos.side, pos.entry, pos.tp2, leg2Lots, contractSize);
          finalLegPnl = r2(p1 + p2);
        } else {
          finalLegPnl = calcUnrealizedUsd(pos.side, pos.entry, exitPrice, pos.remainingLots, contractSize);
        }

        const totalTradePnl = r2(pos.realizedPnlUsd + finalLegPnl);
        state.balance = r2(state.balance + finalLegPnl);
        state.openPositions.splice(idx, 1);

        if (totalTradePnl > 0.005) {
          state.wins += 1;
          state.grossProfitUsd = r2(state.grossProfitUsd + totalTradePnl);
        } else if (totalTradePnl < -0.005) {
          state.losses += 1;
          state.grossLossUsd = r2(state.grossLossUsd + Math.abs(totalTradePnl));
        } else {
          state.breakevens += 1;
        }

        state.closedTrades.unshift({
          signalId: pos.signalId,
          setup: pos.setup,
          side: pos.side,
          openedAt: pos.openedAt,
          closedAt: now,
          entry: pos.entry,
          exitPrice: r2(exitPrice),
          lots: pos.initialLots,
          status: sig.status,
          resultR: sig.resultR,
          pnlUsd: totalTradePnl,
          balanceAfter: state.balance,
        });
        if (state.closedTrades.length > MAX_CLOSED_HISTORY) {
          state.closedTrades.length = MAX_CLOSED_HISTORY;
        }

        state.updatedAt = now;
        updateDrawdown();
        persist();
      }
    },

    snapshot(): PaperAccountSnapshot {
      return buildSnapshot();
    },

    reset(startBalance?: number, now?: number): PaperAccountSnapshot {
      state = makeFresh(startBalance ?? opts.startBalance ?? 20, now ?? nowFn());
      persist();
      return buildSnapshot();
    },
  };
}

export function formatPaperAccountTelegram(snap: PaperAccountSnapshot): string {
  const sign = snap.netProfitUsd >= 0 ? '+' : '';
  const icon = snap.netProfitUsd > 0 ? '📈' : snap.netProfitUsd < 0 ? '📉' : '💰';
  const lines = [
    `${icon} <b>$20 Paper Trading Account (Live Auto-Sim)</b>`,
    `Start: <b>$${snap.startBalance.toFixed(2)}</b> → Equity: <b>$${snap.equity.toFixed(2)}</b>`,
    `Net Profit: <b>${sign}$${snap.netProfitUsd.toFixed(2)} (${sign}${snap.netProfitPct.toFixed(1)}%)</b>`,
    `Cash Balance: $${snap.balance.toFixed(2)} · Floating: ${snap.floatingPnlUsd >= 0 ? '+' : ''}$${snap.floatingPnlUsd.toFixed(2)}`,
    `Record: <b>${snap.wins}W / ${snap.losses}L</b>${snap.breakevens ? ` / ${snap.breakevens}BE` : ''} · Win Rate: <b>${snap.winRatePct.toFixed(1)}%</b> · PF: ${snap.profitFactor.toFixed(2)}`,
    `Max Drawdown: -${snap.maxDrawdownPct.toFixed(1)}%`,
  ];

  if (snap.openPositions.length > 0) {
    lines.push('');
    lines.push('<b>Open Paper Trade:</b>');
    for (const p of snap.openPositions) {
      const fSign = p.floatingPnlUsd >= 0 ? '+' : '';
      lines.push(
        `• ${p.side} ${p.setup} (${p.remainingLots.toFixed(2)} lots @ ${p.entry.toFixed(2)}) · ${fSign}$${p.floatingPnlUsd.toFixed(2)}${p.tp1Hit ? ' [TP1 locked]' : ''}`,
      );
    }
  }

  if (snap.closedTrades.length > 0) {
    lines.push('');
    lines.push('<b>Last Closed Paper Trades:</b>');
    for (const t of snap.closedTrades.slice(0, 5)) {
      const tSign = t.pnlUsd >= 0 ? '+' : '';
      const badge = t.pnlUsd > 0 ? '✅' : t.pnlUsd < 0 ? '❌' : '⚪';
      lines.push(
        `${badge} ${t.side} ${t.setup} → <b>${t.status}</b> (${tSign}$${t.pnlUsd.toFixed(2)} · Bal $${t.balanceAfter.toFixed(2)})`,
      );
    }
  } else if (snap.openPositions.length === 0) {
    lines.push('');
    lines.push('<i>Waiting for the next live bot signal to auto-trade...</i>');
  }

  lines.push('');
  lines.push('<i>Send /paper reset to restart at $20.00. Virtual paper test only.</i>');
  return lines.join('\n');
}
