import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer, connect as netConnect } from 'node:net';
import { request } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.ts';
import { loadConfig } from '../src/config.ts';
import type { Engine } from '../src/engine.ts';
import type { AppState, Candle, MarketContext, Tick, TrackedSignal } from '../src/types.ts';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

function raw(
  port: number,
  path: string,
  method = 'GET',
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeFakeEngine() {
  const tickL = new Set<(t: Tick) => void>();
  const candleL = new Set<(c: Candle, closed: boolean) => void>();
  const statusL = new Set<(c: boolean) => void>();
  const ctxL = new Set<(ctx: MarketContext) => void>();
  const sigL = new Set<(s: TrackedSignal) => void>();
  const updL = new Set<(s: TrackedSignal) => void>();
  let lastTick: Tick | null = null;
  let connected = false;
  const ctx: MarketContext = {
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
    regime: { state: 'UNKNOWN', adx: null, atrM15: null, atrRatio: null, note: '' },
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

  const engine: Engine = {
    async start() {},
    stop() {},
    bus: {
      subscribe(l) {
        sigL.add(l);
        return () => sigL.delete(l);
      },
      publish(s) {
        for (const l of sigL) l(s);
      },
      replace() {},
      history() {
        return [];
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
        signals: [],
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
      for (const l of candleL) l({ time: t.time, open: t.price, high: t.price, low: t.price, close: t.price, volume: 1 }, false);
    },
  };
}

interface Env {
  port: number;
  close(): Promise<void>;
  feedEmit(t: Tick): void;
  dir: string;
}

/** Returns null (and the skip reason) if the sandbox blocks loopback sockets. */
async function setup(): Promise<{ env: Env | null; reason?: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'xau-pub-'));
  await writeFile(join(dir, 'analyzer.html'), '<html>hello-analyzer</html>');
  await writeFile(join(dir, 'manifest.webmanifest'), '{"name":"XAUUSD Signals"}');
  let port: number;
  try {
    port = await freePort();
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    const code = (e as NodeJS.ErrnoException).code;
    return { env: null, reason: `loopback sockets unavailable in this sandbox (${code ?? e})` };
  }
  const fake = makeFakeEngine();
  const cfg = { ...loadConfig('.env.nonexistent', {}), port };
  const server = createServer(fake.engine, cfg, dir, '127.0.0.1');
  try {
    await server.listen();
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return { env: null, reason: `listen blocked by sandbox (${code})` };
    throw e;
  }
  const probeErr = await new Promise<string | null>((resolve) => {
    const s = netConnect({ host: '127.0.0.1', port }, () => {
      s.destroy();
      resolve(null);
    });
    s.on('error', (e) => resolve((e as NodeJS.ErrnoException).code ?? String(e)));
  });
  if (probeErr) {
    await server.close();
    await rm(dir, { recursive: true, force: true });
    return { env: null, reason: `loopback connect blocked by sandbox (${probeErr})` };
  }
  return {
    env: {
      port,
      dir,
      feedEmit: (t) => fake.emitTick(t),
      close: async () => {
        await server.close();
        await rm(dir, { recursive: true, force: true });
      },
    },
  };
}

test('server: routes, errors, path traversal', async (t) => {
  const { env, reason } = await setup();
  if (!env) return t.skip(reason);
  try {
    env.feedEmit({ time: 0, bid: 1, ask: 1, price: 3650 });
    let r = await raw(env.port, '/');
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assert.ok(r.body.includes('hello-analyzer'));

    r = await raw(env.port, '/index.html');
    assert.equal(r.status, 200);
    assert.match(r.body, /hello-analyzer/);
    assert.equal((await raw(env.port, '/analyzer')).body, r.body);

    r = await raw(env.port, '/manifest.webmanifest');
    assert.equal(r.status, 200);

    r = await raw(env.port, '/api/state');
    assert.equal(r.status, 200);
    const st = JSON.parse(r.body);
    assert.equal(st.feed, 'fake');
    assert.equal(st.lastTick.price, 3650);

    r = await raw(env.port, '/api/signals');
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), []);

    r = await raw(env.port, '/api/context');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).guard.session, 'NY');

    r = await raw(env.port, '/health');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).ok, true);

    assert.equal((await raw(env.port, '/nope')).status, 404);
    assert.equal((await raw(env.port, '/api/state', 'POST')).status, 405);

    for (const p of [
      '/../package.json',
      '/..%2f..%2fpackage.json',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/..\\..\\secret',
      '/a%00b',
      '/%2e%2e%5c%2e%2e%5cwindows',
    ]) {
      const x = await raw(env.port, p);
      assert.ok(x.status === 403 || x.status === 404 || x.status === 400, `${p} -> ${x.status}`);
      assert.ok(!x.body.includes('hello-analyzer') || p === '/');
      assert.ok(!x.body.includes('"name": "xau-signals"'));
    }
    assert.equal((await raw(env.port, '/%zz')).status, 400);
  } finally {
    await env.close();
  }
});

test('server: SSE sends state first, streams ticks, cleans up on close', async (t) => {
  const { env, reason } = await setup();
  if (!env) return t.skip(reason);
  try {
    const chunks: string[] = [];
    const req = request({ host: '127.0.0.1', port: env.port, path: '/events' });
    const done = new Promise<void>((resolve) => {
      req.on('response', (res) => {
        assert.match(String(res.headers['content-type']), /text\/event-stream/);
        res.setEncoding('utf8');
        res.on('data', (d: string) => chunks.push(d));
        res.on('close', () => resolve());
      });
      req.on('error', () => resolve());
    });
    req.end();
    const until = async (re: RegExp): Promise<void> => {
      for (let i = 0; i < 100 && !re.test(chunks.join('')); i++) await new Promise((r) => setTimeout(r, 20));
      assert.match(chunks.join(''), re);
    };
    await until(/event: state\ndata: \{/);
    env.feedEmit({ time: 1000, bid: 1, ask: 1, price: 3700 });
    await until(/event: tick\ndata: \{[^\n]*3700/);
    await until(/event: candle/);
    await until(/event: status\ndata: \{"connected":true/);
    req.destroy();
    await done;
    env.feedEmit({ time: 2000, bid: 1, ask: 1, price: 3701 });
    assert.equal((await raw(env.port, '/api/state')).status, 200);
  } finally {
    await env.close();
  }
});

test('server: close() ends open SSE streams and resolves', async (t) => {
  const { env, reason } = await setup();
  if (!env) return t.skip(reason);
  const req = request({ host: '127.0.0.1', port: env.port, path: '/events' });
  const ended = new Promise<void>((resolve) => {
    req.on('response', (res) => {
      res.resume();
      res.on('close', () => resolve());
      res.on('end', () => resolve());
    });
    req.on('error', () => resolve());
  });
  req.end();
  await new Promise((r) => setTimeout(r, 100));
  await Promise.race([env.close(), new Promise((_, rej) => setTimeout(() => rej(new Error('close() hung')), 3000))]);
  await Promise.race([ended, new Promise((_, rej) => setTimeout(() => rej(new Error('SSE not ended')), 3000))]);
});
