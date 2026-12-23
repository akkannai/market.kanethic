import { catalog, type Instrument } from './instruments.ts';
import { pool } from './cache.ts';
import { getSymbolQuote, type RawQuote } from './yahoo.ts';
import { goldInrPer10g, silverInrPerKg } from './bullion.ts';
import { getUsdSeries, pairFromSeries } from './ecb.ts';
import { STOOQ, getStooqQuote } from './stooq.ts';
import { recordTicks } from './ticks.ts';
import { calibrate, capturedRate, getIbja } from './ibja.ts';
import { NSE_NAMES, fetchCnbc, fetchNiftyLive, fetchNse, fetchYahooBatch, type Batch } from './providers.ts';
import { fetchBinance, fetchCoinGecko, isCrypto } from './crypto.ts';

export type Quote = {
  id: string;
  price: number;
  prev: number | null;
  /** Absolute change. Yield ma basis points. */
  change: number | null;
  pct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  w52h: number | null;
  w52l: number | null;
  time: number;
  /** live = taaji print (<= 30 min junu); closed = last close / bazaar bandh */
  state: 'live' | 'closed';
  spark: number[];
  source: string;
  /** Bija sources ni kimat (cross-check). agree: ok = sources malta ave che, diff = fer che, single = ek j source */
  checks: { source: string; price: number }[];
  agree: 'ok' | 'diff' | 'single';
  diffPct: number | null;
  /** Crypto only */
  extra?: { mcap: number | null; vol: number | null; chg7d: number | null; rank: number | null };
};

const WINDOW_MS = 30 * 60_000;
/** Group mujab maximum swikarya fer (%): futures vachche contract month no fer hoy, FX ma ECB daily reference chhe. */
export const TOLERANCE_PCT: Record<string, number> = { india: 0.4, global: 0.4, fx: 1.0, commodity: 1.5, rates: 1.0, crypto: 1.0 };

export function crossCheck(
  primary: { price: number; time: number },
  others: { source: string; price: number; time: number; ref?: boolean }[],
  tolPct: number,
  now = Date.now(),
) {
  // Fakat samaan samay na prices sarkhavay (ref = daily reference, time na dekhay)
  const comparable = others.filter((o) => o.price > 0 && (o.ref || Math.abs(o.time - primary.time) <= WINDOW_MS) && now - o.time < 4 * 86400_000);
  if (!comparable.length) return { checks: [], agree: 'single' as const, diffPct: null };
  const diffs = comparable.map((o) => (Math.abs(o.price - primary.price) / primary.price) * 100);
  const diffPct = Math.max(...diffs);
  return { checks: comparable.map((o) => ({ source: o.source, price: o.price })), agree: diffPct <= tolPct ? ('ok' as const) : ('diff' as const), diffPct };
}

const LIVE_WINDOW_MS = 30 * 60_000;

/** Yield quote kyarek x10 scale ma aave che. 20% thi vadhu US 10Y asambhav che. */
function scaleYield(raw: RawQuote): RawQuote {
  if (raw.price <= 20) return raw;
  const s = (v: number | null) => (v === null ? null : v / 10);
  return { ...raw, price: raw.price / 10, prev: s(raw.prev), open: s(raw.open), high: s(raw.high), low: s(raw.low), w52h: s(raw.w52h), w52l: s(raw.w52l), spark: raw.spark.map((v) => v / 10) };
}

export function toQuote(inst: Instrument, raw: RawQuote, source: string, now = Date.now(), others: { source: string; price: number; time: number; ref?: boolean }[] = []): Quote {
  const r = inst.yield ? scaleYield(raw) : raw;
  const diff = r.prev !== null ? r.price - r.prev : null;
  return {
    id: inst.id,
    price: r.price,
    prev: r.prev,
    change: diff === null ? null : inst.yield ? diff * 100 : diff,
    pct: diff === null || inst.yield ? null : (diff / (r.prev as number)) * 100,
    open: r.open, high: r.high, low: r.low, w52h: r.w52h, w52l: r.w52l,
    time: r.time,
    state: now - r.time <= LIVE_WINDOW_MS ? 'live' : 'closed',
    spark: r.spark,
    source,
    ...(raw.extra ? { extra: raw.extra } : {}),
    ...crossCheck(r, others.map((o) => (inst.yield ? { ...o, price: scaleYield({ ...raw, price: o.price }).price } : o)), TOLERANCE_PCT[inst.group] ?? 1, now),
  };
}

export async function getAllQuotes(): Promise<{ quotes: Record<string, Quote>; failed: string[] }> {
  const withSymbol = catalog.filter((i) => i.symbol);
  const direct = catalog.filter((i) => !i.derived); // symbol vagar na (jem TON) CoinGecko/Binance thi aave
  const none = async (): Promise<Batch> => new Map();
  const [v8, nse, nl, yb, cnbc, ecb, cg, bn] = await Promise.all([
    pool(withSymbol, 8, (i) => getSymbolQuote(i.symbol as string)),
    fetchNse().catch(none),
    fetchNiftyLive().catch(none),
    fetchYahooBatch().catch(none),
    fetchCnbc().catch(none),
    getUsdSeries().catch(() => null),
    fetchCoinGecko().catch(none),
    fetchBinance().catch(none),
  ]);
  const results = direct.map((i) => v8[withSymbol.indexOf(i)]);
  const quotes: Record<string, Quote> = {};
  const raws = new Map<string, RawQuote>();
  const failed: string[] = [];
  direct.forEach((inst, k) => {
    // Priority: NSE (official, Indian indices) > Yahoo chart (sparkline sathe) > Yahoo batch > CNBC
    const crypto = isCrypto(inst.id);
    const picks: [RawQuote | undefined, string][] = [
      [crypto ? cg.get(inst.id) : undefined, 'CoinGecko'],
      [crypto ? bn.get(inst.id) : undefined, 'Binance'],
      [nl.get(inst.id), 'NSE Indices (official live)'],
      [NSE_NAMES[inst.id] ? nse.get(inst.id) : undefined, 'NSE India'],
      [results[k], 'Yahoo Finance'],
      [yb.get(inst.id), 'Yahoo Finance (batch)'],
      [cnbc.get(inst.id), 'CNBC'],
    ];
    const hit = picks.find(([r]) => r);
    if (hit) {
      const raw = hit[0] as RawQuote;
      const others: { source: string; price: number; time: number; ref?: boolean }[] = picks.filter(([r]) => r && r !== raw).map(([r, src]) => ({ source: src, price: (r as RawQuote).price, time: (r as RawQuote).time }));
      if (inst.group === 'fx' && ecb && hit[1] !== 'ECB reference rate (daily)') {
        const [b, q] = inst.name.split('/');
        const ref = pairFromSeries(ecb, b, q);
        if (ref) others.push({ source: 'ECB reference rate (daily)', price: ref.price, time: ref.time, ref: true });
      }
      // NSE/CNBC/batch ma sparkline nathi: Yahoo chart ni hoy to e rakhvi
      if (!raw.spark.length && results[k]?.spark.length) raw.spark = results[k]!.spark;
      raws.set(inst.id, raw);
      quotes[inst.id] = toQuote(inst, raw, hit[1], Date.now(), others);
    } else failed.push(inst.id);
  });

  // Global indices fallback: Yahoo na aape to Stooq (daily close)
  const missingIdx = catalog.filter((i) => STOOQ[i.id] && !quotes[i.id]);
  if (missingIdx.length) {
    const rs = await pool(missingIdx, 4, (i) => getStooqQuote(STOOQ[i.id]));
    missingIdx.forEach((inst, k) => {
      const raw = rs[k];
      if (!raw) return;
      raws.set(inst.id, raw);
      quotes[inst.id] = toQuote(inst, raw, 'Stooq daily close (fallback)');
      const f = failed.indexOf(inst.id);
      if (f >= 0) failed.splice(f, 1);
    });
  }

  // Currency fallback: Yahoo na aape to ECB (Frankfurter) reference rates
  const missingFx = catalog.filter((i) => i.group === 'fx' && !quotes[i.id]);
  if (missingFx.length) {
    try {
      const series = await getUsdSeries();
      for (const inst of missingFx) {
        const [base, quote] = inst.name.split('/');
        const raw = pairFromSeries(series, base, quote);
        if (!raw) continue;
        raws.set(inst.id, raw);
        quotes[inst.id] = toQuote(inst, raw, 'ECB reference rate (daily)');
        const k = failed.indexOf(inst.id);
        if (k >= 0) failed.splice(k, 1);
      }
    } catch {
      /* ECB pan na male to failed ma rahe */
    }
  }

  const ibja = await getIbja().catch(() => null);

  // Indian bullion: international price x USD/INR (x duty premium). Behe input hoy to j.
  const premium = Number(process.env.INDIA_BULLION_PREMIUM_PCT ?? 6);
  const fxr = raws.get('usdinr');
  for (const inst of catalog.filter((i) => i.derived)) {
    // Spot bhav preferred (Indian bhav spot par chale che); spot na hoy ke futures thi >3% dur hoy to futures
    const isGold = inst.derived!.startsWith('gold');
    const gstPct = inst.derived!.endsWith('-gst') ? Number(process.env.INDIA_GST_PCT ?? 3) : 0;
    const gstK = 1 + (Number.isFinite(gstPct) ? gstPct : 0) / 100;
    const spot = raws.get(isGold ? 'goldspot' : 'silverspot');
    const fut = raws.get(isGold ? 'gold' : 'silver');
    const spotOk = spot && (!fut || Math.abs(spot.price / fut.price - 1) < 0.03);
    const base = spotOk ? spot : fut;
    const baseLabel = `${spotOk ? 'spot' : 'COMEX futures'} ${isGold ? 'gold' : 'silver'}`;
    if (!base || !fxr || !Number.isFinite(premium)) {
      failed.push(inst.id);
      continue;
    }
    const conv0 = isGold ? goldInrPer10g : silverInrPerKg;
    // Calibration: IBJA published rate (GST vagar) par level lock; movement live parity thi
    const ibjaRate = ibja ? (isGold ? ibja.gold : ibja.silver) : undefined;
    const parity0 = conv0(base.price, fxr.price, 0);
    const kCal = calibrate(isGold ? 'gold' : 'silver', ibjaRate, parity0);
    const k = kCal ?? 1 + premium / 100;
    const price = parity0 * k * gstK;
    const prev = base.prev !== null && fxr.prev !== null ? conv0(base.prev, fxr.prev, 0) * k * gstK : null;
    const locked = capturedRate(isGold ? 'gold' : 'silver');
    const kLabel = kCal
      ? `calibrated to IBJA ${isGold ? '24K' : 'silver 999'} ₹${Math.round(locked as number).toLocaleString('en-IN')} (× ${kCal.toFixed(4)}); moves live with gold & USD/INR`
      : `+ ${premium}% duty (IBJA unavailable)`;
    quotes[inst.id] = toQuote(
      inst,
      {
        price, prev,
        open: base.open === null ? null : base.open * k,
        high: base.high === null ? null : base.high * k,
        low: base.low === null ? null : base.low * k,
        w52h: null, w52l: null,
        time: Math.min(base.time, fxr.time),
        spark: base.spark.map((v) => v * k),
      },
      `Derived: ${baseLabel} $${base.price.toFixed(2)}/oz × USD/INR ${fxr.price.toFixed(2)} ÷ 31.1035 × ${isGold ? '10 g' : '1 kg'} ${kLabel}${gstK > 1 ? ` + ${gstPct}% GST` : ''}`,
    );
  }
  recordTicks(quotes);
  return { quotes, failed };
}

let timer: ReturnType<typeof setInterval> | undefined;
/** Server par visitor na hoy tyare pan dar minute bhav collect kare (intraday chart mate). */
export function ensureCollector(run: () => Promise<unknown>) {
  if (timer) return;
  timer = setInterval(() => { run().catch(() => {}); }, Number(process.env.COLLECT_INTERVAL_MS) || 60_000);
  timer.unref?.();
}
