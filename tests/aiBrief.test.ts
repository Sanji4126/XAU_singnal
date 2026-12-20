import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGoldBriefPrompt, generateAiGoldBrief } from '../src/aiBrief.ts';
import type { AppState, NewsEvent } from '../src/types.ts';

const makeState = (): AppState => ({
  feed: 'spot',
  priceSource: 'spot',
  hasRealSpread: false,
  connected: true,
  symbol: 'XAUUSDc',
  timeframe: '5m',
  lastTick: { time: 1000, bid: 3650, ask: 3650.5, price: 3650.25, spread: 0.5 },
  candles: [],
  context: {
    time: 1000,
    indicators: {
      time: 1000,
      close: 3650.25,
      atr: 4.1,
      atrM15: 7.0,
      adx: 28,
      plusDi: 18,
      minusDi: 26,
      rsi: 44,
      ema50H1: 3665,
      h1Trend: 'DOWN',
      m15Trend: 'DOWN',
    },
    levels: {
      asianHigh: 3668,
      asianLow: 3648,
      asianDayKey: '2026-12-20',
      orHigh: null,
      orLow: null,
      orDayKey: null,
      vwap: 3655,
      vwapUpper1: null,
      vwapLower1: null,
      vwapUpper2: null,
      vwapLower2: null,
      vwapAnchor: null,
      vwapAnchorTime: null,
      pdh: 3680,
      pdl: 3630,
    },
    regime: { state: 'TRENDING', adx: 28, atrM15: 7.0, atrRatio: 1.1, note: 'trending' },
    dxy: null,
    dxyVerdictLong: 'NEUTRAL',
    dxyVerdictShort: 'NEUTRAL',
    guard: {
      allowed: true,
      reasons: [],
      warnings: [],
      session: 'LONDON',
      rollover: false,
      weekend: false,
      news: { locked: false, active: null, next: null, minutesToNext: null, source: 'live', stale: false },
      spread: 0.5,
      spreadOk: true,
      daily: {
        dayKey: '2026-12-20',
        signals: 0,
        wins: 0,
        losses: 0,
        consecutiveLosses: 0,
        pnlR: 0,
        pnlUsd: 0,
        locked: false,
        lockReason: null,
        riskPctNow: 1,
        usedSetups: [],
      },
    },
  },
  signals: [],
  risk: { accountBalance: 10, riskPct: 1, pointSize: 0.01, contractSize: 1 },
  warnings: [],
  historyLoaded: true,
});

test('buildGoldBriefPrompt includes live price, trend, and upcoming news', () => {
  const now = Date.now();
  const events: NewsEvent[] = [
    { time: now + 3600_000, title: 'Core Retail Sales m/m', currency: 'USD', impact: 'High' },
  ];
  const prompt = buildGoldBriefPrompt(makeState(), events, now);
  assert.match(prompt, /3650\.25/);
  assert.match(prompt, /1H=DOWN/);
  assert.match(prompt, /Core Retail Sales/);
});

test('generateAiGoldBrief formats Gemini reply as Telegram HTML and never leaks key', async () => {
  const fakeFetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Mood: Bearish bias.\nRisk: Watch USD news <test>.' }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

  const html = await generateAiGoldBrief({
    apiKey: 'SECRET_TEST_KEY',
    state: makeState(),
    events: [],
    fetchFn: fakeFetch,
  });
  assert.match(html, /AI Gold Briefing/);
  assert.match(html, /Mood: Bearish bias/);
  assert.match(html, /&lt;test&gt;/);
  assert.doesNotMatch(html, /SECRET_TEST_KEY/);

  const failFetch = (async () => {
    throw new Error('boom SECRET_TEST_KEY');
  }) as unknown as typeof fetch;
  await assert.rejects(
    () =>
      generateAiGoldBrief({
        apiKey: 'SECRET_TEST_KEY',
        state: makeState(),
        events: [],
        fetchFn: failFetch,
      }),
    (err: Error) => {
      assert.doesNotMatch(err.message, /SECRET_TEST_KEY/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});
