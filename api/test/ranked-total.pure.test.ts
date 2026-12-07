import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPool = vi.hoisted(() => ({ query: vi.fn(), on: vi.fn(), connect: vi.fn(), end: vi.fn() }));
const mockMeili = vi.hoisted(() => ({
  enabled: false,
  search: vi.fn(),
}));
vi.mock('../src/db', () => ({ pool: mockPool, readPool: mockPool, bgPool: mockPool }));
vi.mock('../src/redis', () => ({ redis: { on: vi.fn(), status: 'ready', get: vi.fn(), set: vi.fn(), mget: vi.fn() }, checkRateLimit: vi.fn(async () => true) }));
vi.mock('../src/meili', async () => {
  const actual = await vi.importActual<typeof import('../src/meili')>('../src/meili');
  return {
    ...actual,
    isMeiliEnabled: () => mockMeili.enabled,
    getMeiliClient: () => ({ index: 'jobs_in', globalIndex: 'jobs_global', search: mockMeili.search }),
  };
});

const baseProfile = { skills: [], excludes: [], target_roles: [], preferred_cities: [], country: 'IN' } as any;

// Contract: the stored list's `total` is the size of the whole filtered list (one row per job group, counted after the same
// DISTINCT ON the page is cut from), so it is never below the rows served across pages.
describe('rankedPage total', () => {
  beforeEach(() => {
    mockPool.query.mockReset();
    mockMeili.search.mockReset();
    mockMeili.enabled = false;
  });

  it('counts the deduplicated, filtered list in the same query the page comes from', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockPool.query.mockResolvedValueOnce({ rows: [{ id: 'a', sim: null, n: 61 }, { id: 'b', sim: 0.5, n: 61 }, { id: 'c', sim: null, n: 61 }] });
    const r = await rankedPage('u', baseProfile, {} as any, 0, 2, 3);
    const sql = String(mockPool.query.mock.calls[0][0]);
    expect(sql).toMatch(/count\(\*\) OVER \(\)::int AS n FROM best/);
    expect(sql).not.toMatch(/LIMIT \d+\s*\)\s*SELECT/); // not counted after a cap
    expect(sql).not.toMatch(/ANY\(ARRAY\(/);
    expect(sql).toMatch(/JOIN \(SELECT job_id FROM r UNION SELECT job_id FROM s_rows\) u ON u\.job_id = j\.id/);
    expect(r.total).toBe(61);
    expect(r.ids).toEqual(['a', 'b']);
    expect(r.has_more).toBe(true);
  });

  it('an empty first page is total 0, an empty later page is unknown (null), never a smaller number', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockPool.query.mockResolvedValue({ rows: [] });
    expect((await rankedPage('u', baseProfile, {} as any, 0, 20, 3)).total).toBe(0);
    expect((await rankedPage('u', baseProfile, {} as any, 40, 20, 3)).total).toBeNull();
  });

  it('uses matchingStrategy all, country filter, and short timeout for Meili fast-path and scopes r/s_rows/j_rows by matched IDs', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockMeili.enabled = true;
    mockMeili.search.mockResolvedValueOnce({ hits: [{ id: 'j1' }, { id: 'j2' }] });
    mockPool.query.mockResolvedValueOnce({ rows: [{ id: 'j1', sim: 0.8, n: 2 }, { id: 'j2', sim: null, n: 2 }] });

    const res = await rankedPage('u', baseProfile, { q: 'Azure apim', country: 'IN' } as any, 0, 20, 3);
    expect(res.ids).toEqual(['j1', 'j2']);
    expect(mockMeili.search).toHaveBeenCalledWith('jobs_in', expect.objectContaining({
      q: 'Azure apim',
      matchingStrategy: 'all',
      filter: '(country = "IN" OR country IS NULL)',
      timeoutMs: 1500,
    }));
    const sql = String(mockPool.query.mock.calls[0][0]);
    expect(sql).toMatch(/FROM user_rank_scores WHERE user_id = \$1 AND version = \$2 AND job_id = ANY\(\$\d+::uuid\[\]\)/);
    expect(sql).toMatch(/FROM user_job_scores WHERE user_id = \$1 AND job_id = ANY\(\$\d+::uuid\[\]\)/);
    expect(sql).not.toMatch(/JOIN \(SELECT job_id FROM r UNION SELECT job_id FROM s_rows\)/);
  });

  it('falls back to Postgres search_tsv on India 0-hit Meili lookup, while returning 0 immediately for non-IN 0-hit lookups', async () => {
    const { rankedPage } = await import('../src/saas/matching');
    mockMeili.enabled = true;
    mockMeili.search.mockResolvedValue({ hits: [] });

    // Non-IN has no search_tsv in Postgres, so 0 Meili hits short-circuits immediately
    const us = await rankedPage('u', baseProfile, { q: 'Azure apim', country: 'US' } as any, 0, 20, 3);
    expect(us).toEqual({ ids: [], sims: new Map(), has_more: false, total: 0 });
    expect(mockPool.query).not.toHaveBeenCalled();

    // India has full-JD search_tsv, so 0 summary-only Meili hits falls back to Postgres JOIN + search_tsv
    mockPool.query
      .mockResolvedValueOnce({ rows: [{ n: 2 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'j1', sim: null, n: 1 }] });
    const india = await rankedPage('u', baseProfile, { q: 'Azure apim', country: 'IN' } as any, 0, 20, 3);
    expect(india.ids).toEqual(['j1']);
    expect(String(mockPool.query.mock.calls[1][0])).toMatch(/JOIN \(SELECT job_id FROM r UNION SELECT job_id FROM s_rows\) u ON u\.job_id = j\.id/);
    expect(String(mockPool.query.mock.calls[1][0])).toMatch(/j\.search_tsv @@ websearch_to_tsquery/);
  });
});
