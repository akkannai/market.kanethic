import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goldInrPer10g, silverInrPerKg } from '../lib/bullion.ts';
import { decode, mergeNews, parseFeed } from '../lib/rss.ts';
import { parseCalendar } from '../lib/calendar.ts';
import { rank } from '../lib/movers.ts';
import { cached, pool } from '../lib/cache.ts';
import { nf, pctText, signed } from '../lib/format.ts';

test('bullion conversion', () => {
  // 3110.34768 USD/oz at 1 INR/USD => 100 INR per gram => 1000 INR per 10 g
  assert.ok(Math.abs(goldInrPer10g(3110.34768, 1, 0) - 1000) < 1e-6);
  assert.ok(Math.abs(goldInrPer10g(3110.34768, 1, 6) - 1060) < 1e-6);
  assert.ok(Math.abs(silverInrPerKg(31.1034768, 1, 0) - 1000) < 1e-6);
});

test('rss parse: CDATA, entities, atom, invalid items skipped', () => {
  const xml = `<rss><channel>
    <item><title><![CDATA[Sensex &amp; Nifty rally]]></title><link>https://a.example/1</link><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate><description>&lt;p&gt;Body &amp;amp; more&lt;/p&gt;</description></item>
    <item><title>No link</title><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate></item>
    <item><title>JS link</title><link>javascript:alert(1)</link><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate></item>
    <item><title>Bad date</title><link>https://a.example/2</link><pubDate>garbage</pubDate></item>
  </channel></rss>`;
  const items = parseFeed(xml, 'T');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Sensex & Nifty rally');
  assert.equal(items[0].summary, 'Body & more');
  const atom = `<feed><entry><title>Fed statement</title><link href="https://f.example/x"/><updated>2024-01-02T10:00:00Z</updated><summary>S</summary></entry></feed>`;
  assert.equal(parseFeed(atom, 'F')[0].link, 'https://f.example/x');
  assert.equal(decode('&#8377;5 &#x20B9;'), '₹5 ₹');
});

test('mergeNews dedupes, drops old/future, sorts newest first', () => {
  const now = Date.parse('2024-01-10T00:00:00Z');
  const mk = (title: string, t: string) => ({ title, link: 'https://x/' + title, time: Date.parse(t), source: 's', summary: '' });
  const out = mergeNews([[mk('A', '2024-01-09T10:00:00Z'), mk('a!', '2024-01-09T11:00:00Z'), mk('Old', '2023-12-01T00:00:00Z'), mk('Future', '2024-02-01T00:00:00Z'), mk('B', '2024-01-09T12:00:00Z')]], now);
  assert.deepEqual(out.map((n) => n.title), ['B', 'a!']);
});

test('calendar keeps only high/medium with valid dates', () => {
  const ev = parseCalendar([
    { title: 'CPI', country: 'USD', date: '2024-01-10T13:30:00-05:00', impact: 'High', forecast: '3%', previous: '3.1%' },
    { title: 'Low', country: 'USD', date: '2024-01-10T13:30:00-05:00', impact: 'Low' },
    { title: 'Bad', country: 'EUR', date: 'x', impact: 'High' },
  ]);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].time, Date.parse('2024-01-10T18:30:00Z'));
  assert.throws(() => parseCalendar({}), /format/);
});

test('movers ranking', () => {
  const m = (s: string, pct: number) => ({ symbol: s, name: s, price: 1, change: pct, pct, time: 1 });
  const r = rank([m('a', 2), m('b', -3), m('c', 0), m('d', 1), m('e', -1)], 2);
  assert.deepEqual(r.gainers.map((x) => x.symbol), ['a', 'd']);
  assert.deepEqual(r.losers.map((x) => x.symbol), ['b', 'e']);
});

test('cache: ttl, dedupe in-flight, stale on error', async () => {
  let calls = 0;
  const load = async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return calls; };
  const [a, b] = await Promise.all([cached('k1', 1000, load), cached('k1', 1000, load)]);
  assert.equal(calls, 1);
  assert.equal(a.value, b.value);
  await cached('k1', 1000, load);
  assert.equal(calls, 1);
  const stale = await cached('k1', 0, async () => { throw new Error('down'); });
  assert.equal(stale.stale, true);
  assert.equal(stale.value, 1);
  await assert.rejects(cached('never', 0, async () => { throw new Error('down'); }));
});

test('pool swallows failures and keeps order', async () => {
  const out = await pool([1, 2, 3, 4], 2, async (n) => { if (n === 3) throw new Error('x'); return n * 2; });
  assert.deepEqual(out, [2, 4, undefined, 8]);
});

test('format helpers', () => {
  assert.equal(nf(1234567.891, 2), '12,34,567.89');
  assert.equal(signed(-1.5), '−1.50');
  assert.equal(pctText(0.456), '+0.46%');
});

import { parseFrankfurter, pairFromSeries } from '../lib/ecb.ts';
test('ECB fallback: cross rates, AED peg, prev day', () => {
  const day = (inr: number, eur: number) => ({ INR: inr, EUR: eur, GBP: 0.75, CAD: 1.4, AUD: 1.5, SGD: 1.3, JPY: 150 });
  const s = parseFrankfurter({ rates: { '2025-10-16': day(88, 0.8), '2025-10-17': day(90, 0.8), '2025-10-15': { INR: null } } });
  assert.deepEqual(s.dates, ['2025-10-16', '2025-10-17']);
  const usdinr = pairFromSeries(s, 'USD', 'INR')!;
  assert.equal(usdinr.price, 90); assert.equal(usdinr.prev, 88);
  assert.ok(Math.abs(pairFromSeries(s, 'EUR', 'INR')!.price - 112.5) < 1e-9);
  assert.ok(Math.abs(pairFromSeries(s, 'AED', 'INR')!.price - 90 / 3.6725) < 1e-9);
  assert.throws(() => parseFrankfurter({ rates: {} }));
});

import { parseStooqCsv } from '../lib/stooq.ts';
test('Stooq csv parse', () => {
  const q = parseStooqCsv('Date,Open,High,Low,Close,Volume\n2025-10-15,1,2,0.5,100,5\n2025-10-16,100,111,99,110,6\n2025-10-17,110,125,109,121,7\n');
  assert.equal(q.price, 121); assert.equal(q.prev, 110); assert.equal(q.high, 125); assert.deepEqual(q.spark, [100, 110, 121]);
  assert.throws(() => parseStooqCsv('No data'), /No data/);
  assert.throws(() => parseStooqCsv('Date,Open,High,Low,Close,Volume\n2025-10-15,1,2,0.5,100,5\n'), /Not enough/);
});

import { nseTime, parseCnbc, parseNseAllIndices, parseNseStocks, parseYahooQuotes } from '../lib/providers.ts';
test('NSE allIndices parse + IST timestamp', () => {
  assert.equal(nseTime('20-Oct-2026 15:30:00'), Date.parse('2026-10-20T10:00:00Z'));
  assert.equal(nseTime('20-Oct-2026 15:30'), Date.parse('2026-10-20T10:00:00Z')); // seconds vagar
  assert.equal(nseTime('garbage'), null);
  const b = parseNseAllIndices({ timestamp: '20-Oct-2026 15:30:00', data: [
    { index: 'NIFTY 50', last: 24593.7, previousClose: 24500, open: 24520, high: 24600, low: 24480, yearHigh: 26000, yearLow: 21000 },
    { index: 'INDIA VIX', last: 12.4, previousClose: 12.9 },
    { index: 'NIFTY BANK', last: 'bad' },
  ] });
  assert.equal(b.get('nifty50')!.price, 24593.7); assert.equal(b.get('nifty50')!.prev, 24500); assert.equal(b.get('nifty50')!.w52h, 26000);
  assert.equal(b.get('vix')!.price, 12.4); assert.equal(b.has('banknifty'), false);
  assert.throws(() => parseNseAllIndices({ data: [] }));
  assert.throws(() => parseNseAllIndices({ timestamp: '20-Oct-2026 15:30:00', data: [{ index: 'OTHER', last: 1 }] }), /No NSE/);
});
test('NSE stocks parse skips index row', () => {
  const r = parseNseStocks({ timestamp: '20-Oct-2026 15:30:00', data: [{ symbol: 'NIFTY 50', priority: 1, lastPrice: 24000 }, { symbol: 'TCS', lastPrice: '3,500.5', previousClose: 3400 }, { symbol: 'X', lastPrice: 5 }] });
  assert.equal(r.length, 1); assert.equal(r[0].symbol, 'TCS'); assert.equal(r[0].price, 3500.5);
});
test('CNBC parse: commas, symbol identity, timestamp required', () => {
  const now = Date.parse('2026-10-20T12:00:00Z');
  const b = parseCnbc({ FormattedQuoteResult: { FormattedQuote: [
    { symbol: '.SPX', last: '6,370.50', previous_day_closing: '6,333.30', open: '6,340', high: '6,380', low: '6,330', last_time_msec: now - 60000 },
    { symbol: '.DJI', last: '45,000', last_time: 'not a date' },
    { symbol: 'OTHER', last: '1', last_time_msec: now },
  ] } }, now);
  assert.equal(b.get('sp500')!.price, 6370.5); assert.equal(b.get('sp500')!.prev, 6333.3);
  assert.equal(b.has('dow'), false); assert.equal(b.size, 1);
  assert.throws(() => parseCnbc({}, now));
});
test('Yahoo v7 batch parse maps by symbol', () => {
  const b = parseYahooQuotes({ quoteResponse: { result: [{ symbol: '^GSPC', regularMarketPrice: 6370.5, regularMarketPreviousClose: 6333.3, regularMarketTime: 1_800_000_000, fiftyTwoWeekHigh: 7000 }, { symbol: '^NSEI', regularMarketPrice: 0, regularMarketTime: 1 }] } });
  assert.equal(b.get('sp500')!.price, 6370.5); assert.equal(b.get('sp500')!.time, 1_800_000_000_000); assert.equal(b.has('nifty50'), false);
  assert.throws(() => parseYahooQuotes({ finance: { error: { description: 'Unauthorized' } } }), /Unauthorized/);
});

import { crossCheck } from '../lib/quotes.ts';
test('crossCheck: agree, differ, ignore stale/incomparable, single', () => {
  const now = Date.parse('2026-10-20T10:00:00Z');
  const p = { price: 100, time: now - 60_000 };
  const a = crossCheck(p, [{ source: 'B', price: 100.2, time: now - 120_000 }], 0.4, now);
  assert.equal(a.agree, 'ok'); assert.ok(Math.abs(a.diffPct! - 0.2) < 1e-9);
  assert.equal(crossCheck(p, [{ source: 'B', price: 102, time: now - 120_000 }], 0.4, now).agree, 'diff');
  assert.equal(crossCheck(p, [{ source: 'B', price: 150, time: now - 3 * 3600_000 }], 0.4, now).agree, 'single'); // old quote ignored
  assert.equal(crossCheck(p, [{ source: 'ECB', price: 100.5, time: now - 20 * 3600_000, ref: true }], 1, now).agree, 'ok'); // daily reference
  assert.equal(crossCheck(p, [], 0.4, now).agree, 'single');
});

import { nseDay, parseCnbcBars, parseFxHistory, parseNseHistory } from '../lib/history.ts';
test('history parsers: CNBC bars, NSE records, ECB pair series', () => {
  const bars = parseCnbcBars({ barData: { priceBars: [{ tradeTime: '20250102000000', close: '5,000.5' }, { tradeTime: '20250101000000', close: '4900' }, { tradeTime: 'bad', close: '1' }] } });
  assert.equal(bars.length, 2); assert.equal(bars[0][1], 4900); assert.equal(bars[1][1], 5000.5); assert.equal(bars[0][0], Date.UTC(2025, 0, 1));
  assert.throws(() => parseCnbcBars({}));
  assert.equal(nseDay('20-OCT-2026'), Date.UTC(2026, 9, 20)); assert.equal(nseDay('05-03-2024'), Date.UTC(2024, 2, 5)); assert.equal(nseDay('x'), null);
  const n = parseNseHistory({ data: { indexCloseOnlineRecords: [{ EOD_TIMESTAMP: '02-JAN-2024', EOD_CLOSE_INDEX_VAL: '21,741.9' }, { EOD_TIMESTAMP: '01-JAN-2024', EOD_CLOSE_INDEX_VAL: 21731 }] } });
  assert.deepEqual(n.map((p) => p[1]), [21731, 21741.9]);
  const fx = parseFxHistory({ rates: { '2024-01-02': { INR: 83, EUR: 0.9 }, '2024-01-03': { INR: 84, EUR: 0.9 }, '2024-01-04': { EUR: 0.9 } } }, 'EUR', 'INR');
  assert.equal(fx.length, 2); assert.ok(Math.abs(fx[0][1] - 83 / 0.9) < 1e-9);
  const aed = parseFxHistory({ rates: { '2024-01-02': { INR: 83 }, '2024-01-03': { INR: 84 } } }, 'AED', 'INR');
  assert.ok(Math.abs(aed[1][1] - 84 / 3.6725) < 1e-9);
});

import { getTicks, recordTicks } from '../lib/ticks.ts';
test('ticks: record, dedupe by quote time, ignore stale, window', () => {
  process.env.DATA_DIR = '/tmp/kmh-ticks-test';
  const now = Date.now();
  const u = Math.random().toString(36).slice(2); // file ma junu na aave e mate unique id
  recordTicks({ ['x' + u]: { price: 100, time: now - 120_000 } }, now);
  recordTicks({ ['x' + u]: { price: 100, time: now - 120_000 } }, now); // same quote time -> skip
  recordTicks({ ['x' + u]: { price: 101, time: now - 60_000 } }, now);
  recordTicks({ ['old' + u]: { price: 5, time: now - 10 * 3600_000 } }, now); // 6h thi junu -> ignore
  assert.equal(getTicks('x' + u, now).length, 2);
  assert.equal(getTicks('old' + u, now).length, 0);
});

import { _resetCalibration, calibrate, parseIbja } from '../lib/ibja.ts';
test('IBJA parse: table styles, AM/PM, plausibility, missing', () => {
  const html = `<table><tr><td>Gold 999</td><td>1,47,120</td><td>1,47,550</td></tr><tr><td>Gold 995</td><td>1,46,000</td></tr><tr><td>Silver 999</td><td>1,89,500</td><td>1,90,100</td></tr></table>`;
  assert.deepEqual(parseIbja(html), { gold: 147550, silver: 190100 });
  assert.deepEqual(parseIbja('<div>Gold 999 (24 KT)</div><span>Rate: 147120</span><p>Gold 916</p>'), { gold: 147120, silver: undefined });
  assert.throws(() => parseIbja('<html>no rates</html>'), /not found/);
});
test('IBJA calibration locks k when IBJA rate changes, then price follows parity', () => {
  _resetCalibration();
  const k1 = calibrate('gold', 147000, 130000)!; // k = 1.1308 -> implausible (>1.30? no, 1.13 ok)
  assert.ok(Math.abs(k1 - 147000 / 130000) < 1e-12);
  assert.equal(calibrate('gold', 147000, 140000), k1); // same IBJA rate -> k unchanged (price moves with parity)
  const k2 = calibrate('gold', 148000, 131000)!;
  assert.ok(Math.abs(k2 - 148000 / 131000) < 1e-12);
  assert.equal(calibrate('gold', 999999, 100), k2); // implausible k ignored, old k kept
  assert.equal(calibrate('silver', undefined, 100), null);
});

import { COINS, parseBinance24h, parseCoinGecko, parseKlines } from '../lib/crypto.ts';
test('crypto parsers: CoinGecko, Binance 24h, klines; identity and timestamps', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const cg = parseCoinGecko([
    { id: 'bitcoin', current_price: 95000, price_change_24h: 1900, high_24h: 96000, low_24h: 93000, market_cap: 1.9e12, total_volume: 5e10, market_cap_rank: 1, price_change_percentage_7d_in_currency: 3.2, last_updated: '2026-12-22T09:59:30.000Z', sparkline_in_7d: { price: [90000, 91000, 95000] } },
    { id: 'ethereum', current_price: 3000, last_updated: 'bad' },
    { id: 'not-a-coin', current_price: 1, last_updated: '2026-12-22T09:59:30.000Z' },
  ], now);
  assert.equal(cg.size, 1); const b = cg.get('btc')!;
  assert.equal(b.price, 95000); assert.equal(b.prev, 93100); assert.equal(b.extra!.rank, 1); assert.equal(b.extra!.chg7d, 3.2); assert.deepEqual(b.spark, [90000, 91000, 95000]);
  assert.throws(() => parseCoinGecko({ status: { error_message: 'rate limit' } }), /rate limit/);
  const bn = parseBinance24h([{ symbol: 'ETHUSDT', lastPrice: '3000.50', openPrice: '2950', highPrice: '3010', lowPrice: '2900', closeTime: 1_800_000_000_000 }, { symbol: 'FOOUSDT', lastPrice: '1', closeTime: 1 }]);
  assert.equal(bn.size, 1); assert.equal(bn.get('eth')!.price, 3000.5); assert.equal(bn.get('eth')!.prev, 2950);
  assert.throws(() => parseBinance24h({ code: -1121, msg: 'Invalid symbol.' }), /Invalid symbol/);
  assert.deepEqual(parseKlines([[1000, '1', '2', '0.5', '1.5', '10'], [2000, '1.5', '2', '1', '0', '1'], ['x', 'y']]), [[1000, 1.5]]);
  assert.equal(Object.keys(COINS).length, 10);
});

import { parseNiftyIndices } from '../lib/history.ts';
test('NSE Indices (niftyindices.com) parser: d is a JSON string, dates with spaces, comma numbers', () => {
  const body = { d: JSON.stringify([{ HistoricalDate: '03 Jan 2001', CLOSE: '1,263.55' }, { HistoricalDate: '02 Jan 2001', CLOSE: '1262.4' }, { HistoricalDate: 'bad', CLOSE: '1' }]) };
  const p = parseNiftyIndices(body);
  assert.deepEqual(p, [[Date.UTC(2001, 0, 2), 1262.4], [Date.UTC(2001, 0, 3), 1263.55]]);
  assert.deepEqual(parseNiftyIndices({ d: '[]' }), []);
  assert.throws(() => parseNiftyIndices({ d: 'not-array' }), /Unexpected|JSON/);
});

test('IBJA: real homepage text (carousel per-gram + rates table); falls back to label style', () => {
  const real = `<div>Gold Rate for India --> --> 999 Purity 12364 (1 Gram) 995 Purity 12315 (1 Gram) 916 Purity 11326 (1 Gram) 750 Purity 9265 (1 Gram)</div>
    <table><tr><th>Date</th><th>Gold 999</th><th>Gold 995</th><th>Gold 916</th><th>Gold 750</th><th>Gold 585</th><th>Silver 999</th><th>Platinum 999</th></tr>
    <tr><td>22/12/2026</td><td>123539</td><td>123044</td><td>113162</td><td>92654</td><td>72270</td><td>231500</td><td>61234</td></tr>
    <tr><td>22/12/2026</td><td>123640</td><td>123145</td><td>113254</td><td>92730</td><td>72329</td><td>232800</td><td>61300</td></tr>
    <tr><td>19/12/2026</td><td>122000</td><td>121500</td><td>111700</td><td>91500</td><td>71400</td><td>229000</td><td>60000</td></tr></table>`;
  const r = parseIbja(real);
  assert.equal(r.gold, 123640); assert.equal(r.silver, 232800); // PM row (carousel sathe mel khay) nu silver
  assert.deepEqual(parseIbja('<table><tr><td>22/12/2026</td><td>123539</td><td>123044</td><td>113162</td><td>92654</td><td>72270</td></tr></table>'), { gold: 123539, silver: undefined });
  assert.equal(parseIbja('<html>Gold 999 1,47,120 1,47,550 Gold 995 1,46,000</html>').gold, 147550); // juno label style
  assert.throws(() => parseIbja('<html>nothing here</html>'), /not found/);
});

test('NSE Indices: new site returns a plain JSON array (newest first)', () => {
  const rows = [{ INDEX_NAME: 'Nifty 50', HistoricalDate: '10 Jan 2001', CLOSE: '1287.30' }, { INDEX_NAME: 'Nifty 50', HistoricalDate: '09 Jan 2001', CLOSE: '1311.65' }];
  assert.deepEqual(parseNiftyIndices(rows), [[Date.UTC(2001, 0, 9), 1311.65], [Date.UTC(2001, 0, 10), 1287.3]]);
});

import { parseNiftyLive } from '../lib/providers.ts';
test('NSE Indices live feed (liveindexsa LiveIndicesWatch.json)', () => {
  const b = parseNiftyLive({ data: [
    { indexName: 'NIFTY 50', last: '25526', previousClose: '25465.2', open: '25409.6', high: '25526', low: '25312.4', yearHigh: '26373.2', yearLow: '22179.9', timeVal: '23-Dec-2026 15:40' },
    { indexName: 'NIFTY FIN SERVICE', last: '28378.75', previousClose: '28250.8', timeVal: '23-Dec-2026 15:40' },
  ] });
  assert.equal(b.get('nifty50')!.price, 25526);
  assert.equal(b.get('nifty50')!.prev, 25465.2);
  assert.equal(b.get('nifty50')!.time, Date.UTC(2026, 11, 23, 10, 10)); // 15:40 IST
  assert.equal(b.get('financial')!.price, 28378.75);
  assert.throws(() => parseNiftyLive({}), /Unexpected NSE live/);
});
