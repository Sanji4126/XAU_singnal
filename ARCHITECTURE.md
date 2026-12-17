# xau-signals v2 — Architecture & Build Contract

Mobile-first XAUUSD day-trading **signal copilot**. Signals only — the user executes manually on **MT5 Mobile**.
Zero-dependency **Node 24 native TypeScript** (`node file.ts`): relative imports use `.ts`, type-only imports use `import type`, no enums, no constructor parameter properties, no npm packages (only `node:` built-ins + global `fetch`). Library code never writes to stdout (only `main.ts` and the `backtest.ts` CLI may print).

Lead-owned (do not edit without asking): `src/types.ts`, `src/config.ts`, `src/time.ts`, `ARCHITECTURE.md`, `package.json`, `tests/fixtures/*`.

## Data flow

```
Feed (spot | oanda | yahoo | sim) ──ticks──► CandleBuilder(5m, cap 1500) ──closed M5──► aggregate M15 / H1
   └─ history('5m', 1000) warm-up                                              │
DxySource (Yahoo DX-Y.NYB 5m) ─────────────────────────────────────────────────┤
CalendarSource (ForexFactory weekly JSON, file fallback) ──────────────────────┤
                                                                               ▼
        computeIndicators · computeRegime · computeLevels · dxySnapshot · newsStatus
                                                                               ▼
        evaluateGuards (weekend, rollover, news lock, daily loss lock, spread) ── blocked → context only
                                                                               ▼
        evaluateSetups (ASIAN_SWEEP · NY_ORB · VWAP_PULLBACK, regime-gated, 1/setup/day)
                                                                               ▼
        dxyVerdict veto → minRR check → positionSize (lots, risk $) → TrackedSignal
                                                                               ▼
        SignalBus ──► Telegram (MT5-ready card) · console · JSONL log · SSE dashboard
        ticks ──► trackSignalOnTick (virtual TP1/BE/TP2/SL) ──► DailyRiskTracker + signal_update
```

Real sample API payloads for tests: `tests/fixtures/yahoo-gc-5m.json` (GC=F 5m, 5 days, contains null bars), `tests/fixtures/yahoo-dxy-5m.json`, `tests/fixtures/ff-calendar.json` (contains USD High "PPI m/m" at `2026-12-15T08:30:00-05:00`), `tests/fixtures/gold-api-xau.json` (`{"price":3693.3,...}`).

Shared helpers already implemented in `src/time.ts`: `NY`, `LONDON`, `UTC`, `zonedParts(ms,tz)`, `tzOffsetMs`, `hhmmToMin`, `inWindow(min,start,end)`, `zonedTimeToMs(dateKey,hhmm,tz)`, `utcDayKey`, `nyDayKey`, `tradingDayKey` (rolls 17:00 NY), `isRollover` (16:45–18:15 NY), `isWeekendClosed` (Fri 17:00 → Sun 18:00 NY), `sessionOf`.
`src/config.ts` exports `loadConfig(envPath?, env?)`, `DEFAULT_STRATEGY`, `DEFAULT_RISK`.

---

## Builder A — Market data & macro (team-backend "data")

Owns: `src/feed/spot.ts`, `src/feed/yahoo.ts`, `src/feed/oanda.ts`, `src/feed/sim.ts`, `src/feed/live.ts`, `src/feed/index.ts`, `src/macro/dxy.ts`, `src/macro/calendar.ts`, tests `tests/feeds.test.ts`, `tests/macro.test.ts`, `tests/live-feed.test.ts`.

```ts
// feed/yahoo.ts — Yahoo v8 chart API (needs header 'User-Agent: Mozilla/5.0')
export function parseYahooChart(json: unknown): { candles: Candle[]; lastPrice: number | null };
  // ms times, skip bars with any null OHLC, volume floor 1, sorted, de-duplicated
export function yahooChartUrl(symbol: string, tf: Timeframe, range: string): string;
export function fetchYahooCandles(symbol: string, tf: Timeframe, count: number, fetchFn?: typeof fetch): Promise<{ candles: Candle[]; lastPrice: number | null }>;
  // interval 1m|5m|15m|60m; pick smallest valid range covering `count` (1m≤7d, 5m/15m≤60d, 60m≤730d); return last `count`
export function createYahooFeed(opts: { symbol: string; pollMs: number; fetchFn?: typeof fetch; onStatus?: (c: boolean) => void }): PriceFeed;
  // name 'yahoo', priceSource 'futures', hasRealSpread false; polls meta.regularMarketPrice; history() via fetchYahooCandles

// feed/spot.ts — DEFAULT feed: gold-api.com spot ticks + basis-adjusted Yahoo GC=F history
export function createSpotFeed(opts: { url: string; pollMs: number; yahooSymbol: string; fetchFn?: typeof fetch; onStatus?: (c: boolean) => void }): PriceFeed;
  // name 'spot', priceSource 'spot', hasRealSpread false. Ticks: extractPrice() from live.ts, bid=ask=price, spread null.
  // Skip duplicate unchanged prices? NO — emit every poll (candles need time progression) but never emit NaN.
  // history(tf,count): fetch Yahoo candles + one spot price; basis = futuresLast - spot; shift OHLC by -basis (round 2dp).
  // If spot fetch fails, return unshifted futures candles? NO — reject (engine then warms up from live ticks).
  // Backoff on errors (double pollMs up to 60s), onStatus only on change, never throws from timers, stop() is restart-safe.

// feed/oanda.ts — OANDA v20 (practice: api-fxpractice.oanda.com / stream-fxpractice.oanda.com; live: api-fxtrade / stream-fxtrade)
export function parseOandaPriceLine(line: string): Tick | null; // type PRICE → bid/ask from bids[0]/asks[0], price=mid, spread=ask-bid; HEARTBEAT → null
export function parseOandaCandles(json: unknown): Candle[]; // complete===true only, mid o/h/l/c, time ISO → ms, volume
export function createOandaFeed(opts: { apiKey: string; accountId: string; env: 'practice' | 'live'; fetchFn?: typeof fetch; onStatus?: (c: boolean) => void }): PriceFeed;
  // name 'oanda', priceSource 'spot', hasRealSpread true; streams NDJSON via fetch body reader (instrument XAU_USD), Bearer auth,
  // reconnect w/ backoff; history(tf,count): GET /v3/instruments/XAU_USD/candles?granularity=M5&count=N&price=M (M1/M5/M15/H1)

// feed/sim.ts — keep createSimModel/createSimFeed/generateSimCandles; default startPrice 3680; add priceSource 'sim', hasRealSpread false, history() → generateSimCandles
// feed/live.ts — keep extractPrice(json) + createLiveFeed (add priceSource 'spot', hasRealSpread false)
// feed/index.ts
export function createFeed(cfg: AppConfig, onStatus?: (c: boolean) => void, fetchFn?: typeof fetch): PriceFeed; // switch cfg.feed

// macro/dxy.ts
export function createDxySource(opts: { symbol: string; pollMs: number; fetchFn?: typeof fetch }): DxySource; // Yahoo 5m, first load range 5d, then 1d merges by time, cap 2000
export function dxySnapshot(xauM5: Candle[], dxyM5: Candle[], cfg: StrategyConfig, now: number, lastUpdate: number | null): DxySnapshot;
  // sma20 of DXY closes; bias UP if last > sma20*(1+0.0002), DOWN if < sma20*(1-0.0002), else FLAT;
  // corr: Pearson of simple returns over the last cfg.corrWindow candle times present in BOTH series (null if < corrWindow/2 pairs);
  // decoupled = corr !== null && corr > cfg.decoupleThreshold; stale = lastUpdate null or now - lastUpdate > 15 min
export function dxyVerdict(side: Side, snap: DxySnapshot | null, enabled: boolean): DxyVerdict;
  // !enabled → DISABLED; null/stale/bias null → UNKNOWN; decoupled → NEUTRAL;
  // BUY: DOWN→CONFIRMS, UP→VETO, FLAT→NEUTRAL; SELL mirrored

// macro/calendar.ts
export function parseForexFactory(json: unknown): NewsEvent[]; // [{title,country,date(ISO w/ offset),impact}] → NewsEvent (currency=country)
export function parseNewsFile(json: unknown): NewsEvent[]; // accepts FF shape OR { events: [{ time: ISO, title, currency, impact }] }
export function isFedEvent(title: string): boolean; // /FOMC|Federal Funds Rate|Fed Chair|Powell|Monetary Policy/i
export function newsStatus(events: NewsEvent[], now: number, opts: { preMin: number; postMin: number; currencies: string[]; impacts: string[]; source: 'live' | 'file' | 'none'; stale: boolean }): NewsStatus;
  // filter by currency+impact; locked if now ∈ [t - pre, t + post]; Fed events use [t - 15m, t + 60m]
export function hasTier1At0830(events: NewsEvent[], now: number, currencies: string[], impacts: string[]): boolean; // filtered event at 08:30 NY on now's NY date
export function createCalendar(opts: { url: string; file: string | null; refreshMs: number; fetchFn?: typeof fetch }): CalendarSource;
  // fetch FF JSON (User-Agent header); on failure fall back to file; keep last good events; stale() per types.ts
```

## Builder B — Analysis engine (team-backend "core")

Owns: `src/candles.ts`, `src/indicators.ts`, `src/setups/asianSweep.ts`, `src/setups/nyOrb.ts`, `src/setups/vwapPullback.ts`, `src/strategy.ts`, `src/risk.ts`, `src/guards.ts`, `src/signalBus.ts`, `src/engine.ts`, `src/backtest.ts`, tests `tests/candles.test.ts`, `tests/indicators.test.ts`, `tests/strategy.test.ts`, `tests/risk.test.ts`, `tests/guards.test.ts`, `tests/signalBus.test.ts`, `tests/engine.test.ts`, `tests/backtest.test.ts`, `tests/helpers.ts`.

```ts
// candles.ts (keep timeframeMs, bucketStart)
export function createCandleBuilder(tf: Timeframe, cap?: number /* 1500 */): CandleBuilder;
export function aggregateCandles(candles: Candle[], tf: Timeframe, closedOnly?: boolean /* true: drop trailing incomplete bucket */): Candle[];

// indicators.ts (keep ema, rsi, atr — same semantics, NaN warm-up)
export function adx(candles: Candle[], period: number): { adx: number[]; plusDi: number[]; minusDi: number[] }; // Wilder
export function sessionVwap(candles: Candle[], anchorMs: number): { vwap: number; sd: number } | null; // typical price, volume-weighted, candles with time >= anchor
export function computeIndicators(m5: Candle[], m15: Candle[], h1: Candle[], cfg: StrategyConfig): Indicators | null;
  // h1Trend: UP if last H1 close > EMA50 and EMA50 rising over 3 bars, DOWN mirrored, else FLAT
export function computeRegime(m15: Candle[], cfg: StrategyConfig): Regime;
  // UNKNOWN if insufficient; DEAD if atrRatio < atrDeadRatio; EXHAUSTED if > atrExhaustRatio; TRENDING adx ≥ adxTrend; RANGING adx < adxRange; else NEUTRAL
export function computeLevels(m5: Candle[], now: number, cfg: StrategyConfig): SessionLevels;
  // Asian box = today's UTC [rangeStartUtc, rangeEndUtc) once now ≥ rangeEnd; OR box = today's NY [rangeStartNy, rangeEndNy) once now ≥ rangeEnd;
  // VWAP anchor = NY anchor if NY local ≥ nyAnchor and < 17:00, else London anchor if London local ≥ londonAnchor and < 16:30, else null. Bands ±1σ/±2σ.

// setups/*.ts — PURE, evaluate ONLY the last closed M5 candle, return null when not triggered
export function detectAsianSweep(ctx: StrategyContext): SetupCandidate | null;
  // window: London local [triggerStartLondon, triggerEndLondon); width ∈ [minWidth, maxWidth];
  // BUY: some candle since rangeEnd had low < asianLow - minSweep and low ≥ asianLow - maxSweep, last candle closes back > asianLow;
  // SL = sweep extreme - slBufferUsd; TP1 = box midpoint; TP2 = asianHigh. SELL mirrored.
export function detectNyOrb(ctx: StrategyContext): SetupCandidate | null;
  // skip if cfg.orb.skipOnTier1News && ctx.tier1NewsToday; window NY [rangeEndNy, triggerEndNy);
  // BUY: last M5 close > orHigh and previous close ≤ orHigh (first close outside); SL = OR midpoint; TP1 = entry + tp1Mult*width; TP2 = entry + tp2Mult*width. SELL mirrored.
export function detectVwapPullback(ctx: StrategyContext): SetupCandidate | null;
  // active only inside the anchored session's window (London [londonAnchor, activeEndLondon) / NY [nyAnchor, activeEndNy));
  // BUY: h1Trend UP; since anchor some high ≥ vwapUpper1 (impulse); last candle low ≤ vwap and close > vwap;
  // SL = min(last low, entry - slAtrMult*ATR) ; TP2 = max(vwapUpper2, entry + 2R) ; TP1 = entry + 1R. SELL mirrored.

// strategy.ts
export function evaluateSetups(ctx: StrategyContext): SetupCandidate[];
  // regime gate: UNKNOWN/DEAD/EXHAUSTED → []; ASIAN_SWEEP needs RANGING or NEUTRAL; NY_ORB & VWAP_PULLBACK need TRENDING;
  // skip setups in ctx.usedSetups and disabled ones; drop candidates whose rr(tp2) < cfg.minRR; round prices 2dp

// risk.ts
export function positionSize(entry: number, stopLoss: number, riskUsd: number, risk: RiskConfig): { lots: number; riskUsd: number; slDistance: number; slPoints: number; overRisk: boolean };
  // lots = floor_to_step(riskUsd / (slDistance * contractSize)), clamp [minLot, maxLot]; overRisk when minLot exceeds intended risk; riskUsd = actual
export interface DailyRiskTracker { state(now: number): DailyRiskState; recordSignal(setup: SetupName, now: number): void; recordOutcome(resultR: number, riskUsd: number, now: number): void }
export function createDailyRiskTracker(risk: RiskConfig): DailyRiskTracker;
  // day = tradingDayKey; lock when pnlUsd ≤ -balance*dailyLossLimitPct/100 or consecutiveLosses ≥ maxConsecutiveLosses;
  // riskPctNow = riskPct/2 when consecutiveLosses ≥ halveRiskAfterLosses; wins reset consecutive; BE (|r|<0.05) counts neither
export function trackSignalOnTick(sig: TrackedSignal, price: number, now: number, risk: RiskConfig): TrackedSignal | null; // returns NEW object when status/result changes
  // OPEN: SL hit → SL (-1R); TP1 hit → TP1 (SL moves to entry; resultR = p*r1, p = tp1ClosePct/100);
  // TP1: back to entry → BE (resultR = p*r1); TP2 hit → TP2 (p*r1 + (1-p)*rr);
  // trading-day roll while OPEN/TP1 → EXPIRED (OPEN 0R, TP1 keeps p*r1)

// guards.ts
export function evaluateGuards(i: { now: number; tick: Tick | null; hasRealSpread: boolean; priceSource: PriceSource; news: NewsStatus; daily: DailyRiskState; risk: RiskConfig; dxy: DxySnapshot | null; dxyEnabled: boolean; historyLoaded: boolean }): GuardStatus;
  // block: weekend, rollover, news.locked, daily.locked, (hasRealSpread && spread > maxSpreadUsd), !historyLoaded && not enough data
  // warnings: spread unknown, news source none/stale, priceSource futures/sim, dxy stale (when enabled), dxy decoupled

// signalBus.ts
export interface SignalBus { subscribe(l: (s: TrackedSignal) => void): () => void; publish(s: TrackedSignal): void; replace(s: TrackedSignal): void; history(): TrackedSignal[] /* newest first */ }
export function createSignalBus(maxHistory?: number /* 50 */): SignalBus;

// engine.ts
export interface Engine {
  start(): Promise<void>; // loads history (feed.history?.('5m', 1000), drop incomplete last bar), starts dxy, calendar, feed, 15s context timer (unref)
  stop(): void;
  bus: SignalBus;
  getState(): AppState;
  getContext(): MarketContext;
  onTick(l: (t: Tick) => void): () => void;
  onCandle(l: (c: Candle, closed: boolean) => void): () => void;
  onStatus(l: (connected: boolean) => void): () => void;
  onContext(l: (ctx: MarketContext) => void): () => void;
  onSignalUpdate(l: (s: TrackedSignal) => void): () => void;
}
export function createEngine(cfg: AppConfig, deps?: { feed?: PriceFeed; dxy?: DxySource | null; calendar?: CalendarSource | null; now?: () => number; fetchFn?: typeof fetch }): Engine;
  // default deps built from cfg via createFeed / createDxySource / createCalendar (null = disabled).
  // On each closed M5: build StrategyContext (now = candle.time + 5m), guards, setups, dxy veto (VETO drops; CONFIRMS +10 conf; decoupled → warning),
  // sizing with daily.riskPctNow, expiresAt = now + signalExpiryMin, id = `${time}-${setup}-${side}`, publish + recordSignal. Never throws into feeds.

// backtest.ts
export interface BacktestResult { trades: TrackedSignal[]; wins: number; losses: number; breakeven: number; winRate: number /* 0..1 of decided */; totalR: number; maxDrawdownR: number; bySetup: Record<string, { trades: number; totalR: number }> }
export function backtest(m5: Candle[], cfg: StrategyConfig, risk: RiskConfig, opts?: { spreadUsd?: number /* 0.25 */; slippageUsd?: number /* 0.05 */; news?: NewsEvent[] }): BacktestResult;
  // no look-ahead; entry = signal close ± (spread/2 + slippage) adverse; resolve with later candles' high/low, SL first if both in one candle; daily limits + guards (weekend/rollover/news)
  // CLI (import.meta.main): `node src/backtest.ts [fixture.json | sim] [count]`, default tests/fixtures/yahoo-gc-5m.json
```

## Builder C — Delivery: server, mobile dashboard, alerts (team-frontend)

Owns: `src/notifiers/telegram.ts`, `src/notifiers/console.ts`, `src/notifiers/log.ts`, `src/server.ts`, `public/index.html`, `public/manifest.webmanifest`, `src/main.ts`, `README.md`, `.env.example`, tests `tests/notifiers.test.ts`, `tests/server-nosocket.test.ts`, `tests/server.test.ts`.

```ts
// notifiers/telegram.ts (HTML parse_mode, escape all dynamic text)
export function formatTelegramMessage(s: Signal, opts?: { publicUrl?: string }): string; // MT5-ready card
export function formatTelegramUpdate(s: TrackedSignal): string; // e.g. "✅ TP1 hit — close 50%, move SL to entry 3701.20"
export function createTelegramNotifier(token: string, chatId: string, fetchFn?: typeof fetch, opts?: { publicUrl?: string }): Notifier; // notify + notifyUpdate, errors → stderr only
export function sendTelegramText(token: string, chatId: string, html: string, fetchFn?: typeof fetch): Promise<boolean>;
export function createTelegramCommands(opts: { token: string; chatId: string; getState: () => AppState; fetchFn?: typeof fetch }): { start(): void; stop(): void };
  // long-poll getUpdates (timeout 25s); only answers messages from chatId; /status /last /help
// notifiers/console.ts: createConsoleNotifier(): Notifier ; notifiers/log.ts: createLogNotifier(path): Notifier (JSONL, also logs updates)

// server.ts
export function createServer(engine: Engine, cfg: AppConfig, publicDir?: string, host?: string /* '0.0.0.0' */): { listen(): Promise<void>; close(): Promise<void> };
  // GET / (index.html), /manifest.webmanifest, /events (SSE), /api/state, /api/signals, /api/context, /health; 404 else; 405 non-GET/HEAD
  // SSE: initial `state`; forwards tick (throttle ≤ 2/s per client), candle {candle, closed}, signal, signal_update, context, status; keepalive 15s;
  // backpressure: drop a client when res.writableLength > 1 MB or write() errors; cleanup on close

// main.ts: loadConfig → print warnings → createEngine(cfg) → notifiers (console + log + telegram if configured; each wrapped) on bus.subscribe + engine.onSignalUpdate
//          → telegram commands → server.listen on 0.0.0.0 → print local + LAN URLs (os.networkInterfaces) for opening on the phone → await engine.start()
//          → startup Telegram message → graceful SIGINT/SIGTERM
```

Dashboard (`public/index.html`, single file, no CDN, works offline, mobile-first ≤ 430px primary, scales up to desktop):
- Header: live price, change, feed badge; red banner if priceSource `sim`, amber if `futures`.
- Status pills: Session · Regime + ADX · DXY bias/corr · News (LOCKED / next event countdown) · Rollover/Weekend · Daily risk (losses, P&L R, locked).
- Active signal card (latest OPEN/TP1 not expired): setup, BUY/SELL, Entry/SL/TP1/TP2/Lots/Risk $ as large **tap-to-copy** tiles, SL points, expiry countdown, status, reasons, warnings.
- Chart (canvas): M5 candles + Asian box, OR high/low, session VWAP ±1σ/±2σ, latest signal entry/SL/TP lines; touch-friendly.
- Signal history with status chips (OPEN/TP1/TP2/SL/BE/EXPIRED) and result R.
- Settings sheet: sound + browser notification toggles (localStorage). PWA manifest for "Add to Home Screen".
- Permanent disclaimer: "Signals only — not financial advice. Verify price on your MT5 chart before entering."
