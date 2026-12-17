import type {
  DxyVerdict,
  GatekeeperPillar,
  GatekeeperVerdict,
  MarketStructure,
  SessionName,
  Side,
  TimeMachineStats,
} from './types.ts';

export interface GatekeeperInput {
  side: Side;
  entry: number;
  slDistance: number;
  rr: number;
  confidence: number;
  h1Trend: 'UP' | 'DOWN' | 'FLAT' | null;
  m15Trend: 'UP' | 'DOWN' | 'FLAT' | null;
  session: SessionName;
  dxy: DxyVerdict;
  newsLocked: boolean;
  timeMachine: TimeMachineStats | null;
  structure: MarketStructure | null;
}

/**
 * 5-Pillar Institutional Trade Gatekeeper.
 * Scores every signal 0–100 across Trend, Order Block room, Time Machine odds,
 * Macro/Session quality, and Risk/Reward to output an honest TAKE / WAIT / SKIP verdict.
 */
export function evaluateGatekeeper(inp: GatekeeperInput): GatekeeperVerdict {
  const pillars: GatekeeperPillar[] = [];
  let score = 0;
  let hardSkip = false;

  // 1. Trend Alignment (20 pts)
  const h1Aligned = (inp.side === 'BUY' && inp.h1Trend === 'UP') || (inp.side === 'SELL' && inp.h1Trend === 'DOWN');
  const m15Aligned = (inp.side === 'BUY' && inp.m15Trend === 'UP') || (inp.side === 'SELL' && inp.m15Trend === 'DOWN');
  if (h1Aligned && m15Aligned) {
    score += 20;
    pillars.push({ name: 'Trend (1H + M15)', status: 'PASS', note: `Both 1H and M15 aligned ${inp.side}` });
  } else if (h1Aligned || m15Aligned) {
    score += 12;
    pillars.push({ name: 'Trend (1H + M15)', status: 'WARN', note: `Partial alignment (1H ${inp.h1Trend ?? '–'}, M15 ${inp.m15Trend ?? '–'})` });
  } else {
    score += 4;
    pillars.push({ name: 'Trend (1H + M15)', status: 'FAIL', note: `Counter/flat trend (1H ${inp.h1Trend ?? '–'})` });
  }

  // 2. Order Block Room & Support (20 pts)
  const st = inp.structure;
  if (!st) {
    score += 12;
    pillars.push({ name: 'Order Blocks', status: 'WARN', note: 'Structure warming up' });
  } else {
    const opp = inp.side === 'BUY' ? st.nearestAbove : st.nearestBelow;
    const sup = inp.side === 'BUY' ? st.nearestBelow : st.nearestAbove;
    const oppDist = opp
      ? inp.side === 'BUY'
        ? opp.low - inp.entry
        : inp.entry - opp.high
      : Infinity;
    const hasSupport =
      sup !== null &&
      (inp.side === 'BUY'
        ? inp.entry >= sup.low && inp.entry - sup.high <= Math.max(3, inp.slDistance)
        : inp.entry <= sup.high && sup.low - inp.entry <= Math.max(3, inp.slDistance));

    if (oppDist >= 0 && oppDist < inp.slDistance * 0.75) {
      score += 4;
      pillars.push({ name: 'Order Blocks', status: 'FAIL', note: `Opposing OB only $${oppDist.toFixed(2)} away` });
    } else if (hasSupport) {
      score += 20;
      pillars.push({ name: 'Order Blocks', status: 'PASS', note: 'Backed by Order Block with clear room ahead' });
    } else {
      score += 16;
      pillars.push({ name: 'Order Blocks', status: 'PASS', note: 'Clear path to TP1 (no opposing OB wall)' });
    }
  }

  // 3. Time Machine 2,000-Replay Odds (25 pts)
  if (!inp.timeMachine) {
    score += 14;
    pillars.push({ name: 'Time Machine', status: 'WARN', note: 'Not enough bars for 2,000-replay check' });
  } else if (inp.timeMachine.verdict === 'FAVORABLE') {
    score += 25;
    pillars.push({
      name: 'Time Machine',
      status: 'PASS',
      note: `Favorable (${inp.timeMachine.tp1Pct}% TP1, avg +${inp.timeMachine.avgR.toFixed(2)}R)`,
    });
  } else if (inp.timeMachine.verdict === 'COIN_FLIP') {
    score += 13;
    pillars.push({
      name: 'Time Machine',
      status: 'WARN',
      note: `Coin flip (${inp.timeMachine.tp1Pct}% TP1 vs ${inp.timeMachine.slPct}% SL)`,
    });
  } else {
    score += 0;
    hardSkip = true;
    pillars.push({
      name: 'Time Machine',
      status: 'FAIL',
      note: `High SL risk (${inp.timeMachine.slPct}% SL, avg ${inp.timeMachine.avgR.toFixed(2)}R)`,
    });
  }

  // 4. Macro & Session Quality (15 pts)
  const primeSession = inp.session === 'LONDON' || inp.session === 'OVERLAP' || inp.session === 'NY';
  if (inp.newsLocked) {
    score += 0;
    hardSkip = true;
    pillars.push({ name: 'Session & Macro', status: 'FAIL', note: 'High-impact USD news lock active' });
  } else if (primeSession && inp.dxy === 'CONFIRMS') {
    score += 15;
    pillars.push({ name: 'Session & Macro', status: 'PASS', note: `${inp.session} session + DXY confirms` });
  } else if (primeSession || inp.dxy === 'CONFIRMS') {
    score += 11;
    pillars.push({ name: 'Session & Macro', status: 'PASS', note: `${inp.session} session (DXY ${inp.dxy.toLowerCase()})` });
  } else {
    score += 7;
    pillars.push({ name: 'Session & Macro', status: 'WARN', note: `${inp.session} session (lower liquidity)` });
  }

  // 5. Setup Grade & Risk:Reward (20 pts)
  if (inp.confidence >= 72 && inp.rr >= 1.6) {
    score += 20;
    pillars.push({ name: 'Grade & R:R', status: 'PASS', note: `Grade ${inp.confidence >= 85 ? 'A+' : 'A'} · ${inp.rr.toFixed(1)}R` });
  } else if (inp.confidence >= 68 && inp.rr >= 1.5) {
    score += 13;
    pillars.push({ name: 'Grade & R:R', status: 'WARN', note: `Grade B (${Math.round(inp.confidence)}%) · ${inp.rr.toFixed(1)}R` });
  } else {
    score += 5;
    pillars.push({ name: 'Grade & R:R', status: 'FAIL', note: `Low grade/R:R (${Math.round(inp.confidence)}%, ${inp.rr.toFixed(1)}R)` });
  }

  const action: 'TAKE' | 'WAIT' | 'SKIP' =
    hardSkip || score < 55 ? 'SKIP' : score >= 75 ? 'TAKE' : 'WAIT';

  const summary =
    action === 'TAKE'
      ? `High-conviction setup (${score}/100) — all key pillars aligned.`
      : action === 'WAIT'
        ? `Borderline setup (${score}/100) — only enter at exact price with small risk or wait.`
        : `Skip this trade (${score}/100) — risk/odds are against you.`;

  return { action, score, summary, pillars };
}
