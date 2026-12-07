import { MarketTabs } from '../../components/MarketTabs';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { X } from 'lucide-react';
import { Page, PageHeader } from '../../components/ui/page';
import { Skeleton } from '../../components/ui/skeleton';
import { CompaniesHiring } from '../Stats';
import { Bars } from '../../components/Bars';
import { ServiceUnavailable } from '../../components/ServiceUnavailable';
import { fetchExplore } from '../../lib/statsApi';
import { FACETS, countryName, facetParams, jobsLink, label, nf, toggleFilter, type Explore, type Facet } from '../../lib/stats';

const TITLES: Record<Facet, string> = { country: 'Country', city: 'City', category: 'Category', skill: 'Skill', seniority: 'Seniority', work_mode: 'Work mode', experience: 'Experience' };

/** Job market explorer: the URL holds the filters, the API returns the total and every facet's counts for them. */
export function Analytics() {
  const [sp, setSp] = useSearchParams();
  const filters = useMemo(() => facetParams(sp), [sp]);
  const key = filters.toString();
  const [data, setData] = useState<Explore | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);

  // Debounced: quick successive clicks make one request.
  useEffect(() => {
    const ctl = new AbortController();
    setFailed(false);
    const t = setTimeout(() => {
      fetchExplore(new URLSearchParams(key), ctl.signal).then(setData).catch((e) => { if (!ctl.signal.aborted) { setFailed(true); setData(null); void e; } });
    }, 250);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [key, tries]);

  const toggle = (f: Facet, v: string) => setSp(toggleFilter(filters, f, v), { replace: true });
  const chips = FACETS.flatMap((f) => filters.getAll(f).map((v) => ({ f, v })));
  const degraded = !failed && data && (data.degraded || data.total == null || !data.facets);
  const loading = !failed && !data;

  return (
    <Page width="wide">
      <MarketTabs />
      <PageHeader title="Job market explorer" description="Open jobs by city, skill, category and more. Click a value to narrow the numbers." />

      {!failed && (
        <div className="flex flex-wrap items-end gap-x-6 gap-y-2" aria-live="polite">
          {loading ? <Skeleton className="h-14 w-56" /> : (
            <p className="text-5xl font-semibold tabular-nums tracking-tight sm:text-6xl">{data?.total != null ? nf.format(data.total) : '—'}</p>
          )}
          <p className="pb-1 text-muted-foreground">{chips.length ? 'open jobs match' : 'open jobs'}</p>
          {!!chips.length && <Link to={jobsLink(filters)} className="mb-1 ml-auto rounded-sm bg-primary px-3 py-2 text-sm font-medium text-primary-foreground max-lg:min-h-11">See these jobs</Link>}
        </div>
      )}

      {!!chips.length && !failed && (
        <div className="mt-4 flex flex-wrap gap-2">
          {chips.map(({ f, v }) => (
            <button key={f + v} type="button" onClick={() => toggle(f, v)} aria-label={`Remove ${TITLES[f]} filter ${v}`} className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted px-3 py-1 text-sm max-lg:min-h-11">
              <span className="text-muted-foreground">{TITLES[f]}:</span> {f === 'work_mode' || f === 'seniority' || f === 'category' ? label(v) : f === 'country' ? countryName(v) : v} <X className="size-3.5" aria-hidden="true" />
            </button>
          ))}
          <button type="button" onClick={() => setSp(new URLSearchParams(), { replace: true })} className="px-2 text-sm text-muted-foreground underline underline-offset-4 max-lg:min-h-11">Clear all</button>
        </div>
      )}

      {failed && (
        <ServiceUnavailable
          className="mt-8"
          context="market data"
          onRetry={() => { setData(null); setTries((n) => n + 1); }}
        />
      )}
      {degraded && (
        <ServiceUnavailable
          className="mt-8"
          title="Live market counts are temporarily unavailable"
          body="Our analytics index is refreshing or temporarily busy. You can try again in a moment, or go straight to the job feed."
          onRetry={() => { setData(null); setTries((n) => n + 1); }}
        />
      )}

      {!failed && !degraded && (
        <div className="mt-8 grid gap-8 sm:grid-cols-2 xl:grid-cols-3">
          {FACETS.filter((f) => !data?.facets || data.facets[f]).map((f) => { // a snapshot from before a facet existed lacks it: hide the column until the next rollup
            const NONE = /^(no city listed|unknown)$/i; // the biggest bucket is 'not stated': keep it out of the ranking's top
            const rows = f === 'city' ? data?.facets?.[f]?.slice().sort((a, b) => +NONE.test(a.key) - +NONE.test(b.key)) : data?.facets?.[f];
            return (
              <section key={f} aria-labelledby={`facet-${f}`}>
                <h2 id={`facet-${f}`} className="mb-2 text-sm font-medium text-muted-foreground">{TITLES[f]}</h2>
                {!rows ? <div role="status" aria-label="Loading" className="space-y-2">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-8" />)}</div>
                  : rows.length ? <Bars show={f === 'city' ? (k) => (NONE.test(k) ? 'Location not specified' : k) : undefined} rows={rows.slice(0, 12)} selected={filters.getAll(f)} onPick={(v) => toggle(f, v)} pretty={f === 'work_mode' || f === 'seniority' || f === 'category'} country={f === 'country'} />
                  : <p className="text-sm text-muted-foreground">Nothing matches these filters.</p>}
              </section>
            );
          })}
        </div>
      )}

      {!failed && !chips.length && <section className="mt-10 max-w-xl"><CompaniesHiring /></section>}
    </Page>
  );
}
