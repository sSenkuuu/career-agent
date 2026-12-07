import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPool = vi.hoisted(() => ({ query: vi.fn(), on: vi.fn(), connect: vi.fn(), end: vi.fn() }));
const mockMeili = vi.hoisted(() => ({
  enabled: false,
  search: vi.fn(),
}));
const mockPlan = vi.hoisted(() => ({ plan: 'pro' }));
vi.mock('../src/db', () => ({ pool: mockPool, readPool: mockPool, bgPool: mockPool }));
vi.mock('../src/redis', () => ({ redis: { on: vi.fn(), status: 'ready', get: vi.fn(), set: vi.fn(), mget: vi.fn() }, checkRateLimit: vi.fn(async () => true), incrementCounter: vi.fn(async () => 0) }));
vi.mock('../src/saas/billing', () => ({ getSubscription: vi.fn(async () => ({ plan: mockPlan.plan })) }));
vi.mock('../src/saas/embed', () => ({ vectorReady: vi.fn(async () => false), profileHash: vi.fn(() => 'h1') }));
vi.mock('../src/meili', async () => {
  const actual = await vi.importActual<typeof import('../src/meili')>('../src/meili');
  return {
    ...actual,
    isMeiliEnabled: () => mockMeili.enabled,
    getMeiliClient: () => ({ index: 'jobs_in', globalIndex: 'jobs_global', search: mockMeili.search }),
  };
});

const baseProfile = { skills: [], excludes: [], target_roles: [], preferred_cities: [], country: 'IN' } as any;

describe('rankedPage (2-step BitmapAnd + Meili parallel)', () => {
  beforeEach(() => {
    mockPool.query.mockReset();
    mockMeili.search.mockReset();
    mockMeili.enabled = false;
    mockPlan.plan = 'pro';
  });

  it('deduplicates by group key, sorts, slices page, and returns total count', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockPool.query
      .mockResolvedValueOnce({
        rows: [
          { job_id: 'a1', est: 85, sim: 0.2, ai: null, shown: 85 },
          { job_id: 'a2', est: 80, sim: 0.9, ai: null, shown: 80 }, // same group as a1, lower shown
          { job_id: 'b', est: 78, sim: 0.5, ai: null, shown: 78 },
          { job_id: 'c', est: 75, sim: null, ai: 90, shown: 90 }, // AI scored ranks first in Best match
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'a1', gk: 'gA', posted_s: 1_700_000_000, tier: 1 },
          { id: 'a2', gk: 'gA', posted_s: 1_700_000_000, tier: 1 },
          { id: 'b', gk: 'gB', posted_s: 1_700_000_000, tier: 0 },
          { id: 'c', gk: 'gC', posted_s: 1_700_000_000, tier: 0 },
        ],
      });

    const r = await rankedPage('u', baseProfile, {} as any, 0, 2, 3);
    const jobsSql = String(mockPool.query.mock.calls[1][0]);
    expect(jobsSql).not.toMatch(/ANY\(ARRAY\(/);
    expect(jobsSql).toMatch(/j\.id = ANY\(\$1::uuid\[\]\)/);
    expect(jobsSql).toMatch(/LEFT JOIN company_tier t ON t\.company_key = lower\(btrim\(j\.company\)\)/);
    expect(r.total).toBe(3); // a1+a2 collapsed into gA -> 3 unique groups
    expect(r.ids).toEqual(['c', 'a1']);
    expect(r.has_more).toBe(true);
    expect(r.sims.get('a1')).toBe(0.2);
  });

  it('returns total 0 on empty first page and null on empty later page', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockPool.query.mockResolvedValue({ rows: [] });
    expect((await rankedPage('u', baseProfile, {} as any, 0, 20, 3)).total).toBe(0);
    expect((await rankedPage('u', baseProfile, {} as any, 40, 20, 3)).total).toBeNull();
  });

  it('normalizes comma-separated queries, runs Meili + scores in parallel, and intersects IDs before querying jobs', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockMeili.enabled = true;
    mockMeili.search.mockResolvedValueOnce({ hits: [{ id: 'j1' }, { id: 'j2' }, { id: 'j3' }] });
    mockPool.query
      .mockResolvedValueOnce({
        rows: [
          { job_id: 'j1', est: 82, sim: 0.8, ai: null, shown: 82 },
          { job_id: 'j2', est: 79, sim: null, ai: null, shown: 79 },
          // j3 not in user_rank_scores -> dropped in JS before touching jobs!
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'j1', gk: 'j1', posted_s: 1_700_000_000, tier: 0 },
          { id: 'j2', gk: 'j2', posted_s: 1_700_000_000, tier: 0 },
        ],
      });

    const res = await rankedPage('u', baseProfile, { q: 'Python ,docker', country: 'IN' } as any, 0, 20, 3);
    expect(res.ids).toEqual(['j1', 'j2']);
    expect(mockMeili.search).toHaveBeenCalledWith('jobs_in', expect.objectContaining({
      q: 'Python docker',
      matchingStrategy: 'all',
      filter: '(country = "IN" OR country IS NULL)',
      timeoutMs: 1500,
    }));
    // Jobs query only receives intersected ['j1', 'j2'] IDs
    expect(mockPool.query.mock.calls[1][1]?.[0]).toEqual(['j1', 'j2']);
  });

  it('short-circuits non-IN 0-hit Meili lookup without querying jobs, and falls back cleanly on IN 0-hit and US >= 5000 fallback', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockMeili.enabled = true;
    mockMeili.search.mockResolvedValueOnce({ hits: [] });
    mockPool.query.mockResolvedValueOnce({ rows: [{ job_id: 'j1', est: 80, sim: null, ai: null, shown: 80 }] });

    // Non-IN 0-hit short-circuits without hitting jobs table
    const usEmpty = await rankedPage('u', baseProfile, { q: 'Azure apim', country: 'US' } as any, 0, 20, 3);
    expect(usEmpty).toEqual({ ids: [], sims: new Map(), has_more: false, total: 0 });
    expect(mockPool.query).toHaveBeenCalledTimes(1);

    // Non-IN >= 5000 truncation fallback uses inline search_tsv IS NULL fallback (since non-IN partitions omit search_tsv)
    mockPool.query.mockReset();
    mockMeili.search.mockResolvedValueOnce({ hits: Array.from({ length: 5000 }, (_, i) => ({ id: `m${i}` })) });
    mockPool.query
      .mockResolvedValueOnce({ rows: [{ job_id: 'us1', est: 88, sim: null, ai: null, shown: 88 }] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'us1', gk: 'us1', posted_s: 1_700_000_000, tier: 0 }] });
    const usBroad = await rankedPage('u', baseProfile, { q: 'Java', country: 'US' } as any, 0, 20, 3);
    expect(usBroad.ids).toEqual(['us1']);
    expect(String(mockPool.query.mock.calls[2][0])).toMatch(/j\.search_tsv IS NULL AND to_tsvector/);

    // India 0-hit summary Meili lookup falls back to BitmapAnd on j.id = ANY($1::uuid[]) AND j.search_tsv @@ ...
    mockPool.query.mockReset();
    mockMeili.search.mockResolvedValueOnce({ hits: [] });
    mockPool.query
      .mockResolvedValueOnce({ rows: [{ job_id: 'in1', est: 85, sim: null, ai: null, shown: 85 }] })
      .mockResolvedValueOnce({ rows: [{ n: 2 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'in1', gk: 'in1', posted_s: 1_700_000_000, tier: 0 }] });
    const india = await rankedPage('u', baseProfile, { q: 'Azure apim', country: 'IN' } as any, 0, 20, 3);
    expect(india.ids).toEqual(['in1']);
    const inSql = String(mockPool.query.mock.calls[2][0]);
    expect(inSql).toMatch(/j\.id = ANY\(\$1::uuid\[\]\)/);
    expect(inSql).toMatch(/j\.search_tsv @@ websearch_to_tsquery/);

    // Worldwide fallback isolates j.region = 'IN' from j.region <> 'IN' via UNION ALL
    mockPool.query.mockReset();
    mockMeili.enabled = false;
    mockPool.query
      .mockResolvedValueOnce({ rows: [{ job_id: 'w1', est: 85, sim: null, ai: null, shown: 85 }] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'w1', gk: 'w1', posted_s: 1_700_000_000, tier: 0 }] });
    const ww = await rankedPage('u', { ...baseProfile, country: undefined, open_to: { india: true, remote: 'worldwide', relocate_countries: [] } }, { q: 'Java' } as any, 0, 20, 3);
    expect(ww.ids).toEqual(['w1']);
    const wwSql = String(mockPool.query.mock.calls[2][0]);
    expect(wwSql).toMatch(/j\.region = 'IN' AND j\.search_tsv @@/);
    expect(wwSql).toMatch(/UNION ALL/);
    expect(wwSql).toMatch(/j\.region <> 'IN'/);
  });

  it('uses user_job_scores directly when ai_only is set', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockPool.query
      .mockResolvedValueOnce({ rows: [{ job_id: 'a1', est: null, sim: null, ai: 88, shown: 88 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'a1', gk: 'a1', posted_s: 1_700_000_000, tier: 0 }] });
    const r = await rankedPage('u', baseProfile, { ai_only: true } as any, 0, 20, 3);
    expect(r.ids).toEqual(['a1']);
    expect(String(mockPool.query.mock.calls[0][0])).toMatch(/FROM user_job_scores s\s+LEFT JOIN user_rank_scores r/);
    expect(String(mockPool.query.mock.calls[0][0])).not.toMatch(/UNION ALL/);
  });
});

describe('ensureRank steady-state fast path', () => {
  beforeEach(() => {
    mockPool.query.mockReset();
    mockPlan.plan = 'pro';
  });

  it('skips user_rank_state write and second read when hash matches and last_seen_at is fresh', async () => {
    const { ensureRank, rankHash } = await import('../src/saas/rank-store');
    const hash = await rankHash(mockPool as any, 'u', baseProfile, 'full');
    mockPool.query.mockReset();
    mockPool.query.mockResolvedValueOnce({
      rows: [{
        state: 'ready', version: 2, scanned: 500, total_estimate: 500,
        started_at: null, finished_at: null, error: null,
        profile_hash: hash, built_hash: hash, stale_seen: false,
      }],
    });
    const st = await ensureRank('u', baseProfile);
    expect(st).toMatchObject({ state: 'ready', version: 2, depth: 'full', refreshing: false });
    expect(mockPool.query).toHaveBeenCalledTimes(1);
  });
});

