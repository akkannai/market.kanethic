import { cached } from '@/lib/cache';
import { fetchBinance, fetchCoinGecko } from '@/lib/crypto';
import { parseIbja } from '@/lib/ibja';
import { FEEDS } from '@/lib/rss';
import { fetchAmfiText } from '@/lib/mf/jobs';
import { parseNavAllFull } from '@/lib/mf/classify';
import { fetchCnbc, fetchNse, fetchYahooBatch, type Batch } from '@/lib/providers';

export const dynamic = 'force-dynamic';

// Server thi dara upstream ne test kare: kaya host chale che, kayo block che (HTTP code / error).
const TESTS: [string, string][] = [
  ['Yahoo query1 (indices/FX)', 'https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?range=1d&interval=5m'],
  ['Yahoo query2', 'https://query2.finance.yahoo.com/v8/finance/chart/USDINR%3DX?range=1d&interval=5m'],
  ['Stooq (fallback)', 'https://stooq.com/q/d/l/?s=%5Espx&i=d'],
  ['ECB / Frankfurter (FX fallback)', 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR'],
  ['mfapi.in', 'https://api.mfapi.in/mf/search?q=flexi'],
  ...FEEDS.map((f): [string, string] => [`RSS: ${f.name}`, f.url]),
  ['Economic calendar', 'https://nfs.faireconomy.media/ff_calendar_thisweek.json'],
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
    return { name, ok: true, status: 200, ms: Date.now() - t0, sample: `${b.size} instruments, e.g. ${id}=${q.price}` };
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
        return { name: 'IBJA rates (gold/silver benchmark)', ok: res.ok && parsed.startsWith('{') && !parsed.includes('not found'), status: res.status, ms: Date.now() - t0, sample: `parsed=${parsed}; html ${html.length} bytes, text ${text.length}; around gold: ${JSON.stringify(i >= 0 ? text.slice(Math.max(0, i - 60), i + 260) : text.slice(0, 260))}` };
      } catch (e) { return { name: 'IBJA rates (gold/silver benchmark)', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    (async () => {
      const t0 = Date.now();
      try { const text = await fetchAmfiText(); const { rows, skipped } = parseNavAllFull(text); return { name: 'AMFI NAVAll (fetch + parse)', ok: rows.length > 1000, status: 200, ms: Date.now() - t0, sample: `${rows.length} schemes parsed, ${skipped} skipped, ${text.length} bytes; newest date ${rows.map((r) => r.date).sort().at(-1) ?? 'n/a'}; starts: ${JSON.stringify(text.slice(0, 100))}` }; }
      catch (e) { return { name: 'AMFI NAVAll (fetch + parse)', ok: false, status: 0, ms: Date.now() - t0, sample: e instanceof Error ? e.message : String(e) }; }
    })(),
    probeProvider('CoinGecko (crypto)', fetchCoinGecko),
    probeProvider('Binance (crypto price + history)', fetchBinance),
    probeProvider('NSE India (Indian indices)', fetchNse),
    probeProvider('CNBC (global indices/commodities)', fetchCnbc),
    probeProvider('Yahoo batch quote (cookie+crumb)', fetchYahooBatch),
    ...TESTS.map(probe),
  ]));
  return Response.json({ checkedAt: at, node: process.version, results: value }, { headers: { 'Cache-Control': 'no-store' } });
}
