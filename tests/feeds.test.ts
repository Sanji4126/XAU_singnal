import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { createFeed } from '../src/feed/index.ts';
import { parseOandaCandles, parseOandaPriceLine, createOandaFeed } from '../src/feed/oanda.ts';
import { createSimFeed, createSimModel, generateSimCandles } from '../src/feed/sim.ts';
import { createSpotFeed, extractSpotQuote } from '../src/feed/spot.ts';
import { createYahooFeed, fetchYahooCandles, parseYahooChart, yahooChartUrl } from '../src/feed/yahoo.ts';
import type { Tick } from '../src/types.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const yahooGcJson = JSON.parse(readFileSync(join(FIXTURES, 'yahoo-gc-5m.json'), 'utf8'));
const goldApiJson = JSON.parse(readFileSync(join(FIXTURES, 'gold-api-xau.json'), 'utf8'));

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('parseYahooChart: parses real GC=F fixture, skips null bars, sorts & deduplicates', () => {
  const rawTimestamps = yahooGcJson.chart.result[0].timestamp.length;
  const parsed = parseYahooChart(yahooGcJson);
  assert.equal(parsed.lastPrice, 3701);
  assert.ok(parsed.candles.length > 500);
  assert.ok(parsed.candles.length < rawTimestamps, 'null OHLC bars should be skipped');
  for (let i = 0; i < parsed.candles.length; i++) {
    const c = parsed.candles[i];
    assert.ok(Number.isFinite(c.open) && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close));
    assert.ok(c.volume >= 1, 'volume floor 1');
    assert.ok(c.time > 1e12, 'epoch ms');
    if (i > 0) assert.ok(c.time > parsed.candles[i - 1].time, 'strictly ascending & deduplicated');
  }
});

test('parseYahooChart: deduplicates and sorts unsorted bars', () => {
  const sample = {
    chart: {
      result: [
        {
          meta: { regularMarketPrice: 3700 },
          timestamp: [1000, 300, 1000, 600],
          indicators: {
            quote: [
              {
                open: [1, 2, 3, 4],
                high: [1, 2, 3, 4],
                low: [1, 2, 3, 4],
                close: [1, 2, 3, 4],
                volume: [0, 5, null, 10],
              },
            ],
          },
        },
      ],
    },
  };
  const { candles } = parseYahooChart(sample);
  assert.deepEqual(
    candles.map((c) => [c.time, c.close, c.volume]),
    [
      [300_000, 2, 5],
      [600_000, 4, 10],
      [1_000_000, 3, 1],
    ],
  );
});

test('yahooChartUrl: encodes symbol and maps 1h to 60m', () => {
  assert.equal(
    yahooChartUrl('GC=F', '1h', '1mo'),
    'https://query1.finance.yahoo.com/v8/finance/chart/GC%3DF?interval=60m&range=1mo',
  );
});

test('fetchYahooCandles: selects smallest valid range, sends User-Agent, slices last count', async () => {
  const seenUrls: string[] = [];
  let seenUA: string | null = null;
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrls.push(String(input));
    seenUA = new Headers(init?.headers).get('user-agent');
    return jsonRes(yahooGcJson);
  }) as typeof fetch;

  const r1 = await fetchYahooCandles('GC=F', '5m', 50, mockFetch);
  assert.equal(r1.candles.length, 50);
  assert.equal(seenUA, 'Mozilla/5.0');
  assert.ok(seenUrls[0].includes('interval=5m&range=1d'));

  await fetchYahooCandles('GC=F', '5m', 1000, mockFetch);
  assert.ok(seenUrls[1].includes('interval=5m&range=1mo'));

  await fetchYahooCandles('GC=F', '1m', 5000, mockFetch);
  assert.ok(seenUrls[2].includes('interval=1m&range=7d'));

  await fetchYahooCandles('GC=F', '1h', 200, mockFetch);
  assert.ok(seenUrls[3].includes('interval=60m&range=1mo'));
});

test('createYahooFeed: emits regularMarketPrice ticks and provides history', async () => {
  const ticks: Tick[] = [];
  const statuses: boolean[] = [];
  const feed = createYahooFeed({
    symbol: 'GC=F',
    pollMs: 20,
    fetchFn: (async () => jsonRes(yahooGcJson)) as typeof fetch,
    onStatus: (c) => statuses.push(c),
  });
  assert.equal(feed.name, 'yahoo');
  assert.equal(feed.priceSource, 'futures');
  assert.equal(feed.hasRealSpread, false);

  feed.start((t) => ticks.push(t));
  await sleep(60);
  feed.stop();

  assert.ok(ticks.length >= 1);
  assert.equal(ticks[0].price, 3701);
  assert.deepEqual(statuses, [true]);

  const hist = await feed.history!('5m', 25);
  assert.equal(hist.length, 25);
});

test('extractSpotQuote: parses Swissquote BBO elite profile and falls back to generic JSON', () => {
  const sq = [
    {
      topo: { platform: 'SwissquoteLtd', server: 'Live5' },
      spreadProfilePrices: [
        { spreadProfile: 'premium', bid: 3695.0, ask: 3695.8 },
        { spreadProfile: 'elite', bid: 3695.1, ask: 3695.5 },
      ],
    },
  ];
  const q = extractSpotQuote(sq);
  assert.deepEqual(q, { bid: 3695.1, ask: 3695.5, price: 3695.3, spread: 0.4 });
  assert.deepEqual(extractSpotQuote(goldApiJson), {
    bid: goldApiJson.price,
    ask: goldApiJson.price,
    price: goldApiJson.price,
    spread: null,
  });
});

test('createSpotFeed: emits every poll (even unchanged) and shifts history by -basis', async () => {
  const ticks: Tick[] = [];
  const statuses: boolean[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes('yahoo.com')) return jsonRes(yahooGcJson);
    return jsonRes(goldApiJson);
  }) as typeof fetch;

  const feed = createSpotFeed({
    url: 'https://api.gold-api.com/price/XAU',
    pollMs: 15,
    yahooSymbol: 'GC=F',
    fetchFn: mockFetch,
    onStatus: (c) => statuses.push(c),
  });
  assert.equal(feed.name, 'spot');
  assert.equal(feed.priceSource, 'spot');
  assert.equal(feed.hasRealSpread, false);

  feed.start((t) => ticks.push(t));
  await sleep(70);
  feed.stop();

  assert.ok(ticks.length >= 2, 'emits every poll even with identical spot price');
  assert.equal(ticks[0].price, goldApiJson.price);
  assert.equal(ticks[0].bid, goldApiJson.price);
  assert.equal(ticks[0].ask, goldApiJson.price);
  assert.equal(ticks[0].spread, null);
  assert.deepEqual(statuses, [true]);

  const raw = parseYahooChart(yahooGcJson);
  const lastRaw = raw.candles[raw.candles.length - 1];
  const expectedBasis = (raw.lastPrice ?? lastRaw.close) - goldApiJson.price;
  const hist = await feed.history!('5m', 10);
  assert.equal(hist.length, 10);
  const lastShifted = hist[hist.length - 1];
  assert.equal(lastShifted.close, Math.round((lastRaw.close - expectedBasis) * 100) / 100);
});

test('createSpotFeed: history() rejects when spot fetch fails', async () => {
  const feed = createSpotFeed({
    url: 'https://api.gold-api.com/price/XAU',
    pollMs: 20,
    yahooSymbol: 'GC=F',
    fetchFn: (async (input: RequestInfo | URL) => {
      if (String(input).includes('yahoo.com')) return jsonRes(yahooGcJson);
      return new Response('down', { status: 503 });
    }) as typeof fetch,
  });
  await assert.rejects(() => feed.history!('5m', 10), /Spot HTTP 503/);
});

test('parseOandaPriceLine & parseOandaCandles', () => {
  assert.equal(parseOandaPriceLine('{"type":"HEARTBEAT","time":"2026-12-15T12:00:00Z"}'), null);
  assert.equal(parseOandaPriceLine('not json'), null);

  const tick = parseOandaPriceLine(
    JSON.stringify({
      type: 'PRICE',
      time: '2026-12-15T12:00:00.000000000Z',
      bids: [{ price: '3693.10' }],
      asks: [{ price: '3693.40' }],
    }),
  );
  assert.ok(tick);
  assert.equal(tick.bid, 3693.1);
  assert.equal(tick.ask, 3693.4);
  assert.equal(tick.price, 3693.25);
  assert.equal(tick.spread, 0.3);

  const candles = parseOandaCandles({
    candles: [
      {
        complete: true,
        volume: 42,
        time: '2026-12-15T12:05:00.000000000Z',
        mid: { o: '3690', h: '3695', l: '3689', c: '3694' },
      },
      {
        complete: false,
        volume: 10,
        time: '2026-12-15T12:10:00.000000000Z',
        mid: { o: '3694', h: '3696', l: '3693', c: '3695' },
      },
    ],
  });
  assert.equal(candles.length, 1);
  assert.equal(candles[0].close, 3694);
  assert.equal(candles[0].volume, 42);
});

test('createOandaFeed: streams NDJSON with Bearer auth and fetches history', async () => {
  const ticks: Tick[] = [];
  const statuses: boolean[] = [];
  let seenAuth: string | null = null;
  let seenStreamUrl = '';
  let seenHistUrl = '';

  const enc = new TextEncoder();
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    seenAuth = new Headers(init?.headers).get('authorization');
    if (u.includes('/streams/prices')) {
      seenStreamUrl = u;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('{"type":"HEARTBEAT","time":"2026-12-15T12:00:00Z"}\n'));
          controller.enqueue(
            enc.encode(
              '{"type":"PRICE","time":"2026-12-15T12:00:01Z","bids":[{"price":"3693.0"}],"asks":[{"price":"3693.2"}]}\n',
            ),
          );
        },
      });
      return new Response(stream, { status: 200 });
    }
    seenHistUrl = u;
    return jsonRes({
      candles: [
        {
          complete: true,
          volume: 15,
          time: '2026-12-15T11:55:00Z',
          mid: { o: '3691', h: '3693', l: '3690', c: '3692' },
        },
      ],
    });
  }) as typeof fetch;

  const feed = createOandaFeed({
    apiKey: 'secret-key',
    accountId: '001-001',
    env: 'practice',
    fetchFn: mockFetch,
    onStatus: (c) => statuses.push(c),
  });
  assert.equal(feed.name, 'oanda');
  assert.equal(feed.priceSource, 'spot');
  assert.equal(feed.hasRealSpread, true);

  feed.start((t) => ticks.push(t));
  await sleep(40);
  feed.stop();

  assert.equal(seenAuth, 'Bearer secret-key');
  assert.ok(seenStreamUrl.startsWith('https://stream-fxpractice.oanda.com/v3/accounts/001-001/streams/prices'));
  assert.deepEqual(statuses, [true]);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].spread, 0.2);

  const hist = await feed.history!('5m', 100);
  assert.ok(seenHistUrl.includes('https://api-fxpractice.oanda.com/v3/instruments/XAU_USD/candles?granularity=M5&count=100&price=M'));
  assert.equal(hist.length, 1);
});

test('sim feed: default startPrice 3680, priceSource sim, hasRealSpread false, history()', async () => {
  const m = createSimModel(42);
  assert.equal(m.price(), 3680);

  const sim = createSimFeed({ seed: 42, tickMs: 10 });
  assert.equal(sim.name, 'sim');
  assert.equal(sim.priceSource, 'sim');
  assert.equal(sim.hasRealSpread, false);

  const ticks: Tick[] = [];
  sim.start((t) => ticks.push(t));
  await sleep(35);
  sim.stop();
  assert.ok(ticks.length >= 1);
  assert.ok(ticks[0].price > 3600 && ticks[0].price < 3800);
  assert.equal(ticks[0].spread, null);

  const hist = await sim.history!('5m', 20);
  assert.equal(hist.length, 20);
  assert.deepEqual(hist, generateSimCandles(20, '5m', { seed: 42, tickMs: 10 }).candles);
});

test('createFeed: switches on cfg.feed', () => {
  const base = loadConfig('nonexistent.env', {});
  assert.equal(createFeed({ ...base, feed: 'spot' }).name, 'spot');
  assert.equal(createFeed({ ...base, feed: 'yahoo' }).name, 'yahoo');
  assert.equal(createFeed({ ...base, feed: 'sim' }).name, 'sim');
  assert.equal(
    createFeed({ ...base, feed: 'oanda', oanda: { apiKey: 'k', accountId: 'a', env: 'practice' } }).name,
    'oanda',
  );
});
