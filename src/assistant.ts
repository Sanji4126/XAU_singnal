import type { AppState } from './types.ts';

export interface AssistantReply {
  title: string;
  text: string;
  bullets: string[];
  highlightZone?: 'ABOVE' | 'BELOW' | 'ALL' | null;
}

const f2 = (n: number | null | undefined): string =>
  typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : '–';

/**
 * Instant, zero-API-key Gold Chart Assistant.
 * Answers commands (!levels, !ob, !scalp, !news, !trend, !guide) or plain English
 * questions using live price, mechanical Order Blocks, FVGs, indicators, and news.
 */
export function answerCopilotQuestion(rawQuery: string, state: AppState): AssistantReply {
  const q = rawQuery.trim().toLowerCase();
  const price = state.lastTick?.price ?? state.candles[state.candles.length - 1]?.close ?? null;
  const st = state.structure ?? state.context.structure ?? null;
  const ctx = state.context;
  const ind = ctx.indicators;
  const lv = ctx.levels;
  const g = ctx.guard;

  // 1. Order Blocks / Zones (!ob, order block, zone, fvg, supply, demand)
  if (
    q.startsWith('!ob') ||
    q.includes('order block') ||
    q.includes('orderblock') ||
    q.includes('fvg') ||
    q.includes('zone') ||
    q.includes('supply') ||
    q.includes('demand')
  ) {
    const bullets: string[] = [];
    if (st?.nearestAbove) {
      const dist = price !== null ? Math.max(0, st.nearestAbove.low - price) : null;
      bullets.push(
        `🔴 Bearish Order Block (Above): ${f2(st.nearestAbove.low)} – ${f2(st.nearestAbove.high)}${dist !== null ? ` ($${dist.toFixed(2)} above spot)` : ''} — sellers zone.`,
      );
    } else {
      bullets.push('🔴 Above: No fresh unmitigated bearish Order Block nearby.');
    }
    if (st?.nearestBelow) {
      const dist = price !== null ? Math.max(0, price - st.nearestBelow.high) : null;
      bullets.push(
        `🟢 Bullish Order Block (Below): ${f2(st.nearestBelow.low)} – ${f2(st.nearestBelow.high)}${dist !== null ? ` ($${dist.toFixed(2)} below spot)` : ''} — buyers zone.`,
      );
    } else {
      bullets.push('🟢 Below: No fresh unmitigated bullish Order Block nearby.');
    }
    if (st?.fvgs.length) {
      const top = st.fvgs[st.fvgs.length - 1]!;
      bullets.push(`⚡ Active FVG: ${top.label} — price often retraces to fill imbalances.`);
    }
    bullets.push('💡 How to use: Wait for a candle to touch the blue box and reject with a clear wick before entering.');
    return {
      title: 'Order Blocks & Zones Near Price',
      text: `Live ${state.symbol} is at ${f2(price)}. Mechanical zones found by code on M5 (not a forecast):`,
      bullets,
      highlightZone: 'ALL',
    };
  }

  // 2. Key Levels (!levels, level, high, low, pdh, pdl, asian)
  if (
    q.startsWith('!level') ||
    q.includes('level') ||
    q.includes('support') ||
    q.includes('resistance') ||
    q.includes('pdh') ||
    q.includes('pdl') ||
    q.includes('asian')
  ) {
    const bullets: string[] = [];
    if (st?.nearestAbove) {
      bullets.push(`Resistance (Bearish OB): ${f2(st.nearestAbove.low)} – ${f2(st.nearestAbove.high)}`);
    }
    if (st?.nearestBelow) {
      bullets.push(`Support (Bullish OB): ${f2(st.nearestBelow.low)} – ${f2(st.nearestBelow.high)}`);
    }
    if (lv.asianHigh !== null && lv.asianLow !== null) {
      bullets.push(`Asian Range: ${f2(lv.asianLow)} – ${f2(lv.asianHigh)}`);
    }
    if (lv.pdh !== null && lv.pdl !== null) {
      bullets.push(`Prev Day High / Low: ${f2(lv.pdh)} / ${f2(lv.pdl)}`);
    }
    if (lv.orHigh !== null && lv.orLow !== null) {
      bullets.push(`NY Opening Range: ${f2(lv.orLow)} – ${f2(lv.orHigh)}`);
    }
    if (st?.range24h) {
      bullets.push(
        `24H Range: $${st.range24h.range.toFixed(2)} (Low ${f2(st.range24h.low)} · High ${f2(st.range24h.high)} · Spot at ${st.range24h.posPct}%)`,
      );
    }
    return {
      title: `Key Levels for ${state.symbol}`,
      text: `Spot price is ${f2(price)} in ${g.session} session.`,
      bullets,
      highlightZone: 'ALL',
    };
  }

  // 3. Scalp Readiness (!scalp, buy, sell, enter, trade, now)
  if (
    q.startsWith('!scalp') ||
    q.includes('scalp') ||
    q.includes('buy') ||
    q.includes('sell') ||
    q.includes('enter') ||
    q.includes('safe')
  ) {
    const bullets: string[] = [];
    const trend = ind?.h1Trend ?? 'UNKNOWN';
    const m15 = ind?.m15Trend ?? 'UNKNOWN';
    const rsi = ind?.rsi !== null && ind?.rsi !== undefined ? ind.rsi.toFixed(1) : '–';
    const atr = ind?.atr !== null && ind?.atr !== undefined ? `$${ind.atr.toFixed(2)}` : '–';
    const active = state.signals.find((s) => (s.status === 'OPEN' || s.status === 'TP1') && s.expiresAt > Date.now());

    if (!g.allowed) {
      bullets.push(`⛔ Bot is paused right now: ${g.reasons.join(', ') || 'safety guard active'}.`);
    } else {
      bullets.push(`✅ Guards are clear (${g.session} session, market is ${ctx.regime.state}).`);
    }
    bullets.push(`📈 Trend: 1H is ${trend} · M15 is ${m15} · M5 RSI ${rsi} · Volatility (ATR) ${atr}.`);
    if (trend === 'UP') {
      bullets.push('🧭 Bias: Favor BUY scalps on pullbacks to EMA9 or the Bullish Order Block below.');
    } else if (trend === 'DOWN') {
      bullets.push('🧭 Bias: Favor SELL scalps on bounces to EMA9 or the Bearish Order Block above.');
    } else {
      bullets.push('🧭 Bias: Sideways right now — wait for a clear breakout or Order Block sweep.');
    }
    if (active) {
      bullets.push(
        `🔥 Active Signal: ${active.side} @ ${f2(active.entry)} · SL ${f2(active.stopLoss)} · TP1 ${f2(active.tp1)} · TP2 ${f2(active.tp2)}.`,
      );
    } else {
      bullets.push('⏳ No active scalp trigger yet — wait for a clean M5 candle close so you never chase.');
    }
    return {
      title: 'Live Scalp Check',
      text: `Current ${state.symbol} snapshot at ${f2(price)}:`,
      bullets,
      highlightZone: trend === 'UP' ? 'BELOW' : trend === 'DOWN' ? 'ABOVE' : null,
    };
  }

  // 4. News (!news, fomc, cpi, ppi, calendar, event)
  if (
    q.startsWith('!news') ||
    q.includes('news') ||
    q.includes('fomc') ||
    q.includes('cpi') ||
    q.includes('ppi') ||
    q.includes('calendar')
  ) {
    const bullets: string[] = [];
    if (g.news.locked && g.news.active) {
      bullets.push(`🔴 NEWS LOCK ACTIVE: ${g.news.active.title} — do not trade until 30m after release.`);
    } else if (g.news.next) {
      const hrs = Math.floor((g.news.minutesToNext ?? 0) / 60);
      const mins = Math.round((g.news.minutesToNext ?? 0) % 60);
      bullets.push(`🟡 Next High-Impact USD Event: ${g.news.next.title} in ${hrs > 0 ? `${hrs}h ` : ''}${mins}m.`);
    } else {
      bullets.push('🟢 No High-Impact USD news lockups coming up in the current feed.');
    }
    bullets.push('💡 Tip: Gold also reacts to GBP (BOE) & EUR (ECB) rate decisions via the US Dollar Index (DXY).');
    return {
      title: 'Macro & News Status',
      text: g.news.locked ? 'High-impact news blackout is active.' : 'USD news window is currently clear.',
      bullets,
    };
  }

  // 5. Candle / Pattern Guide (!guide, !why, what is, explain, candle)
  if (
    q.startsWith('!guide') ||
    q.startsWith('!why') ||
    q.includes('what is') ||
    q.includes('explain') ||
    q.includes('candle') ||
    q.includes('help')
  ) {
    const lastTag = st?.tags[st.tags.length - 1];
    const bullets: string[] = [
      '🟦 Blue "Order block" box: Where big banks/institutions last entered before a sharp move. Price often reacts here.',
      '🟩 "Bullish+" label on candle: Strong green candle broke above the last 5 bars — buyers took control.',
      '🟥 "Bearish" label on candle: Strong red candle broke below the last 5 bars — sellers took control.',
      '⚡ "Sweep ↑ / ↓" label: Price wicked past a high/low to hunt stops, then snapped back — reversal clue.',
    ];
    if (lastTag) {
      bullets.unshift(`📍 Latest chart clue (${lastTag.text} @ ${f2(lastTag.price)}): ${lastTag.tip}`);
    }
    return {
      title: 'Candle & Zone Cheat Sheet',
      text: 'Hover or tap any candle or blue Order Block on the chart to read what it means:',
      bullets,
    };
  }

  // Default smart summary
  return {
    title: 'Copilot Live Brief',
    text: `${state.symbol} is at ${f2(price)} (${g.session} session, 1H trend ${ind?.h1Trend ?? '–'}, ${ctx.regime.state}).`,
    bullets: [
      st?.summary ?? 'Mapping Order Blocks…',
      g.news.locked
        ? `🔴 News Lock: ${g.news.active?.title ?? 'USD Event'}`
        : g.news.next
          ? `🟡 Next USD News: ${g.news.next.title} (${g.news.minutesToNext}m)`
          : '🟢 USD News: Clear',
      'Try tapping a quick command below: !levels · !ob · !scalp · !news · !guide',
    ],
    highlightZone: 'ALL',
  };
}
