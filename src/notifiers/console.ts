import type { Notifier, Signal, TrackedSignal } from '../types.ts';

export function createConsoleNotifier(): Notifier {
  return {
    name: 'console',
    notify(s: Signal): void {
      const color = s.side === 'BUY' ? '\x1b[32m' : '\x1b[31m';
      const t = new Date(s.time).toISOString().replace('T', ' ').slice(0, 19);
      console.log(
        `${color}\x1b[1m${s.side}\x1b[0m ${s.symbol} ${s.setup} (${s.timeframe}) @ ${s.entry.toFixed(2)} ` +
          `SL ${s.stopLoss.toFixed(2)} TP1 ${s.tp1.toFixed(2)} TP2 ${s.tp2.toFixed(2)} ` +
          `Lots ${s.lots.toFixed(2)} RR ${s.rr.toFixed(2)} conf ${Math.round(s.confidence)}% [${t}Z]`,
      );
    },
    notifyUpdate(s: TrackedSignal): void {
      const rStr = `${s.resultR >= 0 ? '+' : ''}${s.resultR.toFixed(2)}R`;
      console.log(`[${s.status}] ${s.side} ${s.symbol} ${s.setup} @ ${s.entry.toFixed(2)} (${rStr})`);
    },
  };
}
