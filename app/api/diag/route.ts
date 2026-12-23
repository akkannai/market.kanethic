import { cached } from '@/lib/cache';
import { fetchBinance, fetchCoinGecko } from '@/lib/crypto';
import { parseIbja } from '@/lib/ibja';
import { getCalendar } from '@/lib/calendar';
import { yahooSession } from '@/lib/providers';
import { niftyIndicesWindow } from '@/lib/history';
import { FEEDS } from '@/lib/rss';
import { fetchAmfiText } from '@/lib/mf/jobs';
import { parseNavAllFull } from '@/lib/mf/classify';
import { fetchCnbc, fetchNiftyLive, fetchNse, fetchYahooBatch, type Batch } from '@/lib/providers';

export const dynamic = 'force-dynamic';

// Server thi dara upstream ne test kare: kaya host chale che, kayo block che (HTTP code / error).
const TESTS: [string, string][] = [
  ['Stooq (fallback)', 'https://stooq.com/q/d/l/?s=%5Espx&i=d'],
  ['ECB / Frankfurter (FX fallback)', 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR'],
  ['mfapi.in', 'https://api.mfapi.in/mf/search?q=flexi'],
  ...FEEDS.map((f): [string, string] => [`RSS: ${f.name}`, f.url]),
];

async function probe([name, url]: [string, string]) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36' }, signal: AbortSignal.timeout(12_000), cache: 'no-store' });
    const reader = res.body?.getReader();
    const first = reader ? new TextDecoder().decode((await reader.read()).value ?? new Uint8Array()).slice(0, 90) : '';
    await reader?.cancel();
    return { name, ok: res.ok, status: res.status, ms: Date.now() - t0, sample: res.ok ? '' : first.replace(/\s+/g, ' ') };
  } catch (e) {
    const c = (e as { cause?: { code?: string; message?: string } })?.cause;
    return { name, ok: false, status: 0, ms: Date.now() - t0, sample: `${e instanceof Error ? e.message : e}${c?.code ? ` (${c.code})` : ''}` };
  }
}

// Provider functions ne real parse sudhi test kare: kitta instrument malya.
async function probeProvider(name: string, fn: () => Promise<Batch>) {
  const t0 = Date.now();
  try {
    const b = await fn();
    const [id, q] = [...b][0];
    const ist = (ms: number) => new Date(ms + 5.5 * 3600_000).toISOString().replace('T', ' ').slice(5, 16);
    const probe = ['nifty50', 'sensex'].filter((k) => b.has(k)).map((k) => `${k}=${b.get(k)!.price} @ ${ist(b.get(k)!.time)} IST`).join(', ');
    return { name, ok: true, status: 200, ms: Date.now() - t0, sample: `${b.size} instruments, e.g. ${id}=${q.price}${probe ? `; ${probe}` : ''}` };
  } catch (e) {
    const c = (e as { cause?: { code?: string } })?.cause;
    return { name, ok: false, status: 0, ms: Date.now() - t0, sample: `${e instanceof Error ? e.message : e}${c?.code ? ` (${c.code})` : ''}` };
  }
}

export async function GET() {
  const { value, at } = await cached('diag', 60_000, async () => Promise.all([
    (async () => {
      const t0 = Date.now();
      try {
        const res = await fetch('https://ibjarates.com/', { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36', accept: 'text/html' }, signal: AbortSignal.timeout(12_000), cache: 'no-store' });
        const html = await res.text();
        const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        const i = text.search(/gold\s*999|24\s*(kt|k|carat)/i);
        const parsed = (() => { try { return JSON.stringify(parseIbja(html)); } catch (e) { return String((e as Error).message); } })();
        const uniq = (a: string[], n: number) => [...new Set(a)].slice(0, n);
        const ids = uniq([...html.matchAll(/id=["']([^"']*(?:rate|gold|silver|lbl|price)[^"']*)["']/gi)].map((m) => m[1]), 25);
        const scripts = uniq([...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]).filter((u) => !/jquery|bootstrap|google|gtag|facebook|cdn/i.test(u)), 8);
        const ajax = uniq([...html.matchAll(/(?:url|href|fetch\()\s*[:(]?\s*["']([^"']*(?:rate|price|gold|json|api|ashx|aspx|php)[^"']*)["']/gi)].map((m) => m[1]), 10);
        const nums = [...text.matchAll(/(?:\d{1,2},\d{2},\d{3}|\b\d{5,6}\b)/g)].slice(0, 6).map((m) => text.slice(Math.max(0, m.index! - 30), m.index! + 20));
        return { name: 'IBJA rates (gold/silver benchmark)', ok: res.ok && parsed.startsWith('{') && !parsed.includes('not found'), status: res.status, ms: Date.now() - t0, sample: `parsed=${parsed}; html ${html.length}b; ids=${JSON.stringify(ids)}; scripts=${JSON.stringify(scripts)}; ajax=${JSON.stringify(ajax)}; numbers=${JSON.stringify(nums)}; gold-text=${JSON.stringify(i >= 0 ? text.slice(Math.max(0, i - 30), i + 120) : '')}` };
      } catch (e) { return { name: 'IBJA rates (gold/silver benchmark)', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    (async () => {
      const t0 = Date.now();
      try { const text = await fetchAmfiText(); const { rows, skipped } = parseNavAllFull(text); return { name: 'AMFI NAVAll (fetch + parse)', ok: rows.length > 1000, status: 200, ms: Date.now() - t0, sample: `${rows.length} schemes parsed, ${skipped} skipped, ${text.length} bytes; newest date ${rows.map((r) => r.date).sort().at(-1) ?? 'n/a'}; starts: ${JSON.stringify(text.slice(0, 100))}` }; }
      catch (e) { return { name: 'AMFI NAVAll (fetch + parse)', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    (async () => {
      const t0 = Date.now();
      try {
        const sess = await yahooSession();
        const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?range=1mo&interval=1d&crumb=${encodeURIComponent(sess.crumb)}`, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36', cookie: sess.cookie }, signal: AbortSignal.timeout(10_000), cache: 'no-store' });
        return { name: 'Yahoo chart (cookie+crumb) — history/sparklines', ok: res.ok, status: res.status, ms: Date.now() - t0, sample: res.ok ? '' : (await res.text()).slice(0, 80) };
      } catch (e) { return { name: 'Yahoo chart (cookie+crumb) — history/sparklines', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    (async () => {
      const t0 = Date.now();
      try {
        const rows = await niftyIndicesWindow('NIFTY 50', Date.UTC(2001, 0, 1), Date.UTC(2001, 11, 31));
        return { name: 'NSE Indices history (older Nifty data)', ok: rows.length > 100, status: 200, ms: Date.now() - t0, sample: `${rows.length} rows for 2001${rows[0] ? `, first ${new Date(rows[0][0]).toISOString().slice(0, 10)}=${rows[0][1]}` : ''}` };
      } catch (e) { return { name: 'NSE Indices history (older Nifty data)', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    (async () => {
      // niftyindices.com ni site badlay hoy to aaj thi nava history endpoint ni jaankari male
      const t0 = Date.now();
      const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36';
      try {
        const base = 'https://www.niftyindices.com';
        const page = await (await fetch(`${base}/reports/historical-data`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(12_000), cache: 'no-store' })).text();
        const srcs = [...new Set([...page.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]))].filter((u) => !/googletag|gtag|jquery\.min|bootstrap|facebook|analytics/i.test(u)).slice(0, 10);
        const found = new Set<string>();
        const grep = (txt: string) => { for (const m of txt.matchAll(/["'`]([^"'`\s<>]{4,160})["'`]/g)) if (/histor|Backpage|\.aspx|\.ashx|\/api\//i.test(m[1]) && !/\.(css|png|jpg|svg|woff)/i.test(m[1])) found.add(m[1]); };
        grep(page);
        for (const src of srcs) {
          try { const u = new URL(src, base).toString(); const r = await fetch(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000), cache: 'no-store' }); if (r.ok) grep((await r.text()).slice(0, 900_000)); } catch { /* skip */ }
        }
        return { name: 'NSE Indices — endpoint discovery', ok: found.size > 0, status: 200, ms: Date.now() - t0, sample: `scripts=${JSON.stringify(srcs.map((x) => x.slice(0, 70)))}; endpoints=${JSON.stringify([...found].slice(0, 20))}` };
      } catch (e) { return { name: 'NSE Indices — endpoint discovery', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    (async () => {
      // Calendar source (faireconomy) 5 min ma 1 request j aape; etle site no cache vaaparie (direct hit karie to 429 aave)
      const t0 = Date.now();
      try { const c = await getCalendar(); return { name: 'Economic calendar (via site cache)', ok: c.events.length > 0, status: 200, ms: Date.now() - t0, sample: `${c.events.length} events${c.stale ? ' (STALE: last fetch failed)' : ''}` }; }
      catch (e) { return { name: 'Economic calendar (via site cache)', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    probeProvider('CoinGecko (crypto)', fetchCoinGecko),
    probeProvider('Binance (crypto price + history)', fetchBinance),
    probeProvider('NSE Indices live (official, no cookie)', fetchNiftyLive),
    probeProvider('NSE India (Indian indices)', fetchNse),
    probeProvider('CNBC (global indices/commodities)', fetchCnbc),
    probeProvider('Yahoo batch quote (cookie+crumb)', fetchYahooBatch),
    ...TESTS.map(probe),
  ]));
  return Response.json({ checkedAt: at, node: process.version, results: value }, { headers: { 'Cache-Control': 'no-store' } });
}
