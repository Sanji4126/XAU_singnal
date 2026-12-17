import type { DailyRiskState, RiskConfig, SetupName, TrackedSignal } from './types.ts';
import { tradingDayKey } from './time.ts';

const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r4 = (x: number): number => Math.round(x * 10000) / 10000;

export function positionSize(
  entry: number,
  stopLoss: number,
  riskUsd: number,
  risk: RiskConfig,
): { lots: number; riskUsd: number; slDistance: number; slPoints: number; overRisk: boolean } {
  const slDistance = r2(Math.abs(entry - stopLoss));
  const slPoints = risk.pointSize > 0 ? Math.round(slDistance / risk.pointSize) : 0;
  const dollarPerLot = slDistance * risk.contractSize;

  if (dollarPerLot <= 0) {
    return {
      lots: risk.minLot,
      riskUsd: 0,
      slDistance,
      slPoints,
      overRisk: false,
    };
  }

  const rawLots = riskUsd / dollarPerLot;
  const step = risk.volumeStep > 0 ? risk.volumeStep : 0.01;
  const stepped = r4(Math.floor(rawLots / step + 1e-9) * step);
  const lots = Math.max(risk.minLot, Math.min(risk.maxLot, stepped));
  const actualRiskUsd = r2(lots * dollarPerLot);
  const minLotRisk = risk.minLot * dollarPerLot;
  const overRisk = minLotRisk > riskUsd + 1e-9;

  return {
    lots,
    riskUsd: actualRiskUsd,
    slDistance,
    slPoints,
    overRisk,
  };
}

export interface DailyRiskTracker {
  state(now: number): DailyRiskState;
  recordSignal(setup: SetupName, now: number): void;
  recordOutcome(resultR: number, riskUsd: number, now: number): void;
}

export function createDailyRiskTracker(risk: RiskConfig): DailyRiskTracker {
  let dayKey = '';
  let signals = 0;
  let wins = 0;
  let losses = 0;
  let consecutiveLosses = 0;
  let pnlR = 0;
  let pnlUsd = 0;
  let usedSetups: SetupName[] = [];

  const ensureDay = (now: number): void => {
    const k = tradingDayKey(now);
    if (k !== dayKey) {
      dayKey = k;
      signals = 0;
      wins = 0;
      losses = 0;
      consecutiveLosses = 0;
      pnlR = 0;
      pnlUsd = 0;
      usedSetups = [];
    }
  };

  return {
    state(now: number): DailyRiskState {
      ensureDay(now);
      const lossLimit = -risk.accountBalance * (risk.dailyLossLimitPct / 100);
      let locked = false;
      let lockReason: string | null = null;
      if (pnlUsd <= lossLimit) {
        locked = true;
        lockReason = `Daily loss limit (${risk.dailyLossLimitPct}%) reached`;
      } else if (consecutiveLosses >= risk.maxConsecutiveLosses) {
        locked = true;
        lockReason = `Max consecutive losses (${risk.maxConsecutiveLosses}) reached`;
      }
      const riskPctNow = consecutiveLosses >= risk.halveRiskAfterLosses ? risk.riskPct / 2 : risk.riskPct;
      return {
        dayKey,
        signals,
        wins,
        losses,
        consecutiveLosses,
        pnlR,
        pnlUsd,
        locked,
        lockReason,
        riskPctNow,
        usedSetups: usedSetups.slice(),
      };
    },
    recordSignal(setup: SetupName, now: number): void {
      ensureDay(now);
      signals += 1;
      if (!usedSetups.includes(setup)) usedSetups.push(setup);
    },
    recordOutcome(resultR: number, riskUsd: number, now: number): void {
      ensureDay(now);
      pnlR = r3(pnlR + resultR);
      pnlUsd = r2(pnlUsd + resultR * riskUsd);
      if (Math.abs(resultR) < 0.05) {
        // breakeven counts as neither win nor loss
        return;
      }
      if (resultR > 0) {
        wins += 1;
        consecutiveLosses = 0;
      } else {
        losses += 1;
        consecutiveLosses += 1;
      }
    },
  };
}

/**
 * Virtual signal outcome tracker on each incoming tick.
 * Returns a NEW TrackedSignal when status/result changes, else null.
 */
export function trackSignalOnTick(
  sig: TrackedSignal,
  price: number,
  now: number,
  risk: RiskConfig,
): TrackedSignal | null {
  if (sig.status !== 'OPEN' && sig.status !== 'TP1') return null;

  // Trading-day roll expires OPEN (0R) or TP1 (keeps partial p*r1)
  if (tradingDayKey(now) !== tradingDayKey(sig.time)) {
    return {
      ...sig,
      status: 'EXPIRED',
      resultR: sig.status === 'TP1' ? sig.resultR : 0,
      updatedAt: now,
    };
  }

  const slDist = sig.slDistance > 0 ? sig.slDistance : Math.abs(sig.entry - sig.stopLoss);
  const r1 = slDist > 0 ? Math.abs(sig.tp1 - sig.entry) / slDist : 0;
  const p = risk.tp1ClosePct / 100;

  if (sig.status === 'OPEN') {
    const hitSL = sig.side === 'BUY' ? price <= sig.stopLoss : price >= sig.stopLoss;
    if (hitSL) {
      return { ...sig, status: 'SL', resultR: -1, updatedAt: now };
    }
    const hitTP2 = sig.side === 'BUY' ? price >= sig.tp2 : price <= sig.tp2;
    if (hitTP2) {
      return {
        ...sig,
        status: 'TP2',
        stopLoss: sig.entry,
        resultR: r3(p * r1 + (1 - p) * sig.rr),
        updatedAt: now,
      };
    }
    const hitTP1 = sig.side === 'BUY' ? price >= sig.tp1 : price <= sig.tp1;
    if (hitTP1) {
      return {
        ...sig,
        status: 'TP1',
        stopLoss: sig.entry,
        resultR: r3(p * r1),
        updatedAt: now,
      };
    }
    return null;
  }

  // sig.status === 'TP1' (SL has already moved to entry)
  const hitBE = sig.side === 'BUY' ? price <= sig.entry : price >= sig.entry;
  if (hitBE) {
    return {
      ...sig,
      status: 'BE',
      resultR: r3(p * r1),
      updatedAt: now,
    };
  }
  const hitTP2 = sig.side === 'BUY' ? price >= sig.tp2 : price <= sig.tp2;
  if (hitTP2) {
    return {
      ...sig,
      status: 'TP2',
      resultR: r3(p * r1 + (1 - p) * sig.rr),
      updatedAt: now,
    };
  }
  return null;
}
