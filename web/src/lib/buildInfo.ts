declare const __APP_VERSION__: string | undefined;
declare const __APP_COMMIT__: string | undefined;

export interface BuildInfo {
  version: string;
  commit: string;
}

const DEFAULT_VERSION = '0.1.1';

/** Normalizes a full or partial commit SHA to a 7-character short hash. */
export function shortCommit(raw?: string | null): string {
  const s = (raw ?? '').trim();
  return s ? s.slice(0, 7) : '';
}

/**
 * Returns the webapp's build version and short commit SHA.
 * Values come from Vite build-time defines (`__APP_VERSION__`, `__APP_COMMIT__`),
 * `VITE_APP_VERSION` / `VITE_APP_COMMIT` env vars, or an explicit override (for tests).
 */
export function getBuildInfo(override?: Partial<BuildInfo>): BuildInfo {
  const metaEnv = (import.meta as { env?: Record<string, string | undefined> }).env;
  const version =
    (override?.version ?? '').trim() ||
    (typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__ ? __APP_VERSION__ : '') ||
    metaEnv?.VITE_APP_VERSION?.trim() ||
    DEFAULT_VERSION;
  const commit = shortCommit(
    override?.commit ??
      (typeof __APP_COMMIT__ !== 'undefined' && __APP_COMMIT__ ? __APP_COMMIT__ : '') ??
      metaEnv?.VITE_APP_COMMIT
  );
  return { version, commit };
}

/** Human-readable build label, e.g. `v0.1.1 (7f10413)` or `v0.1.1`. */
export function formatBuildLabel(info: BuildInfo = getBuildInfo()): string {
  return info.commit ? `v${info.version} (${info.commit})` : `v${info.version}`;
}
