import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import type { Engine } from '../src/engine.ts';
import type { AppState, Candle, MarketContext, Tick, TrackedSignal } from '../src/types.ts';

// Socket-free server tests: stub http.createServer to capture the request handler,
// then drive it with fake req/res objects. Uses a FAKE Engine (no real engine/feed dependency).

type Handler = (req: unknown, res: unknown) => void;

class FakeRes extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  writeHead(s: number, h: Record<string, string> = {}): this {
    this.status = s;
    this.headers = h;
    return this;
  }
  write(c: string | Buffer): boolean {
    this.chunks.push(String(c));
    return true;
  }
  end(c?: string | Buffer): this {
    if (c !== undefined) this.chunks.push(String(c));
    this.ended = true;
    this.writableEnded = true;
    this.emit('close');
    return this;
  }
  get body(): string {
    return this.chunks.join('');
  }
}

const mkReq = (url: string, method = 'GET', headers: Record<string, string> = {}) =>
  Object.assign(new EventEmitter(), { url, method, headers });

const tick = (time: number, price: number): Tick => ({ time, bid: price, ask: price, price, spread: null });

function makeContext(time = 1000): MarketContext {
  return {
    time,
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
    regime: { state: 'UNKNOWN', adx: null, atrM15: null, atrRatio: null, note: 'warm-up' },
    dxy: null,
    dxyVerdictLong: 'UNKNOWN',
    dxyVerdictShort: 'UNKNOWN',
    guard: {
      allowed: true,
      reasons: [],
      warnings: [],
      session: 'NY',
      rollover: false,
      weekend: false,
      news: { locked: false, active: null, next: null, minutesToNext: null, source: 'none', stale: false },
      spread: null,
      spreadOk: true,
      daily: {
        dayKey: '2026-12-15',
        signals: 0,
        wins: 0,
        losses: 0,
        consecutiveLosses: 0,
        pnlR: 0,
        pnlUsd: 0,
        locked: false,
        lockReason: null,
        riskPctNow: 0.5,
        usedSetups: [],
      },
    },
  };
}

function createFakeEngine() {
  const tickL = new Set<(t: Tick) => void>();
  const candleL = new Set<(c: Candle, closed: boolean) => void>();
  const statusL = new Set<(c: boolean) => void>();
  const ctxL = new Set<(ctx: MarketContext) => void>();
  const sigL = new Set<(s: TrackedSignal) => void>();
  const updL = new Set<(s: TrackedSignal) => void>();
  const signals: TrackedSignal[] = [];
  let ctx = makeContext();
  let lastTick: Tick | null = null;
  let connected = false;

  const engine: Engine = {
    async start() {},
    stop() {},
    bus: {
      subscribe(l) {
        sigL.add(l);
        return () => sigL.delete(l);
      },
      publish(s) {
        signals.unshift(s);
        for (const l of sigL) l(s);
      },
      replace(s) {
        const i = signals.findIndex((x) => x.id === s.id);
        if (i >= 0) signals[i] = s;
      },
      history() {
        return [...signals];
      },
    },
    getState(): AppState {
      return {
        feed: 'fake',
        priceSource: 'spot',
        hasRealSpread: false,
        connected,
        symbol: 'XAUUSD',
        timeframe: '5m',
        lastTick,
        candles: [],
        context: ctx,
        signals: [...signals],
        risk: { accountBalance: 1000, riskPct: 0.5, pointSize: 0.01, contractSize: 100 },
        warnings: [],
        historyLoaded: true,
      };
    },
    getContext() {
      return ctx;
    },
    onTick(l) {
      tickL.add(l);
      return () => tickL.delete(l);
    },
    onCandle(l) {
      candleL.add(l);
      return () => candleL.delete(l);
    },
    onStatus(l) {
      statusL.add(l);
      return () => statusL.delete(l);
    },
    onContext(l) {
      ctxL.add(l);
      return () => ctxL.delete(l);
    },
    onSignalUpdate(l) {
      updL.add(l);
      return () => updL.delete(l);
    },
  };

  return {
    engine,
    emitTick(t: Tick) {
      lastTick = t;
      if (!connected) {
        connected = true;
        for (const l of statusL) l(true);
      }
      for (const l of tickL) l(t);
    },
    emitCandle(c: Candle, closed: boolean) {
      for (const l of candleL) l(c, closed);
    },
    emitContext(c: MarketContext) {
      ctx = c;
      for (const l of ctxL) l(c);
    },
    emitSignalUpdate(s: TrackedSignal) {
      for (const l of updL) l(s);
    },
  };
}

async function setup(paperResetToken?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'xau-pub-'));
  await writeFile(join(dir, 'analyzer.html'), '<html>hello-analyzer</html>');
  await writeFile(join(dir, 'manifest.webmanifest'), '{"name":"XAUUSD Structure Signal Analyzer"}');
  let handler!: Handler;
  let listening = false;
  const fakeServer = Object.assign(new EventEmitter(), {
    get listening() {
      return listening;
    },
    listen(_p: number, _hOrCb: unknown, cb?: () => void) {
      listening = true;
      const fn = typeof _hOrCb === 'function' ? (_hOrCb as () => void) : cb;
      fn?.();
      return this;
    },
    close(cb: () => void) {
      listening = false;
      cb();
    },
    closeAllConnections() {},
  });
  const orig = http.createServer;
  (http as unknown as { createServer: unknown }).createServer = (h: Handler) => {
    handler = h;
    return fakeServer;
  };
  syncBuiltinESMExports();
  const { createServer } = await import(`../src/server.ts?stub=${Math.random()}`);
  const fake = createFakeEngine();
  const cfg = { ...loadConfig('.env.nonexistent', {}), port: 0 };
  const server = createServer(fake.engine, cfg, dir, '0.0.0.0', { paperResetToken });
  await server.listen();
  (http as unknown as { createServer: unknown }).createServer = orig;
  syncBuiltinESMExports();

  const call = async (url: string, method = 'GET', headers?: Record<string, string>): Promise<FakeRes> => {
    const res = new FakeRes();
    handler(mkReq(url, method, headers), res);
    for (let i = 0; i < 50 && !res.ended && res.status === 0; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 5));
    return res;
  };

  return {
    call,
    handler: () => handler,
    fake,
    server,
    dir,
    cleanup: async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('server (socket-free): routes, manifest, context, health, and errors', async () => {
  const s = await setup();
  try {
    s.fake.emitTick(tick(0, 3650));
    let r = await s.call('/');
    assert.equal(r.status, 200);
    assert.match(r.headers['Content-Type'], /text\/html/);
    assert.ok(r.body.includes('hello-analyzer'));

    assert.equal((await s.call('/index.html')).status, 200);

    r = await s.call('/manifest.webmanifest');
    assert.equal(r.status, 200);
    assert.match(r.headers['Content-Type'], /manifest\+json/);
    assert.ok(r.body.includes('XAUUSD Structure Signal Analyzer'));

    r = await s.call('/api/state');
    assert.equal(r.status, 200);
    const st = JSON.parse(r.body);
    assert.equal(st.feed, 'fake');
    assert.equal(st.lastTick.price, 3650);

    r = await s.call('/api/structure-signal?tf=5m');
    assert.equal(r.status, 200);
    const structure = JSON.parse(r.body);
    assert.equal(structure.version, '2.0');
    assert.equal(structure.analysis.timeframe, '5m');
    assert.equal(structure.quote.fresh, false);
    assert.equal(structure.structurePaper.stopLosses, 0);
    assert.equal(structure.structurePaper.entryLock, null);
    assert.equal(structure.paperResetEnabled, false);
    assert.equal((await s.call('/api/structure-paper/reset', 'POST')).status, 403);
    assert.equal((await s.call('/api/paper/reset', 'POST')).status, 405);

    r = await s.call('/api/structure-signal?tf=15m');
    const higher = JSON.parse(r.body).analysis;
    assert.equal(higher.action, 'WAIT');
    assert.match(higher.reasons[0], /5M chart/);

    r = await s.call('/api/signals');
    assert.deepEqual(JSON.parse(r.body), []);

    r = await s.call('/api/context');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).guard.session, 'NY');

    r = await s.call('/health');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).ok, true);

    assert.equal((await s.call('/nope')).status, 404);
    assert.equal((await s.call('/api/state', 'POST')).status, 405);
    assert.equal((await s.call('/%zz')).status, 400);
  } finally {
    await s.cleanup();
  }
});

test('server: an enabled paper reset requires the configured owner token', async () => {
  const resetToken = 'test-paper-reset-token';
  const s = await setup(resetToken);
  try {
    const data = await s.call('/api/structure-signal');
    assert.equal(JSON.parse(data.body).paperResetEnabled, true);
    assert.ok(!data.body.includes(resetToken));
    assert.equal((await s.call('/api/structure-paper/reset', 'POST')).status, 401);
    assert.equal((await s.call('/api/structure-paper/reset', 'POST', { authorization: 'Bearer test-paper-reset-other' })).status, 401);
    const reset = await s.call('/api/structure-paper/reset', 'POST', { authorization: `Bearer ${resetToken}` });
    assert.equal(reset.status, 200);
    assert.equal(JSON.parse(reset.body).tradesCount, 0);
  } finally {
    await s.cleanup();
  }
});

test('server (socket-free): path traversal attempts never leak files', async () => {
  const s = await setup();
  try {
    for (const p of [
      '/../package.json',
      '/..%2f..%2fpackage.json',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/..\\..\\secret',
      '/a%00b',
      '/%2e%2e%5c%2e%2e%5cwindows',
      '/public/../../package.json',
    ]) {
      const r = await s.call(p);
      assert.ok([400, 403, 404].includes(r.status), `${p} -> ${r.status}`);
      assert.ok(!r.body.includes('hello-analyzer'), p);
      assert.ok(!r.body.includes('xau-signals"'), p);
    }
  } finally {
    await s.cleanup();
  }
});

test('server (socket-free): SSE initial state, events, tick throttle, backpressure, cleanup, close()', async () => {
  const s = await setup();
  try {
    const res = new FakeRes();
    const req = mkReq('/events');
    s.handler()(req, res);
    assert.equal(res.status, 200);
    assert.match(rHeader(res, 'Content-Type'), /text\/event-stream/);
    assert.match(res.body, /event: state\ndata: \{/);

    // Tick throttling: rapid ticks within 500ms should only send the first
    s.fake.emitTick(tick(1000, 3700));
    s.fake.emitTick(tick(1050, 3701));
    assert.match(res.body, /event: tick\ndata: \{[^\n]*3700/);
    assert.doesNotMatch(res.body, /3701/);
    assert.match(res.body, /event: status\ndata: \{"connected":true,"feed":"fake"\}/);

    s.fake.emitCandle({ time: 1000, open: 3700, high: 3702, low: 3699, close: 3701, volume: 10 }, true);
    assert.match(res.body, /event: candle\ndata: \{"candle":\{[^\n]*,"closed":true\}/);

    s.fake.emitContext(makeContext(2000));
    assert.match(res.body, /event: context\ndata: \{/);

    // Backpressure: client with writableLength > 1MB is dropped
    const slow = new FakeRes();
    s.handler()(mkReq('/events'), slow);
    slow.writableLength = 2 * 1024 * 1024;
    s.fake.emitContext(makeContext(3000));
    assert.equal(slow.ended, true);

    // Listener leak check: after client disconnects no more writes
    const before = res.chunks.length;
    res.emit('close');
    s.fake.emitContext(makeContext(4000));
    assert.equal(res.chunks.length, before);

    // Closing request side also deregisters
    const res2 = new FakeRes();
    const req2 = mkReq('/events');
    s.handler()(req2, res2);
    req2.emit('close');
    const b2 = res2.chunks.length;
    s.fake.emitContext(makeContext(5000));
    assert.equal(res2.chunks.length, b2);

    // close() ends remaining streams
    const res3 = new FakeRes();
    s.handler()(mkReq('/events'), res3);
    await s.server.close();
    assert.equal(res3.ended, true);
  } finally {
    await rm(s.dir, { recursive: true, force: true });
  }
});

function rHeader(res: FakeRes, name: string): string {
  return res.headers[name] ?? '';
}

test('server (socket-free): a throwing client write does not break broadcast to others', async () => {
  const s = await setup();
  try {
    const bad = new FakeRes();
    bad.write = (c: string | Buffer) => {
      if (String(c).includes('event:')) throw new Error('EPIPE');
      return true;
    };
    const good = new FakeRes();
    s.handler()(mkReq('/events'), good);
    s.handler()(mkReq('/events'), bad);
    assert.doesNotThrow(() => s.fake.emitTick(tick(1000, 3700)));
    assert.match(good.body, /event: tick/);
  } finally {
    await s.cleanup();
  }
});
