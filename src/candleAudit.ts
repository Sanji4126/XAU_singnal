import { newsWindows, parseNewsFile, type NewsWindow } from './macro/calendar.ts';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Candle } from './types.ts';
import { analyzeCandleSignals } from './structureSignals.ts';
import type { StructureSignalItem } from './structureSignals.ts';
import { parseYahooChart } from './feed/yahoo.ts';

/** Forward replay: each decision sees closed bars plus only the next opening quote. */
export function auditCandleSignals(candles: Candle[], costUsd = 0.3, confirmSweeps = false, windows: NewsWindow[] = []) {
  if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error('Cost must be finite and nonnegative');
  const results: Array<{ id: string; trigger: string; resultR: number; exitTime: number }> = [];
  let active: { signal: StructureSignalItem; entry: number; risk: number; partial: boolean } | null = null;
  let issued = 0;
  let totalR = 0;
  let peak = 0;
  let maxDrawdownR = 0;
  for (let i = 60; i < candles.length; i++) {
    const bar = candles[i];
    if (!active) {
      const opening = { ...bar, high: bar.open, low: bar.open, close: bar.open, volume: 1 };
      const history = [...candles.slice(Math.max(0, i - 199), i), opening];
      const analysis = analyzeCandleSignals(history, { timeframe: '5m', spotPrice: bar.open, confirmSweeps, newsWindows: windows });
      const signal = analysis.activeSetup;
      if (signal && signal.time === candles[i - 1].time && signal.outcome === 'OPEN') {
        const entry = bar.open;
        const risk = Math.abs(entry - signal.stopLoss);
        const valid = signal.side === 'BUY'
          ? signal.stopLoss < entry && entry < signal.tp1
          : signal.stopLoss > entry && entry > signal.tp1;
        if (valid && risk > 0 && Math.abs(signal.tp2 - entry) / risk >= 1.5) {
          active = { signal, entry, risk, partial: false };
          issued++;
        }
      }
    }
    if (!active) continue;
    const { signal, entry, risk, partial } = active;
    const sign = signal.side === 'BUY' ? 1 : -1;
    const adverse = signal.side === 'BUY' ? bar.low : bar.high;
    const favorable = signal.side === 'BUY' ? bar.high : bar.low;
    const stop = partial ? entry : signal.stopLoss;
    const stopped = sign * (adverse - stop) <= 0;
    const first = sign * (favorable - signal.tp1) >= 0;
    const second = sign * (favorable - signal.tp2) >= 0;
    const firstR = sign * (signal.tp1 - entry) / risk;
    let resultR: number | null = null;
    // Ambiguous OHLC paths resolve against the position. Half closes at TP1.
    if (stopped) {
      const exit = signal.side === 'BUY' ? Math.min(stop, bar.open) : Math.max(stop, bar.open);
      resultR = (partial ? 0.5 * firstR : 0) + (partial ? 0.5 : 1) * sign * (exit - entry) / risk;
    } else if (first && sign * (adverse - entry) <= 0) {
      resultR = 0.5 * firstR;
    } else if (second) {
      resultR = 0.5 * firstR + 0.5 * sign * (signal.tp2 - entry) / risk;
    } else if (first) active.partial = true;
    if (resultR === null) continue;
    resultR -= costUsd / risk;
    totalR += resultR;
    peak = Math.max(peak, totalR);
    maxDrawdownR = Math.max(maxDrawdownR, peak - totalR);
    results.push({ id: signal.id, trigger: signal.trigger ?? 'UNKNOWN', resultR, exitTime: bar.time + 300000 });
    active = null;
  }
  const wins = results.filter((r) => r.resultR > 0).length;
  return { bars: candles.length, issued, closed: results.length, unresolved: active ? 1 : 0,
    wins, losses: results.filter((r) => r.resultR < 0).length,
    winRate: results.length ? wins / results.length : null,
    totalR, averageR: results.length ? totalR / results.length : null, maxDrawdownR,
    costUsd, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: node src/candleAudit.ts <candles.json> [round-trip-cost-usd]');
  const input = JSON.parse(readFileSync(path, 'utf8'));
  const candles = Array.isArray(input) ? input : parseYahooChart(input).candles;
  const args = process.argv.slice(3);
  const index = args.indexOf('--news');
  const events = index < 0 ? [] : parseNewsFile(JSON.parse(readFileSync(args[index + 1], 'utf8')));
  if (index >= 0 && !events.length) throw new Error('No valid calendar events');
  const cost = args[0] && !args[0].startsWith('--') ? Number(args[0]) : 0.3;
  const windows = newsWindows(events);
  const report = auditCandleSignals(candles, cost, args.includes('--confirm-sweeps'), windows);
  console.log(JSON.stringify({ ...report, newsEvents: windows.length }, null, 2));
}
