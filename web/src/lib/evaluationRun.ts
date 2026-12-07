import { useSyncExternalStore } from 'react';
import { fetcher, ApiError } from './api';
import { cachedFetcher } from './pageCache';
import type { Job, JobDetailResponse, JobsResponse } from './api';
import type { ForYouFilters } from './matchEstimate';
import { getEvaluations, saveEvaluations } from './evaluations';
import { getStoredProfile } from './profileStorage';
import { AiGateError, evaluateJobs } from './saas/ai';
import { ApiError as SaasApiError, saas, type AiJob } from './saas/client';
import { evaluateCreditCost } from './saas/limits';
import { addLog } from './logger';

export { evaluateCreditCost };

/**
 * Batch triage that outlives the page: it walks the whole result set (not just the rows on screen), then scores
 * postings twenty at a time on the server (POST /v1/ai/evaluate, one job match evaluation each). Progress lives here, so leaving For you and
 * coming back shows the same run; results are saved per batch, so a stop or a crash keeps everything scored so far.
 */
export const BATCH = 20;
const PAGE = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RunState = {
  phase: 'idle' | 'collecting' | 'evaluating' | 'done';
  target: number;
  found: number;
  scored: number;
  skipped: number;
  failure: string | null;
  note: string | null;
  stopping: boolean;
};

const IDLE: RunState = { phase: 'idle', target: 0, found: 0, scored: 0, skipped: 0, failure: null, note: null, stopping: false };
let state: RunState = IDLE;
const listeners = new Set<() => void>();
const set = (patch: Partial<RunState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

export function useEvaluationRun(): RunState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state
  );
}

export const isRunning = () => state.phase === 'collecting' || state.phase === 'evaluating';
export function stopRun() {
  if (isRunning()) set({ stopping: true, note: null });
}
export function clearRun() {
  if (!isRunning()) set(IDLE);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function sleepAbortable(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end && !state.stopping) {
    await sleep(Math.min(500, end - Date.now()));
  }
}

/**
 * The job index allows about 100 requests a minute per client. A long run can cross that, so a 429 (or a network
 * blip) waits and retries instead of dropping postings; anything else fails fast. The daily quota is final: the run
 * stops with the server's message rather than sleeping until midnight UTC.
 */
async function callPatiently<T>(fn: () => Promise<T>): Promise<T> {
  const waits = [2_000, 8_000, 20_000, 45_000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const isSaasLimit = e instanceof SaasApiError && (e.status === 401 || e.status === 402 || e.status === 403 || (e.status === 429 && (e.code === 'daily_limit' || e.code === 'ai_limit')));
      const isApiLimit = e instanceof ApiError && e.daily;
      const status = e instanceof SaasApiError ? e.status : e instanceof ApiError ? e.status : 0;
      const retryable = !isSaasLimit && !isApiLimit && (status === 0 || status === 429 || status >= 500);
      if (!retryable || attempt >= waits.length || state.stopping) throw e;
      const retryAfter = e instanceof ApiError && e.retryAfterSecs ? e.retryAfterSecs * 1000 : waits[attempt];
      await sleepAbortable(retryAfter);
    }
  }
}

/**
 * Evaluate one 20-job batch with resilience for large multi-batch runs (e.g. 500–1,000 jobs):
 * - A per-minute rate limit (`429 ai_limit` with `scope: 'minute'`) pauses until the minute window resets and resumes.
 * - Transient upstream/network errors back off and retry a few times.
 * - Auth, credit exhaustion (`402`), daily/monthly limits, and `ai_paused` fail fast.
 */
async function evaluateBatchPatiently(usable: AiJob[]) {
  const transientWaits = [2_000, 8_000, 20_000];
  let transientAttempt = 0;
  let minuteAttempt = 0;
  for (;;) {
    try {
      return await evaluateJobs(usable, getStoredProfile());
    } catch (e) {
      if (state.stopping) throw e;
      if (e instanceof AiGateError) {
        if (e.status === 429 && e.code === 'ai_limit' && /minute/i.test(e.scope ?? '') && minuteAttempt < 4) {
          minuteAttempt++;
          const resetMs = e.resetsAt ? Date.parse(e.resetsAt) - Date.now() + 500 : 15_000;
          const waitMs = Number.isFinite(resetMs) ? Math.min(Math.max(resetMs, 5_000), 65_000) : 15_000;
          set({ note: 'Paused briefly for per-minute AI rate limit — resuming…' });
          await sleepAbortable(waitMs);
          set({ note: null });
          if (state.stopping) throw e;
          continue;
        }
        throw e;
      }
      const status = e instanceof SaasApiError ? e.status : e instanceof ApiError ? e.status : 0;
      const retryable = status === 0 || status >= 500;
      if (!retryable || transientAttempt >= transientWaits.length) throw e;
      const waitMs = transientWaits[transientAttempt++];
      set({ note: 'Temporary server hiccup — retrying batch…' });
      await sleepAbortable(waitMs);
      set({ note: null });
      if (state.stopping) throw e;
    }
  }
}

const fetchPatiently = <T,>(url: string, cache = false): Promise<T> =>
  callPatiently(() => (cache ? cachedFetcher(url) : fetcher(url)) as Promise<T>);

/** Runs `fn` over `items` with at most `limit` in flight. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

type Candidate = { id: string; title: string; company: string; location?: string; description: string };

const textOf = (j: Job & { excerpt?: string | null }) => j.excerpt || j.description || j.cleaned_description || j.raw_description || '';

async function scoreQueue(queue: Candidate[], onBatch?: () => void) {
  // Score them, BATCH at a time. UUID-backed CareerAgent postings omit detail fetches because POST /v1/ai/evaluate resolves descriptions from DB directly.
  set({ phase: 'evaluating', target: queue.length, note: null });
  for (let i = 0; i < queue.length && !state.stopping; i += BATCH) {
    const batch = await mapLimited(queue.slice(i, i + BATCH), 3, async (c) => {
      if (c.description || UUID_RE.test(c.id)) return c;
      try {
        const d = await fetchPatiently<JobDetailResponse>(`/v1/jobs/${c.id}`);
        return { ...c, description: textOf(d.job) };
      } catch {
        return c;
      }
    });
    const usable: AiJob[] = batch
      .filter((c) => Boolean(c.description) || UUID_RE.test(c.id))
      .map((c) => ({
        id: c.id,
        title: c.title,
        company: c.company,
        ...(c.location ? { location: c.location } : {}),
        ...(c.description ? { description: c.description.slice(0, 4000) } : {}),
      }));
    if (usable.length) {
      const now = new Date().toISOString();
      const { results } = await evaluateBatchPatiently(usable);
      saveEvaluations(results.map((r) => ({ ...r, evaluatedAt: r.evaluatedAt || now })));
      addLog({
        endpoint: 'POST /v1/ai/evaluate',
        action: `Evaluate ${usable.length} postings`,
        timestamp: now,
        status: 200,
        requestBody: { postings: usable.map((j) => `${j.title ?? j.id} · ${j.company ?? ''}`) },
        responseBody: { results },
      });
      const skipped = Math.max(0, batch.length - results.length);
      set({ scored: state.scored + results.length, skipped: state.skipped + skipped });
      onBatch?.();
    } else {
      set({ skipped: state.skipped + batch.length });
    }
  }
}

/**
 * Evaluate up to `target` not-yet-scored postings for this search. `extra` (pinned postings) go first.
 * `keep` re-applies title exclusions and "Open to" for API versions that ignore those parameters.
 */
export async function startRun(params: URLSearchParams, target: number, extra: Job[], keep: (j: Job) => boolean, onBatch?: () => void) {
  if (isRunning() || target < 1) return;
  set({ ...IDLE, phase: 'collecting', target });
  const done = new Set(Object.keys(getEvaluations()));
  const queue: Candidate[] = [];
  const take = (j: Job & { excerpt?: string | null }) => {
    if (queue.length >= target || done.has(j.id) || queue.some((q) => q.id === j.id)) return;
    if (!keep(j)) return;
    queue.push({ id: j.id, title: j.title, company: j.company, location: j.location || undefined, description: textOf(j) });
  };

  try {
    extra.forEach(take);
    let offset = 0;
    let more = true;
    while (more && queue.length < target && !state.stopping) {
      const p = new URLSearchParams(params);
      p.set('limit', String(PAGE));
      p.set('offset', String(offset));
      p.set('include', 'excerpt');
      const page = await fetchPatiently<JobsResponse>(`/v1/jobs?${p.toString()}`, true);
      (page.jobs as Array<Job & { excerpt?: string | null }>).forEach(take);
      more = Boolean(page.has_more);
      offset = (page.offset ?? offset) + (page.limit ?? PAGE);
      set({ found: queue.length });
    }

    await scoreQueue(queue, onBatch);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    addLog({ endpoint: 'POST /v1/ai/evaluate', action: 'Evaluate postings', timestamp: new Date().toISOString(), status: 500, requestBody: {}, responseBody: { error: message } });
    set({ failure: message, note: null });
  } finally {
    set({ phase: 'done', stopping: false, note: null });
  }
}

/**
 * Evaluate up to `target` unscored postings from the For you candidate list (`GET /v1/matches/candidates`).
 * Walks pages across `candFilters`, skips already-scored candidates, then scores 20 at a time and calls `onBatch`.
 */
export async function startForYouRun(candFilters: ForYouFilters, target: number, extra: Job[] = [], onBatch?: () => void) {
  if (isRunning() || target < 1) return;
  set({ ...IDLE, phase: 'collecting', target });
  const done = new Set(Object.keys(getEvaluations()));
  const queue: Candidate[] = [];
  const seenIds = new Set<string>();
  const take = (j: Job & { excerpt?: string | null }) => {
    if (queue.length >= target || done.has(j.id) || queue.some((q) => q.id === j.id)) return;
    queue.push({ id: j.id, title: j.title, company: j.company, location: j.location || undefined, description: textOf(j) });
  };

  try {
    extra.forEach((j) => {
      seenIds.add(j.id);
      take(j);
    });
    let offset = 0;
    let more = true;
    while (more && queue.length < target && !state.stopping) {
      const page = await callPatiently(() => saas().listCandidates({ ...candFilters, limit: PAGE, offset }));
      let freshOnPage = 0;
      for (const c of page.candidates) {
        if (!seenIds.has(c.job.id)) {
          seenIds.add(c.job.id);
          freshOnPage++;
        }
        if (queue.length >= target) break;
        if (c.score == null && !done.has(c.job.id)) {
          take(c.job as Job & { excerpt?: string | null });
        }
      }
      if (page.candidates.length === 0 || (offset > 0 && freshOnPage === 0)) break;
      more = Boolean(page.has_more);
      offset += PAGE;
      set({ found: queue.length });
    }

    await scoreQueue(queue, onBatch);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    addLog({ endpoint: 'POST /v1/ai/evaluate', action: 'Evaluate postings', timestamp: new Date().toISOString(), status: 500, requestBody: {}, responseBody: { error: message } });
    set({ failure: message, note: null });
  } finally {
    set({ phase: 'done', stopping: false, note: null });
  }
}
