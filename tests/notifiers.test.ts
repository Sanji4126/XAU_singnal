import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatTelegramMessage,
  formatTelegramUpdate,
  createTelegramNotifier,
  sendTelegramText,
  createTelegramCommands,
  createSubscribers,
} from '../src/notifiers/telegram.ts';
import { createLogNotifier } from '../src/notifiers/log.ts';
import { createConsoleNotifier } from '../src/notifiers/console.ts';
import type { AppState, Signal, TrackedSignal } from '../src/types.ts';

const sig = (over: Partial<Signal> = {}): Signal => ({
  id: '60000-NY_ORB-BUY',
  time: 60_000,
  symbol: 'XAUUSD',
  side: 'BUY',
  setup: 'NY_ORB',
  entry: 3701.2,
  stopLoss: 3694.8,
  tp1: 3707.6,
  tp2: 3714.0,
  takeProfit: 3714.0,
  rr: 2.0,
  slDistance: 6.4,
  slPoints: 640,
  lots: 0.01,
  riskUsd: 6.4,
  riskPct: 0.5,
  confidence: 71.6,
  reasons: ['First M5 close above OR high'],
  timeframe: '5m',
  regime: 'TRENDING',
  adx: 28.4,
  session: 'NY',
  dxy: 'CONFIRMS',
  feed: 'spot',
  priceSource: 'spot',
  spread: null,
  warnings: [],
  expiresAt: 1_860_000,
  ...over,
});

const tracked = (over: Partial<TrackedSignal> = {}): TrackedSignal => ({
  ...sig(),
  status: 'OPEN',
  resultR: 0,
  updatedAt: 60_000,
  ...over,
});

const makeState = (signals: TrackedSignal[] = []): AppState => ({
  feed: 'spot',
  priceSource: 'spot',
  hasRealSpread: false,
  connected: true,
  symbol: 'XAUUSD',
  timeframe: '5m',
  lastTick: { time: 1000, bid: 3701.2, ask: 3701.2, price: 3701.2, spread: null },
  candles: [],
  context: {
    time: 1000,
    indicators: null,
    levels: {
      asianHigh: null,
      asianLow: null,
      asianDayKey: null,
      orHigh: null,
      orLow: null,
      orDayKey: null,
      vwap: null,
      vwapUpper1: null,
      vwapLower1: null,
      vwapUpper2: null,
      vwapLower2: null,
      vwapAnchor: null,
      vwapAnchorTime: null,
    },
    regime: { state: 'TRENDING', adx: 28, atrM15: 4.2, atrRatio: 1.1, note: '' },
    dxy: null,
    dxyVerdictLong: 'CONFIRMS',
    dxyVerdictShort: 'VETO',
    guard: {
      allowed: true,
      reasons: [],
      warnings: [],
      session: 'NY',
      rollover: false,
      weekend: false,
      news: { locked: false, active: null, next: null, minutesToNext: null, source: 'live', stale: false },
      spread: null,
      spreadOk: true,
      daily: {
        dayKey: '2026-12-15',
        signals: 1,
        wins: 0,
        losses: 0,
        consecutiveLosses: 0,
        pnlR: 0,
        pnlUsd: 0,
        locked: false,
        lockReason: null,
        riskPctNow: 0.5,
        usedSetups: ['NY_ORB'],
      },
    },
  },
  signals,
  risk: { accountBalance: 1000, riskPct: 0.5, pointSize: 0.01, contractSize: 100 },
  warnings: [],
  historyLoaded: true,
});

test('formatTelegramMessage: MT5-ready card content and formatting', () => {
  const m = formatTelegramMessage(
    sig({ warnings: ['Futures price — verify on MT5'] }),
    { publicUrl: 'http://192.168.1.10:3000' },
  );
  assert.match(m, /<b>BUY XAUUSD — NY ORB \(5m\)<\/b>/);
  assert.match(m, /Entry: <b>3701\.20<\/b>/);
  assert.match(m, /SL: <b>3694\.80<\/b> \(640 pts\)/);
  assert.match(m, /TP1: <b>3707\.60<\/b> → close 50%, SL to entry/);
  assert.match(m, /TP2: <b>3714\.00<\/b>/);
  assert.match(m, /Lots: <b>0\.01<\/b> · Risk \$6\.40 \(0\.5%\)/);
  assert.match(m, /R:R 2\.00 · Conf 72%/);
  assert.match(m, /Regime TRENDING \(ADX 28\) · DXY confirms · NY session/);
  assert.match(m, /Valid until /);
  assert.match(m, /Futures price — verify on MT5/);
  assert.match(m, /href="http:\/\/192\.168\.1\.10:3000"/);
  assert.match(m, /not financial advice/);
  assert.match(formatTelegramMessage(sig({ side: 'SELL', setup: 'ASIAN_SWEEP' })), /SELL XAUUSD — Asian Sweep/);
});

test('formatTelegramMessage: HTML in dynamic fields is escaped', () => {
  const m = formatTelegramMessage(
    sig({
      symbol: 'XAU<1>',
      reasons: ['a <script>&</script> b > c'],
      warnings: ['warn "quote" <tag>'],
    }),
    { publicUrl: 'http://host/?a=1&b=2' },
  );
  assert.ok(m.includes('XAU&lt;1&gt;'));
  assert.ok(m.includes('a &lt;script&gt;&amp;&lt;/script&gt; b &gt; c'));
  assert.ok(m.includes('warn &quot;quote&quot; &lt;tag&gt;'));
  assert.ok(m.includes('http://host/?a=1&amp;b=2'));
  assert.ok(!m.includes('<script>'));
  assert.doesNotThrow(() => formatTelegramMessage(sig({ reasons: [], warnings: [], adx: null })));
});

test('formatTelegramUpdate: formats TP1/TP2/SL/BE/EXPIRED', () => {
  assert.match(formatTelegramUpdate(tracked({ status: 'TP1', resultR: 0.5 })), /TP1 hit.*3701\.20.*\+0\.50R/s);
  assert.match(formatTelegramUpdate(tracked({ status: 'TP2', resultR: 1.5 })), /TP2 hit.*3714\.00.*\+1\.50R/s);
  assert.match(formatTelegramUpdate(tracked({ status: 'SL', resultR: -1.0 })), /SL hit.*3694\.80.*-1\.00R/s);
  assert.match(formatTelegramUpdate(tracked({ status: 'BE', resultR: 0.5 })), /Breakeven.*3701\.20/s);
  assert.match(formatTelegramUpdate(tracked({ status: 'EXPIRED', resultR: 0 })), /Signal expired/);
});

test('telegram notifier: posts notify and notifyUpdate requests', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{"ok":true}', { status: 200 });
  }) as unknown as typeof fetch;

  const n = createTelegramNotifier('TOK', '123', fetchFn, { publicUrl: 'http://192.168.1.5:3000' });
  assert.equal(n.name, 'telegram');
  await n.notify(sig());
  await n.notifyUpdate?.(tracked({ status: 'TP1', resultR: 0.5 }));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.telegram.org/botTOK/sendMessage');
  const b0 = JSON.parse(String(calls[0].init.body));
  assert.equal(b0.chat_id, '123');
  assert.equal(b0.parse_mode, 'HTML');
  assert.equal(b0.text, formatTelegramMessage(sig(), { publicUrl: 'http://192.168.1.5:3000' }));
  const b1 = JSON.parse(String(calls[1].init.body));
  assert.equal(b1.text, formatTelegramUpdate(tracked({ status: 'TP1', resultR: 0.5 })));
});

test('sendTelegramText & notifier: HTTP/network errors never throw and never leak token', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => {
    logged.push(a.map(String).join(' '));
  });
  const ok1 = await sendTelegramText(
    'SECRETTOKEN',
    '1',
    'hi',
    (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
  );
  assert.equal(ok1, false);

  const down = createTelegramNotifier('SECRETTOKEN', '1', (async () => {
    throw new Error('ECONNRESET SECRETTOKEN');
  }) as unknown as typeof fetch);
  await assert.doesNotReject(async () => down.notify(sig()));

  const sync = createTelegramNotifier('SECRETTOKEN', '1', (() => {
    throw new Error('sync');
  }) as unknown as typeof fetch);
  await assert.doesNotReject(async () => sync.notify(sig()));

  assert.equal(logged.length, 3);
  assert.ok(logged.every((l) => !l.includes('SECRETTOKEN')));
});

test('createTelegramCommands: handles /status /last /help and ignores unrecognized chat types', async () => {
  const sent: Array<{ chat_id: string; text: string }> = [];
  let pollCount = 0;
  const cmds = createTelegramCommands({
    token: 'TOK',
    chatId: '42',
    getState: () => makeState([tracked({ status: 'TP1', resultR: 0.5 })]),
    fetchFn: (async (url: string, init?: RequestInit) => {
      if (url.includes('/getUpdates')) {
        pollCount++;
        if (pollCount === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                { update_id: 1, message: { chat: { id: 999 }, text: '/status' } }, // wrong chat
                { update_id: 2, message: { chat: { id: 42 }, text: '/status' } },
                { update_id: 3, message: { chat: { id: 42 }, text: '/last' } },
                { update_id: 4, message: { chat: { id: 42 }, text: '/help' } },
              ],
            }),
            { status: 200 },
          );
        }
        // Hold second poll until aborted by stop()
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
        });
      }
      if (url.includes('/sendMessage')) {
        sent.push(JSON.parse(String(init?.body)));
        return new Response('{"ok":true}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch,
  });

  cmds.start();
  for (let i = 0; i < 40 && sent.length < 3; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  cmds.stop();

  assert.equal(sent.length, 3);
  assert.match(sent[0].text, /XAUUSD Status/);
  assert.match(sent[0].text, /3701\.20/);
  assert.match(sent[1].text, /BUY XAUUSD — NY ORB/);
  assert.match(sent[1].text, /Status: <b>TP1<\/b>/);
  assert.match(sent[2].text, /\/status/);
});

test('log notifier: appends signals and updates as JSONL, creates directories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xau-log-'));
  try {
    const path = join(dir, 'nested', 'signals.jsonl');
    const n = createLogNotifier(path);
    assert.equal(n.name, 'log');
    await n.notify(sig({ id: 'a' }));
    await n.notifyUpdate?.(tracked({ id: 'a', status: 'TP1', resultR: 0.5 }));
    const lines = (await readFile(path, 'utf8')).split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[2], '');
    assert.equal(JSON.parse(lines[0]).id, 'a');
    assert.equal(JSON.parse(lines[1]).type, 'update');
    assert.equal(JSON.parse(lines[1]).status, 'TP1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('log notifier: unwritable path does not throw', async (t) => {
  t.mock.method(console, 'error', () => {});
  const dir = await mkdtemp(join(tmpdir(), 'xau-log-'));
  try {
    const n = createLogNotifier(dir);
    await assert.doesNotReject(async () => n.notify(sig()));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('console notifier prints signal and update lines', (t) => {
  const out: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => {
    out.push(a.join(' '));
  });
  const n = createConsoleNotifier();
  n.notify(sig());
  n.notifyUpdate?.(tracked({ status: 'TP2', resultR: 2.0 }));
  assert.equal(out.length, 2);
  assert.ok(out[0].includes('BUY') && out[0].includes('3701.20') && out[0].includes('3694.80'));
  assert.ok(out[1].includes('[TP2]') && out[1].includes('+2.00R'));
});

test('private subscribers get their own replies and alerts without owner data or reset access', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xau-tg-'));
  const file = join(dir, 'subscribers.json');
  const subscribers = createSubscribers(file);
  const sent: Array<{ chat_id: string; text: string }> = [];
  let resets = 0;
  const send = (async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response('{"ok":true}');
  }) as typeof fetch;
  const notifier = createTelegramNotifier('TOK', '42', send, { subscribers, publicUrl: 'https://private.example' });
  async function receive(commands: string[]) {
    let first = true;
    const done = Promise.withResolvers<void>();
    const bot = createTelegramCommands({
      token: 'TOK', chatId: '42', subscribers,
      getState: () => makeState([tracked({})]),
      resetPaper: () => { resets++; throw new Error('unexpected reset'); },
      fetchFn: async (url, init) => {
        if (!String(url).includes('/getUpdates')) return send(url, init);
        if (!first) {
          done.resolve();
          return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error())));
        }
        first = false;
        const result = commands.map((text, update_id) => ({
          update_id, message: { chat: { id: 999, type: 'private' }, text },
        }));
        return Response.json({ ok: true, result });
      },
    });
    bot.start();
    try { await done.promise; } finally { bot.stop(); }
  }
  try {
    await receive(['/start', '/start', '/status', '/last', '/paper reset 500', '/news']);
    assert.equal(resets, 0);
    assert.equal(sent.length, 6);
    assert.ok(sent.every(m => m.chat_id === '999' && !/Daily risk|Lots:|Risk \$/.test(m.text)));
    assert.match(sent[2].text, /XAUUSD Status/);
    assert.match(sent[3].text, /BUY XAUUSD/);
    assert.deepEqual(createSubscribers(file).list(), ['999']);
    sent.length = 0;
    await notifier.notify(sig());
    await notifier.notifyUpdate?.(tracked({ status: 'SL' }));
    assert.deepEqual(sent.map(m => m.chat_id), ['42', '999', '42', '999']);
    assert.match(sent[0].text, /Lots:/);
    assert.doesNotMatch(sent[1].text, /Lots:|private.example/);
    await receive(['/stop']);
    assert.deepEqual(createSubscribers(file).list(), []);
    sent.length = 0;
    await notifier.notify(sig());
    assert.deepEqual(sent.map(m => m.chat_id), ['42']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
