import type { TrackedSignal } from './types.ts';

export interface SignalBus {
  subscribe(l: (s: TrackedSignal) => void): () => void;
  publish(s: TrackedSignal): void;
  replace(s: TrackedSignal): void;
  history(): TrackedSignal[]; // newest first
}

export function createSignalBus(maxHistory: number = 50): SignalBus {
  const listeners = new Set<(s: TrackedSignal) => void>();
  let hist: TrackedSignal[] = [];

  return {
    subscribe(l) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    publish(s) {
      hist.unshift(s);
      if (hist.length > maxHistory) hist = hist.slice(0, maxHistory);
      for (const l of [...listeners]) {
        try {
          const r = l(s) as unknown;
          if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(() => {});
        } catch {
          // isolate listener errors
        }
      }
    },
    replace(s) {
      const idx = hist.findIndex((item) => item.id === s.id);
      if (idx >= 0) hist[idx] = s;
    },
    history() {
      return hist.slice();
    },
  };
}
