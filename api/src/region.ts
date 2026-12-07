export type JobRegion = 'IN' | 'US' | 'EU' | 'APAC' | 'OTHER';

export const JOB_REGIONS: readonly JobRegion[] = ['IN', 'US', 'EU', 'APAC', 'OTHER'];

export const EU_COUNTRIES: ReadonlySet<string> = new Set([
  'GB', 'DE', 'FR', 'NL', 'IE', 'ES', 'IT', 'SE', 'CH', 'NO', 'DK', 'FI', 'PL', 'PT',
  'AT', 'BE', 'CZ', 'RO', 'HU', 'GR', 'LU', 'UA', 'BG', 'HR', 'SK', 'EE', 'LT', 'LV', 'SI',
]);

export const APAC_COUNTRIES: ReadonlySet<string> = new Set([
  'SG', 'AU', 'JP', 'NZ', 'KR', 'HK', 'TW', 'MY', 'PH', 'ID', 'TH', 'VN',
]);

const INDIA_PLACE_RE = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|delhi|noida|gurgaon|gurugram|kolkata|ahmedabad)\b/i;

export function jobRegion(countryCode?: string | null, location?: string | null): JobRegion {
  const cc = (countryCode ?? '').trim().toUpperCase();
  if (cc === 'IN') return 'IN';
  if (cc === 'US') return 'US';
  if (EU_COUNTRIES.has(cc)) return 'EU';
  if (APAC_COUNTRIES.has(cc)) return 'APAC';
  if (!cc && location && INDIA_PLACE_RE.test(location)) return 'IN';
  return 'OTHER';
}

export function regionsForCountries(countries?: readonly string[] | null): JobRegion[] | null {
  if (!countries || countries.length === 0) return null;
  const out = new Set<JobRegion>();
  for (const raw of countries) {
    const cc = (raw ?? '').trim().toUpperCase();
    if (!cc) continue;
    if (cc === 'IN') out.add('IN');
    else if (cc === 'US') out.add('US');
    else if (EU_COUNTRIES.has(cc)) out.add('EU');
    else if (APAC_COUNTRIES.has(cc)) out.add('APAC');
    else out.add('OTHER');
  }
  if (out.size === 0 || out.size >= JOB_REGIONS.length) return null;
  return JOB_REGIONS.filter((r) => out.has(r));
}

export function regionPredicate(alias: string, countries?: readonly string[] | null): string | null {
  const regions = regionsForCountries(countries);
  if (!regions) return null;
  const col = alias ? `${alias}.region` : 'region';
  return regions.length === 1
    ? `${col} = '${regions[0]}'`
    : `${col} IN (${regions.map((r) => `'${r}'`).join(', ')})`;
}
