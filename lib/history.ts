import { cached, pool } from './cache.ts';
import { recordError, recordOk } from './health.ts';
import { byId, type Instrument } from './instruments.ts';
import { CNBC, NSE_NAMES, nseGet } from './providers.ts';
import { downsample } from './mfmath.ts';
import { RANGES, getHistory, yahooCooldown, type HistoryPoint, type RangeKey } from './yahoo.ts';
import { goldInrPer10g, silverInrPerKg } from './bullion.ts';
import { getTicks } from './ticks.ts';
import { getCalibration } from './ibja.ts';
import { COINS, binanceHistory, isCrypto } from './crypto.ts';

const DAY = 86400_000;
const TIMEOUT = () => Number(process.env.UPSTREAM_TIMEOUT_MS) || 8000;
const SPAN_DAYS: Record<RangeKey, number> = { '1d': 1, '5d': 5, '1m': 35, '6m': 190, '1y': 370, '5y': 5 * 366, '10y': 10 * 366, max: 40 * 366 };
const MAX_POINTS = 1500;

export type History = { points: HistoryPoint[]; source: string };
const intraday = (r: RangeKey) => r === '1d' || r === '5d';
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// ------------------------------------------------------------------ CNBC bars (global indices, commodities, yield)
export function parseCnbcBars(json: any): HistoryPoint[] {
  const bars = json?.barData?.priceBars ?? json?.barData?.priceBar;
  if (!Array.isArray(bars)) throw new Error('Unexpected CNBC bars format');
  const pts: HistoryPoint[] = [];
  for (const b of bars) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?$/.exec(String(b?.tradeTime));
    const c = Number(String(b?.close).replace(/,/g, ''));
    if (!m || !Number.isFinite(c) || c <= 0) continue;
    pts.push([Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)), c]);
  }
  if (pts.length < 2) throw new Error('Not enough CNBC bars');
  return pts.sort((a, b) => a[0] - b[0]);
}

async function cnbcHistory(sym: string, range: RangeKey): Promise<HistoryPoint[]> {
  const stamp = (ms: number) => ymd(ms).replaceAll('-', '') + '000000';
  const interval = range === '10y' || range === 'max' ? '1W' : '1D';
  const start = range === 'max' ? '19800101000000' : stamp(Date.now() - SPAN_DAYS[range] * DAY);
  const url = `https://ts-api.cnbc.com/harmony/app/bars/${encodeURIComponent(sym)}/${interval}/${start}/${stamp(Date.now() + DAY)}/adjusted/EXTENDED.json`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 KanethicMarketHub/1.0', accept: 'application/json' }, signal: AbortSignal.timeout(Math.max(TIMEOUT(), 15_000)), cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseCnbcBars(await res.json());
}

// ------------------------------------------------------------------ NSE India (Indian indices, 1 year per request)
export function nseDay(s: string): number | null {
  const m = /^(\d{1,2})[- ]([A-Za-z]{3}|\d{2})[- ](\d{4})$/.exec(String(s).trim());
  if (!m) { const t = Date.parse(String(s)); return Number.isFinite(t) ? t : null; }
  const mon = /^\d+$/.test(m[2]) ? +m[2] - 1 : ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].toLowerCase());
  return mon < 0 ? null : Date.UTC(+m[3], mon, +m[1]);
}

export function parseNseHistory(json: any): HistoryPoint[] {
  const rows = json?.data?.indexCloseOnlineRecords ?? json?.indexCloseOnlineRecords;
  if (!Array.isArray(rows)) throw new Error('Unexpected NSE history format');
  const pts: HistoryPoint[] = [];
  for (const r of rows) {
    const t = nseDay(r?.EOD_TIMESTAMP ?? r?.TIMESTAMP);
    const c = Number(String(r?.EOD_CLOSE_INDEX_VAL ?? r?.CLOSE).replace(/,/g, ''));
    if (t !== null && Number.isFinite(c) && c > 0) pts.push([t, c]);
  }
  return pts.sort((a, b) => a[0] - b[0]);
}

async function nseHistory(name: string, range: RangeKey): Promise<HistoryPoint[]> {
  const dmy = (ms: number) => { const d = new Date(ms); return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`; };
  const windows: [number, number][] = [];
  const floor = range === 'max' ? Date.UTC(1995, 0, 1) : Date.now() - SPAN_DAYS[range] * DAY;
  for (let end = Date.now(); end > floor; end -= 360 * DAY) windows.push([Math.max(floor, end - 359 * DAY), end]);
  const all: HistoryPoint[] = [];
  for (let i = 0; i < windows.length; i += 3) {
    const batch = windows.slice(i, i + 3);
    const res = await Promise.all(batch.map(([f, t]) => nseGet(`/api/historical/indicesHistory?indexType=${encodeURIComponent(name)}&from=${dmy(f)}&to=${dmy(t)}`).then(parseNseHistory)));
    res.forEach((r) => all.push(...r));
    if (range === 'max' && res.every((r) => r.length === 0)) break; // index tyare shuru j nahoto thayo
  }
  const dedup = [...new Map(all.map((p) => [p[0], p])).values()].sort((a, b) => a[0] - b[0]);
  if (dedup.length < 2) throw new Error('NSE returned no history');
  return dedup;
}

// ------------------------------------------------------------------ niftyindices.com (NSE Indices Ltd): 1990s thi daily close -- Yahoo 2007 thi j aape
export function parseNiftyIndices(json: any): HistoryPoint[] {
  const body = json && !Array.isArray(json) && 'd' in json ? json.d : json;
  const raw = typeof body === 'string' ? JSON.parse(body) : body;
  if (!Array.isArray(raw)) throw new Error('Unexpected NSE Indices format');
  const pts: HistoryPoint[] = [];
  for (const r of raw) {
    const t = nseDay(r?.HistoricalDate ?? r?.Date);
    const c = Number(String(r?.CLOSE ?? r?.Close).replace(/,/g, ''));
    if (t !== null && Number.isFinite(c) && c > 0) pts.push([t, c]);
  }
  return pts.sort((a, b) => a[0] - b[0]);
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dMonY = (ms: number) => { const d = new Date(ms); return `${String(d.getUTCDate()).padStart(2, '0')}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`; };

const NI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
async function niftyIndicesCookie(): Promise<string> {
  const { value } = await cached('niftyindices-cookie', 15 * 60_000, async () => {
    const res = await fetch('https://www.niftyindices.com/reports/historical-data', { headers: { 'user-agent': NI_UA, accept: 'text/html' }, signal: AbortSignal.timeout(Math.max(TIMEOUT(), 12_000)), cache: 'no-store' });
    return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  });
  return value;
}

export async function niftyIndicesWindow(name: string, from: number, to: number): Promise<HistoryPoint[]> {
  const cookie = await niftyIndicesCookie().catch(() => '');
  // Site na pota na JS (IISLComponet.js HistoricalData) jevi j request: cinfo = single-quote pseudo-JSON string
  const cinfo = `{'name':'${name}','startDate':'${dMonY(from)}','endDate':'${dMonY(to)}','indexName':'${name}'}`;
  const res = await fetch('https://www.niftyindices.com/BackPage/getHistoricaldatatabletoString', {
    method: 'POST', body: JSON.stringify({ cinfo }),
    headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json, text/javascript, */*; q=0.01', origin: 'https://www.niftyindices.com', referer: 'https://www.niftyindices.com/reports/historical-data', 'x-requested-with': 'XMLHttpRequest', 'user-agent': NI_UA, ...(cookie ? { cookie } : {}) },
    signal: AbortSignal.timeout(Math.max(TIMEOUT(), 15_000)), cache: 'no-store',
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`NSE Indices HTTP ${res.status}: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
  if (text.trimStart().startsWith('<')) throw new Error(`NSE Indices returned HTML (status ${res.status}, cookie ${cookie ? 'yes' : 'no'}): ${text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140)}`);
  return parseNiftyIndices(JSON.parse(text));
}

/** `before` (ms) pehla no data, 1990 sudhi, 1 varsh ni window ma (3 samaante) */
export async function niftyIndicesBefore(name: string, before: number): Promise<HistoryPoint[]> {
  const floor = Date.UTC(1990, 0, 1);
  const out: HistoryPoint[] = [];
  let end = before - DAY, empty = 0;
  while (end > floor && empty < 2) {
    const wins: [number, number][] = [];
    for (let i = 0; i < 3 && end > floor; i++) { wins.push([Math.max(floor, end - 364 * DAY), end]); end -= 365 * DAY; }
    const res = await Promise.all(wins.map(([f, t]) => niftyIndicesWindow(name, f, t)));
    for (const r of res) { out.push(...r); empty = r.length ? 0 : empty + 1; }
    if (res.every((r) => !r.length)) empty = 2;
  }
  return [...new Map(out.map((p) => [p[0], p])).values()].sort((a, b) => a[0] - b[0]);
}

// ------------------------------------------------------------------ ECB via Frankfurter (daily since 1999)
const PEG: Record<string, number> = { AED: 3.6725 };
export function parseFxHistory(json: any, base: string, quote: string): HistoryPoint[] {
  const by = json?.rates;
  if (!by || typeof by !== 'object') throw new Error('Unexpected Frankfurter format');
  const rate = (r: any, c: string) => (c === 'USD' ? 1 : PEG[c] ?? (typeof r?.[c] === 'number' && r[c] > 0 ? r[c] : null));
  const pts: HistoryPoint[] = [];
  for (const d of Object.keys(by).sort()) {
    const b = rate(by[d], base), q = rate(by[d], quote);
    if (b && q && /^\d{4}-\d{2}-\d{2}$/.test(d)) pts.push([Date.parse(`${d}T14:00:00Z`), q / b]);
  }
  if (pts.length < 2) throw new Error('Not enough Frankfurter history');
  return pts;
}

async function fxHistory(base: string, quote: string, range: RangeKey): Promise<HistoryPoint[]> {
  const start = range === 'max' ? '1999-01-04' : ymd(Date.now() - SPAN_DAYS[range] * DAY);
  const symbols = [base, quote].filter((c) => c !== 'USD' && !PEG[c]).join(',') || 'EUR';
  let last: unknown;
  for (const host of ['https://api.frankfurter.dev', 'https://api.frankfurter.app']) {
    try {
      const res = await fetch(`${host}/v1/${start}..?base=USD&symbols=${symbols}`, { headers: { 'user-agent': 'KanethicMarketHub/1.0' }, signal: AbortSignal.timeout(20_000), cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseFxHistory(await res.json(), base, quote);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

// ------------------------------------------------------------------ chain
async function chain(inst: Instrument, range: RangeKey): Promise<History> {
  type Try = HistoryPoint[] | { points: HistoryPoint[]; source: string };
  const tries: [string, () => Promise<Try>][] = [];
  const cryptoLong = isCrypto(inst.id) && ['5y', '10y', 'max'].includes(range) && inst.symbol && !yahooCooldown();
  if (isCrypto(inst.id) && !cryptoLong) tries.push(['Binance (USDT pair)', () => binanceHistory(COINS[inst.id].bn, range)]); // intraday + history, Yahoo vagar pan
  if (inst.symbol && !yahooCooldown()) {
    tries.push(['Yahoo Finance', async () => {
      const pts = await getHistory(inst.symbol as string, range);
      // Indian NSE index: Yahoo 2007 thi shuru; juno data NSE Indices thi jodo (max / 10y)
      if (NSE_NAMES[inst.id] && (range === 'max' || range === '10y') && pts[0][0] > Date.UTC(1999, 0, 1)) {
        try {
          const older = await niftyIndicesBefore(NSE_NAMES[inst.id], pts[0][0]);
          if (older.length > 20) { recordOk('History: NSE Indices'); return { points: [...older, ...pts], source: 'Yahoo Finance + NSE Indices (older data)' }; }
        } catch (e) { recordError('History: NSE Indices', e); }
      }
      return pts;
    }]);
  }
  if (range === '1d') {
    tries.push(['Collected by this site', async () => {
      const t = getTicks(inst.id);
      if (t.length < 5) throw new Error(`Only ${t.length} intraday points collected so far (site collects 1 per minute while running)`);
      return t;
    }]);
  }
  if (!intraday(range)) {
    if (NSE_NAMES[inst.id]) tries.push(['NSE India', () => nseHistory(NSE_NAMES[inst.id], range)]);
    if (CNBC[inst.id]) tries.push(['CNBC', () => cnbcHistory(CNBC[inst.id], range)]);
    if (inst.group === 'fx') { const [b, q] = inst.name.split('/'); tries.push(['ECB (Frankfurter)', () => fxHistory(b, q, range)]); }
    if (inst.symbol && yahooCooldown()) tries.push(['Yahoo Finance', () => getHistory(inst.symbol as string, range)]); // last resort
    if (cryptoLong) tries.push(['Binance (USDT pair)', () => binanceHistory(COINS[inst.id].bn, range)]);
  }
  const errors: string[] = [];
  for (const [source, fn] of tries) {
    try {
      const r = await fn();
      const points = Array.isArray(r) ? r : r.points;
      if (points.length >= 2) { recordOk(`History: ${source}`); return { points: downsample(points, MAX_POINTS), source: Array.isArray(r) ? source : r.source }; }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`${source}: ${msg}`);
      if (source !== 'Yahoo Finance') recordError(`History: ${source}`, e);
    }
  }
  throw new Error(errors.join('; ') || (intraday(range) ? 'Intraday chart needs Yahoo (unavailable)' : 'No history source'));
}

export async function getInstrumentHistory(inst: Instrument, range: RangeKey): Promise<History> {
  const ttl = RANGES[range].ttl;
  const { value } = await cached(`ih:${inst.id}:${range}`, ttl, async () => {
    if (inst.derived) {
      const gold = inst.derived.startsWith('gold');
      const gstK = inst.derived.endsWith('-gst') ? 1 + Number(process.env.INDIA_GST_PCT ?? 3) / 100 : 1;
      const spotInst = byId.get(gold ? 'goldspot' : 'silverspot') as Instrument;
      const futInst = byId.get(gold ? 'gold' : 'silver') as Instrument;
      const [b, fx] = await Promise.all([chain(spotInst, range).catch(() => chain(futInst, range)), chain(byId.get('usdinr') as Instrument, range)]);
      const premium = Number(process.env.INDIA_BULLION_PREMIUM_PCT ?? 6);
      const conv0 = gold ? goldInrPer10g : silverInrPerKg;
      const kCal = getCalibration(gold ? 'gold' : 'silver');
      const conv = (a: number, b: number, c: number) => (kCal ? conv0(a, b, 0) * kCal : conv0(a, b, c)) * gstK;
      let j = 0;
      const out: HistoryPoint[] = [];
      for (const [t, v] of b.points) {
        while (j + 1 < fx.points.length && fx.points[j + 1][0] <= t) j++;
        if (fx.points[j][0] <= t + 6 * 3600_000 + (range === 'max' || range === '10y' ? 7 * DAY : 0)) out.push([t, conv(v, fx.points[j][1], premium)]);
      }
      if (out.length < 2) throw new Error('No overlapping data');
      return { points: out, source: `${b.source} × ${fx.source}` } as History;
    }
    return chain(inst, range);
  });
  return value;
}
