/**
 * Standalone throttled JD-free backfill for Meilisearch (`jobs_in` and `jobs_global`).
 *
 * Streams active visible jobs from Postgres using keyset pagination on `id` (never reads
 * `raw_description` / `cleaned_description`), transforms via `jobToMeiliDoc` (`requirements_summary`,
 * `skills`, `sector`, `remote`, `expires_at`, etc.), and writes batches with queue backpressure
 * and an optional sleep delay for low-RAM hosts (e.g. Raspberry Pi).
 *
 * Usage:
 *   npx tsx scripts/meili-backfill.ts [--scope in|global|all] [--batch 1000] [--delay-ms 100]
 *     [--in-index jobs_in] [--global-index jobs_global] [--resume-after <uuid>] [--clear] [--dry-run]
 */

import { Client } from 'pg';
import { INDIA_PLACE_SQL_RE } from '../src/app';
import { MeiliClient } from '../src/meili/client';
import { jobToMeiliDoc } from '../src/meili/mapper';
import {
  desiredMeiliSettings,
  GLOBAL_SCOPE_SQL,
  IN_SCOPE_SQL,
  MAX_ENQUEUED_TASKS,
  type MeiliSyncScope,
} from '../src/meili/sync';

interface CliOpts {
  scope: MeiliSyncScope | 'all';
  batch: number;
  delayMs: number;
  inIndex: string;
  globalIndex: string;
  resumeAfter: string;
  clear: boolean;
  dryRun: boolean;
}

function parseArgs(argv: string[]): CliOpts {
  const get = (flag: string): string | undefined => {
    const eq = argv.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const scopeRaw = (get('--scope') || 'all').toLowerCase();
  if (scopeRaw !== 'in' && scopeRaw !== 'global' && scopeRaw !== 'all') {
    throw new Error(`Invalid --scope=${scopeRaw} (expected in, global, or all)`);
  }
  const batch = Math.max(1, Number(get('--batch')) || Number(process.env.MEILI_SYNC_BATCH) || 1000);
  const delayMs = Math.max(0, Number(get('--delay-ms') ?? process.env.MEILI_SYNC_DELAY_MS ?? 100));
  return {
    scope: scopeRaw,
    batch,
    delayMs,
    inIndex: get('--in-index') || process.env.MEILI_INDEX || 'jobs_in',
    globalIndex: get('--global-index') || process.env.MEILI_GLOBAL_INDEX || process.env.MEILI_WORLD_INDEX || 'jobs_global',
    resumeAfter: get('--resume-after') || '',
    clear: argv.includes('--clear'),
    dryRun: argv.includes('--dry-run'),
  };
}

async function waitForBackpressure(client: MeiliClient): Promise<void> {
  while ((await client.getEnqueuedTaskCount()) >= MAX_ENQUEUED_TASKS) {
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function clearDocuments(url: string, key: string, index: string): Promise<void> {
  const res = await fetch(`${url}/indexes/${encodeURIComponent(index)}/documents`, {
    method: 'DELETE',
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to clear index '${index}' (${res.status}): ${body.slice(0, 300)}`);
  }
}

async function backfillScope(
  db: Client,
  client: MeiliClient,
  scope: MeiliSyncScope,
  indexUid: string,
  opts: CliOpts
): Promise<number> {
  const scopeSql = scope === 'in' ? IN_SCOPE_SQL('$1') : GLOBAL_SCOPE_SQL('$1');
  console.log(`\n[${scope}] Backfilling into index '${indexUid}' (batch=${opts.batch}, delayMs=${opts.delayMs}, dryRun=${opts.dryRun})`);

  if (!opts.dryRun) {
    await client.createIndexIfNotExists(indexUid, 'id');
    await client.updateSettings(indexUid, desiredMeiliSettings());
    if (opts.clear) {
      console.log(`[${scope}] Clearing existing documents in '${indexUid}'...`);
      await clearDocuments(client.url, client.key, indexUid);
    }
  }

  let lastId = opts.resumeAfter || '';
  let totalSent = 0;

  while (true) {
    const { rows } = await db.query(
      `SELECT j.id, j.title, j.company, j.location, j.country_code, j.workplace_type,
              j.employment_type, j.seniority, j.job_category, j.yoe_min, j.yoe_max,
              j.skills, j.cities, j.status, j.is_flagged, j.hidden_reason, j.updated_at,
              EXTRACT(EPOCH FROM COALESCE(j.posted_at, j.created_at))::bigint AS posted,
              j.structured_metadata->>'expires_at' AS expires_at,
              j.structured_metadata->>'requirements_summary' AS requirements_summary,
              j.structured_metadata->>'sector' AS sector
       FROM jobs j
       WHERE j.status = 'active' AND j.is_flagged = false AND j.hidden_reason IS NULL
         AND ${scopeSql}
         ${lastId ? 'AND j.id > $2::uuid' : ''}
       ORDER BY j.id ASC
       LIMIT ${opts.batch}`,
      lastId ? [INDIA_PLACE_SQL_RE, lastId] : [INDIA_PLACE_SQL_RE]
    );

    if (rows.length === 0) break;
    lastId = String(rows[rows.length - 1].id);
    const docs = rows.map(jobToMeiliDoc);

    if (!opts.dryRun) {
      await waitForBackpressure(client);
      await client.addDocuments(indexUid, docs, 'id');
      if (opts.delayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
    }

    totalSent += docs.length;
    console.log(`[${scope}] Indexed ${totalSent} docs (last id=${lastId})...`);
  }

  console.log(`[${scope}] Done. Total docs processed: ${totalSent}`);
  return totalSent;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL environment variable is required');
    process.exit(1);
  }
  const meiliUrl = (process.env.MEILI_URL || 'http://localhost:7700').replace(/\/+$/, '');
  const meiliKey = process.env.MEILI_KEY || '';
  const opts = parseArgs(process.argv.slice(2));

  const client = new MeiliClient({
    url: meiliUrl,
    key: meiliKey,
    index: opts.inIndex,
    globalIndex: opts.globalIndex,
    timeoutMs: 30_000,
  });

  if (!opts.dryRun && !(await client.isHealthy())) {
    throw new Error(`Meilisearch is not healthy at ${meiliUrl}`);
  }

  const db = new Client({ connectionString: databaseUrl });
  await db.connect();

  try {
    const scopes: Array<[MeiliSyncScope, string]> =
      opts.scope === 'all'
        ? opts.inIndex === opts.globalIndex
          ? [['in', opts.inIndex], ['global', opts.inIndex]]
          : [['in', opts.inIndex], ['global', opts.globalIndex]]
        : [[opts.scope, opts.scope === 'in' ? opts.inIndex : opts.globalIndex]];

    let grandTotal = 0;
    for (const [scope, indexUid] of scopes) {
      grandTotal += await backfillScope(db, client, scope, indexUid, opts);
    }
    console.log(`\nJD-free Meilisearch backfill complete (total=${grandTotal}).`);
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Meilisearch backfill failed:', err);
    process.exit(1);
  });
}
