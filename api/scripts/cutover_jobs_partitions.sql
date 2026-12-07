-- Manual production cutover script for scaling `jobs` to 3-4M+ rows on an 8 GB RAM / SSD host.
-- Converts an existing unpartitioned `public.jobs` table to LIST (region) partitioning in small
-- 25,000-row committed batches, builds secondary indexes before the lock, and swaps atomically.
--
-- Usage (during a brief maintenance pause with writers stopped):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f api/scripts/cutover_jobs_partitions.sql
--
-- After verifying row counts and API queries, reclaim disk space with:
--   DROP TABLE public.jobs_old;

\timing on

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.jobs'::regclass AND relkind = 'p') THEN
    RAISE EXCEPTION 'public.jobs is already partitioned (relkind = p); aborting.';
  END IF;
END $$;

-- 1. Region classifier (must stay in sync with api/src/region.ts jobRegion()).
CREATE OR REPLACE FUNCTION public.job_region(cc text, loc text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE upper(btrim(coalesce(cc, '')))
    WHEN 'IN' THEN 'IN'
    WHEN 'US' THEN 'US'
    WHEN 'GB' THEN 'EU' WHEN 'DE' THEN 'EU' WHEN 'FR' THEN 'EU' WHEN 'NL' THEN 'EU'
    WHEN 'IE' THEN 'EU' WHEN 'ES' THEN 'EU' WHEN 'IT' THEN 'EU' WHEN 'SE' THEN 'EU'
    WHEN 'CH' THEN 'EU' WHEN 'NO' THEN 'EU' WHEN 'DK' THEN 'EU' WHEN 'FI' THEN 'EU'
    WHEN 'PL' THEN 'EU' WHEN 'PT' THEN 'EU' WHEN 'AT' THEN 'EU' WHEN 'BE' THEN 'EU'
    WHEN 'CZ' THEN 'EU' WHEN 'RO' THEN 'EU' WHEN 'HU' THEN 'EU' WHEN 'GR' THEN 'EU'
    WHEN 'LU' THEN 'EU' WHEN 'UA' THEN 'EU' WHEN 'BG' THEN 'EU' WHEN 'HR' THEN 'EU'
    WHEN 'SK' THEN 'EU' WHEN 'EE' THEN 'EU' WHEN 'LT' THEN 'EU' WHEN 'LV' THEN 'EU'
    WHEN 'SI' THEN 'EU'
    WHEN 'SG' THEN 'APAC' WHEN 'AU' THEN 'APAC' WHEN 'JP' THEN 'APAC' WHEN 'NZ' THEN 'APAC'
    WHEN 'KR' THEN 'APAC' WHEN 'HK' THEN 'APAC' WHEN 'TW' THEN 'APAC' WHEN 'MY' THEN 'APAC'
    WHEN 'PH' THEN 'APAC' WHEN 'ID' THEN 'APAC' WHEN 'TH' THEN 'APAC' WHEN 'VN' THEN 'APAC'
    WHEN '' THEN CASE
      WHEN coalesce(loc, '') ~* '\y(india|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|delhi|noida|gurgaon|gurugram|kolkata|ahmedabad)\y' THEN 'IN'
      ELSE 'OTHER'
    END
    ELSE 'OTHER'
  END
$$;

-- Ensure first_seen_at exists on source table before copying.
ALTER TABLE public.jobs ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- 2. Create partitioned shadow table + 5 partitions (idempotent if resuming).
CREATE TABLE IF NOT EXISTS public.jobs_new (
    id UUID NOT NULL,
    job_fingerprint VARCHAR(64) NOT NULL,
    region TEXT NOT NULL DEFAULT 'OTHER',
    company TEXT NOT NULL,
    title TEXT NOT NULL,
    location TEXT,
    url TEXT NOT NULL,
    apply_url TEXT,
    ats_provider VARCHAR(32),
    external_job_id TEXT,
    workplace_type VARCHAR(16) DEFAULT 'onsite',
    country_code VARCHAR(2),
    employment_type VARCHAR(16) DEFAULT 'full_time',
    status VARCHAR(16) DEFAULT 'active',
    raw_description TEXT,
    cleaned_description TEXT,
    content_hash VARCHAR(64),
    structured_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    verification_count INT DEFAULT 1,
    posted_at TIMESTAMP WITH TIME ZONE,
    last_verified_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    first_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    uploader_node_id UUID REFERENCES client_nodes(node_id) ON DELETE SET NULL,
    uploader_ip_hash VARCHAR(64),
    is_flagged BOOLEAN DEFAULT FALSE,
    search_tsv tsvector,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    core_title text,
    job_category text,
    seniority text,
    yoe_min int,
    yoe_max int,
    skills text[],
    cities text[],
    group_id text,
    hidden_reason text GENERATED ALWAYS AS (structured_metadata->>'hidden_reason') STORED,
    apply_process text GENERATED ALWAYS AS (structured_metadata->>'apply_process') STORED,
    source text GENERATED ALWAYS AS (structured_metadata->>'source') STORED,
    source_url text GENERATED ALWAYS AS (structured_metadata->>'source_url') STORED,
    PRIMARY KEY (id, region),
    CONSTRAINT jobs_new_job_fingerprint_region_key UNIQUE (job_fingerprint, region)
) PARTITION BY LIST (region);

CREATE TABLE IF NOT EXISTS public.jobs_new_in    PARTITION OF public.jobs_new FOR VALUES IN ('IN');
CREATE TABLE IF NOT EXISTS public.jobs_new_us    PARTITION OF public.jobs_new FOR VALUES IN ('US');
CREATE TABLE IF NOT EXISTS public.jobs_new_eu    PARTITION OF public.jobs_new FOR VALUES IN ('EU');
CREATE TABLE IF NOT EXISTS public.jobs_new_apac  PARTITION OF public.jobs_new FOR VALUES IN ('APAC');
CREATE TABLE IF NOT EXISTS public.jobs_new_other PARTITION OF public.jobs_new FOR VALUES IN ('OTHER');

ALTER TABLE public.jobs_new_in    SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
ALTER TABLE public.jobs_new_us    SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
ALTER TABLE public.jobs_new_eu    SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
ALTER TABLE public.jobs_new_apac  SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
ALTER TABLE public.jobs_new_other SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);

-- 3. Batch-copy rows using PK keyset pagination, committing every 25,000 rows to bound RAM/WAL.
CREATE OR REPLACE PROCEDURE pg_temp.cutover_copy_jobs(batch_size int DEFAULT 25000)
LANGUAGE plpgsql AS $$
DECLARE
  last_id uuid := '00000000-0000-0000-0000-000000000000'::uuid;
  max_id uuid;
  copied bigint := 0;
  batch_rows int;
BEGIN
  LOOP
    SELECT id INTO max_id
    FROM (
      SELECT id FROM public.jobs
      WHERE id > last_id
      ORDER BY id
      LIMIT batch_size
    ) s
    ORDER BY id DESC
    LIMIT 1;

    EXIT WHEN max_id IS NULL;

    SET LOCAL synchronous_commit = off;
    INSERT INTO public.jobs_new (
      id, job_fingerprint, region, company, title, location, url, apply_url, ats_provider, external_job_id,
      workplace_type, country_code, employment_type, status, raw_description, cleaned_description, content_hash,
      structured_metadata, verification_count, posted_at, last_verified_at, created_at, first_seen_at, uploader_node_id,
      uploader_ip_hash, is_flagged, search_tsv, updated_at, core_title, job_category, seniority,
      yoe_min, yoe_max, skills, cities, group_id
    )
    SELECT
      id, job_fingerprint, public.job_region(country_code, location),
      company, title, location, url, apply_url, ats_provider, external_job_id,
      workplace_type, country_code, employment_type, status, raw_description, cleaned_description, content_hash,
      structured_metadata, verification_count, posted_at, last_verified_at, created_at, first_seen_at, uploader_node_id,
      uploader_ip_hash, is_flagged,
      CASE WHEN public.job_region(country_code, location) = 'IN' THEN search_tsv ELSE NULL END,
      updated_at, core_title, job_category, seniority,
      yoe_min, yoe_max, skills, cities, group_id
    FROM public.jobs
    WHERE id > last_id AND id <= max_id
    ORDER BY id
    ON CONFLICT (job_fingerprint, region) DO NOTHING;

    GET DIAGNOSTICS batch_rows = ROW_COUNT;
    copied := copied + batch_rows;
    last_id := max_id;
    COMMIT;

    RAISE NOTICE 'Copied batch ending at % (+% rows, total inserted %)', last_id, batch_rows, copied;
  END LOOP;
END $$;

CALL pg_temp.cutover_copy_jobs(25000);

-- 4. Build secondary indexes before swap (moderate memory for 8 GB host).
SET maintenance_work_mem = '256MB';

CREATE INDEX IF NOT EXISTS idx_jobs_new_created_at ON public.jobs_new(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_new_provider ON public.jobs_new(ats_provider);
CREATE INDEX IF NOT EXISTS idx_jobs_new_workplace_country ON public.jobs_new(workplace_type, country_code);
CREATE INDEX IF NOT EXISTS idx_jobs_new_updated_at_id ON public.jobs_new(updated_at, id);
CREATE INDEX IF NOT EXISTS idx_jobs_new_skills ON public.jobs_new USING GIN (skills);
CREATE INDEX IF NOT EXISTS idx_jobs_new_cities ON public.jobs_new USING GIN (cities);
CREATE INDEX IF NOT EXISTS idx_jobs_new_job_category ON public.jobs_new (job_category);
CREATE INDEX IF NOT EXISTS idx_jobs_new_seniority ON public.jobs_new (seniority);
CREATE INDEX IF NOT EXISTS idx_jobs_new_yoe_min ON public.jobs_new (yoe_min);
CREATE INDEX IF NOT EXISTS idx_jobs_new_group_active ON public.jobs_new (group_id)
  WHERE group_id IS NOT NULL AND status = 'active' AND is_flagged = false;
CREATE INDEX IF NOT EXISTS idx_jobs_new_visible_created ON public.jobs_new (created_at DESC)
  WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_new_active_company ON public.jobs_new (LOWER(TRIM(company)), posted_at DESC NULLS LAST, created_at DESC)
  INCLUDE (company, id, hidden_reason, country_code) WHERE status = 'active' AND is_flagged = false;
CREATE INDEX IF NOT EXISTS idx_jobs_new_visible_id ON public.jobs_new (id)
  WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_new_visible_sort ON public.jobs_new ((COALESCE(posted_at, created_at)) DESC NULLS LAST)
  WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_new_feed_cover ON public.jobs_new ((COALESCE(posted_at, created_at)) DESC NULLS LAST)
  INCLUDE (id, region, country_code, workplace_type, location, group_id, company, posted_at, created_at)
  WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_new_active_company_key ON public.jobs_new (public.company_key(company), posted_at DESC NULLS LAST, created_at DESC)
  INCLUDE (company, id, hidden_reason, country_code) WHERE status = 'active' AND is_flagged = false;
CREATE INDEX IF NOT EXISTS idx_jobs_new_visible_country_sort ON public.jobs_new (country_code, (COALESCE(posted_at, created_at)) DESC NULLS LAST)
  WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_new_visible_nocity ON public.jobs_new (country_code)
  WHERE cities IS NULL AND status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_new_not_active ON public.jobs_new (status) WHERE status IS DISTINCT FROM 'active';

-- Heavy GIN/FTS/trigram indexes strictly on jobs_in.
CREATE INDEX IF NOT EXISTS idx_jobs_new_company_trgm ON public.jobs_new_in USING gin (LOWER(company) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_jobs_new_search_tsv ON public.jobs_new_in USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_jobs_new_title_tsv ON public.jobs_new_in USING GIN (to_tsvector('english', coalesce(title, '')));
CREATE INDEX IF NOT EXISTS idx_jobs_new_location_trgm ON public.jobs_new_in USING gin (location gin_trgm_ops);

RESET maintenance_work_mem;

ANALYZE public.jobs_new;

-- 5. Atomic swap, FK removal, trigger installation, and grant preservation.
BEGIN;
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  old_n bigint;
  new_n bigint;
  r RECORD;
  idx RECORD;
BEGIN
  SELECT count(*) INTO old_n FROM public.jobs;
  SELECT count(*) INTO new_n FROM public.jobs_new;
  IF new_n < old_n THEN
    RAISE EXCEPTION 'Row count mismatch before swap (old=%, new=%); aborting.', old_n, new_n;
  END IF;

  -- Drop all child FKs referencing public.jobs.
  FOR r IN
    SELECT conrelid::regclass AS tbl, conname
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.jobs'::regclass
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', r.tbl, r.conname);
  END LOOP;

  -- Rename old PK constraint & indexes on jobs so canonical names are free for jobs_new.
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.jobs'::regclass AND conname = 'jobs_pkey') THEN
    ALTER TABLE public.jobs RENAME CONSTRAINT jobs_pkey TO jobs_old_pkey;
  END IF;
  FOR idx IN
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'jobs' AND indexname LIKE 'idx_jobs_%'
  LOOP
    EXECUTE format('ALTER INDEX public.%I RENAME TO %I', idx.indexname, idx.indexname || '_old');
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_job_scores_job ON public.user_job_scores(job_id);
CREATE INDEX IF NOT EXISTS idx_telegram_alerts_job ON public.telegram_alerts(job_id);

CREATE OR REPLACE FUNCTION public.ensure_vector_schema() RETURNS boolean LANGUAGE plpgsql AS $fn$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
            RETURN false;
        END IF;
        BEGIN
            CREATE EXTENSION IF NOT EXISTS vector;
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'pgvector is installed but CREATE EXTENSION vector failed (%); ranking stays on keywords', SQLERRM;
            RETURN false;
        END;
    END IF;

    CREATE TABLE IF NOT EXISTS job_embeddings (
        job_id UUID PRIMARY KEY,
        model TEXT NOT NULL,
        dims INT NOT NULL,
        embedding vector(768) NOT NULL,
        input_hash TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_job_embeddings_hnsw ON job_embeddings USING hnsw (embedding vector_cosine_ops);
    CREATE INDEX IF NOT EXISTS idx_job_embeddings_created ON job_embeddings(created_at);

    CREATE TABLE IF NOT EXISTS profile_embeddings (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        embedding vector(768) NOT NULL,
        profile_hash TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    RETURN true;
END
$fn$;

CREATE OR REPLACE FUNCTION public.jobs_before_write() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.status, NEW.is_flagged, NEW.company, NEW.title, NEW.location, NEW.url, NEW.apply_url,
        NEW.workplace_type, NEW.country_code, NEW.raw_description, NEW.cleaned_description,
        NEW.structured_metadata, NEW.posted_at)
       IS NOT DISTINCT FROM
       (OLD.status, OLD.is_flagged, OLD.company, OLD.title, OLD.location, OLD.url, OLD.apply_url,
        OLD.workplace_type, OLD.country_code, OLD.raw_description, OLD.cleaned_description,
        OLD.structured_metadata, OLD.posted_at)
    THEN
      RETURN NEW;
    END IF;
    NEW.region := public.job_region(NEW.country_code, NEW.location);
    NEW.updated_at := CURRENT_TIMESTAMP;
    IF NEW.region IS DISTINCT FROM 'IN' THEN
      NEW.search_tsv := NULL;
      RETURN NEW;
    END IF;
    IF OLD.region IS NOT DISTINCT FROM 'IN' AND OLD.search_tsv IS NOT NULL AND
       (NEW.title, NEW.company, NEW.cleaned_description, NEW.raw_description, NEW.structured_metadata)
       IS NOT DISTINCT FROM
       (OLD.title, OLD.company, OLD.cleaned_description, OLD.raw_description, OLD.structured_metadata)
    THEN
      RETURN NEW;
    END IF;
  ELSE
    IF NEW.region IS DISTINCT FROM 'IN' THEN
      NEW.search_tsv := NULL;
      RETURN NEW;
    END IF;
  END IF;
  NEW.search_tsv :=
      to_tsvector('english',
          coalesce(NEW.title, '') || ' ' || coalesce(NEW.company, '') || ' ' ||
          left(coalesce(NEW.cleaned_description, ''), 100000) || ' ' ||
          left(coalesce(NEW.raw_description, ''), 100000))
      || jsonb_to_tsvector('english', coalesce(NEW.structured_metadata, '{}'::jsonb), '["string"]');
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.jobs_after_delete_cleanup() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.jobs WHERE id = OLD.id) THEN
    RETURN NULL;
  END IF;
  DELETE FROM public.job_reports WHERE job_id = OLD.id;
  DELETE FROM public.telegram_alerts WHERE job_id = OLD.id;
  DELETE FROM public.user_job_scores WHERE job_id = OLD.id;
  DELETE FROM public.user_rank_scores WHERE job_id = OLD.id;
  UPDATE public.documents SET job_id = NULL WHERE job_id = OLD.id;
  UPDATE public.user_pipeline SET job_id = NULL WHERE job_id = OLD.id;
  UPDATE public.user_drafts SET job_id = NULL WHERE job_id = OLD.id;
  UPDATE public.app_feedback SET job_id = NULL WHERE job_id = OLD.id;
  IF to_regclass('public.job_embeddings') IS NOT NULL THEN
    DELETE FROM public.job_embeddings WHERE job_id = OLD.id;
  END IF;
  RETURN NULL;
END $$;

ALTER FUNCTION public.jobs_promote_cols() SET search_path = public;

ALTER TABLE public.jobs RENAME TO jobs_old;
ALTER TABLE public.jobs_new RENAME TO jobs;
ALTER TABLE public.jobs RENAME CONSTRAINT jobs_new_pkey TO jobs_pkey;
ALTER TABLE public.jobs RENAME CONSTRAINT jobs_new_job_fingerprint_region_key TO jobs_job_fingerprint_region_key;

ALTER TABLE public.jobs_new_in    RENAME TO jobs_in;
ALTER TABLE public.jobs_new_us    RENAME TO jobs_us;
ALTER TABLE public.jobs_new_eu    RENAME TO jobs_eu;
ALTER TABLE public.jobs_new_apac  RENAME TO jobs_apac;
ALTER TABLE public.jobs_new_other RENAME TO jobs_other;

ALTER INDEX public.idx_jobs_new_created_at         RENAME TO idx_jobs_created_at;
ALTER INDEX public.idx_jobs_new_provider           RENAME TO idx_jobs_provider;
ALTER INDEX public.idx_jobs_new_workplace_country  RENAME TO idx_jobs_workplace_country;
ALTER INDEX public.idx_jobs_new_updated_at_id      RENAME TO idx_jobs_updated_at_id;
ALTER INDEX public.idx_jobs_new_skills             RENAME TO idx_jobs_skills;
ALTER INDEX public.idx_jobs_new_cities             RENAME TO idx_jobs_cities;
ALTER INDEX public.idx_jobs_new_job_category       RENAME TO idx_jobs_job_category;
ALTER INDEX public.idx_jobs_new_seniority          RENAME TO idx_jobs_seniority;
ALTER INDEX public.idx_jobs_new_yoe_min            RENAME TO idx_jobs_yoe_min;
ALTER INDEX public.idx_jobs_new_group_active       RENAME TO idx_jobs_group_active;
ALTER INDEX public.idx_jobs_new_visible_created    RENAME TO idx_jobs_visible_created;
ALTER INDEX public.idx_jobs_new_active_company     RENAME TO idx_jobs_active_company;
ALTER INDEX public.idx_jobs_new_visible_id         RENAME TO idx_jobs_visible_id;
ALTER INDEX public.idx_jobs_new_visible_sort       RENAME TO idx_jobs_visible_sort;
ALTER INDEX public.idx_jobs_new_feed_cover         RENAME TO idx_jobs_feed_cover;
ALTER INDEX public.idx_jobs_new_active_company_key RENAME TO idx_jobs_active_company_key;
ALTER INDEX public.idx_jobs_new_visible_country_sort RENAME TO idx_jobs_visible_country_sort;
ALTER INDEX public.idx_jobs_new_visible_nocity     RENAME TO idx_jobs_visible_nocity;
ALTER INDEX public.idx_jobs_new_not_active         RENAME TO idx_jobs_not_active;
ALTER INDEX public.idx_jobs_new_company_trgm       RENAME TO idx_jobs_company_trgm;
ALTER INDEX public.idx_jobs_new_search_tsv         RENAME TO idx_jobs_search_tsv;
ALTER INDEX public.idx_jobs_new_title_tsv          RENAME TO idx_jobs_title_tsv;
ALTER INDEX public.idx_jobs_new_location_trgm      RENAME TO idx_jobs_location_trgm;

DROP TRIGGER IF EXISTS jobs_before_write ON public.jobs;
CREATE TRIGGER jobs_before_write BEFORE INSERT OR UPDATE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.jobs_before_write();
DROP TRIGGER IF EXISTS jobs_promote_cols ON public.jobs;
CREATE TRIGGER jobs_promote_cols BEFORE INSERT OR UPDATE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.jobs_promote_cols();
DROP TRIGGER IF EXISTS jobs_after_delete_cleanup ON public.jobs;
CREATE TRIGGER jobs_after_delete_cleanup AFTER DELETE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.jobs_after_delete_cleanup();

-- Copy non-owner grants (e.g. seeder_writer) from jobs_old to partitioned jobs + leaf partitions.
DO $$
DECLARE
  g RECORD;
  tbl text;
BEGIN
  FOR g IN
    SELECT DISTINCT grantee, privilege_type
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name = 'jobs_old'
      AND grantee <> grantor AND grantee <> 'PUBLIC'
  LOOP
    FOREACH tbl IN ARRAY ARRAY['jobs', 'jobs_in', 'jobs_us', 'jobs_eu', 'jobs_apac', 'jobs_other'] LOOP
      EXECUTE format('GRANT %s ON TABLE public.%I TO %I', g.privilege_type, tbl, g.grantee);
    END LOOP;
  END LOOP;
END $$;

COMMIT;

-- 6. Summary check.
SELECT region, count(*) AS rows, pg_size_pretty(pg_total_relation_size('public.jobs_' || lower(region))) AS size
FROM public.jobs
GROUP BY region
ORDER BY rows DESC;
