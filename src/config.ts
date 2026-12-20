import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, FeedKind, RiskConfig, StrategyConfig, Timeframe } from './types.ts';
import { hhmmToMin } from './time.ts';

const PROJECT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.env');

function resolveEnvPath(envPath: string): string {
  if (existsSync(envPath)) return envPath;
  if (envPath === '.env' && existsSync(PROJECT_ENV)) return PROJECT_ENV;
  return envPath;
}

export function readEnvFile(path: string = '.env'): Record<string, string> {
  return parseEnvFile(resolveEnvPath(path));
}

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else {
      const hash = v.indexOf(' #');
      if (hash >= 0) v = v.slice(0, hash).trim(); // inline comment
    }
    out[k] = v;
  }
  return out;
}

const TFS: Timeframe[] = ['1m', '5m', '15m', '1h'];
const FEEDS: FeedKind[] = ['spot', 'oanda', 'yahoo', 'sim'];

export const DEFAULT_STRATEGY: StrategyConfig = {
  timeframe: '5m',
  atrPeriod: 14,
  adxPeriod: 14,
  adxTrend: 25,
  adxRange: 20,
  atrDeadRatio: 0.5,
  atrExhaustRatio: 2.5,
  minRR: 1.5,
  minConfidence: 68,
  asian: {
    enabled: true,
    rangeStartUtc: '00:00',
    rangeEndUtc: '07:00',
    triggerStartLondon: '08:00',
    triggerEndLondon: '10:00',
    minWidthUsd: 3,
    maxWidthUsd: 35,
    minSweepUsd: 0.5,
    maxSweepUsd: 8,
    slBufferUsd: 0.5,
  },
  orb: {
    enabled: true,
    rangeStartNy: '08:20',
    rangeEndNy: '08:35',
    triggerEndNy: '11:00',
    tp1Mult: 1,
    tp2Mult: 2,
    skipOnTier1News: true,
  },
  vwap: {
    enabled: true,
    londonAnchor: '08:00',
    nyAnchor: '08:30',
    activeEndLondon: '12:00',
    activeEndNy: '12:00',
    slAtrMult: 1.5,
  },
  asiaPullback: {
    enabled: true,
    startUtc: '00:00',
    endUtc: '07:00',
    emaFast: 9,
    emaSlow: 21,
    slAtrMult: 1.5,
    tp2AtrMult: 3,
  },
  pdhPdl: {
    enabled: true,
    startUtc: '07:00',
    endUtc: '16:00',
    minSweepUsd: 0.5,
    maxSweepUsd: 10,
    slAtrBuffer: 0.3,
  },
  scalp: {
    enabled: true,
    startUtc: '07:00',
    endUtc: '16:30',
    emaFast: 9,
    emaSlow: 21,
    minSlUsd: 3.0,
    maxSlUsd: 6.0,
    slAtrBuffer: 0.25,
    tp1R: 1.0,
    tp2R: 2.0,
  },
  gatekeeperBlockSkip: false,
  dxyFilter: true,
  corrWindow: 30,
  decoupleThreshold: -0.5,
};

export const DEFAULT_RISK: RiskConfig = {
  accountBalance: 1000,
  riskPct: 0.5,
  contractSize: 100,
  pointSize: 0.01,
  volumeStep: 0.01,
  minLot: 0.01,
  maxLot: 50,
  maxSpreadUsd: 0.3,
  dailyLossLimitPct: 2,
  maxConsecutiveLosses: 3,
  halveRiskAfterLosses: 2,
  tp1ClosePct: 50,
  signalExpiryMin: 30,
};

/**
 * Env vars override .env file values; both override defaults.
 * Never throws: invalid values fall back to defaults and are reported in `warnings`.
 */
export function loadConfig(envPath: string = '.env', env: Record<string, string | undefined> = process.env): AppConfig {
  const f = parseEnvFile(resolveEnvPath(envPath));
  const g = (k: string): string | undefined => {
    const v = env[k] ?? f[k];
    return v === undefined || v === '' ? undefined : v;
  };
  const warnings: string[] = [];

  /** number in [min,max] or default (with warning) */
  const num = (k: string, d: number, min = -Infinity, max = Infinity, int = false): number => {
    const raw = g(k);
    if (raw === undefined) return d;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
      warnings.push(`${k}=${raw} is invalid (expected ${int ? 'integer ' : ''}${min}..${max}); using ${d}`);
      return d;
    }
    return n;
  };
  const bool = (k: string, d: boolean): boolean => {
    const raw = g(k);
    if (raw === undefined) return d;
    if (/^(1|true|yes|on)$/i.test(raw)) return true;
    if (/^(0|false|no|off)$/i.test(raw)) return false;
    warnings.push(`${k}=${raw} is not a boolean; using ${d}`);
    return d;
  };
  const hhmm = (k: string, d: string): string => {
    const raw = g(k);
    if (raw === undefined) return d;
    try {
      const m = hhmmToMin(raw);
      if (m < 0 || m >= 24 * 60) throw new Error('range');
      return raw.trim();
    } catch {
      warnings.push(`${k}=${raw} is not HH:MM; using ${d}`);
      return d;
    }
  };
  const list = (k: string, d: string[]): string[] => {
    const raw = g(k);
    return raw === undefined ? d : raw.split(',').map((s) => s.trim()).filter(Boolean);
  };

  // Timeframe
  const tfRaw = g('TIMEFRAME');
  let timeframe: Timeframe = '5m';
  if (tfRaw !== undefined) {
    if (TFS.includes(tfRaw as Timeframe)) timeframe = tfRaw as Timeframe;
    else warnings.push(`TIMEFRAME=${tfRaw} is invalid (1m|5m|15m|1h); using 5m`);
  }
  if (timeframe !== '5m') warnings.push(`TIMEFRAME=${timeframe}: setups are tuned for 5m entries`);

  // OANDA
  const oandaKey = g('OANDA_API_KEY');
  const oandaAcct = g('OANDA_ACCOUNT_ID');
  const oanda = oandaKey && oandaAcct ? { apiKey: oandaKey, accountId: oandaAcct, env: (g('OANDA_ENV') === 'live' ? 'live' : 'practice') as 'live' | 'practice' } : null;

  // Feed (default: oanda if keys present, else spot)
  const feedRaw = g('FEED');
  let feed: FeedKind = oanda ? 'oanda' : 'spot';
  if (feedRaw !== undefined) {
    if (feedRaw === 'live') feed = 'spot'; // v1 alias
    else if (FEEDS.includes(feedRaw as FeedKind)) feed = feedRaw as FeedKind;
    else warnings.push(`FEED=${feedRaw} is invalid (spot|oanda|yahoo|sim); using ${feed}`);
  }
  if (feed === 'oanda' && !oanda) {
    warnings.push('FEED=oanda but OANDA_API_KEY / OANDA_ACCOUNT_ID missing; using spot');
    feed = 'spot';
  }
  if (feed === 'yahoo') warnings.push('FEED=yahoo uses COMEX futures (GC=F), typically $5–15 above spot XAUUSD');
  if (feed === 'sim') warnings.push('FEED=sim: SIMULATED prices — never trade these signals');

  const strategy: StrategyConfig = {
    ...DEFAULT_STRATEGY,
    timeframe,
    atrPeriod: num('ATR_PERIOD', DEFAULT_STRATEGY.atrPeriod, 2, 200, true),
    adxPeriod: num('ADX_PERIOD', DEFAULT_STRATEGY.adxPeriod, 2, 200, true),
    adxTrend: num('ADX_TREND', DEFAULT_STRATEGY.adxTrend, 5, 80),
    adxRange: num('ADX_RANGE', DEFAULT_STRATEGY.adxRange, 5, 80),
    minRR: num('MIN_RR', DEFAULT_STRATEGY.minRR, 0.5, 10),
    minConfidence: num('MIN_CONFIDENCE', DEFAULT_STRATEGY.minConfidence ?? 68, 0, 100, true),
    asian: {
      ...DEFAULT_STRATEGY.asian,
      enabled: bool('SETUP_ASIAN_SWEEP', true),
      minWidthUsd: num('ASIAN_MIN_WIDTH', DEFAULT_STRATEGY.asian.minWidthUsd, 0, 500),
      maxWidthUsd: num('ASIAN_MAX_WIDTH', DEFAULT_STRATEGY.asian.maxWidthUsd, 0, 500),
      maxSweepUsd: num('ASIAN_MAX_SWEEP', DEFAULT_STRATEGY.asian.maxSweepUsd, 0, 500),
    },
    orb: {
      ...DEFAULT_STRATEGY.orb,
      enabled: bool('SETUP_NY_ORB', true),
      rangeEndNy: hhmm('ORB_RANGE_END', DEFAULT_STRATEGY.orb.rangeEndNy),
      skipOnTier1News: bool('ORB_SKIP_TIER1', true),
    },
    vwap: { ...DEFAULT_STRATEGY.vwap, enabled: bool('SETUP_VWAP_PULLBACK', true) },
    asiaPullback: { ...DEFAULT_STRATEGY.asiaPullback, enabled: bool('SETUP_ASIA_PULLBACK', true) },
    pdhPdl: { ...DEFAULT_STRATEGY.pdhPdl!, enabled: bool('SETUP_PDH_PDL_SWEEP', true) },
    scalp: {
      ...DEFAULT_STRATEGY.scalp!,
      enabled: bool('SETUP_EMA_SCALP', true),
      maxSlUsd: num('SCALP_MAX_SL_USD', DEFAULT_STRATEGY.scalp!.maxSlUsd, 1, 20),
    },
    gatekeeperBlockSkip: bool('GATEKEEPER_BLOCK_SKIP', false),
    dxyFilter: bool('DXY_FILTER', true),
  };
  if (strategy.adxRange > strategy.adxTrend) {
    warnings.push(`ADX_RANGE (${strategy.adxRange}) > ADX_TREND (${strategy.adxTrend}); using defaults 20/25`);
    strategy.adxRange = 20;
    strategy.adxTrend = 25;
  }
  if (strategy.asian.minWidthUsd >= strategy.asian.maxWidthUsd) {
    warnings.push('ASIAN_MIN_WIDTH >= ASIAN_MAX_WIDTH; using defaults 3/35');
    strategy.asian.minWidthUsd = 3;
    strategy.asian.maxWidthUsd = 35;
  }

  const risk: RiskConfig = {
    ...DEFAULT_RISK,
    accountBalance: num('ACCOUNT_BALANCE', DEFAULT_RISK.accountBalance, 1, 1e9),
    riskPct: num('RISK_PCT', DEFAULT_RISK.riskPct, 0.01, 5),
    contractSize: num('CONTRACT_SIZE', DEFAULT_RISK.contractSize, 1, 100000),
    pointSize: num('POINT_SIZE', DEFAULT_RISK.pointSize, 0.0001, 1),
    volumeStep: num('VOLUME_STEP', DEFAULT_RISK.volumeStep, 0.0001, 100),
    minLot: num('MIN_LOT', DEFAULT_RISK.minLot, 0.0001, 100),
    maxLot: num('MAX_LOT', DEFAULT_RISK.maxLot, 0.0001, 10000),
    maxSpreadUsd: num('MAX_SPREAD_USD', DEFAULT_RISK.maxSpreadUsd, 0.01, 50),
    dailyLossLimitPct: num('DAILY_LOSS_LIMIT_PCT', DEFAULT_RISK.dailyLossLimitPct, 0.1, 50),
    maxConsecutiveLosses: num('MAX_CONSECUTIVE_LOSSES', DEFAULT_RISK.maxConsecutiveLosses, 1, 50, true),
    signalExpiryMin: num('SIGNAL_EXPIRY_MIN', DEFAULT_RISK.signalExpiryMin, 1, 1440, true),
  };
  if (risk.riskPct > 1) warnings.push(`RISK_PCT=${risk.riskPct}% is above the recommended 1% max`);
  if (risk.minLot > risk.maxLot) {
    warnings.push('MIN_LOT > MAX_LOT; using defaults');
    risk.minLot = DEFAULT_RISK.minLot;
    risk.maxLot = DEFAULT_RISK.maxLot;
  }

  const telegramToken = g('TELEGRAM_TOKEN');
  const telegramChatId = g('TELEGRAM_CHAT_ID');
  if (Boolean(telegramToken) !== Boolean(telegramChatId)) warnings.push('Telegram needs both TELEGRAM_TOKEN and TELEGRAM_CHAT_ID; alerts disabled');

  return {
    port: num('PORT', 3000, 1, 65535, true),
    feed,
    symbol: g('BROKER_SYMBOL') ?? 'XAUUSD',
    timeframe,
    spotUrl: g('SPOT_URL') ?? g('LIVE_URL') ?? 'https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD',
    spotPollMs: num('SPOT_POLL_MS', 3000, 1000, 600000, true),
    yahooSymbol: g('YAHOO_SYMBOL') ?? 'GC=F',
    dxySymbol: g('DXY_SYMBOL') ?? 'DX-Y.NYB',
    dxyPollMs: num('DXY_POLL_MS', 60000, 10000, 3600000, true),
    oanda,
    newsUrl: g('NEWS_URL') ?? 'https://nfs.faireconomy.media/ff_calendar_thisweek.json',
    newsFile: g('NEWS_FILE') ?? null,
    newsRefreshMs: num('NEWS_REFRESH_MS', 6 * 3600000, 60000, 7 * 24 * 3600000, true),
    newsPreMin: num('NEWS_PRE_MIN', 30, 0, 240, true),
    newsPostMin: num('NEWS_POST_MIN', 30, 0, 240, true),
    newsCurrencies: list('NEWS_CURRENCIES', ['USD']),
    newsImpacts: list('NEWS_IMPACTS', ['High']),
    telegramToken: telegramToken && telegramChatId ? telegramToken : undefined,
    telegramChatId: telegramToken && telegramChatId ? telegramChatId : undefined,
    geminiApiKey: g('GEMINI_API_KEY'),
    geminiModel: g('GEMINI_MODEL') ?? 'gemini-2.5-flash',
    publicUrl: g('PUBLIC_URL'),
    logFile: g('SIGNAL_LOG') ?? 'signals.jsonl',
    strategy,
    risk,
    warnings,
  };
}
