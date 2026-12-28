import { readFileSync } from 'node:fs';
import type { Candle, NewsEvent, RiskConfig, StrategyConfig, TrackedSignal } from './types.ts';
import { DEFAULT_RISK, DEFAULT_STRATEGY } from './config.ts';
import { aggregateCandles, timeframeMs } from './candles.ts';
import { computeIndicators, computeLevels, computeRegime } from './indicators.ts';
import { evaluateSetups } from './strategy.ts';
import { createDailyRiskTracker, positionSize } from './risk.ts';
import { isRollover, isWeekendClosed, sessionOf, tradingDayKey } from './time.ts';
import { hasTier1At0830, newsWindows, overlappingNews, defaultNewsPolicy, type NewsPolicy } from './macro/calendar.ts';
import { parseYahooChart } from './feed/yahoo.ts';
import { generateSimCandles } from './feed/sim.ts';
import { runTimeMachine } from './timemachine.ts';
import { analyzeStructure } from './structure.ts';
import { evaluateGatekeeper } from './gatekeeper.ts';

export interface BacktestResult {
  trades: TrackedSignal[];
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number; // 0..1 of decided
  totalR: number;
  maxDrawdownR: number;
  bySetup: Record<string, { trades: number; totalR: number }>;
}

const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const WINDOW = 1500;

function resolveCandleOnTrade(
  trade: TrackedSignal,
  c: Candle,
  now: number,
  risk: RiskConfig,
): boolean {
  if (trade.status !== 'OPEN' && trade.status !== 'TP1') return false;

  if (tradingDayKey(now) !== tradingDayKey(trade.time)) {
    if (trade.status !== 'TP1') trade.resultR = 0;
    trade.status = 'EXPIRED';
    trade.updatedAt = now;
    return true;
  }

  const slDist = trade.slDistance > 0 ? trade.slDistance : Math.abs(trade.entry - trade.stopLoss);
  const r1 = slDist > 0 ? Math.abs(trade.tp1 - trade.entry) / slDist : 0;
  const p = risk.tp1ClosePct / 100;

  if (trade.status === 'OPEN') {
    const hitSL = trade.side === 'BUY' ? c.low <= trade.stopLoss : c.high >= trade.stopLoss;
    const hitTP1 = trade.side === 'BUY' ? c.high >= trade.tp1 : c.low <= trade.tp1;
    const hitTP2 = trade.side === 'BUY' ? c.high >= trade.tp2 : c.low <= trade.tp2;

    if (hitSL) {
      trade.status = 'SL';
      trade.resultR = -1;
      trade.updatedAt = now;
      return true;
    }
    if (hitTP2) {
      trade.status = 'TP2';
      trade.stopLoss = trade.entry;
      trade.resultR = r3(p * r1 + (1 - p) * trade.rr);
      trade.updatedAt = now;
      return true;
    }
    if (hitTP1) {
      trade.status = 'TP1';
      trade.stopLoss = trade.entry;
      trade.resultR = r3(p * r1);
      trade.updatedAt = now;
      return false; // still active for TP2/BE
    }
    return false;
  }

  // trade.status === 'TP1' (SL at entry)
  const hitBE = trade.side === 'BUY' ? c.low <= trade.entry : c.high >= trade.entry;
  const hitTP2 = trade.side === 'BUY' ? c.high >= trade.tp2 : c.low <= trade.tp2;
  if (hitBE) {
    trade.status = 'BE';
    trade.resultR = r3(p * r1);
    trade.updatedAt = now;
    return true;
  }
  if (hitTP2) {
    trade.status = 'TP2';
    trade.resultR = r3(p * r1 + (1 - p) * trade.rr);
    trade.updatedAt = now;
    return true;
  }
  return false;
}

export function backtest(
  m5: Candle[],
  cfg: StrategyConfig,
  risk: RiskConfig,
  opts: { spreadUsd?: number; slippageUsd?: number; news?: NewsEvent[]; newsPolicy?: NewsPolicy } = {},
): BacktestResult {
  const spreadUsd = opts.spreadUsd ?? 0.25;
  const slippageUsd = opts.slippageUsd ?? 0.05;
  const adverseCost = spreadUsd / 2 + slippageUsd;
  const newsEvents = opts.news ?? [];
  const policy = opts.newsPolicy ?? defaultNewsPolicy;
  const windows = newsWindows(newsEvents, policy);
  const tfMs = timeframeMs(cfg.timeframe);

  const trades: TrackedSignal[] = [];
  const active: TrackedSignal[] = [];
  const dailyTracker = createDailyRiskTracker(risk);

  for (let i = 0; i < m5.length; i++) {
    const bar = m5[i];
    const now = bar.time + tfMs;

    // 1. Resolve active trades with this later candle (SL first if both hit)
    for (let k = active.length - 1; k >= 0; k--) {
      const tr = active[k];
      const closed = resolveCandleOnTrade(tr, bar, now, risk);
      if (closed) {
        dailyTracker.recordOutcome(tr.resultR, tr.riskUsd, now);
        active.splice(k, 1);
      }
    }

    // 2. Warm-up & guards
    if (i < 60 || active.length > 0) continue;
    if (isWeekendClosed(now) || isRollover(now)) continue;

    if (overlappingNews(windows, bar.time, now)) continue;

    const daily = dailyTracker.state(now);
    if (daily.locked) continue;

    // Fast skip if every enabled setup has already been used today
    const anySetupLeft =
      (cfg.asian.enabled && !daily.usedSetups.includes('ASIAN_SWEEP')) ||
      (cfg.orb.enabled && !daily.usedSetups.includes('NY_ORB')) ||
      (cfg.vwap.enabled && !daily.usedSetups.includes('VWAP_PULLBACK')) ||
      (cfg.asiaPullback.enabled && !daily.usedSetups.includes('ASIA_PULLBACK')) ||
      ((cfg.pdhPdl?.enabled ?? true) && !daily.usedSetups.includes('PDH_PDL_SWEEP')) ||
      ((cfg.scalp?.enabled ?? true) && !daily.usedSetups.includes('EMA_SCALP'));
    if (!anySetupLeft) continue;

    // 3. Evaluate setups strictly on candles [0..i] (no look-ahead)
    const winM5 = m5.slice(Math.max(0, i + 1 - WINDOW), i + 1);
    const m15 = aggregateCandles(winM5, '15m', true);
    const regime = computeRegime(m15, cfg);
    if (regime.state === 'UNKNOWN' || regime.state === 'DEAD' || regime.state === 'EXHAUSTED') continue;
    const h1 = aggregateCandles(winM5, '1h', true);
    const indicators = computeIndicators(winM5, m15, h1, cfg);
    const levels = computeLevels(winM5, now, cfg);
    const tier1NewsToday = hasTier1At0830(newsEvents, now, policy.currencies, policy.impacts);

    const candidates = evaluateSetups({
      now,
      m5: winM5,
      m15,
      h1,
      indicators,
      levels,
      regime,
      cfg,
      usedSetups: daily.usedSetups,
      tier1NewsToday,
    });

    for (const cand of candidates) {
      if (active.length > 0) break;
      const dailyNow = dailyTracker.state(now);
      if (dailyNow.usedSetups.includes(cand.setup)) continue;

      const entry = r2(cand.side === 'BUY' ? cand.entry + adverseCost : cand.entry - adverseCost);
      const validGeom =
        cand.side === 'BUY'
          ? cand.stopLoss < entry && entry < cand.tp1 && cand.tp1 < cand.tp2
          : cand.stopLoss > entry && entry > cand.tp1 && cand.tp1 > cand.tp2;
      if (!validGeom) continue;

      const slDist = r2(Math.abs(entry - cand.stopLoss));
      if (slDist <= 0 || Math.abs(cand.tp2 - entry) / slDist < cfg.minRR) continue;
      const rr = r2(Math.abs(cand.tp2 - entry) / slDist);

      const session = sessionOf(now);
      let timeMachine = null;
      let gatekeeper = null;
      if (cfg.gatekeeperBlockSkip) {
        timeMachine = runTimeMachine(winM5, {
          side: cand.side,
          entry,
          stopLoss: cand.stopLoss,
          tp1: cand.tp1,
          tp2: cand.tp2,
          tp1ClosePct: risk.tp1ClosePct,
        });
        const structure = analyzeStructure(winM5, entry);
        gatekeeper = evaluateGatekeeper({
          side: cand.side,
          entry,
          slDistance: slDist,
          rr,
          confidence: cand.confidence,
          h1Trend: indicators?.h1Trend ?? null,
          m15Trend: indicators?.m15Trend ?? null,
          session,
          dxy: 'DISABLED',
          newsLocked: false,
          timeMachine,
          structure,
        });
        if (gatekeeper.action === 'SKIP') continue;
      }

      const targetRiskUsd = risk.accountBalance * (dailyNow.riskPctNow / 100);
      const sizing = positionSize(entry, cand.stopLoss, targetRiskUsd, risk);

      if (sizing.overRisk) continue;

      const sig: TrackedSignal = {
        id: `${bar.time}-${cand.setup}-${cand.side}`,
        time: now,
        symbol: 'XAUUSD',
        side: cand.side,
        setup: cand.setup,
        entry,
        stopLoss: cand.stopLoss,
        tp1: cand.tp1,
        tp2: cand.tp2,
        takeProfit: cand.tp2,
        rr,
        slDistance: sizing.slDistance,
        slPoints: sizing.slPoints,
        lots: sizing.lots,
        riskUsd: sizing.riskUsd,
        riskPct: dailyNow.riskPctNow,
        confidence: cand.confidence,
        reasons: cand.reasons,
        timeframe: cfg.timeframe,
        regime: regime.state,
        adx: regime.adx,
        session,
        dxy: 'DISABLED',
        feed: 'backtest',
        priceSource: 'spot',
        spread: spreadUsd,
        warnings: [],
        expiresAt: now + risk.signalExpiryMin * 60_000,
        timeMachine,
        gatekeeper,
        status: 'OPEN',
        resultR: 0,
        updatedAt: now,
      };

      trades.push(sig);
      active.push(sig);
      dailyTracker.recordSignal(cand.setup, now);
    }
  }

  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let totalR = 0;
  let cumR = 0;
  let peakR = 0;
  let maxDrawdownR = 0;
  const bySetup: Record<string, { trades: number; totalR: number }> = {};

  for (const t of trades) {
    if (!bySetup[t.setup]) bySetup[t.setup] = { trades: 0, totalR: 0 };
    bySetup[t.setup].trades += 1;

    if (t.status === 'OPEN') continue;

    totalR += t.resultR;
    bySetup[t.setup].totalR = r3(bySetup[t.setup].totalR + t.resultR);

    cumR += t.resultR;
    if (cumR > peakR) peakR = cumR;
    const dd = peakR - cumR;
    if (dd > maxDrawdownR) maxDrawdownR = dd;

    if (Math.abs(t.resultR) < 0.05) breakeven += 1;
    else if (t.resultR > 0) wins += 1;
    else losses += 1;
  }

  const decided = wins + losses;
  return {
    trades,
    wins,
    losses,
    breakeven,
    winRate: decided === 0 ? 0 : wins / decided,
    totalR: r2(totalR),
    maxDrawdownR: r2(maxDrawdownR),
    bySetup,
  };
}

if (import.meta.main) {
  const arg = process.argv[2] ?? 'tests/fixtures/yahoo-gc-5m.json';
  const count = Number(process.argv[3]) || 3000;
  const cfg = DEFAULT_STRATEGY;
  const risk = DEFAULT_RISK;

  let candles: Candle[];
  let label: string;
  if (arg === 'sim') {
    candles = generateSimCandles(count, cfg.timeframe, { seed: 42 }).candles;
    label = `sim (seed=42, ${candles.length} bars)`;
  } else {
    const raw = JSON.parse(readFileSync(arg, 'utf8')) as unknown;
    if (Array.isArray(raw)) {
      candles = raw as Candle[];
    } else {
      candles = parseYahooChart(raw).candles;
    }
    label = `${arg} (${candles.length} bars)`;
  }

  const res = backtest(candles, cfg, risk);
  console.log(`Backtest: ${label}`);
  for (const t of res.trades.slice(-10)) {
    console.log(
      `${new Date(t.time).toISOString()} ${t.setup} ${t.side} @${t.entry} SL ${t.stopLoss} TP1 ${t.tp1} TP2 ${t.tp2} [${t.status}] R=${t.resultR}`,
    );
  }
  console.log(
    `trades=${res.trades.length} wins=${res.wins} losses=${res.losses} be=${res.breakeven} winRate=${(res.winRate * 100).toFixed(1)}% totalR=${res.totalR} maxDD=${res.maxDrawdownR}R`,
  );
  console.log(`bySetup=${JSON.stringify(res.bySetup)}`);
}
