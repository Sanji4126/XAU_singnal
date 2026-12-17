import type { Candle, DxyBias, DxySnapshot, DxySource, DxyVerdict, Side, StrategyConfig } from '../types.ts';
import { parseYahooChart, yahooChartUrl } from '../feed/yahoo.ts';

const MAX_CANDLES = 2000;
const STALE_MS = 15 * 60_000;
const BIAS_BAND = 0.0002;
const USER_AGENT = 'Mozilla/5.0';

/**
 * Create a live DXY (US Dollar Index) 5m candle source backed by Yahoo Finance.
 * First load fetches range=5d, subsequent polls fetch range=1d and merge by time (capped at 2000).
 */
export function createDxySource(opts: {
  symbol: string;
  pollMs: number;
  fetchFn?: typeof fetch;
}): DxySource {
  const fetchFn: typeof fetch = opts.fetchFn ?? ((...a) => fetch(...a));
  const pollMs = opts.pollMs > 0 ? opts.pollMs : 60_000;
  const byTime = new Map<number, Candle>();
  let sortedCandles: Candle[] = [];
  let updatedAt: number | null = null;
  let loaded5d = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let generation = 0;

  const refresh = async (): Promise<void> => {
    const range = loaded5d ? '1d' : '5d';
    const url = yahooChartUrl(opts.symbol, '5m', range);
    const res = await fetchFn(url, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'User-Agent': USER_AGENT, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`DXY Yahoo HTTP ${res.status}`);
    const parsed = parseYahooChart(await res.json());
    if (parsed.candles.length > 0) {
      for (const c of parsed.candles) byTime.set(c.time, c);
      let merged = [...byTime.values()].sort((a, b) => a.time - b.time);
      if (merged.length > MAX_CANDLES) {
        merged = merged.slice(-MAX_CANDLES);
        byTime.clear();
        for (const c of merged) byTime.set(c.time, c);
      }
      sortedCandles = merged;
      loaded5d = true;
    }
    updatedAt = Date.now();
  };

  return {
    async start(): Promise<void> {
      if (running) return;
      running = true;
      const gen = ++generation;
      const live = (): boolean => running && gen === generation;

      const schedule = (delay: number): void => {
        if (!live()) return;
        timer = setTimeout(() => {
          tick().catch(() => {});
        }, delay);
        timer.unref?.();
      };

      const tick = async (): Promise<void> => {
        if (!live()) return;
        try {
          await refresh();
        } catch {
          // tolerate failures; retry on next poll
        }
        schedule(pollMs);
      };

      await tick();
    },
    stop() {
      running = false;
      generation++;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    candles(): Candle[] {
      return sortedCandles;
    },
    lastUpdate(): number | null {
      return updatedAt;
    },
  };
}

function pearsonCorr(xauM5: Candle[], dxyM5: Candle[], corrWindow: number): number | null {
  if (corrWindow <= 1 || xauM5.length < 2 || dxyM5.length < 2) return null;
  const dxyByTime = new Map<number, number>();
  for (const c of dxyM5) dxyByTime.set(c.time, c.close);

  const pairs: Array<{ x: number; y: number }> = [];
  for (const c of xauM5) {
    const y = dxyByTime.get(c.time);
    if (y !== undefined) pairs.push({ x: c.close, y });
  }

  const slice = pairs.slice(-(corrWindow + 1));
  const rx: number[] = [];
  const ry: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const px = slice[i - 1].x;
    const py = slice[i - 1].y;
    if (px === 0 || py === 0) continue;
    rx.push((slice[i].x - px) / px);
    ry.push((slice[i].y - py) / py);
  }

  if (rx.length < corrWindow / 2) return null;

  let mx = 0;
  let my = 0;
  for (let i = 0; i < rx.length; i++) {
    mx += rx[i];
    my += ry[i];
  }
  mx /= rx.length;
  my /= ry.length;

  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < rx.length; i++) {
    const dx = rx[i] - mx;
    const dy = ry[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }

  if (vx <= 0 || vy <= 0) return null;
  const r = cov / Math.sqrt(vx * vy);
  return Math.max(-1, Math.min(1, r));
}

/** Compute DXY bias (vs SMA20), rolling return correlation with XAU, decoupling, and staleness. */
export function dxySnapshot(
  xauM5: Candle[],
  dxyM5: Candle[],
  cfg: StrategyConfig,
  now: number,
  lastUpdate: number | null,
): DxySnapshot {
  const stale = lastUpdate === null || now - lastUpdate > STALE_MS;
  if (dxyM5.length === 0) {
    return {
      time: null,
      price: null,
      sma20: null,
      bias: null,
      corr: null,
      decoupled: false,
      stale,
    };
  }

  const last = dxyM5[dxyM5.length - 1];
  const price = last.close;
  let sma20: number | null = null;
  let bias: DxyBias | null = null;

  if (dxyM5.length >= 20) {
    let sum = 0;
    for (let i = dxyM5.length - 20; i < dxyM5.length; i++) sum += dxyM5[i].close;
    sma20 = sum / 20;
    if (price > sma20 * (1 + BIAS_BAND)) bias = 'UP';
    else if (price < sma20 * (1 - BIAS_BAND)) bias = 'DOWN';
    else bias = 'FLAT';
  }

  const corr = pearsonCorr(xauM5, dxyM5, cfg.corrWindow);
  const decoupled = corr !== null && corr > cfg.decoupleThreshold;

  return {
    time: last.time,
    price,
    sma20,
    bias,
    corr,
    decoupled,
    stale,
  };
}

/** Evaluate whether DXY confirms, vetoes, or is neutral/unknown for a proposed XAU trade side. */
export function dxyVerdict(side: Side, snap: DxySnapshot | null, enabled: boolean): DxyVerdict {
  if (!enabled) return 'DISABLED';
  if (!snap || snap.stale || snap.bias === null) return 'UNKNOWN';
  if (snap.decoupled || snap.bias === 'FLAT') return 'NEUTRAL';
  if (side === 'BUY') return snap.bias === 'DOWN' ? 'CONFIRMS' : 'VETO';
  return snap.bias === 'UP' ? 'CONFIRMS' : 'VETO';
}
