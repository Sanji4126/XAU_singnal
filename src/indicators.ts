import type { Candle, Indicators, Regime, SessionLevels, StrategyConfig } from './types.ts';
import { hhmmToMin, LONDON, NY, nyDayKey, tradingDayKey, UTC, utcDayKey, zonedParts, zonedTimeToMs } from './time.ts';

function nanArray(n: number): number[] {
  return new Array<number>(n).fill(NaN);
}

function nn(v: number | undefined): number | null {
  return v === undefined || !Number.isFinite(v) ? null : v;
}

/** EMA seeded with the SMA of the first `period` values. NaN before index period-1. */
export function ema(values: number[], period: number): number[] {
  const out = nanArray(values.length);
  if (period < 1 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder RSI. NaN before index `period`. */
export function rsi(closes: number[], period: number): number[] {
  const out = nanArray(closes.length);
  if (period < 1 || closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  const calc = (): number => (avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss));
  out[period] = calc();
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = calc();
  }
  return out;
}

/** Wilder ATR. TR[0]=high-low. First value at index period-1 (SMA of TR), then Wilder smoothing. */
export function atr(candles: Candle[], period: number): number[] {
  const n = candles.length;
  const out = nanArray(n);
  if (period < 1 || n < period) return out;
  const tr = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    if (i === 0) tr[i] = c.high - c.low;
    else {
      const pc = candles[i - 1].close;
      tr[i] = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    }
  }
  let sum = 0;
  for (let i = 0; i < period; i++) sum += tr[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < n; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

/** Wilder ADX (+DI, -DI, ADX). +DI/-DI start at index `period`; ADX starts at index `2 * period - 1`. */
export function adx(candles: Candle[], period: number): { adx: number[]; plusDi: number[]; minusDi: number[] } {
  const n = candles.length;
  const adxOut = nanArray(n);
  const plusDi = nanArray(n);
  const minusDi = nanArray(n);
  if (period < 1 || n <= period) return { adx: adxOut, plusDi, minusDi };

  const dx = nanArray(n);
  let smTR = 0;
  let smPlusDM = 0;
  let smMinusDM = 0;

  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    const up = c.high - prev.high;
    const down = prev.low - c.low;
    const pDM = up > down && up > 0 ? up : 0;
    const mDM = down > up && down > 0 ? down : 0;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close));

    if (i <= period) {
      smTR += tr;
      smPlusDM += pDM;
      smMinusDM += mDM;
      if (i === period) {
        const pdi = smTR === 0 ? 0 : (100 * smPlusDM) / smTR;
        const mdi = smTR === 0 ? 0 : (100 * smMinusDM) / smTR;
        plusDi[i] = pdi;
        minusDi[i] = mdi;
        dx[i] = pdi + mdi === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / (pdi + mdi);
      }
    } else {
      smTR = smTR - smTR / period + tr;
      smPlusDM = smPlusDM - smPlusDM / period + pDM;
      smMinusDM = smMinusDM - smMinusDM / period + mDM;
      const pdi = smTR === 0 ? 0 : (100 * smPlusDM) / smTR;
      const mdi = smTR === 0 ? 0 : (100 * smMinusDM) / smTR;
      plusDi[i] = pdi;
      minusDi[i] = mdi;
      dx[i] = pdi + mdi === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / (pdi + mdi);
    }
  }

  const firstAdx = 2 * period - 1;
  if (n > firstAdx) {
    let sumDx = 0;
    for (let i = period; i <= firstAdx; i++) sumDx += dx[i];
    let prevAdx = sumDx / period;
    adxOut[firstAdx] = prevAdx;
    for (let i = firstAdx + 1; i < n; i++) {
      prevAdx = (prevAdx * (period - 1) + dx[i]) / period;
      adxOut[i] = prevAdx;
    }
  }

  return { adx: adxOut, plusDi, minusDi };
}

/** Volume-weighted session VWAP and 1-sigma band from `anchorMs` onward using typical price. */
export function sessionVwap(candles: Candle[], anchorMs: number): { vwap: number; sd: number } | null {
  let sumPV = 0;
  let sumV = 0;
  const tps: { tp: number; v: number }[] = [];

  for (const c of candles) {
    if (c.time < anchorMs) continue;
    const tp = (c.high + c.low + c.close) / 3;
    const v = c.volume > 0 ? c.volume : 1;
    sumPV += tp * v;
    sumV += v;
    tps.push({ tp, v });
  }

  if (tps.length === 0 || sumV === 0) return null;
  const vwap = sumPV / sumV;
  let sumSq = 0;
  for (const item of tps) {
    const diff = item.tp - vwap;
    sumSq += item.v * diff * diff;
  }
  const sd = Math.sqrt(Math.max(0, sumSq / sumV));
  return { vwap, sd };
}

/** Compute multi-timeframe indicator snapshot for the last closed M5 candle. */
export function computeIndicators(m5: Candle[], m15: Candle[], h1: Candle[], cfg: StrategyConfig): Indicators | null {
  if (m5.length === 0) return null;
  const last = m5[m5.length - 1];
  const m5Closes = m5.map((c) => c.close);
  const atr5Arr = atr(m5, cfg.atrPeriod);
  const rsiArr = rsi(m5Closes, 14);
  const atr15Arr = atr(m15, cfg.atrPeriod);
  const adxRes = adx(m15, cfg.adxPeriod);

  const h1Closes = h1.map((c) => c.close);
  const ema50Arr = ema(h1Closes, 50);
  const ema50H1 = h1.length > 0 ? nn(ema50Arr[h1.length - 1]) : null;

  let h1Trend: 'UP' | 'DOWN' | 'FLAT' | null = null;
  if (ema50H1 !== null) {
    if (h1.length >= 4 && Number.isFinite(ema50Arr[h1.length - 4])) {
      const lastClose = h1[h1.length - 1].close;
      const prev3 = ema50Arr[h1.length - 4];
      if (lastClose > ema50H1 && ema50H1 > prev3) h1Trend = 'UP';
      else if (lastClose < ema50H1 && ema50H1 < prev3) h1Trend = 'DOWN';
      else h1Trend = 'FLAT';
    } else {
      h1Trend = 'FLAT';
    }
  }

  let m15Trend: 'UP' | 'DOWN' | 'FLAT' | null = null;
  if (m15.length > 0) {
    const m15Closes = m15.map((c) => c.close);
    const ema20Arr = ema(m15Closes, 20);
    const ema20 = nn(ema20Arr[m15.length - 1]);
    if (ema20 !== null) {
      if (m15.length >= 4 && Number.isFinite(ema20Arr[m15.length - 4])) {
        const lastM15 = m15[m15.length - 1].close;
        const prevM15 = ema20Arr[m15.length - 4];
        if (lastM15 > ema20 && ema20 > prevM15) m15Trend = 'UP';
        else if (lastM15 < ema20 && ema20 < prevM15) m15Trend = 'DOWN';
        else m15Trend = 'FLAT';
      } else {
        m15Trend = 'FLAT';
      }
    }
  }

  return {
    time: last.time,
    close: last.close,
    atr: nn(atr5Arr[m5.length - 1]),
    atrM15: m15.length > 0 ? nn(atr15Arr[m15.length - 1]) : null,
    adx: m15.length > 0 ? nn(adxRes.adx[m15.length - 1]) : null,
    plusDi: m15.length > 0 ? nn(adxRes.plusDi[m15.length - 1]) : null,
    minusDi: m15.length > 0 ? nn(adxRes.minusDi[m15.length - 1]) : null,
    rsi: nn(rsiArr[m5.length - 1]),
    ema50H1,
    h1Trend,
    m15Trend,
  };
}

/** Classify current market regime from M15 ATR ratio and ADX. */
export function computeRegime(m15: Candle[], cfg: StrategyConfig): Regime {
  const n = m15.length;
  if (n === 0) {
    return { state: 'UNKNOWN', adx: null, atrM15: null, atrRatio: null, note: 'Insufficient M15 data' };
  }
  const atrArr = atr(m15, cfg.atrPeriod);
  const adxRes = adx(m15, cfg.adxPeriod);
  const curAtr = nn(atrArr[n - 1]);
  const curAdx = nn(adxRes.adx[n - 1]);

  if (curAtr === null || curAdx === null || n < 20) {
    return { state: 'UNKNOWN', adx: curAdx, atrM15: curAtr, atrRatio: null, note: 'Warming up M15 indicators' };
  }

  const tail = atrArr.slice(n - 20, n);
  if (tail.some((v) => !Number.isFinite(v))) {
    return { state: 'UNKNOWN', adx: curAdx, atrM15: curAtr, atrRatio: null, note: 'Warming up M15 ATR baseline' };
  }
  const meanAtr = tail.reduce((s, v) => s + v, 0) / 20;
  const atrRatio = meanAtr > 0 ? curAtr / meanAtr : null;

  if (atrRatio === null) {
    return { state: 'UNKNOWN', adx: curAdx, atrM15: curAtr, atrRatio: null, note: 'Zero ATR baseline' };
  }
  if (atrRatio < cfg.atrDeadRatio) {
    return { state: 'DEAD', adx: curAdx, atrM15: curAtr, atrRatio, note: `ATR ratio ${atrRatio.toFixed(2)} < ${cfg.atrDeadRatio} (dead)` };
  }
  if (atrRatio > cfg.atrExhaustRatio) {
    return { state: 'EXHAUSTED', adx: curAdx, atrM15: curAtr, atrRatio, note: `ATR ratio ${atrRatio.toFixed(2)} > ${cfg.atrExhaustRatio} (exhausted)` };
  }
  if (curAdx >= cfg.adxTrend) {
    return { state: 'TRENDING', adx: curAdx, atrM15: curAtr, atrRatio, note: `ADX ${curAdx.toFixed(1)} >= ${cfg.adxTrend}` };
  }
  if (curAdx < cfg.adxRange) {
    return { state: 'RANGING', adx: curAdx, atrM15: curAtr, atrRatio, note: `ADX ${curAdx.toFixed(1)} < ${cfg.adxRange}` };
  }
  return { state: 'NEUTRAL', adx: curAdx, atrM15: curAtr, atrRatio, note: `ADX ${curAdx.toFixed(1)} neutral` };
}

/** Compute Asian range, NY Opening Range, and active Session VWAP levels at `now`. */
export function computeLevels(m5: Candle[], now: number, cfg: StrategyConfig): SessionLevels {
  // Asian box: today's UTC [rangeStartUtc, rangeEndUtc) once now >= rangeEnd
  const utcDay = utcDayKey(now);
  const asianStart = zonedTimeToMs(utcDay, cfg.asian.rangeStartUtc, UTC);
  const asianEnd = zonedTimeToMs(utcDay, cfg.asian.rangeEndUtc, UTC);
  let asianHigh: number | null = null;
  let asianLow: number | null = null;
  let asianDayKey: string | null = null;

  if (now >= asianEnd) {
    let hi = -Infinity;
    let lo = Infinity;
    let count = 0;
    for (const c of m5) {
      if (c.time >= asianStart && c.time < asianEnd) {
        if (c.high > hi) hi = c.high;
        if (c.low < lo) lo = c.low;
        count++;
      }
    }
    if (count > 0) {
      asianHigh = hi;
      asianLow = lo;
      asianDayKey = utcDay;
    }
  }

  // NY Opening Range: today's NY [rangeStartNy, rangeEndNy) once now >= rangeEnd
  const nyDay = nyDayKey(now);
  const orStart = zonedTimeToMs(nyDay, cfg.orb.rangeStartNy, NY);
  const orEnd = zonedTimeToMs(nyDay, cfg.orb.rangeEndNy, NY);
  let orHigh: number | null = null;
  let orLow: number | null = null;
  let orDayKey: string | null = null;

  if (now >= orEnd) {
    let hi = -Infinity;
    let lo = Infinity;
    let count = 0;
    for (const c of m5) {
      if (c.time >= orStart && c.time < orEnd) {
        if (c.high > hi) hi = c.high;
        if (c.low < lo) lo = c.low;
        count++;
      }
    }
    if (count > 0) {
      orHigh = hi;
      orLow = lo;
      orDayKey = nyDay;
    }
  }

  // Session VWAP anchor: NY if NY local >= nyAnchor and < 17:00, else London if London local >= londonAnchor and < 16:30
  const nyZ = zonedParts(now, NY);
  const lonZ = zonedParts(now, LONDON);
  const nyAnchorMin = hhmmToMin(cfg.vwap.nyAnchor);
  const lonAnchorMin = hhmmToMin(cfg.vwap.londonAnchor);

  let vwapAnchor: 'LONDON' | 'NY' | null = null;
  let vwapAnchorTime: number | null = null;

  if (nyZ.minutes >= nyAnchorMin && nyZ.minutes < 17 * 60) {
    vwapAnchor = 'NY';
    vwapAnchorTime = zonedTimeToMs(nyZ.dateKey, cfg.vwap.nyAnchor, NY);
  } else if (lonZ.minutes >= lonAnchorMin && lonZ.minutes < 16 * 60 + 30) {
    vwapAnchor = 'LONDON';
    vwapAnchorTime = zonedTimeToMs(lonZ.dateKey, cfg.vwap.londonAnchor, LONDON);
  }

  let vwap: number | null = null;
  let vwapUpper1: number | null = null;
  let vwapLower1: number | null = null;
  let vwapUpper2: number | null = null;
  let vwapLower2: number | null = null;

  if (vwapAnchorTime !== null) {
    const res = sessionVwap(m5, vwapAnchorTime);
    if (res) {
      vwap = res.vwap;
      vwapUpper1 = res.vwap + res.sd;
      vwapLower1 = res.vwap - res.sd;
      vwapUpper2 = res.vwap + 2 * res.sd;
      vwapLower2 = res.vwap - 2 * res.sd;
    }
  }

  // Previous Trading Day High / Low (PDH / PDL) — handles weekends cleanly by taking latest prior dayKey
  const curTradeDay = tradingDayKey(now);
  let prevDay: string | null = null;
  for (let i = m5.length - 1; i >= 0; i--) {
    const dk = tradingDayKey(m5[i].time);
    if (dk < curTradeDay) {
      prevDay = dk;
      break;
    }
  }
  let pdh: number | null = null;
  let pdl: number | null = null;
  if (prevDay !== null) {
    let hi = -Infinity;
    let lo = Infinity;
    let cnt = 0;
    for (const c of m5) {
      if (tradingDayKey(c.time) === prevDay) {
        if (c.high > hi) hi = c.high;
        if (c.low < lo) lo = c.low;
        cnt++;
      }
    }
    if (cnt >= 12) {
      pdh = hi;
      pdl = lo;
    }
  }

  return {
    asianHigh,
    asianLow,
    asianDayKey,
    orHigh,
    orLow,
    orDayKey,
    vwap,
    vwapUpper1,
    vwapLower1,
    vwapUpper2,
    vwapLower2,
    vwapAnchor,
    vwapAnchorTime,
    pdh,
    pdl,
  };
}
