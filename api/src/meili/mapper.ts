import { companyKey } from '../companyName';
import { detectSector } from '../sector';

export interface MeiliJobDoc {
  id: string;
  title: string;
  company: string;
  skills: string[];
  requirements_summary: string | null;
  location: string | null;
  country: string | null;
  cities: string[];
  workplace_type: string | null;
  remote: boolean;
  employment_type: string | null;
  seniority: string | null;
  job_category: string | null;
  yoe_min: number | null;
  yoe_max: number | null;
  company_key: string;
  posted: number;
  expires_at: number | null;
  sector: string | null;
}

export const REQUIREMENTS_SUMMARY_CHARS = 150;

export function cleanSummary(text: string | null | undefined): string | null {
  if (!text) return null;
  const s = text.replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, REQUIREMENTS_SUMMARY_CHARS).trimEnd();
  return s || null;
}

export function isVisibleJob(job: {
  status?: string | null;
  is_flagged?: boolean | null;
  hidden_reason?: string | null;
}): boolean {
  return job.status === 'active' && !job.is_flagged && job.hidden_reason == null;
}

function parseEpochSeconds(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val)) return Math.floor(val);
  if (typeof val === 'string' && /^-?\d+(\.\d+)?$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isFinite(n) ? Math.floor(n) : null;
  }
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function jobToMeiliDoc(row: any): MeiliJobDoc {
  const postedAt = row.posted_at || row.created_at;
  // The sync query selects `posted` as a bigint, which node-pg hands over as a string.
  const postedEpoch = row.posted != null && row.posted !== '' && Number.isFinite(Number(row.posted))
    ? Number(row.posted)
    : postedAt
      ? Math.floor(new Date(postedAt).getTime() / 1000)
      : Math.floor(Date.now() / 1000);

  const skills = Array.isArray(row.skills)
    ? row.skills.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];

  const cities = Array.isArray(row.cities)
    ? row.cities.filter((c: unknown): c is string => typeof c === 'string' && c.trim().length > 0)
    : [];

  const workplaceType = row.workplace_type ? String(row.workplace_type).toLowerCase() : null;
  const rawSummary = row.requirements_summary ?? row.structured_metadata?.requirements_summary ?? null;
  const rawSector = row.sector ?? row.structured_metadata?.sector ?? null;

  return {
    id: String(row.id),
    title: String(row.title || ''),
    company: String(row.company || ''),
    skills,
    requirements_summary: cleanSummary(typeof rawSummary === 'string' ? rawSummary : null),
    location: row.location ? String(row.location) : null,
    country: row.country || row.country_code ? String(row.country || row.country_code).toUpperCase() : null,
    cities,
    workplace_type: workplaceType,
    remote: workplaceType === 'remote',
    employment_type: row.employment_type ? String(row.employment_type) : null,
    seniority: row.seniority ? String(row.seniority).toLowerCase() : null,
    job_category: row.job_category ? String(row.job_category).toLowerCase() : null,
    yoe_min: row.yoe_min !== null && row.yoe_min !== undefined && Number.isFinite(Number(row.yoe_min)) ? Number(row.yoe_min) : null,
    yoe_max: row.yoe_max !== null && row.yoe_max !== undefined && Number.isFinite(Number(row.yoe_max)) ? Number(row.yoe_max) : null,
    company_key: row.company_key ? String(row.company_key) : companyKey(String(row.company || '')),
    posted: postedEpoch,
    expires_at: parseEpochSeconds(row.expires_at ?? row.structured_metadata?.expires_at),
    sector: rawSector !== null && rawSector !== ''
      ? String(rawSector).toLowerCase()
      : detectSector({
          title: row.title,
          company: row.company,
          skills,
        }),
  };
}
