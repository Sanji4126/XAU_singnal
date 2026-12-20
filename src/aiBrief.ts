import type { AppState, NewsEvent } from './types.ts';

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBkk(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-US', {
    timeZone: 'Asia/Bangkok',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Formats the factual snapshot handed to Gemini so it never hallucinates prices or events.
 */
export function buildGoldBriefPrompt(
  state: AppState,
  events: NewsEvent[],
  now: number = Date.now(),
): string {
  const ctx = state.context;
  const ind = ctx.indicators;
  const st = state.structure ?? ctx.structure ?? null;
  const price = state.lastTick?.price ?? state.candles[state.candles.length - 1]?.close ?? null;

  const next24h = events
    .filter((e) => {
      if (e.time < now - 30 * 60_000 || e.time > now + 18 * 3600_000) return false;
      if (e.impact !== 'High' && !(e.currency === 'USD' && e.impact === 'Medium')) return false;
      return ['USD', 'EUR', 'GBP', 'JPY'].includes(e.currency);
    })
    .sort((a, b) => a.time - b.time)
    .slice(0, 8)
    .map((e) => `- ${fmtBkk(e.time)} GMT+7: [${e.currency} ${e.impact}] ${e.title}`);

  const lines = [
    'You are a concise, honest Gold (XAUUSD) news & market-context assistant for a beginner trading on mobile with a 1% risk rule.',
    'Using ONLY the data below, write a short briefing (max 6 short lines, plain text, no markdown asterisks, no hashtags):',
    'Line 1: Overall mood (Bullish / Bearish / Choppy-Wait) and why in 1 short sentence.',
    'Line 2: Key levels to respect (using the Order Blocks / PDH / PDL below).',
    'Line 3: Biggest news risk time today in GMT+7 (or "No major news spikes next 18h").',
    'Line 4: Simple advice for the next session (be patient, wait for bot alerts, never chase).',
    'Do NOT invent prices, news events, or entry/SL/TP numbers.',
    '',
    `Live Data (${fmtBkk(now)} GMT+7):`,
    `- Symbol: ${state.symbol} | Price: ${price !== null ? price.toFixed(2) : 'unknown'}`,
    `- Session: ${ctx.guard.session} | Regime: ${ctx.regime.state} (ADX ${ctx.regime.adx?.toFixed(1) ?? 'n/a'})`,
    `- Trend: 1H=${ind?.h1Trend ?? 'n/a'}, 15M=${ind?.m15Trend ?? 'n/a'}, M5 RSI=${ind?.rsi?.toFixed(1) ?? 'n/a'}, M5 ATR=$${ind?.atr?.toFixed(2) ?? 'n/a'}`,
    `- DXY (US Dollar): ${ctx.dxy ? `${ctx.dxy.bias} (corr ${ctx.dxy.corr?.toFixed(2) ?? 'n/a'})` : 'unavailable'}`,
    `- Bearish OB (Above): ${st?.nearestAbove ? `${st.nearestAbove.low.toFixed(2)} - ${st.nearestAbove.high.toFixed(2)}` : 'none nearby'}`,
    `- Bullish OB (Below): ${st?.nearestBelow ? `${st.nearestBelow.low.toFixed(2)} - ${st.nearestBelow.high.toFixed(2)}` : 'none nearby'}`,
    `- PDH / PDL: ${ctx.levels.pdh?.toFixed(2) ?? 'n/a'} / ${ctx.levels.pdl?.toFixed(2) ?? 'n/a'}`,
    `- Upcoming High/Med News (next 18h):\n${next24h.length ? next24h.join('\n') : '- None scheduled'}`,
  ];

  return lines.join('\n');
}

/**
 * Calls Google Gemini REST API (zero dependencies) to generate a beginner-friendly
 * Gold news & context summary formatted safely as Telegram HTML.
 */
export async function generateAiGoldBrief(opts: {
  apiKey: string;
  model?: string;
  state: AppState;
  events: NewsEvent[];
  now?: number;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const model = opts.model || 'gemini-2.5-flash';
  const fetchFn = opts.fetchFn ?? fetch;
  const prompt = buildGoldBriefPrompt(opts.state, opts.events, opts.now ?? Date.now());
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: {
        'x-goog-api-key': opts.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 320,
        },
      }),
    });

    if (!res.ok) {
      throw new Error(`Gemini HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!rawText) {
      throw new Error('Empty Gemini response');
    }

    const safeBody = esc(rawText);
    return [
      `🧠 <b>AI Gold Briefing (${esc(opts.state.symbol)})</b>`,
      '',
      safeBody,
      '',
      '<i>Context only — follow your bot rules &amp; 1% risk. Not financial advice.</i>',
    ].join('\n');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const redacted = msg.replaceAll(opts.apiKey, '[REDACTED]');
    throw new Error(redacted);
  }
}

/**
 * Lightweight Mon–Fri scheduler for automatic pre-London (13:45 GMT+7 / 06:45 UTC)
 * and pre-NY (20:00 GMT+7 / 13:00 UTC) AI briefings. Zero impact on live trading.
 */
export function createAiBriefScheduler(opts: {
  onBrief: (slot: 'LONDON' | 'NY') => Promise<void>;
  now?: () => number;
}): { start(): void; stop(): void } {
  const nowFn = opts.now ?? (() => Date.now());
  let timer: ReturnType<typeof setInterval> | null = null;
  const sentKeys = new Set<string>();

  const tick = (): void => {
    const d = new Date(nowFn());
    const day = d.getUTCDay(); // 1..5 Mon–Fri
    if (day === 0 || day === 6) return;
    const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    const dateKey = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;

    let slot: 'LONDON' | 'NY' | null = null;
    if (utcMin >= 405 && utcMin < 415) slot = 'LONDON'; // 06:45–06:54 UTC = 1:45 PM GMT+7
    else if (utcMin >= 780 && utcMin < 790) slot = 'NY'; // 13:00–13:09 UTC = 8:00 PM GMT+7
    if (!slot) return;

    const key = `${dateKey}-${slot}`;
    if (sentKeys.has(key)) return;
    sentKeys.add(key);
    void opts.onBrief(slot).catch(() => {});
  };

  return {
    start(): void {
      if (timer) return;
      timer = setInterval(tick, 60_000);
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
