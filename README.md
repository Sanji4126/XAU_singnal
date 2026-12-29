# XAUUSD Structure Signal Analyzer

Gold market structure, checked 5M entries, and paper trading for manual MT5 workflows. Open `/` to use the analyzer. Existing `/analyzer` links open the same screen.
Zero npm dependencies, Node 24+ native TypeScript.

> ⚠️ **Signals only, not financial advice.** No orders are ever placed automatically. Always verify the live price and spread on your MT5 chart before entering.

---

## Quick Start

```bash
cp .env.example .env   # optional — works out of the box with FEED=spot
node src/main.ts
```

On startup, the console prints both your local URL and your Wi-Fi LAN URL(s), for example:
```text
Analyzer (PC):    http://localhost:3000
Analyzer (Phone): http://192.168.1.25:3000
```

## Opening on Your Phone (Same Wi-Fi)

1. Make sure your phone and computer are on the **same Wi-Fi** network.
2. Open the printed **LAN URL** (e.g. `http://192.168.1.25:3000`) in Safari (iOS) or Chrome (Android).
3. **Add to Home Screen** (PWA manifest included) for a full-screen app feel.
4. When a signal arrives, tap **Entry**, **SL**, **TP1**, **TP2**, or **Lots** to copy the exact number into MT5 Mobile.

*(If your OS firewall prompts on first run, allow Node on your private/home network.)*

---

## Optional Telegram Market Updates

1. Open [@BotFather](https://t.me/BotFather) on Telegram, send `/newbot`, and copy the bot token.
2. Open your new bot and send it one message (e.g. `hi`).
3. Visit `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in a browser and copy your `chat.id`.
4. Add `TELEGRAM_TOKEN` and `TELEGRAM_CHAT_ID` (and optionally `PUBLIC_URL=http://<YOUR_LAN_IP>:3000`) to `.env`, then restart.

Telegram supports `/status` and `/news` in private chats and `/brief` for the configured owner when AI briefings are enabled. Entry plans, copy controls, and paper trades are in the web analyzer. The application uses the shared engine for market data, with the former Day Trader strategies available in offline tools.

---

## Price Feeds & Accuracy vs MT5 Broker

| `FEED` | Source | Accuracy vs MT5 | Notes |
|---|---|---|---|
| `spot` *(default)* | `gold-api.com` + basis-adjusted Yahoo `GC=F` history | Close to spot XAUUSD | Free, no key. Spread is unknown (`n/a`). |
| `oanda` | OANDA v20 streaming (`XAU_USD`) | Very close + **real bid/ask spread** | Requires `OANDA_API_KEY` & `OANDA_ACCOUNT_ID`. Enables `MAX_SPREAD_USD` guard. |
| `yahoo` | Yahoo `GC=F` (COMEX Futures) | **~$5–15 above spot** | Dashboard shows an amber warning banner. |
| `sim` | Built-in simulator | Fake prices | Offline testing only. Dashboard shows a red warning banner. |

---

## The 3 Setups (Plain Language)

Signals are evaluated **only on closed M5 candles** and gated by market regime (M15 ADX & ATR ratio):

1. **Asian Sweep (`ASIAN_SWEEP`)** — *Ranging / Neutral regime, London open*
   - Builds the Asian session high/low box (`00:00–07:00 UTC`).
   - If London (`08:00–10:00` London time) briefly sweeps below the Asian low (or above the high) and closes back inside, it signals a mean-reversion move toward the box midpoint (`TP1`) and opposite side (`TP2`).
2. **NY Opening Range Breakout (`NY_ORB`)** — *Trending regime, NY open*
   - Marks the `08:20–08:35 NY` opening range and waits for the first M5 close outside (`08:35–11:00 NY`).
   - Automatically skipped if a Tier-1 USD news release is scheduled at `08:30 NY` (`ORB_SKIP_TIER1=true`).
3. **Session VWAP Pullback (`VWAP_PULLBACK`)** — *Trending regime, London or NY*
   - Aligns with the H1 EMA50 trend after price impulses to ±1σ of session VWAP, then signals on a clean pullback touch & rejection of VWAP.

Each setup can fire at most **once per trading day**. DXY (US Dollar Index) acts as a macro filter (vetoing trades against strong dollar momentum unless gold & DXY are decoupled).

---

## Risk Settings & Guards

Configure in `.env` (see `.env.example` for all options):
- **Position sizing**: `ACCOUNT_BALANCE`, `RISK_PCT` (default `0.5%`), `CONTRACT_SIZE` (`100`), `POINT_SIZE` (`0.01` for 2-digit brokers, `0.001` for 3-digit brokers).
- **Daily risk lock**: Pauses signals if daily virtual P&L hits `-DAILY_LOSS_LIMIT_PCT` (default `2%`) or `MAX_CONSECUTIVE_LOSSES` (`3`). Risk halves after 2 consecutive losses.
- **News lock**: Pauses signals `NEWS_PRE_MIN` before and `NEWS_POST_MIN` after High-impact USD events (Fed/FOMC events use `-15m` / `+60m`).
- **Rollover & Weekend lock**: Pauses during daily rollover (`16:45–18:15 NY`) and weekend close (`Fri 17:00 – Sun 18:00 NY`).

---

## Backtest & Tests

```bash
# Run backtest on included 5-day GC=F fixture (or pass 'sim')
node src/backtest.ts
node src/backtest.ts sim 1000

# Run test suite
npm test
```

---

## Limitations & Disclaimer

- **Virtual tracking only**: Because you execute manually on MT5 Mobile, the app tracks `TP1`/`TP2`/`SL`/`BE`/`EXPIRED` using feed prices rather than your actual broker fills.
- **Spot vs Broker**: Small price differences ($0.20–$1.50) can exist between public spot feeds and your MT5 broker. Always check your MT5 chart before placing an order.
- **Disclaimer**: This software is for educational and informational purposes only. Trading XAUUSD carries substantial risk of loss.


### Adaptive structure learning

The learner uses the latest 50 completed historical replay trades in closure order. Candidates use only earlier closed outcomes. Pattern penalties require eight TP2/SL outcomes. Counter-trend penalties and wick cushions require eight completed outcomes and three qualifying losses. Wick losses require candle recovery across the stop. BE outcomes do not count as pattern wins. Winning streaks receive no confidence boost.

These thresholds are provisional engineering choices. Learning is reconstructed from chart history, not persisted broker fills. Confidence is a heuristic score. Future profitability requires chronological held-out evaluation with execution costs.

Research references include https://scikit-learn.org/stable/modules/generated/sklearn.model_selection.TimeSeriesSplit.html and https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf. These inform validation practice, not the numerical thresholds.


### Candle analysis upgrade

Structure signals now use timestamped closed 15-minute and hourly candles for trend alignment. Current external trend snapshots remain display context. The planner rejects structural stops beyond its volatility limit instead of moving them inside the invalidation level. Opposing order blocks require at least one initial risk distance of clearance.

Candle-quality checks use prior-bar ATR, directional close location, ten-bar price efficiency and candle continuity. Continuation entries require efficiency of at least 0.2. Trigger range must be 0.3 to 2.6 times prior ATR, with a directional close location of at least 0.55. These are provisional heuristic thresholds, not calibrated win probabilities. Accepted signals explain their quality measurements. Rejected latest candidates can explain WAIT decisions.

The upgrade runs locally in the existing TypeScript analyzer. It does not call a GPT model at runtime. Tests verify behavior and historical snapshot isolation. Profitability and broker execution performance still require forward evaluation. ATR background is available at https://www.fidelity.com/learning-center/trading-investing/technical-analysis/technical-indicator-guide/atr.


### Forward candle replay

Run `node src/candleAudit.ts tests/fixtures/yahoo-gc-5m.json 0.3` to evaluate sequential decisions with next-bar opening entries, 50% TP1 exits, adverse OHLC ordering and a round-trip price cost of $0.30 per ounce. The input can also be an oldest-first Candle JSON array. Results include closed and unresolved counts, returns in initial-risk units and closed-trade drawdown. Open-position floating losses are excluded from that drawdown. Append `--news tests/fixtures/ff-calendar.json` to apply the default USD high-impact filter to supplied events. The replay assumes simulated fills. Calendar coverage may be partial.

The bundled 944-bar futures fixture produced 19 closed trades, 11 wins, 8 losses and -1.16R under those assumptions, with one unresolved position. This is a diagnostic sample, not evidence of live profitability. The live structure paper tracker now validates current entry prices, stale signals, affordable lot sizes and configured risk percentage. Opening spread is charged once, and server entry paths respect the full engine guard result.

### Economic release filter

The live engine, chart and historical audits skip new setups when any part of the trigger candle overlaps a configured news blackout. A candle starting at the end of a completed blackout is eligible. Existing position tracking continues through news. The calendar uses scheduled times only. Missing events cannot be filtered. The rationale comes from [Elder, Miao and Ramchander on metal futures](https://ideas.repec.org/a/eee/jbfina/v36y2012i1p51-65.html). The timing windows are strategy settings.

### Live entry checks

The analyzer accepts a new entry for one bar after the trigger closes. It requires a quote timestamp within 60 seconds, a passing market guard and no directional DXY veto. V2 waits when the quote has moved at least halfway from the trigger close to the stop. The chart and copy controls use the same checked quote. The paper tracker sizes against its own balance on M5 candle closes. Both include the quoted spread or a $0.25 estimate in the stop budget and net TP2 ratio.

Use `node src/candleAudit.ts tests/fixtures/yahoo-gc-5m.json 0.3 --confirm-sweeps` to compare an experimental second-candle confirmation against the default replay. This experiment applies only to historical analysis. The replay evaluates candle setups independently of live quote freshness, account limits and external filters.

### Analyzer v2.0

Live 5M continuation entries require alignment from completed 15M and 1H bars. An FVG retest must close beyond the far edge in the entry direction. A pullback BOS must close past the previous five-bar extreme. Sweeps without alignment on both higher timeframes need the next 5M close to hold the sweep extreme and follow through. Entries need at least one initial risk distance of clearance from an opposing order block. The analyzer keeps its structural stops and disables automatic widening based on past wick losses.

Starting at the second full paper stop-out in a GMT+7 day, each full stop-out pauses new entries for an hour or until midnight, whichever comes first. The configured daily paper loss limit pauses entries until midnight. Open positions continue updating during pauses. The paper tracker shows each stop-out's original entry and stop, along with how far price went in the trade's favor. Paper state is held in memory and a server restart or manual reset clears it. The 15M and 1H tabs show chart and replay context.

Manual paper resets are disabled by default. Set `STRUCTURE_PAPER_RESET_TOKEN` to a long random token in the server environment to enable the owner reset dialog. The token is sent only with a reset request. Use the dialog over HTTPS or on localhost.

Compare v1 and v2 on the same candles with the same minimum reward-to-risk check after costs. V2 also applies the stricter quote-distance check.

```bash
node src/candleAudit.ts tests/fixtures/yahoo-gc-5m.json 0.3 --compare
```

The comparison reports closed trades, full stops, net return and drawdown in units of the initial risk (R). It uses next-bar opens, conservative treatment of ambiguous candle paths, and a 50% partial exit at TP1. It includes the v2 stop cooldown. Account sizing, live quotes and actual fills are evaluated separately from this replay.
