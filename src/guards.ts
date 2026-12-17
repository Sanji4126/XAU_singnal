import type { DailyRiskState, DxySnapshot, GuardStatus, NewsStatus, PriceSource, RiskConfig, Tick } from './types.ts';
import { isRollover, isWeekendClosed, sessionOf } from './time.ts';

export function evaluateGuards(i: {
  now: number;
  tick: Tick | null;
  hasRealSpread: boolean;
  priceSource: PriceSource;
  news: NewsStatus;
  daily: DailyRiskState;
  risk: RiskConfig;
  dxy: DxySnapshot | null;
  dxyEnabled: boolean;
  historyLoaded: boolean;
}): GuardStatus {
  const weekend = isWeekendClosed(i.now);
  const rollover = isRollover(i.now);
  const session = sessionOf(i.now);
  const spread = i.tick?.spread ?? null;
  const spreadOk = i.hasRealSpread ? spread === null || spread <= i.risk.maxSpreadUsd : true;

  const reasons: string[] = [];
  if (weekend) reasons.push('Weekend market closed (Fri 17:00 – Sun 18:00 NY)');
  if (rollover) reasons.push('Daily rollover blackout (16:45 – 18:15 NY)');
  if (i.news.locked) reasons.push(`News lock: ${i.news.active?.title ?? 'High-impact event'}`);
  if (i.daily.locked) reasons.push(`Daily risk lock: ${i.daily.lockReason ?? 'limit reached'}`);
  if (i.hasRealSpread && spread !== null && spread > i.risk.maxSpreadUsd) {
    reasons.push(`Spread $${spread.toFixed(2)} exceeds max $${i.risk.maxSpreadUsd.toFixed(2)}`);
  }
  if (!i.historyLoaded) reasons.push('History warming up');

  const warnings: string[] = [];
  if (!i.hasRealSpread || spread === null) warnings.push('Spread unknown — verify on MT5');
  if (i.news.source === 'none') warnings.push('News calendar unavailable');
  else if (i.news.stale) warnings.push('News calendar stale');
  if (i.priceSource === 'futures') warnings.push('Futures prices (GC=F) differ from spot XAUUSD');
  if (i.priceSource === 'sim') warnings.push('Simulated prices — never trade these signals');
  if (i.dxyEnabled && i.dxy?.stale) warnings.push('DXY feed stale');
  if (i.dxyEnabled && i.dxy?.decoupled) warnings.push('DXY-Gold correlation decoupled');

  return {
    allowed: reasons.length === 0,
    reasons,
    warnings,
    session,
    rollover,
    weekend,
    news: i.news,
    spread,
    spreadOk,
    daily: i.daily,
  };
}
