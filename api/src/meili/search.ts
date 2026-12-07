import { DB } from '../db';
import { withGroupInfo, JOB_FLAG_COLUMNS } from '../groups';
import { payCond, noticeCond } from '../search/pay';
import { citiesCond, locationPattern } from '../search/rank';
import { companyPrefixKeys } from '../companyName';
import { loadCompanyIndex, type JobSearch, type SearchResult } from '../app';
import type { MeiliClient } from './client';
import { buildMeiliFilter, buildMeiliQuery } from './filter';
import { shapeFacets } from '../search/facets';
import { regionPredicate } from '../region';

export const EXCERPT_CHARS = 240;

export const CARD_META = `jsonb_strip_nulls(jsonb_build_object(${[
  'seniority', 'yoe_min', 'yoe_max', 'salary_min', 'salary_max', 'currency', 'salary_period', 'notice_period_days',
  'requirements_summary', 'tech_stack', 'required_skills', 'remote_policy', 'cities', 'site_fields',
].map((k) => `'${k}', m.structured_metadata->'${k}'`).join(', ')}))`;

/** Meilisearch window per post-filter round, and how many rounds before giving up on filling a page. */
const POSTFILTER_ROUNDS = 4;
const POSTFILTER_MAX_WINDOW = 1000;
/** sort=recent with text: Meilisearch ranks `sort` only after relevance, so take the relevant pool and date-sort it here. */
const RECENT_POOL = 1000;
type RecentHit = {
  id: string;
  posted?: number;
  _rankingScore?: number;
  _rankingScoreDetails?: { exactness?: { matchType?: string; matchingWords?: number; maxMatchingWords?: number } };
};
type MeiliHits = Awaited<ReturnType<typeof MeiliClient.prototype.search<RecentHit>>>;
/** A hit whose query words all match whole words somewhere (not only as a prefix: `cred` in `credit`). Relevance ranks prefix hits
 * after exact ones, but a date sort would interleave them, so they leave the pool. No details (older Meilisearch): kept. */
export const exactWordsHit = (h: RecentHit) => {
  const e = h._rankingScoreDetails?.exactness;
  return !e || e.matchType !== 'noExactMatch' || (e.matchingWords ?? 0) >= (e.maxMatchingWords ?? 1);
};

export function resolveMeiliTargets(
  client: Pick<MeiliClient, 'index' | 'globalIndex'>,
  countries: readonly string[] = [],
  indexOverride?: string
): { index: string; countries: string[]; nullCountryIsIndia: boolean }[] {
  const inIdx = process.env.MEILI_SEARCH_INDEX || client.index;
  const envGlobal = process.env.MEILI_GLOBAL_INDEX || process.env.MEILI_WORLD_INDEX;
  const globalIdx = envGlobal || client.globalIndex || inIdx;

  if (indexOverride) {
    return [{
      index: indexOverride,
      countries: [...countries],
      nullCountryIsIndia: indexOverride === inIdx && (countries.length === 0 || countries.includes('IN')),
    }];
  }
  if (countries.length > 0 && countries.every((c) => c === 'IN')) {
    return [{ index: inIdx, countries: ['IN'], nullCountryIsIndia: true }];
  }
  if (countries.length > 0 && !countries.includes('IN')) {
    return [{ index: globalIdx, countries: [...countries], nullCountryIsIndia: false }];
  }
  if (inIdx === globalIdx) {
    return [{ index: inIdx, countries: [...countries], nullCountryIsIndia: countries.includes('IN') }];
  }
  if (countries.length > 0) {
    // Mixed query including IN and non-IN countries: narrow each index to its scope.
    const nonIn = countries.filter((c) => c !== 'IN');
    return [
      { index: inIdx, countries: ['IN'], nullCountryIsIndia: true },
      { index: globalIdx, countries: nonIn, nullCountryIsIndia: false },
    ];
  }
  // Worldwide (no country filter): federate across India + global indexes.
  return [
    { index: inIdx, countries: [], nullCountryIsIndia: false },
    { index: globalIdx, countries: [], nullCountryIsIndia: false },
  ];
}

function mergeFacetDistributions(
  responses: MeiliHits[]
): Record<string, Record<string, number>> | undefined {
  let hasAny = false;
  const merged: Record<string, Record<string, number>> = {};
  for (const res of responses) {
    if (!res.facetDistribution) continue;
    for (const [facet, counts] of Object.entries(res.facetDistribution)) {
      hasAny = true;
      const bucket = (merged[facet] ??= {});
      for (const [k, v] of Object.entries(counts)) {
        bucket[k] = (bucket[k] ?? 0) + v;
      }
    }
  }
  return hasAny ? merged : undefined;
}

export async function meiliSearchJobs(
  client: MeiliClient,
  search: JobSearch,
  dbReader = DB,
  indexOverride?: string
): Promise<SearchResult> {
  const { limit, offset, sort, includeExcerpt = false, pref = {} } = search;
  const q = buildMeiliQuery(search);
  const { nlf = {}, atsProvider, city } = search;
  const includeUnstated = search.includeUnstated !== false;

  // `company=` is exact key OR name prefix (as jobFilter); Meilisearch has no prefix filter, so list the matching keys.
  let companyKeys: string[] | undefined;
  if (search.company?.trim()) {
    try {
      companyKeys = companyPrefixKeys((await loadCompanyIndex()).companies.map((c) => c.name), search.company);
    } catch { /* exact key only */ }
  }
  // Named cities admit jobs with no cities yet; Postgres then applies the location-text arm (citiesCond).
  const cityText = Boolean(nlf.cities?.some((c) => c !== 'No city listed')) && !nlf.cities!.includes('No city listed');
  const targets = resolveMeiliTargets(client, search.countries, indexOverride);
  // With text, the Meilisearch `sort` rule only breaks relevance ties (it cannot move earlier without undoing the CRED exactness fix).
  const byDate = sort === 'recent' && q.trim() !== '';
  const sortParam = sort === 'recent' && !byDate ? ['posted:desc'] : [];
  const matchingStrategy: 'all' | 'last' = search.hasOr ? 'last' : 'all';
  let pool: string[] | undefined, poolHits = 0;

  // Leftover Postgres filters that cannot live in Meilisearch
  const leftoverWhere: string[] = [];
  const leftoverParams: any[] = [];

  if (nlf.salary_lpa_min !== undefined || nlf.salary_lpa_max !== undefined) {
    const pay = payCond(nlf.salary_lpa_min, nlf.salary_lpa_max, includeUnstated);
    leftoverWhere.push(pay.sql);
    leftoverParams.push(...pay.params);
  }
  if (nlf.notice_max_days !== undefined) {
    const n = noticeCond(nlf.notice_max_days, includeUnstated);
    leftoverWhere.push(n.sql);
    leftoverParams.push(...n.params);
  }
  if (atsProvider) {
    leftoverWhere.push('m.ats_provider = ?');
    leftoverParams.push(atsProvider);
  }
  if (city) {
    leftoverWhere.push(`(m.location ~* ? OR (m.workplace_type = 'remote' AND m.location IS NULL))`);
    leftoverParams.push(locationPattern(city));
  }
  if (cityText) {
    const c = citiesCond(nlf.cities!, Boolean(nlf.remote && !nlf.workplace));
    leftoverWhere.push(c.sql.replace(/\b(cities|location|workplace_type)\b/g, 'm.$1'));
    leftoverParams.push(...c.params);
  }

  const hasLeftover = leftoverWhere.length > 0;
  // With post-filters, scan Meilisearch in windows until the page (plus one row, for has_more) is filled or the hits run out.
  const need = offset + limit + 1;
  const window = hasLeftover ? Math.min(POSTFILTER_MAX_WINDOW, Math.max(need * 3, 100)) : limit + 1;

  const askSector = offset === 0 && (
    (search.qTerms && search.qTerms.length > 0) ||
    (search.softTerms && search.softTerms.length > 0) ||
    (search.sector && search.sector.length > 0)
  );
  // Opt-in (`facets=`), first page only: each facet is one more count pass over the matches, so only what was asked for.
  const facetNames = [...new Set([...(askSector ? ['sector'] : []), ...(offset === 0 ? search.facets ?? [] : [])])];

  const regionCond = regionPredicate('m', search.countries);
  const excerptCols = includeExcerpt
    ? `LEFT(COALESCE(m.cleaned_description, m.raw_description), ${EXCERPT_CHARS}) AS excerpt, m.structured_metadata`
    : `${CARD_META} AS structured_metadata`;
  const hydrate = async (ids: string[]) => {
    let hydrateSql = `
    SELECT m.id, m.group_id, m.company, m.title, m.location, m.workplace_type, m.country_code, m.employment_type,
           COALESCE(m.apply_url, m.url) AS url, COALESCE(m.posted_at, m.created_at) AS posted_at, ${JOB_FLAG_COLUMNS('m.')}, ${excerptCols}
    FROM jobs m
    WHERE m.id = ANY(?::uuid[])${regionCond ? ` AND ${regionCond}` : ''}${indexOverride ? " AND m.status = 'active' AND m.is_flagged = false AND m.hidden_reason IS NULL" : ''}
  `;
    const hydrateParams: any[] = [ids];
    if (hasLeftover) {
      hydrateSql += ` AND ${leftoverWhere.join(' AND ')}`;
      hydrateParams.push(...leftoverParams);
    }
    const dbRes = await dbReader.read(hydrateSql).bind(...hydrateParams).all();
    const cardById = new Map<string, any>(dbRes.results.map((r: any) => [r.id, r]));
    // Preserve candidate ordering!
    return ids.map((id) => cardById.get(id)).filter(Boolean);
  };

  if (targets.length === 1) {
    const t = targets[0];
    const filter = buildMeiliFilter(
      { ...search, countries: t.countries },
      { nullCountryIsIndia: t.nullCountryIsIndia, cityTextFallback: cityText, companyKeys }
    );
    let firstRes: MeiliHits | null = null;
    let kept: any[] = [];
    let scanned = 0;
    let exhausted = false;
    for (let round = 0; round < (hasLeftover ? POSTFILTER_ROUNDS : 1); round++) {
      const start = hasLeftover ? scanned : offset;
      const fetched = byDate && round > 0 ? undefined : await client.search<RecentHit>(t.index, {
        q,
        filter: filter || undefined,
        sort: sortParam.length ? sortParam : undefined,
        limit: byDate ? RECENT_POOL : window,
        offset: byDate ? 0 : start,
        attributesToRetrieve: byDate ? ['id', 'posted'] : ['id'],
        matchingStrategy,
        showRankingScoreDetails: byDate || undefined,
        facets: round === 0 && facetNames.length ? facetNames : undefined,
        attributesToSearchOn: search.titleOnly ? ['title'] : undefined,
      });
      if (byDate && fetched) poolHits = fetched.hits.length;
      if (byDate && fetched) pool = fetched.hits.filter(exactWordsHit).sort((a, b) => (b.posted ?? 0) - (a.posted ?? 0)).map((h) => h.id);
      const res: MeiliHits = fetched ?? firstRes!;
      firstRes ??= res;
      const ids = byDate ? pool!.slice(start, start + window) : res.hits.map((h) => h.id);
      scanned += ids.length;
      if (ids.length) kept.push(...(await hydrate(ids)));
      exhausted = ids.length < window || (!byDate && res.estimatedTotalHits !== undefined && scanned >= res.estimatedTotalHits);
      if (exhausted || kept.length >= need) break;
    }
    const meiliRes = firstRes!;

    const shaped = shapeFacets(meiliRes.facetDistribution, facetNames);
    const facets = Object.keys(shaped).length ? { facets: shaped } : {};

    if (scanned === 0) {
      return {
        rows: [],
        total: 0,
        total_estimated: true,
        search_ms: meiliRes.processingTimeMs,
        search: {
          mode: 'none',
          terms: [],
          expanded: [],
          suggestions: [],
        },
        ...facets,
      };
    }

    const orderedRows = hasLeftover ? kept.slice(offset, offset + limit + 1) : kept;
    const rows = await withGroupInfo(orderedRows, pref);
    const meiliCount = meiliRes.estimatedTotalHits ?? meiliRes.totalHits ?? rows.length;
    const meiliTotal = !byDate ? meiliCount : poolHits < RECENT_POOL ? pool!.length : Math.max(pool!.length, Math.round(meiliCount * (pool!.length / poolHits)));
    const total = !hasLeftover ? meiliTotal : exhausted ? kept.length : Math.max(kept.length, Math.round(meiliTotal * (kept.length / scanned)));

    return {
      rows,
      total,
      ...(!hasLeftover || !exhausted ? { total_estimated: true } : {}),
      ...(byDate ? { depth: pool!.length } : {}),
      search_ms: meiliRes.processingTimeMs,
      search: {
        mode: rows.length > 0 ? 'all' : 'none',
        terms: [],
        expanded: [],
        suggestions: [],
      },
      ...facets,
    };
  }

  // Federated search across multiple indexes (jobs_in + jobs_global)
  const fedWindow = Math.min(POSTFILTER_MAX_WINDOW, Math.max(need * (hasLeftover ? 3 : 1), byDate ? RECENT_POOL : 50));
  const responses = await Promise.all(
    targets.map((t) => {
      const f = buildMeiliFilter(
        { ...search, countries: t.countries },
        { nullCountryIsIndia: t.nullCountryIsIndia, cityTextFallback: cityText, companyKeys }
      );
      return client.search<RecentHit>(t.index, {
        q,
        filter: f || undefined,
        sort: sortParam.length ? sortParam : undefined,
        limit: byDate ? RECENT_POOL : fedWindow,
        offset: 0,
        attributesToRetrieve: ['id', 'posted'],
        matchingStrategy,
        showRankingScore: true,
        showRankingScoreDetails: byDate || undefined,
        facets: facetNames.length ? facetNames : undefined,
        attributesToSearchOn: search.titleOnly ? ['title'] : undefined,
      });
    })
  );

  const combinedRaw = responses.flatMap((r) => r.hits);
  const rawCount = combinedRaw.length;
  const deduped = new Map<string, RecentHit>();
  for (const h of combinedRaw) {
    if (byDate && !exactWordsHit(h)) continue;
    const prev = deduped.get(h.id);
    if (!prev || (h._rankingScore ?? 0) > (prev._rankingScore ?? 0)) {
      deduped.set(h.id, h);
    }
  }

  const merged = Array.from(deduped.values()).sort((a, b) => {
    if (sort === 'recent') return (b.posted ?? 0) - (a.posted ?? 0);
    const scoreDiff = (b._rankingScore ?? 0) - (a._rankingScore ?? 0);
    if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
    return (b.posted ?? 0) - (a.posted ?? 0);
  });

  const mergedIds = merged.map((h) => h.id);
  const searchMs = Math.max(0, ...responses.map((r) => r.processingTimeMs ?? 0));
  const mergedDist = mergeFacetDistributions(responses);
  const shaped = shapeFacets(mergedDist, facetNames);
  const facets = Object.keys(shaped).length ? { facets: shaped } : {};

  if (mergedIds.length === 0) {
    return {
      rows: [],
      total: 0,
      total_estimated: true,
      search_ms: searchMs,
      search: {
        mode: 'none',
        terms: [],
        expanded: [],
        suggestions: [],
      },
      ...facets,
    };
  }

  let kept: any[] = [];
  let scanned = 0;
  let exhausted = false;
  if (hasLeftover) {
    for (let pos = 0; pos < mergedIds.length && kept.length < need; pos += 100) {
      const slice = mergedIds.slice(pos, pos + 100);
      scanned += slice.length;
      if (slice.length) kept.push(...(await hydrate(slice)));
    }
    exhausted = scanned >= mergedIds.length && responses.every((r) => (r.hits.length < (byDate ? RECENT_POOL : fedWindow)));
  } else {
    const slice = mergedIds.slice(offset, offset + limit + 1);
    scanned = slice.length;
    kept = slice.length ? await hydrate(slice) : [];
    exhausted = responses.every((r) => r.hits.length < fedWindow);
  }

  const orderedRows = hasLeftover ? kept.slice(offset, offset + limit + 1) : kept;
  const rows = await withGroupInfo(orderedRows, pref);
  const sumEstimate = responses.reduce((sum, r) => sum + (r.estimatedTotalHits ?? r.totalHits ?? r.hits.length), 0);
  const meiliTotal = !byDate
    ? sumEstimate
    : rawCount < RECENT_POOL ? mergedIds.length : Math.max(mergedIds.length, Math.round(sumEstimate * (mergedIds.length / Math.max(rawCount, 1))));
  const total = !hasLeftover ? meiliTotal : exhausted ? kept.length : Math.max(kept.length, Math.round(meiliTotal * (kept.length / Math.max(scanned, 1))));

  return {
    rows,
    total,
    ...(!hasLeftover || !exhausted ? { total_estimated: true } : {}),
    ...(byDate ? { depth: mergedIds.length } : {}),
    search_ms: searchMs,
    search: {
      mode: rows.length > 0 ? 'all' : 'none',
      terms: [],
      expanded: [],
      suggestions: [],
    },
    ...facets,
  };
}
