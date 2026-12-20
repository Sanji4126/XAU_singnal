// Shared contracts (v2: mobile-first XAUUSD day-trading copilot). Types only — import with `import type`.
// Owner: lead. Ask before changing anything here.

// ───────────────────────── Market data ─────────────────────────

export interface Tick {
  time: number; // epoch ms
  bid: number;
  ask: number;
  price: number; // mid or last
  /** ask - bid in USD, ONLY when the feed has a real bid/ask (OANDA). null/undefined = unknown. */
  spread?: number | null;
}

export interface Candle {
  time: number; // epoch ms, bucket START
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // real volume if known, else tick count (never 0 for a real candle; use 1 as floor)
}

export type Timeframe = '1m' | '5m' | '15m' | '1h';

/** 'spot' = spot XAUUSD (close to MT5 broker), 'futures' = COMEX GC (≈ $5–15 above spot), 'sim' = fake. */
export type PriceSource = 'spot' | 'futures' | 'sim';

export interface PriceFeed {
  readonly name: string; // 'spot' | 'oanda' | 'yahoo' | 'sim' | test names
  readonly priceSource: PriceSource;
  /** true only when ticks carry a real broker-like bid/ask spread (OANDA). */
  readonly hasRealSpread: boolean;
  start(onTick: (tick: Tick) => void): void | Promise<void>;
  stop(): void;
  /** Optional warm-up history (closed candles, oldest first). May reject; engine must tolerate. */
  history?(tf: Timeframe, count: number): Promise<Candle[]>;
}

/** Live DXY (US Dollar Index) source. */
export interface DxySource {
  start(): void | Promise<void>;
  stop(): void;
  /** Closed 5m DXY candles, oldest first (may be empty). */
  candles(): Candle[];
  /** Epoch ms of last successful update, or null. */
  lastUpdate(): number | null;
}

export interface NewsEvent {
  time: number; // epoch ms
  title: string;
  currency: string; // 'USD'
  impact: string; // 'High' | 'Medium' | 'Low' | 'Holiday'
}

export interface CalendarSource {
  start(): void | Promise<void>;
  stop(): void;
  events(): NewsEvent[];
  source(): 'live' | 'file' | 'none';
  /** true when the last successful load is older than ~2x refresh interval or never loaded. */
  stale(): boolean;
}

// ───────────────────────── Analysis ─────────────────────────

export type Side = 'BUY' | 'SELL';
export type SetupName =
  | 'ASIAN_SWEEP'
  | 'NY_ORB'
  | 'VWAP_PULLBACK'
  | 'ASIA_PULLBACK'
  | 'PDH_PDL_SWEEP'
  | 'EMA_SCALP';
export type SessionName = 'ASIA' | 'LONDON' | 'OVERLAP' | 'NY' | 'OFF';

/** Indicator values for the LAST closed entry candle (null when insufficient data). */
export interface Indicators {
  time: number;
  close: number;
  atr: number | null; // ATR(atrPeriod) on entry TF (5m)
  atrM15: number | null;
  adx: number | null; // ADX(adxPeriod) on M15
  plusDi: number | null;
  minusDi: number | null;
  rsi: number | null; // RSI(14) on entry TF, informational
  ema50H1: number | null; // HTF bias
  h1Trend: 'UP' | 'DOWN' | 'FLAT' | null;
  m15Trend?: 'UP' | 'DOWN' | 'FLAT' | null;
}

export type RegimeState = 'TRENDING' | 'RANGING' | 'NEUTRAL' | 'DEAD' | 'EXHAUSTED' | 'UNKNOWN';

export interface Regime {
  state: RegimeState;
  adx: number | null;
  atrM15: number | null;
  /** current M15 ATR / 20-bar average M15 ATR */
  atrRatio: number | null;
  note: string;
}

export interface SessionLevels {
  asianHigh: number | null;
  asianLow: number | null;
  asianDayKey: string | null; // UTC date 'YYYY-MM-DD' the Asian box belongs to
  orHigh: number | null;
  orLow: number | null;
  orDayKey: string | null; // NY date 'YYYY-MM-DD'
  vwap: number | null;
  vwapUpper1: number | null;
  vwapLower1: number | null;
  vwapUpper2: number | null;
  vwapLower2: number | null;
  vwapAnchor: 'LONDON' | 'NY' | null;
  vwapAnchorTime: number | null;
  pdh?: number | null; // Previous trading day high (institutional BSL)
  pdl?: number | null; // Previous trading day low (institutional SSL)
}

export type DxyBias = 'UP' | 'DOWN' | 'FLAT';

export interface DxySnapshot {
  time: number | null;
  price: number | null;
  sma20: number | null;
  bias: DxyBias | null; // UP = dollar strengthening (bearish gold)
  corr: number | null; // rolling Pearson corr of XAU vs DXY 5m returns
  decoupled: boolean; // corr > decoupleThreshold → normal inverse link broken
  stale: boolean; // no update for > 15 min (or never)
}

export type DxyVerdict = 'CONFIRMS' | 'NEUTRAL' | 'VETO' | 'UNKNOWN' | 'DISABLED';

export interface NewsStatus {
  locked: boolean;
  active: NewsEvent | null; // event currently causing the lock
  next: NewsEvent | null; // next upcoming filtered event
  minutesToNext: number | null;
  source: 'live' | 'file' | 'none';
  stale: boolean;
}

export interface DailyRiskState {
  dayKey: string; // trading day (rolls at 17:00 New York)
  signals: number;
  wins: number;
  losses: number;
  consecutiveLosses: number;
  pnlR: number;
  pnlUsd: number;
  locked: boolean;
  lockReason: string | null;
  riskPctNow: number; // after anti-tilt step-down
  usedSetups: SetupName[]; // setups already signalled today (max 1 per setup per day)
}

export interface GuardStatus {
  allowed: boolean;
  reasons: string[]; // why blocked (empty when allowed)
  warnings: string[]; // non-blocking (e.g. spread unknown, news feed stale, futures prices)
  session: SessionName;
  rollover: boolean;
  weekend: boolean;
  news: NewsStatus;
  spread: number | null;
  spreadOk: boolean;
  daily: DailyRiskState;
}

/** Pure setup output before guards/risk sizing. */
export interface SetupCandidate {
  setup: SetupName;
  side: Side;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  confidence: number; // 0-100
  reasons: string[];
}

/** Input to the pure setup detectors (all candles CLOSED, oldest first). */
export interface StrategyContext {
  now: number; // close time of the latest entry candle (ms)
  m5: Candle[];
  m15: Candle[];
  h1: Candle[];
  indicators: Indicators | null;
  levels: SessionLevels;
  regime: Regime;
  cfg: StrategyConfig;
  usedSetups: SetupName[]; // already used today
  tier1NewsToday: boolean; // a High USD event at 08:30 NY today (ORB skip)
}

// ───────────────────────── Signals ─────────────────────────

export interface TimeMachineStats {
  replays: number;
  horizonMin: number;
  tp1Pct: number; // % hitting at least TP1 before SL
  tp2Pct: number; // % hitting full TP2
  slPct: number; // % hitting SL first
  neitherPct: number; // % hitting neither within horizon
  avgR: number; // average R across replays
  verdict: 'FAVORABLE' | 'COIN_FLIP' | 'UNFAVORABLE';
}

export interface GatekeeperPillar {
  name: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  note: string;
}

export interface GatekeeperVerdict {
  action: 'TAKE' | 'WAIT' | 'SKIP';
  score: number; // 0-100
  summary: string;
  pillars: GatekeeperPillar[];
}

export interface Signal {
  id: string;
  time: number; // epoch ms (entry candle close)
  symbol: string; // broker symbol, e.g. 'XAUUSD' / 'GOLD'
  side: Side;
  setup: SetupName;
  entry: number;
  stopLoss: number;
  tp1: number; // close tp1ClosePct% here and move SL to breakeven
  tp2: number; // final target
  takeProfit: number; // === tp2 (back-compat)
  rr: number; // reward:risk to tp2
  slDistance: number; // USD per oz
  slPoints: number; // slDistance / pointSize (MT5 points)
  lots: number; // suggested volume
  riskUsd: number;
  riskPct: number;
  confidence: number; // 0-100
  reasons: string[];
  timeframe: Timeframe;
  regime: RegimeState;
  adx: number | null;
  session: SessionName;
  dxy: DxyVerdict;
  feed: string;
  priceSource: PriceSource;
  spread: number | null;
  warnings: string[];
  expiresAt: number; // do not enter after this time
  timeMachine?: TimeMachineStats | null;
  gatekeeper?: GatekeeperVerdict | null;
}

export type SignalStatus = 'OPEN' | 'TP1' | 'TP2' | 'SL' | 'BE' | 'EXPIRED';

/** Virtual outcome tracking (we never see real fills — MT5 mobile is manual). */
export interface TrackedSignal extends Signal {
  status: SignalStatus;
  /** realised R so far (TP1 partial counted), final once status is TP2/SL/BE/EXPIRED */
  resultR: number;
  updatedAt: number;
}

// ───────────────────────── Config ─────────────────────────

export interface StrategyConfig {
  timeframe: Timeframe; // entry timeframe, '5m'
  atrPeriod: number; // 14
  adxPeriod: number; // 14 (on M15)
  adxTrend: number; // 25
  adxRange: number; // 20
  atrDeadRatio: number; // 0.5  — M15 ATR below 0.5x its 20-bar mean → DEAD
  atrExhaustRatio: number; // 2.5 — above → EXHAUSTED
  minRR: number; // 1.5 (to tp2)
  minConfidence?: number; // 72 (Grade A / A+ only)
  asian: {
    enabled: boolean;
    rangeStartUtc: string; // '00:00'
    rangeEndUtc: string; // '07:00'
    triggerStartLondon: string; // '08:00' Europe/London local
    triggerEndLondon: string; // '10:00'
    minWidthUsd: number; // 3
    maxWidthUsd: number; // 35
    minSweepUsd: number; // 0.5
    maxSweepUsd: number; // 8
    slBufferUsd: number; // 0.5
  };
  orb: {
    enabled: boolean;
    rangeStartNy: string; // '08:20' America/New_York
    rangeEndNy: string; // '08:35'
    triggerEndNy: string; // '11:00'
    tp1Mult: number; // 1 x OR width
    tp2Mult: number; // 2 x OR width
    skipOnTier1News: boolean; // true
  };
  vwap: {
    enabled: boolean;
    londonAnchor: string; // '08:00' Europe/London
    nyAnchor: string; // '08:30' America/New_York
    activeEndLondon: string; // '12:00'
    activeEndNy: string; // '12:00'
    slAtrMult: number; // 1.5 x M5 ATR
  };
  asiaPullback: {
    enabled: boolean;
    startUtc: string; // '00:00' (07:00 GMT+7)
    endUtc: string; // '07:00' (14:00 GMT+7)
    emaFast: number; // 9
    emaSlow: number; // 21
    slAtrMult: number; // 1.5
    tp2AtrMult: number; // 3
  };
  pdhPdl?: {
    enabled: boolean;
    startUtc: string; // '07:00'
    endUtc: string; // '16:00'
    minSweepUsd: number; // 0.5
    maxSweepUsd: number; // 10
    slAtrBuffer: number; // 0.3
  };
  scalp?: {
    enabled: boolean;
    startUtc: string; // '07:00' (14:00 GMT+7 London Open)
    endUtc: string; // '19:00' (02:00 GMT+7 NY Close)
    emaFast: number; // 9
    emaSlow: number; // 21
    minSlUsd: number; // 2.5 (spread-safe floor)
    maxSlUsd: number; // 6.0 (strict scalp cap)
    slAtrBuffer: number; // 0.25
    tp1R: number; // 1.0
    tp2R: number; // 1.8
  };
  gatekeeperBlockSkip?: boolean;
  dxyFilter: boolean;
  corrWindow: number; // 30 bars
  decoupleThreshold: number; // -0.5
}

export interface RiskConfig {
  accountBalance: number; // 1000
  riskPct: number; // 0.5
  contractSize: number; // 100 oz per 1.00 lot
  pointSize: number; // 0.01 (2-digit) — set 0.001 for 3-digit brokers
  volumeStep: number; // 0.01
  minLot: number; // 0.01
  maxLot: number; // 50
  maxSpreadUsd: number; // 0.30
  dailyLossLimitPct: number; // 2
  maxConsecutiveLosses: number; // 3
  halveRiskAfterLosses: number; // 2
  tp1ClosePct: number; // 50
  signalExpiryMin: number; // 30
}

export type FeedKind = 'spot' | 'oanda' | 'yahoo' | 'sim';

export interface AppConfig {
  port: number;
  feed: FeedKind;
  symbol: string; // broker symbol shown in alerts
  timeframe: Timeframe; // '5m'
  spotUrl: string; // https://api.gold-api.com/price/XAU
  spotPollMs: number; // 3000
  yahooSymbol: string; // 'GC=F'
  dxySymbol: string; // 'DX-Y.NYB'
  dxyPollMs: number; // 60000
  oanda: { apiKey: string; accountId: string; env: 'practice' | 'live' } | null;
  newsUrl: string; // https://nfs.faireconomy.media/ff_calendar_thisweek.json
  newsFile: string | null; // optional local JSON fallback
  newsRefreshMs: number; // 6h
  newsPreMin: number; // 30
  newsPostMin: number; // 30
  newsCurrencies: string[]; // ['USD']
  newsImpacts: string[]; // ['High']
  telegramToken?: string;
  telegramChatId?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  publicUrl?: string; // optional link included in Telegram (e.g. http://192.168.1.10:3000)
  logFile: string;
  strategy: StrategyConfig;
  risk: RiskConfig;
  warnings: string[]; // config validation warnings (clamped / defaulted values)
}

// ───────────────────────── Delivery ─────────────────────────

export interface Notifier {
  readonly name: string;
  notify(signal: Signal): void | Promise<void>;
  /** optional: called when a tracked signal changes status (TP1/TP2/SL/BE/EXPIRED) */
  notifyUpdate?(signal: TrackedSignal): void | Promise<void>;
}

export type SignalListener = (signal: Signal) => void;

export interface OrderBlock {
  side: 'BULLISH' | 'BEARISH';
  low: number;
  high: number;
  startTime: number;
  mitigated: boolean;
  strength: number;
  label: string;
  tip: string;
}

export interface FairValueGap {
  side: 'BULLISH' | 'BEARISH';
  low: number;
  high: number;
  startTime: number;
  label: string;
  tip: string;
}

export interface CandleTag {
  time: number;
  price: number;
  kind: 'BULLISH_PLUS' | 'BEARISH' | 'SWEEP_LOW' | 'SWEEP_HIGH';
  text: string;
  tip: string;
}

export interface MarketStructure {
  orderBlocks: OrderBlock[];
  nearestAbove: OrderBlock | null;
  nearestBelow: OrderBlock | null;
  fvgs: FairValueGap[];
  tags: CandleTag[];
  range24h: { high: number; low: number; range: number; posPct: number } | null;
  summary: string;
}

/** Periodic market context (sent on every closed entry candle and every ~15s). */
export interface MarketContext {
  time: number;
  indicators: Indicators | null;
  levels: SessionLevels;
  regime: Regime;
  dxy: DxySnapshot | null;
  dxyVerdictLong: DxyVerdict;
  dxyVerdictShort: DxyVerdict;
  guard: GuardStatus;
  structure?: MarketStructure | null;
}

/** Snapshot served at /api/state and as the first SSE `state` event. */
export interface AppState {
  feed: string;
  priceSource: PriceSource;
  hasRealSpread: boolean;
  connected: boolean;
  symbol: string;
  timeframe: Timeframe;
  lastTick: Tick | null;
  candles: Candle[]; // last ~200 closed entry-TF candles + current forming (last item)
  context: MarketContext;
  signals: TrackedSignal[]; // most recent first, max 50
  risk: { accountBalance: number; riskPct: number; pointSize: number; contractSize: number };
  warnings: string[]; // config + runtime warnings
  historyLoaded: boolean; // false → indicators still warming up
  structure?: MarketStructure | null;
  paper?: import('./paperAccount.ts').PaperAccountSnapshot;
}

/**
 * SSE events on /events:
 *  state (AppState) · tick (Tick) · candle ({candle: Candle, closed: boolean})
 *  signal (TrackedSignal) · signal_update (TrackedSignal) · context (MarketContext)
 *  status ({connected: boolean, feed: string})
 */
export type SseEventName = 'state' | 'tick' | 'candle' | 'signal' | 'signal_update' | 'context' | 'status';
