import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, SseEventName, Tick } from './types.ts';
import type { Engine } from './engine.ts';
import { answerCopilotQuestion } from './assistant.ts';
import { analyzeCandleSignals } from './structureSignals.ts';
import { createStructurePaperTracker } from './structurePaper.ts';

const MAX_SSE_BUFFER_BYTES = 1024 * 1024; // 1 MB backpressure limit
const TICK_MIN_INTERVAL_MS = 500; // <= 2 ticks/s per SSE client

interface SseClient {
  res: ServerResponse;
  lastTickAt: number;
}

export function createServer(
  engine: Engine,
  cfg: AppConfig,
  publicDir?: string,
  host: string = '0.0.0.0',
): { listen(): Promise<void>; close(): Promise<void> } {
  const root = resolve(publicDir ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'public'));
  const clients = new Set<SseClient>();
  const unsubs: Array<() => void> = [];
  const staticCache = new Map<string, { mtimeMs: number; raw: Buffer; gz: Buffer }>();
  const structurePaper = createStructurePaperTracker({
    startBalance: Number(process.env.PAPER_START_BALANCE) > 0 ? Number(process.env.PAPER_START_BALANCE) : 20,
    risk: cfg.risk,
  });
  let keepalive: ReturnType<typeof setInterval> | null = null;

  function dropClient(client: SseClient): void {
    clients.delete(client);
    try {
      if (!client.res.destroyed && !client.res.writableEnded) {
        client.res.end();
      }
    } catch {
      /* ignore */
    }
  }

  function writeRaw(client: SseClient, payload: string): void {
    if ((client.res.writableLength ?? 0) > MAX_SSE_BUFFER_BYTES) {
      dropClient(client);
      return;
    }
    try {
      client.res.write(payload);
    } catch {
      dropClient(client);
    }
  }

  function send(client: SseClient, event: SseEventName, data: unknown): void {
    writeRaw(client, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event: SseEventName, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) writeRaw(c, payload);
  }

  function broadcastTick(tick: Tick): void {
    const now = Date.now();
    const payload = `event: tick\ndata: ${JSON.stringify(tick)}\n\n`;
    for (const c of clients) {
      if (now - c.lastTickAt < TICK_MIN_INTERVAL_MS) continue;
      c.lastTickAt = now;
      writeRaw(c, payload);
    }
  }

  function acceptsGzip(req: IncomingMessage): boolean {
    const ae = req.headers?.['accept-encoding'];
    return typeof ae === 'string' && ae.includes('gzip');
  }

  function json(res: ServerResponse, body: unknown, status = 200, headOnly = false, useGzip = false): void {
    const str = JSON.stringify(body);
    if (useGzip && !headOnly && str.length > 1024) {
      const gz = gzipSync(str);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Encoding': 'gzip',
        Vary: 'Accept-Encoding',
      });
      res.end(gz);
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(headOnly ? undefined : str);
  }

  async function serveStatic(
    res: ServerResponse,
    filename: string,
    contentType: string,
    headOnly: boolean,
    useGzip: boolean,
  ): Promise<void> {
    const file = resolve(root, filename);
    if (!file.startsWith(root)) return json(res, { error: 'forbidden' }, 403, headOnly);
    try {
      const st = await stat(file);
      let entry = staticCache.get(file);
      if (!entry || entry.mtimeMs !== st.mtimeMs) {
        const raw = await readFile(file);
        entry = { mtimeMs: st.mtimeMs, raw, gz: gzipSync(raw) };
        staticCache.set(file, entry);
      }
      if (useGzip && !headOnly && entry.raw.length > 1024) {
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-cache',
          'Content-Encoding': 'gzip',
          Vary: 'Accept-Encoding',
        });
        res.end(entry.gz);
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
      res.end(headOnly ? undefined : entry.raw);
    } catch {
      json(res, { error: `${filename} not found` }, 404, headOnly);
    }
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    let path = '/';
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    } catch {
      return json(res, { error: 'bad request' }, 400);
    }
    if (path.includes('\0') || path.includes('..')) return json(res, { error: 'forbidden' }, 403);
    if (req.method === 'POST' && path === '/api/paper/reset') {
      const snap = engine.resetPaperAccount ? engine.resetPaperAccount(20) : null;
      return json(res, snap, 200, false, false);
    }
    if (req.method === 'POST' && path === '/api/structure-paper/reset') {
      return json(res, structurePaper.reset(20), 200, false, false);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, { error: 'method not allowed' }, 405);
    const headOnly = req.method === 'HEAD';
    const gz = acceptsGzip(req);

    if (path === '/' || path === '/index.html') {
      void serveStatic(res, 'index.html', 'text/html; charset=utf-8', headOnly, gz);
    } else if (path === '/analyzer' || path === '/analyzer.html') {
      void serveStatic(res, 'analyzer.html', 'text/html; charset=utf-8', headOnly, gz);
    } else if (path === '/manifest.webmanifest') {
      void serveStatic(res, 'manifest.webmanifest', 'application/manifest+json; charset=utf-8', headOnly, gz);
    } else if (path === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      if (headOnly) {
        res.end();
        return;
      }
      res.write('retry: 2000\n\n');
      const client: SseClient = { res, lastTickAt: 0 };
      clients.add(client);
      const cleanup = (): void => {
        clients.delete(client);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      send(client, 'state', engine.getState());
    } else if (path === '/api/signals') {
      json(res, engine.bus.history(), 200, headOnly, gz);
    } else if (path === '/api/state') {
      json(res, engine.getState(), 200, headOnly, gz);
    } else if (path === '/api/context') {
      json(res, engine.getContext(), 200, headOnly, gz);
    } else if (path === '/api/ask') {
      const parsed = new URL(req.url ?? '/api/ask', 'http://localhost');
      const q = parsed.searchParams.get('q') ?? '';
      json(res, answerCopilotQuestion(q, engine.getState()), 200, headOnly, gz);
    } else if (path === '/api/scorecard') {
      json(res, engine.getScorecard ? engine.getScorecard() : null, 200, headOnly, gz);
    } else if (path === '/api/paper') {
      json(res, engine.getPaperAccount ? engine.getPaperAccount() : null, 200, headOnly, gz);
    } else if (path === '/api/candles') {
      const parsed = new URL(req.url ?? '/api/candles', 'http://localhost');
      const tfRaw = parsed.searchParams.get('tf');
      const tf = tfRaw === '15m' || tfRaw === '1h' ? tfRaw : '5m';
      json(res, engine.getChartData ? engine.getChartData(tf) : { timeframe: tf, candles: [], structure: null }, 200, headOnly, gz);
    } else if (path === '/api/structure-signal') {
      const parsed = new URL(req.url ?? '/api/structure-signal', 'http://localhost');
      const tfRaw = parsed.searchParams.get('tf');
      const tf: '5m' | '15m' | '1h' = tfRaw === '15m' || tfRaw === '1h' ? tfRaw : '5m';
      const st = engine.getState();
      const chart = engine.getChartData
        ? engine.getChartData(tf)
        : { timeframe: tf, candles: st.candles, structure: st.structure ?? null };
      const analysis = analyzeCandleSignals(chart.candles, {
        timeframe: tf,
        spotPrice: st.lastTick?.price ?? null,
        h1Trend: st.context.indicators?.h1Trend ?? null,
        m15Trend: st.context.indicators?.m15Trend ?? null,
      });
      if (
        tf === '5m' &&
        !st.context.guard.news.locked &&
        !st.context.guard.rollover &&
        !st.context.guard.weekend
      ) {
        structurePaper.onLiveSetup(analysis.activeSetup, Date.now());
      }
      json(
        res,
        { symbol: st.symbol, risk: st.risk, candles: chart.candles, analysis, structurePaper: structurePaper.snapshot() },
        200,
        headOnly,
        gz,
      );
    } else if (path === '/health') {
      const st = engine.getState();
      json(res, { ok: true, feed: st.feed, connected: st.connected, historyLoaded: st.historyLoaded }, 200, headOnly, gz);
    } else {
      json(res, { error: 'not found' }, 404, headOnly);
    }
  }

  const server: Server = createHttpServer(handle);

  return {
    listen(): Promise<void> {
      return new Promise((resolveP, reject) => {
        unsubs.push(
          engine.onTick((t) => {
            structurePaper.onTick(t.price, t.time);
            broadcastTick(t);
          }),
        );
        unsubs.push(
          engine.onCandle((candle, closed) => {
            if (closed) {
              const st = engine.getState();
              if (
                !st.context.guard.news.locked &&
                !st.context.guard.rollover &&
                !st.context.guard.weekend
              ) {
                const chart = engine.getChartData ? engine.getChartData('5m') : { candles: st.candles };
                const analysis = analyzeCandleSignals(chart.candles, {
                  timeframe: '5m',
                  spotPrice: st.lastTick?.price ?? candle.close,
                  h1Trend: st.context.indicators?.h1Trend ?? null,
                  m15Trend: st.context.indicators?.m15Trend ?? null,
                });
                structurePaper.onLiveSetup(analysis.activeSetup, Date.now());
              }
            }
            broadcast('candle', { candle, closed });
          }),
        );
        unsubs.push(engine.bus.subscribe((s) => broadcast('signal', s)));
        unsubs.push(engine.onSignalUpdate((s) => broadcast('signal_update', s)));
        unsubs.push(engine.onContext((ctx) => broadcast('context', ctx)));
        unsubs.push(
          engine.onStatus((connected) => broadcast('status', { connected, feed: engine.getState().feed })),
        );
        keepalive = setInterval(() => {
          for (const c of clients) writeRaw(c, ': keepalive\n\n');
        }, 15000);
        keepalive.unref();
        server.once('error', reject);
        server.listen(cfg.port, host, () => {
          server.off('error', reject);
          resolveP();
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolveP) => {
        if (keepalive) clearInterval(keepalive);
        keepalive = null;
        for (const u of unsubs.splice(0)) u();
        for (const c of clients) {
          try {
            c.res.end();
          } catch {
            /* ignore */
          }
        }
        clients.clear();
        if (!server.listening) return resolveP();
        server.close(() => resolveP());
        server.closeAllConnections();
      });
    },
  };
}
