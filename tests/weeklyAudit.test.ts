import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYahooChart } from '../src/feed/yahoo.ts';
import { loadConfig } from '../src/config.ts';
import { evaluateWeeklyAudit, formatWeeklyAuditReport, runWeeklyAudit } from '../src/weeklyAudit.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureJson = JSON.parse(readFileSync(join(here, 'fixtures', 'yahoo-gc-5m.json'), 'utf8'));
const { candles: realM5 } = parseYahooChart(fixtureJson);

test('evaluateWeeklyAudit produces valid scorecard and Telegram HTML report on real M5 fixture', () => {
  const cfg = loadConfig('.nonexistent-env', {
    SETUP_ASIAN_SWEEP: 'false',
    SETUP_ASIA_PULLBACK: 'false',
    SETUP_PDH_PDL_SWEEP: 'false',
    SETUP_VWAP_PULLBACK: 'false',
    SETUP_NY_ORB: 'true',
    SETUP_EMA_SCALP: 'true',
  });
  const res = evaluateWeeklyAudit(realM5, cfg);
  assert.equal(res.scorecard.bars, realM5.length);
  assert.match(res.reportHtml, /Weekly Gold Strategy Audit/);
  assert.match(res.reportHtml, /Overall:/);
  assert.equal(typeof res.healthy, 'boolean');
});

test('formatWeeklyAuditReport highlights warnings when a setup underperforms', () => {
  const html = formatWeeklyAuditReport(
    {
      generatedAt: Date.now(),
      bars: 3000,
      daysCovered: 15,
      totalTrades: 10,
      wins: 3,
      losses: 7,
      winRatePct: 30,
      profitFactor: 0.6,
      totalR: -3.2,
      maxDrawdownR: 4.0,
      setups: [
        {
          setup: 'EMA_SCALP',
          trades: 10,
          wins: 3,
          losses: 7,
          winRatePct: 30,
          profitFactor: 0.6,
          avgR: -0.32,
          totalR: -3.2,
          status: 'UNDERPERFORMING',
        },
      ],
      recommendation: 'Pause EMA_SCALP',
    },
    ['Trend Pullback underperformed (30% WR, PF 0.60) — consider pausing.'],
  );
  assert.match(html, /CHECK BEFORE MONDAY/);
  assert.match(html, /Trend Pullback underperformed/);
});

test('runWeeklyAudit unwraps fetchYahooCandles response correctly', async () => {
  const cfg = loadConfig('.nonexistent-env', {
    SETUP_ASIAN_SWEEP: 'false',
    SETUP_ASIA_PULLBACK: 'false',
    SETUP_PDH_PDL_SWEEP: 'false',
    SETUP_VWAP_PULLBACK: 'false',
    SETUP_NY_ORB: 'true',
    SETUP_EMA_SCALP: 'true',
  });
  const fakeFetch = (async () =>
    new Response(JSON.stringify(fixtureJson), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

  const res = await runWeeklyAudit(cfg, { fetchFn: fakeFetch });
  assert.equal(res.scorecard.bars, realM5.length);
  assert.match(res.reportHtml, /Weekly Gold Strategy Audit/);
});
