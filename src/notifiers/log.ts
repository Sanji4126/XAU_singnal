import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Notifier, Signal, TrackedSignal } from '../types.ts';

async function appendJsonl(path: string, record: unknown): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, JSON.stringify(record) + '\n', 'utf8');
  } catch (err) {
    console.error('[log] write failed:', err instanceof Error ? err.message : String(err));
  }
}

export function createLogNotifier(path: string): Notifier {
  return {
    name: 'log',
    notify(signal: Signal): Promise<void> {
      return appendJsonl(path, signal);
    },
    notifyUpdate(signal: TrackedSignal): Promise<void> {
      return appendJsonl(path, { type: 'update', ...signal });
    },
  };
}
