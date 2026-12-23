import { cached } from './cache.ts';
import { recordError, recordOk } from './health.ts';

// IBJA (India Bullion & Jewellers Association) benchmark rate: Gold 999 (24K) per 10 g, Silver 999 per kg. GST vagar.
// Published AM/PM — live nathi. Aano upyog calibration tarike thay che: live parity bhav ni level IBJA sathe match karay che.
export type Ibja = { gold?: number; silver?: number };

const NUM = /\d{1,3}(?:,\d{2,3})+|\d{5,7}/g;
const plain = (html: string) => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

/**
 * ibjarates.com homepage ni text: (1) "999 Purity 12364 (1 Gram)" = latest per-gram rate, (2) rates table:
 * "... Platinum 999 22/12/2026 123539 123044 113162 92654 72270 <silver> ..." = Gold 999/995/916/750/585, Silver 999 (per kg).
 * Gold = carousel per-gram x 10 (latest); Silver = table row jenu gold999 carousel ni sauthi nazdik hoy.
 */
export function parseIbja(html: string): Ibja {
  const text = plain(html);
  const rows = [...text.matchAll(/(\d{1,2}\/\d{1,2}\/\d{4})\s+((?:\d{4,7}(?:\.\d+)?\s+){5,9})/g)].map((m) => ({ date: m[1], n: m[2].trim().split(/\s+/).map(Number) }))
    .filter((r) => r.n.length >= 5 && r.n[0] >= 20_000 && r.n[0] <= 1_000_000);
  const g = /999\s*Purity\s*(\d{4,6}(?:\.\d+)?)\s*\(\s*1\s*Gram\s*\)/i.exec(text);
  const perGram = g ? Number(g[1]) * 10 : undefined;
  let gold = perGram && perGram >= 20_000 && perGram <= 1_000_000 ? perGram : undefined;
  let row = rows[0];
  if (rows.length && gold) row = rows.reduce((best, r) => (Math.abs(r.n[0] - gold!) < Math.abs(best.n[0] - gold!) ? r : best), rows[0]);
  if (!gold && row) gold = row.n[0];
  let silver = row && row.n.length >= 6 && row.n[5] >= 20_000 && row.n[5] <= 5_000_000 ? row.n[5] : undefined;
  if (gold === undefined && silver === undefined) return parseIbjaLabels(text);
  return { gold, silver };
}

/** Juno rit: "Gold 999 <rate> <rate>" labels pachhi no number (backup) */
function parseIbjaLabels(text: string): Ibja {
  const pick = (label: RegExp, min: number, max: number): number | undefined => {
    const m = label.exec(text);
    if (!m) return undefined;
    const rest = text.slice(m.index + m[0].length);
    const stop = rest.search(/(?:Gold|Silver|Platinum)\s*(?:\d|\()/i);
    const seg = stop >= 0 ? rest.slice(0, stop) : rest.slice(0, 200);
    const nums = (seg.match(NUM) ?? []).map((n) => Number(n.replace(/,/g, ''))).filter((n) => n >= min && n <= max).slice(0, 2);
    return nums.length ? nums[nums.length - 1] : undefined;
  };
  const out: Ibja = { gold: pick(/Gold\s*999(?!\d)/i, 20_000, 1_000_000), silver: pick(/Silver\s*999(?!\d)/i, 20_000, 5_000_000) };
  if (out.gold === undefined && out.silver === undefined) throw new Error('IBJA rates not found in page');
  return out;
}

export async function getIbja(): Promise<Ibja & { at: number }> {
  const { value, at } = await cached('ibja', 20 * 60_000, async () => {
    let last: unknown;
    for (const url of ['https://ibjarates.com/', 'https://www.ibjarates.com/']) {
      try {
        const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', accept: 'text/html,*/*', 'accept-language': 'en-IN,en;q=0.9' }, signal: AbortSignal.timeout(Number(process.env.UPSTREAM_TIMEOUT_MS) || 8000), cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const r = parseIbja(await res.text());
        recordOk('IBJA rates');
        return r;
      } catch (e) {
        last = e;
      }
    }
    recordError('IBJA rates', last);
    throw last;
  });
  return { ...value, at };
}

// Calibration: IBJA rate navo aave (badlay) tyare k = IBJA / parity(aaje) lock karvo. Pachhi live bhav = parity(live) x k,
// etle level IBJA jevo ane movement live gold / USDINR thi. (Server mid-day restart thay to k thodo (~gold na divas na move jetlo) ochho-vadhto hoi shake.)
const captured: { gold?: { rate: number; k: number }; silver?: { rate: number; k: number } } = {};
/** IBJA / parity sensible range (duty + premium): 1.00 – 1.30. Bahar hoy to parse/data khotu gani ignore. */
export const plausibleK = (k: number) => Number.isFinite(k) && k >= 1 && k <= 1.3;

export function calibrate(metal: 'gold' | 'silver', ibjaRate: number | undefined, parityNow: number): number | null {
  if (ibjaRate && parityNow > 0) {
    const c = captured[metal];
    if (!c || c.rate !== ibjaRate) {
      const k = ibjaRate / parityNow;
      if (plausibleK(k)) captured[metal] = { rate: ibjaRate, k };
    }
  }
  return captured[metal]?.k ?? null;
}
export const getCalibration = (metal: 'gold' | 'silver') => captured[metal]?.k ?? null;
export const capturedRate = (metal: 'gold' | 'silver') => captured[metal]?.rate ?? null;
export const _resetCalibration = () => { delete captured.gold; delete captured.silver; };
