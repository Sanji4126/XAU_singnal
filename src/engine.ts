import type {
  AppConfig,
  AppState,
  CalendarSource,
  Candle,
  DxySnapshot,
  DxySource,
  MarketContext,
  MarketStructure,
  NewsEvent,
  NewsStatus,
  PriceFeed,
  Tick,
  TrackedSignal,
} from './types.ts';
import { aggregateCandles, bucketStart, createCandleBuilder, timeframeMs } from './candles.ts';
import { computeIndicators, computeLevels, computeRegime } from './indicators.ts';
import { evaluateSetups } from './strategy.ts';
import { createDailyRiskTracker, positionSize, trackSignalOnTick } from './risk.ts';
import { evaluateGuards } from './guards.ts';
import { createSignalBus } from './signalBus.ts';
import type { SignalBus } from './signalBus.ts';
import { createFeed } from './feed/index.ts';
import { createDxySource, dxySnapshot, dxyVerdict } from './macro/dxy.ts';
import { configuredNewsPolicy, createCalendar, hasTier1At0830, newsStatus, newsWindows, overlappingNews } from './macro/calendar.ts';
import { runTimeMachine } from './timemachine.ts';
import { analyzeStructure } from './structure.ts';
import { evaluateGatekeeper } from './gatekeeper.ts';
import { buildEdgeScorecard } from './scorecard.ts';
import type { EdgeScorecard } from './scorecard.ts';
import { createPaperAccount } from './paperAccount.ts';
import type { PaperAccountSnapshot } from './paperAccount.ts';

export interface Engine {
  start(): Promise<void>;
  stop(): void;
  bus: SignalBus;
  getState(): AppState;
  getContext(): MarketContext;
  getScorecard?(): EdgeScorecard;
  getPaperAccount?(): PaperAccountSnapshot;
  resetPaperAccount?(startBalance?: number): PaperAccountSnapshot;
  getChartData?(tf: '5m' | '15m' | '1h'): { timeframe: '5m' | '15m' | '1h'; candles: Candle[]; structure: MarketStructure };
  onTick(l: (t: Tick) => void): () => void;
  onCandle(l: (c: Candle, closed: boolean) => void): () => void;
  onStatus(l: (connected: boolean) => void): () => void;
  onContext(l: (ctx: MarketContext) => void): () => void;
  onSignalUpdate(l: (s: TrackedSignal) => void): () => void;
  getNewsEvents?(): NewsEvent[];
}

const STATE_CANDLES = 200;

function safeEach<T>(set: Set<(v: T) => void>, fn: (l: (v: T) => void) => void): void {
  for (const l of [...set]) {
    try {
      fn(l);
    } catch {
      // isolate listener errors
    }
  }
}

export function createEngine(
  cfg: AppConfig,
  deps: {
    feed?: PriceFeed;
    dxy?: DxySource | null;
    calendar?: CalendarSource | null;
    now?: () => number;
    fetchFn?: typeof fetch;
    paperFilePath?: string | null;
    paperStartBalance?: number;
    marketDataOnly?: boolean;
  } = {},
): Engine {
  const bus = createSignalBus(50);
  const builder = createCandleBuilder(cfg.timeframe, 1500);
  const riskTracker = createDailyRiskTracker(cfg.risk);
  const nowFn = deps.now ?? (() => Date.now());
  const paperStart =
    deps.paperStartBalance ?? (Number(process.env.PAPER_START_BALANCE) > 0 ? Number(process.env.PAPER_START_BALANCE) : 20);
  const paper = createPaperAccount({
    startBalance: paperStart,
    risk: cfg.risk,
    filePath: deps.paperFilePath ?? null,
    now: nowFn,
  });

  const tickL = new Set<(t: Tick) => void>();
  const candleL = new Set<(c: Candle, closed: boolean) => void>();
  const statusL = new Set<(c: boolean) => void>();
  const contextL = new Set<(ctx: MarketContext) => void>();
  const updateL = new Set<(s: TrackedSignal) => void>();

  let connected = false;
  let lastTick: Tick | null = null;
  let running = false;
  let historyLoaded = false;
  let contextTimer: ReturnType<typeof setInterval> | null = null;
  let historyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let scorecardCache: { key: string; at: number; data: EdgeScorecard } | null = null;
  let barMemo: {
    key: string;
    m15: Candle[];
    h1: Candle[];
    indicators: ReturnType<typeof computeIndicators>;
    regime: ReturnType<typeof computeRegime>;
    structure: MarketStructure;
  } | null = null;

  const setConnected = (c: boolean): void => {
    if (connected === c) return;
    connected = c;
    safeEach(statusL, (l) => l(c));
  };

  const feed: PriceFeed = deps.feed ?? createFeed(cfg, (c) => setConnected(c), deps.fetchFn);
  const dxySource: DxySource | null =
    deps.dxy !== undefined
      ? deps.dxy
      : cfg.strategy.dxyFilter
        ? createDxySource({ symbol: cfg.dxySymbol, pollMs: cfg.dxyPollMs, fetchFn: deps.fetchFn })
        : null;
  const calendarSource: CalendarSource | null =
    deps.calendar !== undefined
      ? deps.calendar
      : createCalendar({ url: cfg.newsUrl, file: cfg.newsFile, refreshMs: cfg.newsRefreshMs, fetchFn: deps.fetchFn });

  const buildContext = (now: number): MarketContext => {
    const m5 = builder.candles();
    const lastBar = m5[m5.length - 1];
    const spotKey = lastTick ? Math.round(lastTick.price) : 0;
    const memoKey = `${m5.length}-${lastBar?.time ?? 0}-${lastBar?.close ?? 0}-${spotKey}`;
    if (!barMemo || barMemo.key !== memoKey) {
      const m15 = aggregateCandles(m5, '15m', true);
      const h1 = aggregateCandles(m5, '1h', true);
      const indicators = computeIndicators(m5, m15, h1, cfg.strategy);
      const regime = computeRegime(m15, cfg.strategy);
      const structure = analyzeStructure(m5, lastTick?.price ?? null);
      barMemo = { key: memoKey, m15, h1, indicators, regime, structure };
    }
    const { indicators, regime, structure } = barMemo;
    const levels = computeLevels(m5, now, cfg.strategy);

    const dxySnap: DxySnapshot | null =
      dxySource && cfg.strategy.dxyFilter
        ? dxySnapshot(m5, dxySource.candles(), cfg.strategy, now, dxySource.lastUpdate())
        : null;

    const news: NewsStatus = calendarSource
      ? newsStatus(calendarSource.events(), now, {
          ...configuredNewsPolicy(cfg),
          source: calendarSource.source(),
          stale: calendarSource.stale(),
        })
      : {
          locked: false,
          active: null,
          next: null,
          minutesToNext: null,
          source: 'none',
          stale: false,
        };

    const daily = riskTracker.state(now);
    const guard = evaluateGuards({
      now,
      tick: lastTick,
      hasRealSpread: feed.hasRealSpread,
      priceSource: feed.priceSource,
      news,
      daily,
      risk: cfg.risk,
      dxy: dxySnap,
      dxyEnabled: cfg.strategy.dxyFilter && dxySource !== null,
      historyLoaded,
    });

    return {
      time: now,
      indicators,
      levels,
      regime,
      dxy: dxySnap,
      dxyVerdictLong: dxyVerdict('BUY', dxySnap, cfg.strategy.dxyFilter && dxySource !== null),
      dxyVerdictShort: dxyVerdict('SELL', dxySnap, cfg.strategy.dxyFilter && dxySource !== null),
      guard,
      structure,
    };
  };

  const onTick = (tick: Tick): void => {
    try {
      if (!Number.isFinite(tick.time) || !Number.isFinite(tick.price) || tick.price <= 0) return;
      if (lastTick && tick.time < lastTick.time) return;
      if (feed.hasRealSpread) {
        if (!Number.isFinite(tick.bid) || !Number.isFinite(tick.ask) || tick.bid <= 0 || tick.ask < tick.bid) return;
        tick = { ...tick, spread: Math.round((tick.ask - tick.bid) * 1e6) / 1e6 };
      }
      lastTick = tick;
      if (!connected) setConnected(true);

      // Update active virtual trades on every tick
      paper.onTick(tick.price, tick.time);
      for (const sig of bus.history()) {
        if (sig.status !== 'OPEN' && sig.status !== 'TP1') continue;
        const exitPrice = feed.hasRealSpread ? (sig.side === 'BUY' ? tick.bid : tick.ask) : tick.price;
        const updated = trackSignalOnTick(sig, exitPrice, tick.time, cfg.risk);
        if (updated) {
          bus.replace(updated);
          paper.onSignalUpdate(updated, exitPrice);
          if (
            updated.status === 'TP2' ||
            updated.status === 'SL' ||
            updated.status === 'BE' ||
            updated.status === 'EXPIRED'
          ) {
            riskTracker.recordOutcome(updated.resultR, updated.riskUsd, tick.time);
          }
          safeEach(updateL, (l) => l(updated));
        }
      }

      const { current, closed } = builder.push(tick);
      safeEach(tickL, (l) => l(tick));

      if (closed) {
        for (const l of [...candleL]) {
          try {
            l(closed, true);
          } catch {
            // isolate listener errors
          }
        }

        const m5 = builder.candles();
        if (!historyLoaded && m5.length >= 30) {
          historyLoaded = true;
        }

        const ctxNow = tick.time;
        const ctx = buildContext(ctxNow);
        if (calendarSource && ctx.guard.allowed) {
          const windows = newsWindows(calendarSource.events(), configuredNewsPolicy(cfg));
          const event = overlappingNews(windows, closed.time, ctxNow);
          if (event) {
            ctx.guard.allowed = false;
            ctx.guard.reasons.push(`Trigger candle overlapped ${event.title}`);
          }
        }
        safeEach(contextL, (l) => l(ctx));

        if (!deps.marketDataOnly && ctx.guard.allowed && tick.time - closed.time < 2 * timeframeMs(cfg.timeframe)) {
          const m15 = aggregateCandles(m5, '15m', true);
          const h1 = aggregateCandles(m5, '1h', true);
          const tier1NewsToday = calendarSource
            ? hasTier1At0830(calendarSource.events(), ctxNow, cfg.newsCurrencies, cfg.newsImpacts)
            : false;

          let candidates = [];
          try {
            candidates = evaluateSetups({
              now: ctxNow,
              m5,
              m15,
              h1,
              indicators: ctx.indicators,
              levels: ctx.levels,
              regime: ctx.regime,
              cfg: cfg.strategy,
              usedSetups: ctx.guard.daily.usedSetups,
              tier1NewsToday,
            });
          } catch {
            candidates = [];
          }

          for (const candidate of candidates) {
            // XAUUSD setups share exposure. Wait until the current trade is resolved.
            if (bus.history().some((s) => s.status === 'OPEN' || s.status === 'TP1')) break;
            const quote = feed.hasRealSpread
              ? (candidate.side === 'BUY' ? tick.ask : tick.bid)
              : tick.price;
            if (!Number.isFinite(quote) || quote <= 0) continue;
            const cand = { ...candidate, entry: Math.round(quote * 100) / 100 };
            const validGeometry = cand.side === 'BUY'
              ? cand.stopLoss < cand.entry && cand.entry < cand.tp1 && cand.tp1 < cand.tp2
              : cand.stopLoss > cand.entry && cand.entry > cand.tp1 && cand.tp1 > cand.tp2;
            if (!validGeometry) continue;
            const dailyNow = riskTracker.state(ctxNow);
            if (dailyNow.usedSetups.includes(cand.setup)) continue;

            const verdict = dxyVerdict(cand.side, ctx.dxy, cfg.strategy.dxyFilter && dxySource !== null);
            if (verdict === 'VETO') continue;

            const conf = verdict === 'CONFIRMS' ? Math.min(100, cand.confidence + 10) : cand.confidence;
            const targetRiskUsd = cfg.risk.accountBalance * (dailyNow.riskPctNow / 100);
            const sizing = positionSize(cand.entry, cand.stopLoss, targetRiskUsd, cfg.risk);
            const rr =
              sizing.slDistance > 0
                ? Math.round((Math.abs(cand.tp2 - cand.entry) / sizing.slDistance) * 100) / 100
                : 0;
            if (Math.abs(cand.tp2 - cand.entry) / sizing.slDistance < cfg.strategy.minRR) continue;
            const warnings = [...ctx.guard.warnings];
            if (sizing.overRisk) continue;

            const timeMachine = runTimeMachine(m5, {
              side: cand.side,
              entry: cand.entry,
              stopLoss: cand.stopLoss,
              tp1: cand.tp1,
              tp2: cand.tp2,
              tp1ClosePct: cfg.risk.tp1ClosePct,
            });
            if (timeMachine && timeMachine.verdict === 'UNFAVORABLE') {
              warnings.push(
                `Time Machine: High SL risk (${timeMachine.slPct}% SL, avg ${timeMachine.avgR >= 0 ? '+' : ''}${timeMachine.avgR.toFixed(2)}R)`,
              );
            }

            const gatekeeper = evaluateGatekeeper({
              side: cand.side,
              entry: cand.entry,
              slDistance: sizing.slDistance,
              rr,
              confidence: conf,
              h1Trend: ctx.indicators?.h1Trend ?? null,
              m15Trend: ctx.indicators?.m15Trend ?? null,
              session: ctx.guard.session,
              dxy: verdict,
              newsLocked: ctx.guard.news.locked,
              timeMachine,
              structure: ctx.structure ?? null,
            });
            if (gatekeeper.action === 'SKIP') {
              if (cfg.strategy.gatekeeperBlockSkip) continue;
              warnings.push(`Gatekeeper SKIP (${gatekeeper.score}/100): ${gatekeeper.summary}`);
            }

            const tracked: TrackedSignal = {
              id: `${closed.time}-${cand.setup}-${cand.side}`,
              time: ctxNow,
              symbol: cfg.symbol,
              side: cand.side,
              setup: cand.setup,
              entry: cand.entry,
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
              confidence: conf,
              reasons: cand.reasons,
              timeframe: cfg.timeframe,
              regime: ctx.regime.state,
              adx: ctx.regime.adx,
              session: ctx.guard.session,
              dxy: verdict,
              feed: feed.name,
              priceSource: feed.priceSource,
              spread: tick.spread ?? null,
              warnings,
              expiresAt: ctxNow + cfg.risk.signalExpiryMin * 60_000,
              timeMachine,
              gatekeeper,
              status: 'OPEN',
              resultR: 0,
              updatedAt: ctxNow,
            };

            bus.publish(tracked);
            paper.onSignal(tracked);
            riskTracker.recordSignal(cand.setup, ctxNow);
          }
        }
      }

      for (const l of [...candleL]) {
        try {
          l(current, false);
        } catch {
          // isolate listener errors
        }
      }
    } catch {
      // never throw into the feed
    }
  };

  const tryLoadHistory = async (): Promise<boolean> => {
    if (!feed.history) {
      historyLoaded = true;
      return true;
    }
    try {
      const hist = await feed.history(cfg.timeframe, 1000);
      if (hist.length > 0) {
        const curBucket = bucketStart(nowFn(), cfg.timeframe);
        const closedHist = hist[hist.length - 1].time >= curBucket ? hist.slice(0, -1) : hist;
        if (closedHist.length > 0) {
          const existing = builder.candles();
          const lastHistTime = closedHist[closedHist.length - 1].time;
          const newerLive = existing.filter((c) => c.time > lastHistTime);
          builder.seed([...closedHist, ...newerLive], true);
          historyLoaded = true;
          return true;
        }
      }
    } catch {
      // tolerate history failure; retry in background / warm up from live ticks
    }
    return false;
  };

  return {
    bus,
    async start() {
      if (running) return;
      running = true;

      const loaded = await tryLoadHistory();
      if (!loaded && running && feed.history) {
        let retryMs = 10_000;
        const retryHistory = async (): Promise<void> => {
          if (!running || historyLoaded) return;
          const ok = await tryLoadHistory();
          if (ok && running) {
            safeEach(contextL, (l) => l(buildContext(nowFn())));
            return;
          }
          if (running && !historyLoaded) {
            retryMs = Math.min(retryMs * 2, 60_000);
            historyRetryTimer = setTimeout(() => {
              historyRetryTimer = null;
              void retryHistory();
            }, retryMs);
            historyRetryTimer.unref();
          }
        };
        historyRetryTimer = setTimeout(() => {
          historyRetryTimer = null;
          void retryHistory();
        }, retryMs);
        historyRetryTimer.unref();
      }

      const safeStart = (fn: (() => void | Promise<void>) | undefined): void => {
        if (!fn) return;
        try {
          const r = fn();
          if (r && typeof (r as Promise<void>).catch === 'function') {
            (r as Promise<void>).catch(() => {});
          }
        } catch {
          // ignore
        }
      };

      safeStart(() => dxySource?.start());
      safeStart(() => calendarSource?.start());
      try {
        const r = feed.start(onTick);
        if (r && typeof (r as Promise<void>).catch === 'function') {
          (r as Promise<void>).catch(() => setConnected(false));
        }
      } catch {
        setConnected(false);
      }

      contextTimer = setInterval(() => {
        if (!running) return;
        const ctx = buildContext(nowFn());
        safeEach(contextL, (l) => l(ctx));
      }, 15_000);
      contextTimer.unref();
    },
    stop() {
      running = false;
      if (historyRetryTimer) {
        clearTimeout(historyRetryTimer);
        historyRetryTimer = null;
      }
      if (contextTimer) {
        clearInterval(contextTimer);
        contextTimer = null;
      }
      try {
        feed.stop();
      } catch {
        // ignore
      }
      try {
        dxySource?.stop();
      } catch {
        // ignore
      }
      try {
        calendarSource?.stop();
      } catch {
        // ignore
      }
    },
    getContext() {
      return buildContext(nowFn());
    },
    getScorecard() {
      const bars = builder.candles();
      const lastBar = bars[bars.length - 1];
      const key = `${bars.length}-${lastBar?.time ?? 0}`;
      const now = Date.now();
      if (scorecardCache && scorecardCache.key === key && now - scorecardCache.at < 300_000) {
        return scorecardCache.data;
      }
      const data = buildEdgeScorecard(bars, cfg.strategy, cfg.risk, {
        news: calendarSource?.events(), newsPolicy: configuredNewsPolicy(cfg),
      });
      scorecardCache = { key, at: now, data };
      return data;
    },
    getChartData(tf: '5m' | '15m' | '1h') {
      const closed = builder.candles();
      const cur = builder.current();
      const all = cur ? [...closed, cur] : closed;
      const series =
        tf === '5m'
          ? all.slice(-STATE_CANDLES)
          : aggregateCandles(all, tf, false).slice(-STATE_CANDLES);
      const structure = analyzeStructure(series, lastTick?.price ?? null);
      return { timeframe: tf, candles: series, structure };
    },
    getPaperAccount() {
      return paper.snapshot();
    },
    resetPaperAccount(startBalance?: number) {
      return paper.reset(startBalance);
    },
    getState(): AppState {
      const closed = builder.candles().slice(-STATE_CANDLES);
      const cur = builder.current();
      const now = nowFn();
      const context = buildContext(now);
      return {
        feed: feed.name,
        priceSource: feed.priceSource,
        hasRealSpread: feed.hasRealSpread,
        connected,
        symbol: cfg.symbol,
        timeframe: cfg.timeframe,
        lastTick,
        candles: cur ? [...closed, cur] : closed,
        context,
        signals: bus.history().slice(0, 50),
        risk: {
          accountBalance: cfg.risk.accountBalance,
          riskPct: cfg.risk.riskPct,
          pointSize: cfg.risk.pointSize,
          contractSize: cfg.risk.contractSize,
        },
        warnings: cfg.warnings.slice(),
        historyLoaded,
        structure: context.structure ?? null,
        paper: paper.snapshot(),
      };
    },
    onTick(l) {
      tickL.add(l);
      return () => void tickL.delete(l);
    },
    onCandle(l) {
      candleL.add(l);
      return () => void candleL.delete(l);
    },
    onStatus(l) {
      statusL.add(l);
      return () => void statusL.delete(l);
    },
    onContext(l) {
      contextL.add(l);
      return () => void contextL.delete(l);
    },
    onSignalUpdate(l) {
      updateL.add(l);
      return () => void updateL.delete(l);
    },
    getNewsEvents() {
      return calendarSource ? calendarSource.events() : [];
    },
  };
}
