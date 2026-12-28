import { configuredNewsPolicy } from './macro/calendar.ts';
import type { AppConfig, Candle, NewsEvent } from './types.ts';
import { parseYahooChart, yahooChartUrl } from './feed/yahoo.ts';
import { buildEdgeScorecard } from './scorecard.ts';
import type { EdgeScorecard } from './scorecard.ts';

export interface WeeklyAuditResult {
  scorecard: EdgeScorecard;
  healthy: boolean;
  warnings: string[];
  reportHtml: string;
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const PRETTY_SETUP: Record<string, string> = {
  NY_ORB: 'NY Breakout',
  EMA_SCALP: 'Trend Pullback',
  VWAP_PULLBACK: 'VWAP Pullback',
  ASIAN_SWEEP: 'Asian Sweep',
  ASIA_PULLBACK: 'Asia Pullback',
  PDH_PDL_SWEEP: 'PDH/PDL Sweep',
};

/**
 * Formats a clean, beginner-friendly Telegram HTML report for the Weekly Auto-Audit.
 */
export function formatWeeklyAuditReport(sc: EdgeScorecard, warnings: string[]): string {
  const activeSetups = sc.setups.filter((s) => s.trades > 0);
  const statusHead =
    warnings.length === 0
      ? '✅ <b>HEALTHY — Ready for Monday!</b>'
      : '⚠️ <b>CHECK BEFORE MONDAY</b>';

  const setupLines = activeSetups.length
    ? activeSetups.map((s) => {
        const name = PRETTY_SETUP[s.setup] ?? s.setup;
        const icon = s.totalR > 0 && s.profitFactor >= 1.2 ? '🟢' : s.totalR < 0 ? '🔴' : '🟡';
        const rStr = `${s.totalR >= 0 ? '+' : ''}${s.totalR.toFixed(2)}R`;
        return `${icon} <b>${esc(name)}:</b> ${s.trades} trades · ${s.winRatePct}% WR · PF ${s.profitFactor.toFixed(2)} · <b>${rStr}</b>`;
      })
    : ['• No setups triggered in this sample window.'];

  const totalRStr = `${sc.totalR >= 0 ? '+' : ''}${sc.totalR.toFixed(2)}R`;
  const lines = [
    `📋 <b>Weekly Gold Strategy Audit (${sc.daysCovered}d · ${sc.bars.toLocaleString()} bars)</b>`,
    statusHead,
    'News filters cover supplied calendar dates only.',
    '',
    `Overall: <b>${sc.wins}W / ${sc.losses}L (${sc.winRatePct}% WR)</b> · PF <b>${sc.profitFactor.toFixed(2)}</b> · <b>${totalRStr}</b> · Max DD -${sc.maxDrawdownR.toFixed(2)}R`,
    '',
    ...setupLines,
  ];

  if (warnings.length > 0) {
    lines.push('', ...warnings.map((w) => `⚠️ ${esc(w)}`));
  }
  lines.push('', '<i>Auto-audit runs Sunday when Gold is closed (0% live impact). Not financial advice.</i>');
  return lines.join('\n');
}

/**
 * Evaluates a candle history slice with the user's exact enabled setups & risk config,
 * flagging any active setup that dropped below Profit Factor 1.0 over >= 5 trades.
 */
export function evaluateWeeklyAudit(candles: Candle[], cfg: AppConfig, news: NewsEvent[] = []): WeeklyAuditResult {
  const scorecard = buildEdgeScorecard(candles, cfg.strategy, cfg.risk, { news, newsPolicy: configuredNewsPolicy(cfg) });
  const warnings: string[] = [];

  for (const s of scorecard.setups) {
    if (s.trades >= 5 && s.profitFactor < 1.0) {
      const name = PRETTY_SETUP[s.setup] ?? s.setup;
      warnings.push(`${name} underperformed (${s.winRatePct}% WR, PF ${s.profitFactor.toFixed(2)}, ${s.totalR.toFixed(2)}R) — consider pausing.`);
    }
  }
  if (scorecard.totalTrades >= 6 && scorecard.totalR < 0) {
    warnings.push(`Overall recent sample was negative (${scorecard.totalR.toFixed(2)}R) — trade smaller size or Demo next week.`);
  }

  return {
    scorecard,
    healthy: warnings.length === 0,
    warnings,
    reportHtml: formatWeeklyAuditReport(scorecard, warnings),
  };
}

/**
 * Fetches ~1 month of 5m Gold candles (Yahoo GC=F, range=1mo for fast reliable response)
 * and runs the Weekly Audit. Falls back to the live engine's candle buffer if Yahoo fails.
 */
export async function runWeeklyAudit(
  cfg: AppConfig,
  opts: { fetchFn?: typeof fetch; fallbackCandles?: Candle[]; news?: NewsEvent[] } = {},
): Promise<WeeklyAuditResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  let candles: Candle[] = [];
  try {
    // 1mo gives ~5,000-6,000 real M5 Gold bars (~22 trading days) in ~1-2s without hitting 60d timeouts
    const url = yahooChartUrl(cfg.yahooSymbol, '5m', '1mo');
    const res = await fetchFn(url, {
      signal: AbortSignal.timeout(20_000),
      headers: { 'User-Agent': 'Mozilla/5.0', accept: 'application/json' },
    });
    if (res.ok) {
      candles = parseYahooChart(await res.json()).candles;
    }
  } catch {
    candles = opts.fallbackCandles ?? [];
  }
  if (candles.length < 100 && opts.fallbackCandles && opts.fallbackCandles.length > candles.length) {
    candles = opts.fallbackCandles;
  }
  return evaluateWeeklyAudit(candles, cfg, opts.news);
}

/**
 * Zero-overhead weekend scheduler: checks clock every 15 minutes and runs ONCE
 * on Sunday around 02:00 UTC (09:00 AM GMT+7) while Gold is closed.
 */
export function createWeeklyAuditScheduler(opts: {
  onAudit: () => Promise<void>;
  now?: () => number;
}): { start(): void; stop(): void } {
  const nowFn = opts.now ?? (() => Date.now());
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastRunWeekKey = '';

  const tick = (): void => {
    const d = new Date(nowFn());
    // Sunday (0) between 02:00 and 02:59 UTC (= 09:00–09:59 AM GMT+7, market closed)
    if (d.getUTCDay() !== 0 || d.getUTCHours() !== 2) return;
    const weekKey = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
    if (weekKey === lastRunWeekKey) return;
    lastRunWeekKey = weekKey;
    void opts.onAudit().catch(() => {});
  };

  return {
    start(): void {
      if (timer) return;
      timer = setInterval(tick, 15 * 60_000);
      timer.unref();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
