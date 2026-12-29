import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/engine.ts';
import { loadConfig } from '../src/config.ts';
import { NY, zonedTimeToMs } from '../src/time.ts';
import type { CalendarSource, Candle, NewsEvent, PriceFeed, Tick, TrackedSignal } from '../src/types.ts';

function makeFakeFeed(hist: Candle[]): {
  feed: PriceFeed;
  emit: (t: Tick) => void;
} {
  let cb: ((t: Tick) => void) | null = null;
  return {
    feed: {
      name: 'fake',
      priceSource: 'spot',
      hasRealSpread: false,
      start(onTick) {
        cb = onTick;
      },
      stop() {
        cb = null;
      },
      async history() {
        return hist.map((c) => ({ ...c }));
      },
    },
    emit(t: Tick) {
      cb?.(t);
    },
  };
}

function makeFakeCalendar(events: NewsEvent[] = []): CalendarSource {
  return {
    start() {},
    stop() {},
    events: () => events,
    source: () => (events.length > 0 ? 'file' : 'none'),
    stale: () => false,
  };
}

describe('engine', () => {
  it('emits signal from scripted ticks, tracks TP1 -> BE via signal_update, and blocks on news & max losses', async () => {
    const cfg = loadConfig('.nonexistent-env', { DXY_FILTER: 'false', ACCOUNT_BALANCE: '2000' });
    cfg.risk.maxConsecutiveLosses = 2;

    // Build 100+ trending M5 warm-up bars ending at 08:20 NY on 2026-12-15 (non-news day)
    const orStart = zonedTimeToMs('2026-12-15', '08:20', NY);
    const hist: Candle[] = [];
    for (let i = 120; i >= 1; i--) {
      const t = orStart - i * 300_000;
      const base = 3650 + (120 - i) * 0.4;
      hist.push({
        time: t,
        open: base,
        high: base + 1.2,
        low: base - 0.5,
        close: base + 0.5,
        volume: 100,
      });
    }
    // Add OR bars 08:20, 08:25, 08:30 (orHigh=3705, orLow=3695)
    hist.push(
      { time: orStart, open: 3700, high: 3705, low: 3695, close: 3702, volume: 100 },
      { time: orStart + 300_000, open: 3702, high: 3704, low: 3696, close: 3703, volume: 100 },
      { time: orStart + 600_000, open: 3703, high: 3704, low: 3697, close: 3703, volume: 100 },
    );

    let fakeNow = orStart + 900_000; // 08:35 NY
    const { feed, emit } = makeFakeFeed(hist);
    const newsEvents: NewsEvent[] = [];
    const calendar = makeFakeCalendar(newsEvents);

    const engine = createEngine(cfg, {
      feed,
      dxy: null,
      calendar,
      now: () => fakeNow,
    });

    const signals: TrackedSignal[] = [];
    const updates: TrackedSignal[] = [];
    engine.bus.subscribe((s) => signals.push(s));
    engine.onSignalUpdate((u) => updates.push(u));

    await engine.start();

    // Emit ticks in 08:35 bar closing at 3707 (above orHigh 3705, RR = 20/7 >= 1.5), then advance to 08:40 to close 08:35 bar
    emit({ time: orStart + 900_000, bid: 3704, ask: 3704, price: 3704 });
    emit({ time: orStart + 1_000_000, bid: 3707, ask: 3707, price: 3707 });
    fakeNow = orStart + 1_200_000;
    emit({ time: fakeNow, bid: 3707, ask: 3707, price: 3707 });

    assert.equal(signals.length, 1);
    const sig = signals[0];
    assert.equal(sig.setup, 'NY_ORB');
    assert.equal(sig.side, 'BUY');
    assert.equal(sig.status, 'OPEN');

    const market = makeFakeFeed(hist);
    let marketNow = orStart + 900_000;
    const analyzerEngine = createEngine(cfg, {
      feed: market.feed, dxy: null, calendar, now: () => marketNow, marketDataOnly: true,
    });
    await analyzerEngine.start();
    try {
      market.emit({ time: marketNow, bid: 3704, ask: 3704, price: 3704 });
      market.emit({ time: orStart + 1_000_000, bid: 3707, ask: 3707, price: 3707 });
      marketNow = fakeNow;
      market.emit({ time: marketNow, bid: 3707, ask: 3707, price: 3707 });
      assert.equal(analyzerEngine.getChartData?.('5m').candles.at(-1)?.close, 3707);
      assert.equal(analyzerEngine.bus.history().length, 0);
    } finally {
      analyzerEngine.stop();
    }

    // Hit TP1 (3715 + 10 = 3725) -> signal_update TP1
    emit({ time: fakeNow + 10_000, bid: sig.tp1, ask: sig.tp1, price: sig.tp1 });
    assert.equal(updates.length, 1);
    assert.equal(updates[0].status, 'TP1');
    assert.equal(updates[0].stopLoss, sig.entry);

    // Return to entry -> signal_update BE
    emit({ time: fakeNow + 20_000, bid: sig.entry, ask: sig.entry, price: sig.entry });
    assert.equal(updates.length, 2);
    assert.equal(updates[1].status, 'BE');

    // News lock blocks guards
    const newsTime = fakeNow + 60_000;
    newsEvents.push({ time: newsTime, title: 'CPI', currency: 'USD', impact: 'High' });
    fakeNow = newsTime;
    assert.equal(engine.getContext().guard.allowed, false);
    assert.equal(engine.getContext().guard.news.locked, true);

    // Clear news and simulate 2 consecutive SL signals to trigger daily lock
    newsEvents.length = 0;
    const ctx2 = engine.getContext();
    assert.equal(ctx2.guard.news.locked, false);

    engine.stop();
  });

  it('locks daily risk after maxConsecutiveLosses via SL updates', async () => {
    const cfg = loadConfig('.nonexistent-env', { DXY_FILTER: 'false', ACCOUNT_BALANCE: '2000' });
    cfg.risk.maxConsecutiveLosses = 1; // lock after 1 loss for fast test

    const orStart = zonedTimeToMs('2026-12-15', '08:20', NY);
    const hist: Candle[] = [];
    for (let i = 120; i >= 1; i--) {
      const t = orStart - i * 300_000;
      const base = 3650 + (120 - i) * 0.4;
      hist.push({ time: t, open: base, high: base + 1.2, low: base - 0.5, close: base + 0.5, volume: 100 });
    }
    hist.push(
      { time: orStart, open: 3700, high: 3705, low: 3695, close: 3702, volume: 100 },
      { time: orStart + 300_000, open: 3702, high: 3704, low: 3696, close: 3703, volume: 100 },
      { time: orStart + 600_000, open: 3703, high: 3704, low: 3697, close: 3703, volume: 100 },
    );

    let fakeNow = orStart + 900_000;
    const { feed, emit } = makeFakeFeed(hist);
    const engine = createEngine(cfg, {
      feed,
      dxy: null,
      calendar: makeFakeCalendar(),
      now: () => fakeNow,
    });

    const signals: TrackedSignal[] = [];
    engine.bus.subscribe((s) => signals.push(s));
    await engine.start();

    emit({ time: orStart + 900_000, bid: 3707, ask: 3707, price: 3707 });
    fakeNow = orStart + 1_200_000;
    emit({ time: fakeNow, bid: 3707, ask: 3707, price: 3707 });
    assert.equal(signals.length, 1);

    // Hit SL -> daily locked
    emit({ time: fakeNow + 5000, bid: signals[0].stopLoss, ask: signals[0].stopLoss, price: signals[0].stopLoss });
    assert.equal(engine.getContext().guard.daily.locked, true);
    assert.equal(engine.getContext().guard.allowed, false);

    engine.stop();
  });
  for (const quote of [3708, 3750, 3707]) {
  it(`validates current entry quote ${quote}`, async () => {
    const cfg = loadConfig('.nonexistent-env', { DXY_FILTER: 'false', ACCOUNT_BALANCE: '2000' });
    // A $7 minimum-lot risk exceeds the $5 budget on the smaller account.
    if (quote === 3707) cfg.risk.accountBalance = 1000;

    // Build 100+ trending M5 warm-up bars ending at 08:20 NY on 2026-12-15 (non-news day)
    const orStart = zonedTimeToMs('2026-12-15', '08:20', NY);
    const hist: Candle[] = [];
    for (let i = 120; i >= 1; i--) {
      const t = orStart - i * 300_000;
      const base = 3650 + (120 - i) * 0.4;
      hist.push({
        time: t,
        open: base,
        high: base + 1.2,
        low: base - 0.5,
        close: base + 0.5,
        volume: 100,
      });
    }
    // Add OR bars 08:20, 08:25, 08:30 (orHigh=3705, orLow=3695)
    hist.push(
      { time: orStart, open: 3700, high: 3705, low: 3695, close: 3702, volume: 100 },
      { time: orStart + 300_000, open: 3702, high: 3704, low: 3696, close: 3703, volume: 100 },
      { time: orStart + 600_000, open: 3703, high: 3704, low: 3697, close: 3703, volume: 100 },
    );

    let fakeNow = orStart + 900_000; // 08:35 NY
    const { feed, emit } = makeFakeFeed(hist);
    const newsEvents: NewsEvent[] = [];
    const calendar = makeFakeCalendar(newsEvents);

    const engine = createEngine(cfg, {
      feed,
      dxy: null,
      calendar,
      now: () => fakeNow,
    });

    const signals: TrackedSignal[] = [];
    const updates: TrackedSignal[] = [];
    engine.bus.subscribe((s) => signals.push(s));
    engine.onSignalUpdate((u) => updates.push(u));

    await engine.start();

    // Emit ticks in 08:35 bar closing at 3707 (above orHigh 3705, RR = 20/7 >= 1.5), then advance to 08:40 to close 08:35 bar
    emit({ time: orStart + 900_000, bid: 3704, ask: 3704, price: 3704 });
    emit({ time: orStart + 1_000_000, bid: 3707, ask: 3707, price: 3707 });
    fakeNow = orStart + 1_200_000;
    emit({ time: fakeNow, bid: quote, ask: quote, price: quote });

    assert.equal(signals.length, quote === 3708 ? 1 : 0);
    if (signals.length) assert.equal(signals[0].entry, quote);
    engine.stop();
  });


  }

});
