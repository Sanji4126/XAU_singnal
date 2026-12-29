import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppState, DxyVerdict, NewsEvent, Notifier, SetupName, Signal, TrackedSignal } from '../types.ts';
import { formatPaperAccountTelegram } from '../paperAccount.ts';
import type { PaperAccountSnapshot } from '../paperAccount.ts';

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const SETUP_LABELS: Record<SetupName, string> = {
  ASIAN_SWEEP: 'Asian Sweep',
  NY_ORB: 'NY ORB',
  VWAP_PULLBACK: 'VWAP Pullback',
  ASIA_PULLBACK: 'Asia Pullback',
  PDH_PDL_SWEEP: 'PDH/PDL Sweep',
  EMA_SCALP: 'Trend Pullback',
};

function setupGrade(conf: number): string {
  if (conf >= 85) return 'A+';
  if (conf >= 72) return 'A';
  return 'B';
}

const DXY_LABELS: Record<DxyVerdict, string> = {
  CONFIRMS: 'confirms',
  NEUTRAL: 'neutral',
  VETO: 'veto',
  UNKNOWN: 'unknown',
  DISABLED: 'off',
};

function setupLabel(setup: SetupName): string {
  return SETUP_LABELS[setup] ?? String(setup).replace(/_/g, ' ');
}

function fmtLocalTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function fmtPct(pct: number): string {
  return Number(pct.toFixed(2)).toString();
}

function fmtSignedR(r: number): string {
  return `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;
}

/** HTML-formatted MT5-ready Telegram signal card. */
export function formatTelegramMessage(s: Signal, opts?: { publicUrl?: string; hideSizing?: boolean }): string {
  const icon = s.side === 'BUY' ? '🟢' : '🔴';
  const adxPart = s.adx !== null && s.adx !== undefined ? ` (ADX ${Math.round(s.adx)})` : '';
  const dxyPart = DXY_LABELS[s.dxy] ?? String(s.dxy).toLowerCase();
  const lines = [
    `${icon} <b>${esc(s.side)} ${esc(s.symbol)} — ${esc(setupLabel(s.setup))} (${esc(s.timeframe)})</b>`,
    `Entry: <b>${s.entry.toFixed(2)}</b>`,
    `SL: <b>${s.stopLoss.toFixed(2)}</b> (${Math.round(s.slPoints)} pts)`,
    `TP1: <b>${s.tp1.toFixed(2)}</b> → close 50%, SL to entry`,
    `TP2: <b>${s.tp2.toFixed(2)}</b>`,
    ...(opts?.hideSizing ? [] : [`Lots: <b>${s.lots.toFixed(2)}</b> · Risk $${s.riskUsd.toFixed(2)} (${fmtPct(s.riskPct)}%)`]),
    `R:R ${s.rr.toFixed(2)} · Conf ${Math.round(s.confidence)}% (Grade ${setupGrade(s.confidence)})`,
    `Regime ${esc(s.regime)}${adxPart} · DXY ${esc(dxyPart)} · ${esc(s.session)} session`,
    `Valid until ${esc(fmtLocalTime(s.expiresAt))}`,
  ];
  if (s.gatekeeper) {
    const gk = s.gatekeeper;
    const gIcon = gk.action === 'TAKE' ? '✅' : gk.action === 'WAIT' ? '⏳' : '🛑';
    lines.push(`${gIcon} <b>Gatekeeper: ${esc(gk.action)} (${gk.score}/100)</b> — ${esc(gk.summary)}`);
  }
  if (s.timeMachine) {
    const tm = s.timeMachine;
    const verdictTxt = tm.verdict.replace('_', ' ');
    lines.push(
      `🎲 <b>Time Machine (${tm.replays.toLocaleString()} replays):</b> TP1 ${tm.tp1Pct}% · TP2 ${tm.tp2Pct}% · SL ${tm.slPct}% · Avg ${fmtSignedR(tm.avgR)} (<b>${esc(verdictTxt)}</b>)`,
    );
  }
  if (s.reasons.length) {
    lines.push('', ...s.reasons.map((r) => `• ${esc(r)}`));
  }
  if (s.warnings.length) {
    lines.push('', ...s.warnings.map((w) => `⚠️ ${esc(w)}`));
  }
  if (opts?.publicUrl) {
    lines.push('', `<a href="${esc(opts.publicUrl)}">Open Dashboard</a>`);
  }
  lines.push('', '<i>Signals only, not financial advice.</i>');
  return lines.join('\n');
}

/** HTML-formatted Telegram status update for TP1/TP2/SL/BE/EXPIRED. */
export function formatTelegramUpdate(s: TrackedSignal): string {
  const label = `${esc(s.side)} ${esc(s.symbol)} — ${esc(setupLabel(s.setup))}`;
  switch (s.status) {
    case 'TP1':
      return `✅ <b>TP1 hit</b> (${label})\nClose 50%, move SL to entry <b>${s.entry.toFixed(2)}</b> (${fmtSignedR(s.resultR)})`;
    case 'TP2':
      return `🎯 <b>TP2 hit</b> (${label})\nTarget <b>${s.tp2.toFixed(2)}</b> reached (${fmtSignedR(s.resultR)})`;
    case 'SL':
      return `🛑 <b>SL hit</b> (${label})\nStopped at <b>${s.stopLoss.toFixed(2)}</b> (${fmtSignedR(s.resultR)})`;
    case 'BE':
      return `⚖️ <b>Breakeven</b> (${label})\nClosed remaining at entry <b>${s.entry.toFixed(2)}</b> (${fmtSignedR(s.resultR)})`;
    case 'EXPIRED':
      return `⌛ <b>Signal expired</b> (${label})\nResult: ${fmtSignedR(s.resultR)}`;
    default:
      return `ℹ️ <b>${esc(s.status)}</b> (${label}) @ <b>${s.entry.toFixed(2)}</b>`;
  }
}

/** Sends an HTML message via Telegram Bot API. Never throws or leaks the bot token. */
export async function sendTelegramText(
  token: string,
  chatId: string,
  html: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      console.error(`[telegram] HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[telegram] send failed:', msg.replaceAll(token, '[REDACTED]'));
    return false;
  }
}

export function createSubscribers(path?: string) {
  let ids = new Set<string>();
  if (path && existsSync(path)) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(saved) || saved.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id))) {
        throw new Error('Invalid Telegram subscribers');
      }
      ids = new Set(saved);
    } catch {
      console.error('[telegram] Could not load subscriptions');
    }
  }
  return {
    list: () => [...ids],
    set(id: string, enabled: boolean) {
      if (ids.has(id) === enabled) return;
      if (enabled) ids.add(id);
      else ids.delete(id);
      if (path) {
        try {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path + '.tmp', JSON.stringify([...ids]), { mode: 0o600 });
          renameSync(path + '.tmp', path);
        } catch {
          console.error('[telegram] Could not save subscriptions. Changes are active in memory.');
        }
      }
    },
  };
}

type Subscribers = ReturnType<typeof createSubscribers>;

export function createTelegramNotifier(
  token: string,
  chatId: string,
  fetchFn: typeof fetch = fetch,
  opts?: { publicUrl?: string; subscribers?: Subscribers },
): Notifier {
  async function broadcast(ownerText: string, publicText: string) {
    await sendTelegramText(token, chatId, ownerText, fetchFn);
    for (const id of opts?.subscribers?.list() ?? []) {
      if (id !== chatId) await sendTelegramText(token, id, publicText, fetchFn);
    }
  }
  return {
    name: 'telegram',
    async notify(signal: Signal): Promise<void> {
      await broadcast(formatTelegramMessage(signal, opts), formatTelegramMessage(signal, { hideSizing: true }));
    },
    async notifyUpdate(signal: TrackedSignal): Promise<void> {
      const update = formatTelegramUpdate(signal);
      await broadcast(update, update);
    },
  };
}

function formatStatusReply(st: AppState, owner = true): string {
  const ctx = st.context;
  const g = ctx.guard;
  const priceStr = st.lastTick ? st.lastTick.price.toFixed(2) : 'waiting…';
  const connStr = st.connected ? 'connected' : 'offline';
  const adxStr = ctx.regime.adx !== null ? ` (ADX ${Math.round(ctx.regime.adx)})` : '';
  const newsStr = g.news.locked
    ? `LOCKED (${esc(g.news.active?.title ?? 'event')})`
    : g.news.next
      ? `next ${esc(g.news.next.title)} in ${g.news.minutesToNext ?? '?'}m`
      : 'none upcoming';
  const lockFlags = [g.weekend ? 'WEEKEND' : '', g.rollover ? 'ROLLOVER' : ''].filter(Boolean).join(', ');
  const sessionStr = lockFlags ? `${esc(g.session)} (${lockFlags})` : esc(g.session);
  const dailyStr = `${fmtSignedR(g.daily.pnlR)} · ${g.daily.wins}W/${g.daily.losses}L · risk ${fmtPct(g.daily.riskPctNow)}%${g.daily.locked ? ' [LOCKED]' : ''}`;
  const latest = st.signals[0];
  const sigStr = latest
    ? `${esc(latest.side)} ${esc(setupLabel(latest.setup))} @ ${latest.entry.toFixed(2)} [${esc(latest.status)}]`
    : 'none';

  return [
    `📊 <b>${esc(st.symbol)} Status</b>`,
    `Price: <b>${priceStr}</b> (${esc(st.feed)}/${esc(st.priceSource)}, ${connStr})`,
    `Session: ${sessionStr}`,
    `Regime: ${esc(ctx.regime.state)}${adxStr}`,
    `News: ${newsStr}`,
    ...(owner ? [`Daily risk: ${dailyStr}`] : []),
    `Latest signal: ${sigStr}`,
  ].join('\n');
}

interface TgUpdate {
  update_id: number;
  message?: {
    chat?: { id?: number | string; type?: string };
    text?: string;
  };
}

export function formatStatsReply(state: AppState): string {
  const sigs = state.signals;
  const tp2 = sigs.filter((s) => s.status === 'TP2').length;
  const be = sigs.filter((s) => s.status === 'BE').length;
  const tp1 = sigs.filter((s) => s.status === 'TP1').length;
  const sl = sigs.filter((s) => s.status === 'SL').length;
  const open = sigs.filter((s) => s.status === 'OPEN').length;
  const wins = tp2 + be;
  const decided = wins + sl;
  const wr = decided > 0 ? `${Math.round((wins / decided) * 100)}%` : '–';
  const totalR = sigs.reduce((sum, s) => sum + (Number.isFinite(s.resultR) ? s.resultR : 0), 0);
  const d = state.context.guard.daily;
  return [
    `📊 <b>${esc(state.symbol)} Performance Stats</b>`,
    `Today: <b>${fmtSignedR(d.pnlR)}</b> (${d.wins}W / ${d.losses}L)`,
    `Session History (${sigs.length} signals): <b>${wins}W / ${sl}L</b> · Win Rate <b>${wr}</b>`,
    `Breakdown: TP2 ${tp2} · TP1+BE ${be} · SL ${sl} · Open ${open + tp1}`,
    `Total R: <b>${fmtSignedR(totalR)}</b>`,
  ].join('\n');
}

export function formatNewsList(
  events: NewsEvent[],
  currencies: string[] = ['USD'],
  impacts: string[] = ['High'],
  now: number = Date.now(),
): string {
  const upcoming = events
    .filter((e) => currencies.includes(e.currency) && impacts.includes(e.impact) && e.time >= now - 60 * 60_000)
    .sort((a, b) => a.time - b.time)
    .slice(0, 10);
  if (upcoming.length === 0) {
    return '✅ No remaining High-impact USD news this week.';
  }
  const lines = upcoming.map((e) => {
    const dt = new Date(e.time).toLocaleString([], {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    const tag = e.time <= now ? ' (just released)' : '';
    return `• <b>${esc(dt)}</b> — ${esc(e.title)}${tag}`;
  });
  return `📰 <b>Upcoming High-Impact USD News</b>\n${lines.join('\n')}`;
}

export function createTelegramCommands(opts: {
  token: string;
  chatId: string;
  marketInfoOnly?: boolean;
  subscribers?: Subscribers;
  getState: () => AppState;
  getNewsEvents?: () => NewsEvent[];
  runAudit?: () => Promise<string>;
  runBrief?: () => Promise<string>;
  resetPaper?: (startBalance?: number) => PaperAccountSnapshot;
  newsCurrencies?: string[];
  newsImpacts?: string[];
  fetchFn?: typeof fetch;
}): { start(): void; stop(): void } {
  const fetchFn = opts.fetchFn ?? fetch;
  let running = false;
  let offset = 0;
  let ac: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 2000;
  let fails = 0;

  async function handleCommand(text: string, replyId: string): Promise<void> {
    const cmd = text.trim().split(/\s+/)[0]?.split('@')[0]?.toLowerCase();
    const owner = replyId === String(opts.chatId);
    if (opts.marketInfoOnly && cmd !== '/status' && cmd !== '/news' && !(owner && cmd === '/brief')) {
      const brief = owner && opts.runBrief ? '\n/brief - AI Gold briefing' : '';
      await sendTelegramText(opts.token, replyId,
        `<b>Structure Analyzer commands</b>\n/status - market status\n/news - upcoming events${brief}\nOpen the web analyzer for entries and paper trades.`, fetchFn);
      return;
    }
    if (!owner && !['/status', '/news', '/last'].includes(cmd)) {
      const subscribed = cmd === '/start' || cmd === '/subscribe';
      if (subscribed || cmd === '/stop') opts.subscribers?.set(replyId, subscribed);
      const intro = cmd === '/stop' ? 'Signal alerts stopped.'
        : subscribed && opts.subscribers ? 'Signal alerts enabled.'
        : cmd === '/help' ? 'XAUUSD commands' : 'This command is unavailable in this chat.';
      const commands = '/status - market status\n/news - upcoming events\n/last - latest signal';
      const alerts = opts.subscribers ? '\n/start - enable signal alerts\n/stop - turn off alerts' : '';
      await sendTelegramText(opts.token, replyId, `<b>${intro}</b>\n${commands}${alerts}`, fetchFn);
      return;
    }
    if (cmd === '/status') {
      await sendTelegramText(opts.token, replyId, formatStatusReply(opts.getState(), owner), fetchFn);
    } else if (cmd === '/news') {
      const evs = opts.getNewsEvents ? opts.getNewsEvents() : [];
      const msg = formatNewsList(evs, opts.newsCurrencies ?? ['USD'], opts.newsImpacts ?? ['High']);
      await sendTelegramText(opts.token, replyId, msg, fetchFn);
    } else if (cmd === '/stats') {
      await sendTelegramText(opts.token, replyId, formatStatsReply(opts.getState()), fetchFn);
    } else if (cmd === '/paper') {
      const parts = text.trim().split(/\s+/);
      const sub = parts[1]?.toLowerCase();
      if (sub === 'reset' && opts.resetPaper) {
        const customBal = Number(parts[2]);
        const bal = Number.isFinite(customBal) && customBal >= 5 && customBal <= 100000 ? customBal : 20;
        const snap = opts.resetPaper(bal);
        await sendTelegramText(
          opts.token,
          replyId,
          `🔄 Paper account reset to <b>$${snap.startBalance.toFixed(2)}</b>.\n\n${formatPaperAccountTelegram(snap)}`,
          fetchFn,
        );
      } else {
        const paper = opts.getState().paper;
        const msg = paper ? formatPaperAccountTelegram(paper) : 'Paper trading simulator is not enabled.';
        await sendTelegramText(opts.token, replyId, msg, fetchFn);
      }
    } else if (cmd === '/audit') {
      if (!opts.runAudit) {
        await sendTelegramText(opts.token, replyId, 'Weekly audit is not enabled on this instance.', fetchFn);
      } else {
        await sendTelegramText(opts.token, replyId, '⏳ Running Gold strategy health audit (~10s)…', fetchFn);
        try {
          const report = await opts.runAudit();
          await sendTelegramText(opts.token, replyId, report, fetchFn);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await sendTelegramText(opts.token, replyId, `⚠️ Audit failed: ${esc(msg)}`, fetchFn);
        }
      }
    } else if (cmd === '/brief') {
      if (!opts.runBrief) {
        await sendTelegramText(
          opts.token,
          replyId,
          'AI Briefing is not enabled yet. Add <b>GEMINI_API_KEY</b> in Render Environment to turn it on.',
          fetchFn,
        );
      } else {
        await sendTelegramText(opts.token, replyId, '🧠 Writing AI Gold briefing (~3s)…', fetchFn);
        try {
          const brief = await opts.runBrief();
          await sendTelegramText(opts.token, replyId, brief, fetchFn);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await sendTelegramText(opts.token, replyId, `⚠️ AI Brief failed: ${esc(msg)}`, fetchFn);
        }
      }
    } else if (cmd === '/last') {
      const latest = opts.getState().signals[0];
      const msg = latest
        ? `${formatTelegramMessage(latest, { hideSizing: !owner })}\n\nStatus: <b>${esc(latest.status)}</b> (${fmtSignedR(latest.resultR)})`
        : 'No signals yet.';
      await sendTelegramText(opts.token, replyId, msg, fetchFn);
    } else if (cmd === '/help' || cmd === '/start') {
      await sendTelegramText(
        opts.token,
        replyId,
        '<b>Commands</b>\n/status — price, session, regime, news, daily risk\n/paper — live $20 virtual paper trading account &amp; profit\n/brief — AI Gold news &amp; session briefing\n/stats — win rate, TP/SL breakdown &amp; total R\n/audit — run 30-day Gold strategy health check\n/news — upcoming FOMC / CPI / PPI / NFP USD news\n/last — latest signal\n/help — this message',
        fetchFn,
      );
    }
  }

  async function poll(): Promise<void> {
    if (!running) return;
    ac = new AbortController();
    const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(18_000)]);
    try {
      const url = `https://api.telegram.org/bot${opts.token}/getUpdates?offset=${offset}&timeout=10&allowed_updates=${encodeURIComponent('["message"]')}`;
      const res = await fetchFn(url, { signal });
      if (res.status === 409) {
        throw new Error('HTTP 409 (another bot instance is already polling)');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { ok?: boolean; result?: TgUpdate[] };
      backoffMs = 2000;
      fails = 0;
      if (data.ok && Array.isArray(data.result)) {
        for (const u of data.result) {
          if (u.update_id >= offset) offset = u.update_id + 1;
          const chatId = u.message?.chat?.id;
          const text = u.message?.text;
          if (chatId === undefined || !text?.startsWith('/')) continue;
          const id = String(chatId);
          const privateChat = u.message?.chat?.type === 'private' && /^[1-9]\d*$/.test(id);
          if (id === String(opts.chatId) || privateChat) {
            await handleCommand(text, id);
          }
        }
      }
      if (running) void poll();
    } catch (err) {
      if (!running || ac?.signal.aborted) return;
      fails++;
      const msg = err instanceof Error ? err.message : String(err);
      const cause =
        err instanceof Error && err.cause && typeof err.cause === 'object'
          ? (err.cause as { code?: string; message?: string }).code ??
            (err.cause as { message?: string }).message ??
            ''
          : '';
      const detail = cause ? `${msg} (${cause})` : msg;
      if (fails >= 2 || detail.includes('HTTP ')) {
        console.error('[telegram] getUpdates failed:', detail.replaceAll(opts.token, '[REDACTED]'));
      }
      const wait = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 30_000);
      timer = setTimeout(() => {
        timer = null;
        void poll();
      }, wait);
      timer.unref();
    }
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      void poll();
    },
    stop(): void {
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (ac) {
        ac.abort();
        ac = null;
      }
    },
  };
}
