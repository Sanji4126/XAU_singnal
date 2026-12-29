import type { Candle, Side } from './types.ts';
import type { StructureSignalItem, StructureTrigger } from './structureSignals.ts';

export interface MistakeLesson {
  time: number;
  side: Side;
  trigger: StructureTrigger;
  cause: 'QUICK_WICK_SL' | 'COUNTER_TREND_SL' | 'PATTERN_COLD_STREAK' | 'NORMAL_SL';
  note: string;
}

export interface LearningProfile {
  tradesReviewed: number;
  slReviewed: number;
  blockedByLearning: number;
  extraSlAtrBuffer: number; // added automatically when recent SLs were quick wick stop-outs
  counterTrendPenalty: number; // subtracted from confidence on counter-1H setups after counter-trend SLs
  patternAdjustments: Record<string, number>; // key: `${side}:${trigger}` -> confidence delta
  activeRules: string[]; // plain-English rules currently protecting the next trade
  mistakes: MistakeLesson[]; // newest first
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * Pure, chronological SL Mistake Learner (zero look-ahead).
 * Reviews every completed trade (TP2 / BE / SL) so far and adapts:
 *  - SL wick cushion when stops are hit within 1–2 candles
 *  - Counter-trend penalty when trading against 1H hits SL
 *  - Pattern-specific penalties after at least eight decided outcomes
 */
export function buildLearningProfile(
  completed: Array<{
    sig: StructureSignalItem;
    entryIdx: number;
    closedIdx: number;
    h1TrendAtEntry: 'UP' | 'DOWN' | 'FLAT' | null;
  }>,
  candles: Candle[],
  blockedByLearning = 0,
  allowWickBuffer = true,
): LearningProfile {
  const mistakes: MistakeLesson[] = [];
  let quickWickSls = 0;
  let counterTrendSls = 0;
  let slReviewed = 0;

  const stats = new Map<string, { wins: number; losses: number; consecLosses: number }>();

  // Bound memory so old market conditions can age out. Callers pass only past closures.
  const recent = completed
    .filter(({ sig }) => ['TP2', 'BE', 'SL'].includes(sig.outcome ?? ''))
    .slice().sort((a, b) => a.closedIdx - b.closedIdx).slice(-50);
  for (const item of recent) {
    const { sig, entryIdx, closedIdx, h1TrendAtEntry } = item;
    const trigger: StructureTrigger = sig.trigger ?? 'OB_REJECTION';
    const key = `${sig.side}:${trigger}`;
    const cur = stats.get(key) ?? { wins: 0, losses: 0, consecLosses: 0 };

    const isWin = sig.outcome === 'TP2';
    const isLoss = sig.outcome === 'SL';

    if (isWin) {
      cur.wins++;
      cur.consecLosses = 0;
      stats.set(key, cur);
      continue;
    }

    if (isLoss) {
      slReviewed++;
      cur.losses++;
      cur.consecLosses++;
      stats.set(key, cur);

      const barsHeld = Math.max(1, closedIdx - entryIdx);
      const isCounter =
        (sig.side === 'BUY' && h1TrendAtEntry === 'DOWN') ||
        (sig.side === 'SELL' && h1TrendAtEntry === 'UP');

      let cause: MistakeLesson['cause'] = 'NORMAL_SL';
      let note = `${sig.side} ${sig.label} hit SL after ${barsHeld} bars — reviewing pattern quality.`;

      if (isCounter) {
        counterTrendSls++;
        cause = 'COUNTER_TREND_SL';
        note = `${sig.side} ${sig.label} fought 1H ${h1TrendAtEntry} trend and hit SL — recording counter-trend loss evidence.`;
      } else if (barsHeld <= 2 && candles[closedIdx] &&
        (sig.side === 'BUY'
          ? candles[closedIdx].low <= sig.stopLoss && candles[closedIdx].close > sig.stopLoss
          : candles[closedIdx].high >= sig.stopLoss && candles[closedIdx].close < sig.stopLoss)) {
        quickWickSls++;
        cause = 'QUICK_WICK_SL';
        note = `${sig.side} ${sig.label} wicked out in ${barsHeld} bar${barsHeld > 1 ? 's' : ''} — recording candle recovery evidence.`;
      } else if (cur.consecLosses >= 2) {
        cause = 'PATTERN_COLD_STREAK';
        note = `${sig.side} ${sig.label} hit ${cur.consecLosses} SLs in a row — reviewing recent pattern sample.`;
      }

      mistakes.push({
        time: sig.time,
        side: sig.side,
        trigger,
        cause,
        note,
      });
    }
  }

  // Compute adaptive protections
  const extraSlAtrBuffer = allowWickBuffer && recent.length >= 8 && quickWickSls >= 3 ? 0.25 : 0;
  const counterTrendPenalty = recent.length >= 8 && counterTrendSls >= 3 ? 8 : 0;

  const patternAdjustments: Record<string, number> = {};
  const activeRules: string[] = [];

  if (extraSlAtrBuffer > 0) {
    activeRules.push(
      `SL Wick Shield: Added +${r2(extraSlAtrBuffer)}× ATR stop cushion after ${quickWickSls} quick-wick SL${quickWickSls > 1 ? 's' : ''}`,
    );
  }
  if (counterTrendPenalty > 0) {
    activeRules.push(
      `Counter-Trend Guard: -${counterTrendPenalty}% penalty on counter-1H trades after ${counterTrendSls} counter-trend SL${counterTrendSls > 1 ? 's' : ''}`,
    );
  }

  for (const [key, st] of stats.entries()) {
    const total = st.wins + st.losses;
    const [side, trigger] = key.split(':');
    const pretty = `${side} ${trigger.replace(/_/g, ' ')}`;
    if (total >= 8 && st.consecLosses >= 3) {
      patternAdjustments[key] = -12;
      activeRules.push(`Cold Pattern Filter: Penalizing ${pretty} (-12% conf after ${st.consecLosses} consecutive SLs)`);
    } else if (total >= 8 && st.wins / total < 0.4) {
      patternAdjustments[key] = -10;
      activeRules.push(`Low Win-Rate Guard: Penalizing ${pretty} (-10% conf · ${st.wins}W/${st.losses}L)`);

    }
  }

  if (activeRules.length === 0) {
    activeRules.push(
      slReviewed === 0
        ? 'No SL mistakes recorded yet — watching and learning from every completed trade.'
        : 'Recent SL reviewed — standard risk & confidence filters active.',
    );
  }

  return {
    tradesReviewed: recent.length,
    slReviewed,
    blockedByLearning,
    extraSlAtrBuffer,
    counterTrendPenalty,
    patternAdjustments,
    activeRules,
    mistakes: mistakes.reverse().slice(0, 6),
  };
}
