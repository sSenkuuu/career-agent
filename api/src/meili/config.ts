export interface MeiliConfig {
  url: string;
  key: string;
  index: string;
  globalIndex: string;
}

export function getMeiliConfig(): MeiliConfig {
  return {
    url: (process.env.MEILI_URL || '').replace(/\/+$/, ''),
    key: process.env.MEILI_KEY || '',
    index: process.env.MEILI_INDEX || 'jobs',
    globalIndex: process.env.MEILI_GLOBAL_INDEX || process.env.MEILI_WORLD_INDEX || 'jobs_global',
  };
}

export function isMeiliEnabled(): boolean {
  const url = process.env.MEILI_URL;
  return typeof url === 'string' && url.trim().length > 0;
}
