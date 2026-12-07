import { API_BASE_URL, ApiError } from './api';
import type { Explore, Overview, SiteStatus } from './stats';

/** The statistics endpoints are public: no session, no bot check. */
async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, { signal });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw e;
    throw new ApiError(0, null, false, 'Unable to reach the CareerAgent API right now. Please try again in a moment.', 'network_error');
  }
  if (!res.ok) throw new ApiError(res.status, null, false, '');
  return res.json();
}
export const fetchOverview = (s?: AbortSignal) => getJson<Overview>('/v1/stats/overview', s);
export const fetchExplore = (sp: URLSearchParams, s?: AbortSignal) => getJson<Explore>(`/v1/stats/explore?${sp}`, s);
export const fetchStatus = (s?: AbortSignal) => getJson<SiteStatus>('/v1/status/public', s);


/** Top cities of a country, most jobs first (cached server-side for hours). */
export const fetchCities = async (country: string, s?: AbortSignal) => (await getJson<{ cities: { city: string; jobs: number }[] }>(`/v1/cities?country=${encodeURIComponent(country)}`, s)).cities.map((c) => ({ key: c.city, count: c.jobs }));
