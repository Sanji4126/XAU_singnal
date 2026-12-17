import type { Candle, RiskConfig, SetupName, StrategyConfig } from './types.ts';
import { backtest } from './backtest.ts';
import { DEFAULT_RISK, DEFAULT_STRATEGY } from './config.ts';

export interface SetupScore {
  setup: SetupName;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  avgR: number;
  totalR: number;
  status: 'PROVEN_EDGE' | 'NEUTRAL' | 'UNDERPERFORMING' | 'NO_DATA';
}

export interface EdgeScorecard {
  generatedAt: number;
  bars: number;
  daysCovered: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  totalR: number;
  maxDrawdownR: number;
  setups: SetupScore[];
  recommendation: string;
}

const ALL_SETUPS: SetupName[] = [
  'ASIAN_SWEEP',
  'NY_ORB',
  'VWAP_PULLBACK',
  'ASIA_PULLBACK',
  'PDH_PDL_SWEEP',
  'EMA_SCALP',
];

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * Runs the real adverse-spread backtest engine on M5 candles and grades every setup
 * by Win Rate, Profit Factor, Avg R, and Total R so the trader only trusts proven edges.
 */
export function buildEdgeScorecard(
  m5: Candle[],
  cfg: StrategyConfig = DEFAULT_STRATEGY,
  risk: RiskConfig = DEFAULT_RISK,
  opts: { spreadUsd?: number; slippageUsd?: number } = {},
): EdgeScorecard {
  const res = backtest(m5, cfg, risk, {
    spreadUsd: opts.spreadUsd ?? 0.25,
    slippageUsd: opts.slippageUsd ?? 0.05,
  });

  const daysCovered =
    m5.length >= 2 ? Math.max(1, Math.round((m5[m5.length - 1]!.time - m5[0]!.time) / 86_400_000)) : 0;

  let grossProfit = 0;
  let grossLoss = 0;
  for (const t of res.trades) {
    if (t.resultR > 0) grossProfit += t.resultR;
    else if (t.resultR < 0) grossLoss += Math.abs(t.resultR);
  }
  const overallPF = grossLoss > 0 ? r2(grossProfit / grossLoss) : grossProfit > 0 ? 9.99 : 0;

  const setups: SetupScore[] = ALL_SETUPS.map((name) => {
    const list = res.trades.filter((t) => t.setup === name);
    let w = 0;
    let l = 0;
    let gp = 0;
    let gl = 0;
    let sumR = 0;
    for (const t of list) {
      sumR += t.resultR;
      if (t.resultR > 0) {
        w++;
        gp += t.resultR;
      } else if (t.resultR < 0) {
        l++;
        gl += Math.abs(t.resultR);
      }
    }
    const decided = w + l;
    const winRatePct = decided > 0 ? r1((w / decided) * 100) : 0;
    const profitFactor = gl > 0 ? r2(gp / gl) : gp > 0 ? 9.99 : 0;
    const avgR = list.length > 0 ? r2(sumR / list.length) : 0;
    const totalR = r2(sumR);

    let status: SetupScore['status'] = 'NO_DATA';
    if (list.length >= 2) {
      if (totalR > 0.3 && profitFactor >= 1.3) status = 'PROVEN_EDGE';
      else if (totalR < -0.5) status = 'UNDERPERFORMING';
      else status = 'NEUTRAL';
    } else if (list.length === 1) {
      status = totalR > 0 ? 'PROVEN_EDGE' : totalR < 0 ? 'UNDERPERFORMING' : 'NEUTRAL';
    }

    return {
      setup: name,
      trades: list.length,
      wins: w,
      losses: l,
      winRatePct,
      profitFactor,
      avgR,
      totalR,
      status,
    };
  });

  setups.sort((a, b) => b.totalR - a.totalR || b.trades - a.trades);

  const winners = setups.filter((s) => s.status === 'PROVEN_EDGE').map((s) => s.setup.replace(/_/g, ' '));
  const weak = setups.filter((s) => s.status === 'UNDERPERFORMING').map((s) => s.setup.replace(/_/g, ' '));
  let recommendation = 'Collect more bars or run a 60-day history backtest to rank setups.';
  if (res.trades.length > 0) {
    if (winners.length && weak.length) {
      recommendation = `Focus on ${winners.join(', ')}. Consider disabling or skipping ${weak.join(', ')} until market regime improves.`;
    } else if (winners.length) {
      recommendation = `Strongest setups in recent Gold data: ${winners.join(', ')} (${res.totalR >= 0 ? '+' : ''}${res.totalR.toFixed(2)}R total).`;
    } else if (weak.length) {
      recommendation = `Caution: recent Gold sample was choppy (${res.totalR.toFixed(2)}R). Only take Gatekeeper TAKE + Favorable Time Machine setups.`;
    }
  }

  return {
    generatedAt: Date.now(),
    bars: m5.length,
    daysCovered,
    totalTrades: res.trades.length,
    wins: res.wins,
    losses: res.losses,
    winRatePct: r1(res.winRate * 100),
    profitFactor: overallPF,
    totalR: r2(res.totalR),
    maxDrawdownR: r2(res.maxDrawdownR),
    setups,
    recommendation,
  };
}
