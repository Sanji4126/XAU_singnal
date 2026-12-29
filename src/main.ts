import { setDefaultResultOrder } from 'node:dns';
import { networkInterfaces } from 'node:os';
import { loadConfig, readEnvFile } from './config.ts';
import { ensureNodeProxyRelaunch } from './proxy.ts';
import { createAiBriefScheduler, generateAiGoldBrief } from './aiBrief.ts';
import { createEngine } from './engine.ts';
import { createServer } from './server.ts';
import {
  createTelegramCommands,
  formatNewsList,
  sendTelegramText,
} from './notifiers/telegram.ts';

const VIRTUAL_IFACE = /vmware|vmnet|virtualbox|vbox|vethernet|wsl|hyper-v|docker|tailscale|zerotier|loopback/i;

function getLanUrls(port: number): { name: string; url: string; virtual: boolean }[] {
  const urls: { name: string; url: string; virtual: boolean }[] = [];
  const ifaces = networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    const virtual = VIRTUAL_IFACE.test(name);
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push({ name, url: `http://${entry.address}:${port}`, virtual });
      }
    }
  }
  urls.sort((a, b) => Number(a.virtual) - Number(b.virtual));
  return urls;
}

function escHtml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function runSafely(name: string, fn: () => void | Promise<void>): void {
  try {
    const res = fn();
    if (res && typeof (res as Promise<void>).catch === 'function') {
      (res as Promise<void>).catch((err) => console.error(`[${name}]`, err));
    }
  } catch (err) {
    console.error(`[${name}]`, err);
  }
}

async function main(): Promise<void> {
  setDefaultResultOrder('ipv4first');
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason instanceof Error ? reason.message : String(reason));
  });
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err?.message ?? String(err));
  });
  const envFile = readEnvFile();
  ensureNodeProxyRelaunch(envFile);
  const configured = loadConfig();
  const cfg = { ...configured, timeframe: '5m' as const };
  for (const w of cfg.warnings) {
    console.warn(`[config] WARNING: ${w}`);
  }
  if (configured.timeframe !== cfg.timeframe) {
    console.warn(`[config] Analyzer entries use 5m candles. Configured ${configured.timeframe} is available to offline tools.`);
  }

  const engine = createEngine(cfg, { marketDataOnly: true });

  const runAiBrief = cfg.geminiApiKey
    ? async (): Promise<string> =>
        generateAiGoldBrief({
          apiKey: cfg.geminiApiKey!,
          model: cfg.geminiModel,
          state: engine.getState(),
          events: engine.getNewsEvents?.() ?? [],
        })
    : undefined;

  const tgCommands =
    cfg.telegramToken && cfg.telegramChatId
      ? createTelegramCommands({
          token: cfg.telegramToken,
          chatId: cfg.telegramChatId,
          marketInfoOnly: true,
          getState: () => engine.getState(),
          getNewsEvents: () => engine.getNewsEvents?.() ?? [],
          runBrief: runAiBrief,
          newsCurrencies: cfg.newsCurrencies,
          newsImpacts: cfg.newsImpacts,
        })
      : null;
  tgCommands?.start();

  const aiBriefScheduler =
    cfg.telegramToken && cfg.telegramChatId && runAiBrief
      ? createAiBriefScheduler({
          onBrief: async (slot) => {
            const brief = await runAiBrief();
            const label = slot === 'LONDON' ? 'Pre-London Open (1:45 PM)' : 'Pre-NY Open (8:00 PM)';
            await sendTelegramText(cfg.telegramToken!, cfg.telegramChatId!, `⏰ <b>${label}</b>\n${brief}`);
          },
        })
      : null;
  aiBriefScheduler?.start();

  const server = createServer(engine, cfg, undefined, '0.0.0.0', {
    paperResetToken: process.env.STRUCTURE_PAPER_RESET_TOKEN ?? envFile.STRUCTURE_PAPER_RESET_TOKEN,
  });
  await server.listen();

  const lanUrls = getLanUrls(cfg.port);
  const phoneUrls = lanUrls.filter((u) => !u.virtual);
  const shownUrls = phoneUrls.length > 0 ? phoneUrls : lanUrls;
  console.log(`Structure Signal Analyzer running (feed: ${cfg.feed}, symbol: ${cfg.symbol}, tf: ${cfg.timeframe})`);
  console.log(`Analyzer (PC):    http://localhost:${cfg.port}`);
  for (const u of shownUrls) {
    console.log(`Analyzer (Phone): ${u.url}  (${u.name})`);
  }
  console.log('DISCLAIMER: Signals only, not financial advice. Verify price on MT5 before entering.');

  await engine.start();

  if (cfg.telegramToken && cfg.telegramChatId) {
    const dashUrl = cfg.publicUrl || shownUrls[0]?.url;
    const linkLine = dashUrl ? `\nAnalyzer: ${escHtml(dashUrl)}` : '';
    const newsSummary = formatNewsList(
      engine.getNewsEvents?.() ?? [],
      cfg.newsCurrencies,
      cfg.newsImpacts,
    );
    const sent = await sendTelegramText(
      cfg.telegramToken,
      cfg.telegramChatId,
      `🤖 <b>XAUUSD Signals started</b>\nFeed: ${escHtml(cfg.feed)} (${escHtml(cfg.timeframe)}) · Symbol: ${escHtml(cfg.symbol)}${linkLine}\n\n${newsSummary}\n\nSend /status or /news anytime.`,
    );
    console.log(sent ? '[telegram] Startup message sent.' : '[telegram] Startup message failed (check TELEGRAM_TOKEN / TELEGRAM_CHAT_ID).');

    // Proactive Telegram push when News Lock turns ON or OFF + 15m heads-up for major GBP/EUR/JPY rate spikes
    let wasNewsLocked = engine.getContext().guard.news.locked;
    const warnedEvents = new Set<string>();
    engine.onContext((ctx) => {
      const locked = ctx.guard.news.locked;
      if (locked !== wasNewsLocked) {
        wasNewsLocked = locked;
        const title = ctx.guard.news.active?.title ?? 'Major USD News';
        const msg = locked
          ? `⚠️ <b>NEWS LOCK ACTIVE</b>\nEvent: <b>${escHtml(title)}</b>\nBot paused automatically to avoid news spikes.`
          : `✅ <b>News Lock Ended</b>\nBot resumed watching ${escHtml(cfg.symbol)}.`;
        runSafely('telegram-news', async () => {
          await sendTelegramText(cfg.telegramToken!, cfg.telegramChatId!, msg);
        });
      }

      // Warning-only (NO lockout) 15 minutes before High-Impact GBP / EUR / JPY central bank events
      const allEvents = engine.getNewsEvents?.() ?? [];
      const now = ctx.time;
      for (const ev of allEvents) {
        if (ev.impact !== 'High') continue;
        if (ev.currency !== 'GBP' && ev.currency !== 'EUR' && ev.currency !== 'JPY') continue;
        const minsUntil = (ev.time - now) / 60_000;
        const key = `${ev.time}-${ev.currency}-${ev.title}`;
        if (minsUntil > 0 && minsUntil <= 16 && !warnedEvents.has(key)) {
          warnedEvents.add(key);
          const msg = `⚠️ <b>Volatility Heads-Up (${escHtml(ev.currency)})</b>\n<b>${escHtml(ev.title)}</b> in ~${Math.round(minsUntil)} min.\nExpect sharp Gold wicks — bot is NOT locked, trade carefully.`;
          runSafely('telegram-cb-warn', async () => {
            await sendTelegramText(cfg.telegramToken!, cfg.telegramChatId!, msg);
          });
        }
      }
    });
  }

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log('\nShutting down...');
    try {
      aiBriefScheduler?.stop();
      tgCommands?.stop();
      engine.stop();
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
