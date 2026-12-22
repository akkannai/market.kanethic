import { recordError, recordOk } from './health.ts';
import type { RawQuote } from './yahoo.ts';
import type { Batch } from './providers.ts';

// Crypto = fakat market information. Sources: CoinGecko (price, market cap, 7d, INR-independent), Binance public market data (price + history), Yahoo (cross-check).
export const COINS: Record<string, { cg: string; bn: string; ticker: string }> = {
  btc: { cg: 'bitcoin', bn: 'BTCUSDT', ticker: 'BTC' }, eth: { cg: 'ethereum', bn: 'ETHUSDT', ticker: 'ETH' }, xrp: { cg: 'ripple', bn: 'XRPUSDT', ticker: 'XRP' },
  bnb: { cg: 'binancecoin', bn: 'BNBUSDT', ticker: 'BNB' }, sol: { cg: 'solana', bn: 'SOLUSDT', ticker: 'SOL' }, doge: { cg: 'dogecoin', bn: 'DOGEUSDT', ticker: 'DOGE' },
  trx: { cg: 'tron', bn: 'TRXUSDT', ticker: 'TRX' }, ada: { cg: 'cardano', bn: 'ADAUSDT', ticker: 'ADA' }, ltc: { cg: 'litecoin', bn: 'LTCUSDT', ticker: 'LTC' },
  ton: { cg: 'the-open-network', bn: 'TONUSDT', ticker: 'TON' },
};
export const isCrypto = (id: string) => id in COINS;

const TIMEOUT = () => Number(process.env.UPSTREAM_TIMEOUT_MS) || 10_000;
const HEAD = { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36', accept: 'application/json' };
const num = (v: unknown): number | null => { const n = typeof v === 'string' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : null; };
const pos = (v: unknown) => { const n = num(v); return n !== null && n > 0 ? n : null; };

// ---------------------------------------------------------------- CoinGecko
export function parseCoinGecko(json: any, now = Date.now()): Batch {
  if (!Array.isArray(json)) throw new Error(json?.status?.error_message || 'Unexpected CoinGecko format');
  const byCg = new Map(json.map((r: any) => [String(r.id), r]));
  const out: Batch = new Map();
  for (const [id, c] of Object.entries(COINS)) {
    const r: any = byCg.get(c.cg);
    const price = pos(r?.current_price);
    if (!r || price === null) continue;
    const t = Date.parse(String(r.last_updated));
    if (!Number.isFinite(t) || t > now + 3600_000) continue; // timestamp vagar ni quote nakari
    const d = num(r.price_change_24h);
    const spark = Array.isArray(r.sparkline_in_7d?.price) ? (r.sparkline_in_7d.price as unknown[]).map(num).filter((x): x is number => x !== null && x > 0) : [];
    out.set(id, {
      price, prev: d !== null && price - d > 0 ? price - d : null, open: null, high: pos(r.high_24h), low: pos(r.low_24h), w52h: null, w52l: null, time: t, spark,
      extra: { mcap: pos(r.market_cap), vol: pos(r.total_volume), chg7d: num(r.price_change_percentage_7d_in_currency), rank: num(r.market_cap_rank) },
    });
  }
  if (!out.size) throw new Error('No CoinGecko coins matched');
  return out;
}

export async function fetchCoinGecko(): Promise<Batch> {
  try {
    const ids = Object.values(COINS).map((c) => c.cg).join(',');
    const res = await fetch(`https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${ids}&order=market_cap_desc&per_page=50&page=1&sparkline=true&price_change_percentage=24h,7d`, { headers: HEAD, signal: AbortSignal.timeout(TIMEOUT()), cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const b = parseCoinGecko(await res.json());
    recordOk('CoinGecko');
    return b;
  } catch (e) {
    recordError('CoinGecko', e);
    throw e;
  }
}

// ---------------------------------------------------------------- Binance public market data (data-api.binance.vision)
const BN_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];

export function parseBinance24h(json: any): Batch {
  if (!Array.isArray(json)) throw new Error(json?.msg || 'Unexpected Binance format');
  const bySym = new Map(json.map((r: any) => [String(r.symbol), r]));
  const out: Batch = new Map();
  for (const [id, c] of Object.entries(COINS)) {
    const r: any = bySym.get(c.bn);
    const price = pos(r?.lastPrice), t = num(r?.closeTime);
    if (!r || price === null || t === null) continue;
    out.set(id, { price, prev: pos(r.openPrice), open: pos(r.openPrice), high: pos(r.highPrice), low: pos(r.lowPrice), w52h: null, w52l: null, time: t, spark: [] });
  }
  if (!out.size) throw new Error('No Binance symbols matched');
  return out;
}

async function bnGet(path: string): Promise<any> {
  let last: unknown;
  for (const host of BN_HOSTS) {
    try {
      const res = await fetch(host + path, { headers: HEAD, signal: AbortSignal.timeout(TIMEOUT()), cache: 'no-store' });
      if (!res.ok) throw new Error(`${new URL(host).host} HTTP ${res.status}`);
      return await res.json();
    } catch (e) { last = e; }
  }
  throw last;
}

export async function fetchBinance(): Promise<Batch> {
  try {
    const syms = encodeURIComponent(JSON.stringify(Object.values(COINS).map((c) => c.bn)));
    const b = parseBinance24h(await bnGet(`/api/v3/ticker/24hr?symbols=${syms}`));
    recordOk('Binance');
    return b;
  } catch (e) {
    recordError('Binance', e);
    throw e;
  }
}

/** klines: [[openTime, open, high, low, close, ...]] -> [ms, close] ascending */
export function parseKlines(json: any): [number, number][] {
  if (!Array.isArray(json)) throw new Error(json?.msg || 'Unexpected Binance klines format');
  const out: [number, number][] = [];
  for (const k of json) { const t = num(k?.[0]), c = pos(k?.[4]); if (t !== null && c !== null) out.push([t, c]); }
  return out;
}

const KL: Record<string, { interval: string; limit: number }> = {
  '1d': { interval: '5m', limit: 288 }, '5d': { interval: '30m', limit: 240 }, '1m': { interval: '1h', limit: 720 }, '6m': { interval: '1d', limit: 190 },
  '1y': { interval: '1d', limit: 370 }, '5y': { interval: '1d', limit: 1830 }, '10y': { interval: '1d', limit: 3700 }, max: { interval: '1d', limit: 5000 },
};

export async function binanceHistory(symbol: string, range: string): Promise<[number, number][]> {
  const cfg = KL[range];
  if (!cfg) throw new Error('Unsupported range');
  const all: [number, number][] = [];
  let end = Date.now();
  while (all.length < cfg.limit) {
    const want = Math.min(1000, cfg.limit - all.length);
    const page = parseKlines(await bnGet(`/api/v3/klines?symbol=${symbol}&interval=${cfg.interval}&limit=${want}&endTime=${end}`));
    if (!page.length) break;
    all.unshift(...page);
    end = page[0][0] - 1;
    if (page.length < want) break; // coin ni shuruat aavi gai
  }
  const dedup = [...new Map(all.map((p) => [p[0], p])).values()].sort((a, b) => a[0] - b[0]);
  if (dedup.length < 2) throw new Error('Binance returned no history');
  recordOk('Binance');
  return dedup;
}
