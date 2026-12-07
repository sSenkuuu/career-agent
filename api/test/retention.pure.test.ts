import { describe, expect, it, vi } from 'vitest';

const mockPool = { query: vi.fn(), on: vi.fn(), connect: vi.fn(), end: vi.fn() };
vi.mock('../src/db', () => ({ pool: mockPool, readPool: mockPool, bgPool: mockPool }));
vi.mock('../src/redis', () => ({ redis: { on: vi.fn(), status: 'ready', get: vi.fn(), set: vi.fn(), mget: vi.fn() }, checkRateLimit: vi.fn(async () => true) }));

describe('retention', async () => {
  const { PRUNED_TABLES, retentionDays, pruneSql, pruneOnce } = await import('../src/retention');

  it('prunes only product_events, error_log and cron_runs', () => {
    expect(PRUNED_TABLES.map((t) => t.name)).toEqual(['product_events', 'error_log', 'cron_runs']);
    for (const t of PRUNED_TABLES) expect(pruneSql(t)).not.toMatch(/ai_requests|admin_audit/);
  });
  it('RETENTION_DAYS: default 90, a typo or a tiny value never shortens it', () => {
    expect(retentionDays(undefined)).toBe(90);
    expect(retentionDays('')).toBe(90);
    expect(retentionDays('30')).toBe(30);
    for (const bad of ['0', '1', '6', '-5', 'abc', '3.5', 'NaN']) expect(retentionDays(bad)).toBe(90);
  });
  it('deletes in batches until a short batch, per table, with the age as a parameter', async () => {
    mockPool.query.mockReset();
    mockPool.query.mockResolvedValueOnce({ rowCount: 10_000 }).mockResolvedValueOnce({ rowCount: 25 }) // product_events: 2 batches
      .mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 7 });
    expect(await pruneOnce(45)).toEqual({ product_events: 10_025, error_log: 0, cron_runs: 7 });
    expect(mockPool.query).toHaveBeenCalledTimes(4);
    expect(mockPool.query.mock.calls.every((c) => c[1][0] === 45 && /^DELETE FROM (product_events|error_log|cron_runs) /.test(c[0]))).toBe(true);
  });

  it('prunes expired/stale non-IN jobs strictly from non-IN regions', async () => {
    const { NON_IN_REGIONS, nonInRetentionDays, pruneNonInJobsSql, pruneNonInJobsOnce } = await import('../src/retention');
    expect(NON_IN_REGIONS).toEqual(['US', 'EU', 'APAC', 'OTHER']);
    expect(nonInRetentionDays(undefined, undefined)).toEqual({ expiredDays: 7, staleDays: 14 });
    expect(nonInRetentionDays('5', '10')).toEqual({ expiredDays: 5, staleDays: 10 });
    expect(nonInRetentionDays('0', 'abc')).toEqual({ expiredDays: 7, staleDays: 14 });
    expect(pruneNonInJobsSql()).toContain('WHERE region = ANY($1::text[])');

    mockPool.query.mockReset();
    mockPool.query.mockResolvedValueOnce({ rowCount: 5_000 }).mockResolvedValueOnce({ rowCount: 120 });
    expect(await pruneNonInJobsOnce({ expiredDays: 7, staleDays: 14 })).toBe(5_120);
    expect(mockPool.query).toHaveBeenCalledTimes(2);
    expect(mockPool.query.mock.calls[0][1]).toEqual([['US', 'EU', 'APAC', 'OTHER'], 7, 14]);
  });
});
