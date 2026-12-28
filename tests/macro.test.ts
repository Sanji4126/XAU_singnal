import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_STRATEGY } from '../src/config.ts';
import { parseYahooChart } from '../src/feed/yahoo.ts';
import {
  createCalendar,
  hasTier1At0830,
  isFedEvent,
  newsStatus,
  newsWindows,
  overlappingNews,
  parseForexFactory,
  parseNewsFile,
} from '../src/macro/calendar.ts';
import { createDxySource, dxySnapshot, dxyVerdict } from '../src/macro/dxy.ts';
import type { Candle, DxySnapshot, NewsEvent } from '../src/types.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const dxyFixture = JSON.parse(readFileSync(join(FIXTURES, 'yahoo-dxy-5m.json'), 'utf8'));
const ffFixture = JSON.parse(readFileSync(join(FIXTURES, 'ff-calendar.json'), 'utf8'));

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const mkCandles = (closes: number[], startMs = 1_700_000_000_000): Candle[] =>
  closes.map((c, i) => ({
    time: startMs + i * 300_000,
    open: c,
    high: c,
    low: c,
    close: c,
    volume: 10,
  }));

test('createDxySource: first load 5d, then 1d merges by time and updates lastUpdate', async () => {
  const ranges: string[] = [];
  const dxy = createDxySource({
    symbol: 'DX-Y.NYB',
    pollMs: 25,
    fetchFn: (async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      ranges.push(u.searchParams.get('range') ?? '');
      return jsonRes(dxyFixture);
    }) as typeof fetch,
  });

  assert.equal(dxy.lastUpdate(), null);
  assert.equal(dxy.candles().length, 0);

  await dxy.start();
  await sleep(70);
  dxy.stop();

  assert.equal(ranges[0], '5d');
  assert.ok(ranges.slice(1).every((r) => r === '1d'));
  assert.ok(dxy.lastUpdate() !== null);
  assert.equal(dxy.candles().length, parseYahooChart(dxyFixture).candles.length);
});

test('dxySnapshot: sma20, bias, Pearson corr, decoupled, stale', () => {
  const n = 35;
  const dxyCloses = Array.from({ length: n }, (_, i) => 100 + i * 0.1 + Math.sin(i * 1.1) * 0.5);
  // Inverse oscillation for XAU series
  const xauInv = Array.from({ length: n }, (_, i) => 3700 - i * 2 - Math.sin(i * 1.1) * 20);
  const dxyC = mkCandles(dxyCloses);
  const xauC = mkCandles(xauInv);
  const now = dxyC[dxyC.length - 1].time;

  const snap = dxySnapshot(xauC, dxyC, DEFAULT_STRATEGY, now, now);
  assert.equal(snap.bias, 'UP');
  assert.ok(snap.sma20 !== null);
  assert.ok(snap.corr !== null && snap.corr < -0.9, `expected negative corr, got ${snap.corr}`);
  assert.equal(snap.decoupled, false);
  assert.equal(snap.stale, false);

  // Positively correlated (decoupled)
  const xauPos = Array.from({ length: n }, (_, i) => 3600 + i * 2 + Math.sin(i * 1.1) * 20);
  const snapPos = dxySnapshot(mkCandles(xauPos), dxyC, DEFAULT_STRATEGY, now, now);
  assert.ok(snapPos.corr !== null && snapPos.corr > 0.9);
  assert.equal(snapPos.decoupled, true);

  // Stale when lastUpdate > 15m old or null
  assert.equal(dxySnapshot(xauC, dxyC, DEFAULT_STRATEGY, now + 16 * 60_000, now).stale, true);
  assert.equal(dxySnapshot(xauC, dxyC, DEFAULT_STRATEGY, now, null).stale, true);

  // Insufficient pairs -> corr null
  const shortSnap = dxySnapshot(mkCandles(xauInv.slice(0, 5)), mkCandles(dxyCloses.slice(0, 5)), DEFAULT_STRATEGY, now, now);
  assert.equal(shortSnap.corr, null);
  assert.equal(shortSnap.bias, null);
});

test('dxyVerdict: covers DISABLED, UNKNOWN, NEUTRAL, CONFIRMS, VETO', () => {
  const base: DxySnapshot = {
    time: 1000,
    price: 105,
    sma20: 104,
    bias: 'UP',
    corr: -0.8,
    decoupled: false,
    stale: false,
  };
  assert.equal(dxyVerdict('BUY', base, false), 'DISABLED');
  assert.equal(dxyVerdict('BUY', null, true), 'UNKNOWN');
  assert.equal(dxyVerdict('BUY', { ...base, stale: true }, true), 'UNKNOWN');
  assert.equal(dxyVerdict('BUY', { ...base, bias: null }, true), 'UNKNOWN');
  assert.equal(dxyVerdict('BUY', { ...base, decoupled: true }, true), 'NEUTRAL');
  assert.equal(dxyVerdict('BUY', { ...base, bias: 'FLAT' }, true), 'NEUTRAL');

  assert.equal(dxyVerdict('BUY', { ...base, bias: 'DOWN' }, true), 'CONFIRMS');
  assert.equal(dxyVerdict('BUY', { ...base, bias: 'UP' }, true), 'VETO');
  assert.equal(dxyVerdict('SELL', { ...base, bias: 'UP' }, true), 'CONFIRMS');
  assert.equal(dxyVerdict('SELL', { ...base, bias: 'DOWN' }, true), 'VETO');
});

test('parseForexFactory & hasTier1At0830 on real ff-calendar.json fixture', () => {
  const events = parseForexFactory(ffFixture);
  assert.ok(events.length > 50);
  const ppi = events.find((e) => e.title === 'PPI m/m' && e.currency === 'USD');
  assert.ok(ppi);
  assert.equal(ppi.impact, 'High');

  const dec15Noon = Date.parse('2026-12-15T12:00:00-05:00');
  assert.equal(hasTier1At0830(events, dec15Noon, ['USD'], ['High']), true);

  const dec14Noon = Date.parse('2026-12-14T12:00:00-05:00');
  assert.equal(hasTier1At0830(events, dec14Noon, ['USD'], ['High']), false);
});

test('parseNewsFile: accepts both FF array and { events } object', () => {
  const fromArr = parseNewsFile(ffFixture);
  assert.ok(fromArr.length > 0);

  const fromObj = parseNewsFile({
    events: [{ time: '2026-12-15T14:00:00Z', title: 'FOMC Statement', currency: 'USD', impact: 'High' }],
  });
  assert.equal(fromObj.length, 1);
  assert.equal(fromObj[0].title, 'FOMC Statement');
});

test('isFedEvent & newsStatus: standard vs Fed blackout windows', () => {
  assert.equal(isFedEvent('FOMC Economic Projections'), true);
  assert.equal(isFedEvent('Fed Chair Powell Speaks'), true);
  assert.equal(isFedEvent('CPI m/m'), false);

  const tCpi = Date.parse('2026-12-15T13:30:00Z');
  const tFomc = Date.parse('2026-12-16T19:00:00Z');
  const events: NewsEvent[] = [
    { time: tCpi, title: 'CPI m/m', currency: 'USD', impact: 'High' },
    { time: tFomc, title: 'FOMC Statement', currency: 'USD', impact: 'High' },
    { time: tCpi, title: 'UK CPI', currency: 'GBP', impact: 'High' },
  ];

  const baseOpts = {
    preMin: 30,
    postMin: 30,
    currencies: ['USD'],
    impacts: ['High'],
    source: 'live' as const,
    stale: false,
  };

  // 20m before CPI -> locked (within 30m pre)
  const s1 = newsStatus(events, tCpi - 20 * 60_000, baseOpts);
  assert.equal(s1.locked, true);
  assert.equal(s1.active?.title, 'CPI m/m');

  // 20m before FOMC -> NOT locked (Fed pre is 15m)
  const s2 = newsStatus(events, tFomc - 20 * 60_000, baseOpts);
  assert.equal(s2.locked, false);
  assert.equal(s2.next?.title, 'FOMC Statement');
  assert.equal(s2.minutesToNext, 20);

  // 45m after FOMC -> locked (Fed post is 60m)
  const s3 = newsStatus(events, tFomc + 45 * 60_000, baseOpts);
  assert.equal(s3.locked, true);
  assert.equal(s3.active?.title, 'FOMC Statement');
});

test('createCalendar: fetches live, falls back to file, keeps last good events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xau-cal-'));
  const filePath = join(dir, 'news.json');
  writeFileSync(
    filePath,
    JSON.stringify({
      events: [{ time: '2026-12-15T13:30:00Z', title: 'File Event', currency: 'USD', impact: 'High' }],
    }),
  );

  try {
    let failLive = false;
    let failFile = false;
    const cal = createCalendar({
      url: 'https://nfs.faireconomy.media/ff_calendar_thisweek.json',
      file: filePath,
      refreshMs: 30,
      fetchFn: (async () => {
        if (failLive) throw new Error('offline');
        return jsonRes(ffFixture);
      }) as typeof fetch,
    });

    assert.equal(cal.source(), 'none');
    assert.equal(cal.stale(), true);

    await cal.start();
    assert.equal(cal.source(), 'live');
    assert.equal(cal.stale(), false);
    const liveCount = cal.events().length;
    assert.ok(liveCount > 50);

    // Switch to offline -> falls back to file
    failLive = true;
    await sleep(100);
    assert.equal(cal.source(), 'file');
    assert.equal(cal.events()[0].title, 'File Event');

    // Remove file so both fail -> keeps last good events
    if (!failFile) {
      failFile = true;
      rmSync(filePath, { force: true });
    }
    await sleep(100);
    assert.equal(cal.events()[0].title, 'File Event');
    cal.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('news overlap rejects candles spanning the lock end and accepts the next clean candle', () => {
  const time = Date.parse('2026-12-15T13:30:00Z');
  const event = { time, title: 'CPI', currency: 'usd', impact: 'HIGH' };
  const windows = newsWindows([event]);
  const minutes = (n: number) => time + n * 60000;
  assert.equal(overlappingNews(windows, minutes(28), minutes(33)), event);
  assert.equal(overlappingNews(windows, minutes(30), minutes(35)), undefined);
  assert.equal(overlappingNews(windows, minutes(-35), minutes(-30)), event);
  assert.equal(overlappingNews(windows, minutes(-45), minutes(-40)), undefined);
});
