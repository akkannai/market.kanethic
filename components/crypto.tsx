'use client';
import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { useMemo } from 'react';
import { ofGroup, type Instrument } from '@/lib/instruments';
import type { Quote } from '@/lib/quotes';
import { istTime, nf, pctText } from '@/lib/format';
import { useT } from './lang';
import { useQuotes } from './providers';
import { PageHead } from './sections';
import { Panel, Skel, Spark, StarButton, dir } from './ui';

export const compactUsd = (n: number | null | undefined) => {
  if (n == null) return '—';
  const abs = Math.abs(n);
  const [v, u] = abs >= 1e12 ? [n / 1e12, 'T'] : abs >= 1e9 ? [n / 1e9, 'B'] : abs >= 1e6 ? [n / 1e6, 'M'] : [n, ''];
  return `$${v.toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : 2 })}${u}`;
};
export const inrOf = (usd: number, usdinr: number | undefined) => (usdinr ? usd * usdinr : null);
export const inrText = (v: number) => `₹${v.toLocaleString('en-IN', { maximumFractionDigits: v >= 100 ? 0 : v >= 1 ? 2 : 4 })}`;

export function CryptoDisclaimer({ compact = false }: { compact?: boolean }) {
  const t = useT();
  return (
    <div className="disclaimer-box" role="note">
      <AlertTriangle size={18} aria-hidden />
      <p>
        <b>{t('Crypto assets are unregulated and highly volatile.')}</b> {t('Kanethic does not deal in, advise on or distribute crypto assets. For information only.')}
        {!compact && ` ${t('Prices are market references, not offers to buy or sell. You may lose all the money you put in.')}`}
      </p>
    </div>
  );
}

export function CryptoPage() {
  const t = useT();
  const { quotes, loading, updated } = useQuotes();
  const usdinr = quotes['usdinr']?.price;
  const rows = useMemo(
    () => ofGroup('crypto').map((i) => ({ i, q: quotes[i.id] as Quote | undefined })).sort((a, b) => (a.q?.extra?.rank ?? 99) - (b.q?.extra?.rank ?? 99)),
    [quotes],
  );
  const sources = [...new Set(rows.map((r) => r.q?.source).filter(Boolean))].join(', ');
  return (
    <>
      <PageHead title="Crypto" sub="Prices of large crypto assets — market information only." />
      <CryptoDisclaimer />
      <Panel title="Top crypto assets" sub={`${t('Sources')}: ${sources || '—'}${updated ? ` · ${t('Updated')} ${istTime(updated)} IST` : ''}`}>
        <div className="table-wrap">
          <table className="tbl crypto-tbl">
            <thead>
              <tr>
                <th>#</th><th>{t('Coin')}</th><th className="r">{t('Price (USD)')}</th><th className="r hide-sm">{t('Price (₹, approx)')}</th><th className="r">24h</th>
                <th className="r hide-sm">7d</th><th className="r hide-sm">{t('Market cap')}</th><th className="r hide-sm">{t('24h volume')}</th><th className="hide-sm">7d</th><th aria-label="Watchlist" />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ i, q }, n) => <Row key={i.id} inst={i} q={q} n={n + 1} usdinr={usdinr} loading={loading} />)}
            </tbody>
          </table>
        </div>
      </Panel>
      <p className="note"><span>{t('₹ price = USD price × the USD/INR reference rate. Prices on Indian exchanges differ (premium, fees, TDS). USD price is for the largest global markets (CoinGecko, cross-checked with Binance where available).')}</span></p>
      <CryptoDisclaimer compact />
    </>
  );
}

function Row({ inst, q, n, usdinr, loading }: { inst: Instrument; q?: Quote; n: number; usdinr?: number; loading: boolean }) {
  const inr = q ? inrOf(q.price, usdinr) : null;
  const d7 = q?.extra?.chg7d ?? null;
  return (
    <tr>
      <td className="muted num" title={q?.extra?.rank ? `CoinGecko market-cap rank #${q.extra.rank}` : undefined}>{n}</td>
      <td>
        <Link href={`/instrument/${inst.id}`} className="name">{inst.name}</Link>
        <span className="sub">{inst.id.toUpperCase()}{q && q.agree === 'ok' ? ' · ✓ cross-checked' : ''}</span>
      </td>
      <td className="r"><strong className="num">{q ? `$${nf(q.price, inst.dp)}` : loading ? <Skel w={70} /> : '—'}</strong>{inr !== null && <span className="sub r only-sm">≈ {inrText(inr)}</span>}</td>
      <td className="r num hide-sm">{inr !== null ? inrText(inr) : <span className="muted">—</span>}</td>
      <td className={`r num ${dir(q?.pct)}`}>{q?.pct != null ? pctText(q.pct) : <span className="muted">—</span>}</td>
      <td className={`r num hide-sm ${dir(d7)}`}>{d7 !== null ? pctText(d7) : <span className="muted">—</span>}</td>
      <td className="r num hide-sm">{compactUsd(q?.extra?.mcap)}</td>
      <td className="r num hide-sm">{compactUsd(q?.extra?.vol)}</td>
      <td className="hide-sm">{q && <Spark data={q.spark} tone={d7 !== null ? dir(d7) : dir(q.pct)} />}</td>
      <td className="star-cell"><StarButton id={inst.id} /></td>
    </tr>
  );
}
