-- 0101_jobs_region_partitions: declarative LIST (region) partitioning on jobs,
-- heavy FTS/trigram indexes strictly on jobs_in, NULL search_tsv for non-IN rows,
-- and AFTER DELETE trigger cleanup replacing child FKs to jobs(id).
--
-- Safe in all three paths:
--   1. Existing DB after scripts/cutover_jobs_partitions.sql (relkind = 'p'): fast metadata/trigger pass.
--   2. Existing unpartitioned DB (relkind = 'r'): converts jobs in-place in one migration.
--   3. Fresh schema.sql + 0006..0101 replay (selfhost-baseline.sh / selfhost-baseline.test.ts):
--      restores heavy indexes strictly on jobs_in and final trigger definitions.

SET LOCAL lock_timeout = '10s';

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

-- 2. ensure_vector_schema without FK on job_embeddings (jobs PK is now (id, region)).
CREATE OR REPLACE FUNCTION ensure_vector_schema() RETURNS boolean LANGUAGE plpgsql AS $fn$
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

-- 3. Drop any remaining child FKs referencing public.jobs and add user_job_scores lookup index.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conrelid::regclass AS tbl, conname
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.jobs'::regclass
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', r.tbl, r.conname);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_job_scores_job ON user_job_scores(job_id);
CREATE INDEX IF NOT EXISTS idx_telegram_alerts_job ON public.telegram_alerts(job_id);

-- 4. Ensure first_seen_at exists and convert unpartitioned public.jobs (relkind = 'r') into partitioned public.jobs (relkind = 'p').
ALTER TABLE public.jobs ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.jobs'::regclass AND relkind = 'r') THEN
    CREATE TABLE jobs_new (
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

    CREATE TABLE jobs_in    PARTITION OF jobs_new FOR VALUES IN ('IN');
    CREATE TABLE jobs_us    PARTITION OF jobs_new FOR VALUES IN ('US');
    CREATE TABLE jobs_eu    PARTITION OF jobs_new FOR VALUES IN ('EU');
    CREATE TABLE jobs_apac  PARTITION OF jobs_new FOR VALUES IN ('APAC');
    CREATE TABLE jobs_other PARTITION OF jobs_new FOR VALUES IN ('OTHER');

    ALTER TABLE jobs_in    SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
    ALTER TABLE jobs_us    SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
    ALTER TABLE jobs_eu    SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
    ALTER TABLE jobs_apac  SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);
    ALTER TABLE jobs_other SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05);

    INSERT INTO jobs_new (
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
    ON CONFLICT (job_fingerprint, region) DO NOTHING;

    DROP TABLE public.jobs;
    ALTER TABLE public.jobs_new RENAME TO jobs;
    ALTER TABLE public.jobs RENAME CONSTRAINT jobs_new_pkey TO jobs_pkey;
    ALTER TABLE public.jobs RENAME CONSTRAINT jobs_new_job_fingerprint_region_key TO jobs_job_fingerprint_region_key;

    CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_provider ON jobs(ats_provider);
    CREATE INDEX IF NOT EXISTS idx_jobs_workplace_country ON jobs(workplace_type, country_code);
    CREATE INDEX IF NOT EXISTS idx_jobs_updated_at_id ON jobs(updated_at, id);
    CREATE INDEX IF NOT EXISTS idx_jobs_skills ON jobs USING GIN (skills);
    CREATE INDEX IF NOT EXISTS idx_jobs_cities ON jobs USING GIN (cities);
    CREATE INDEX IF NOT EXISTS idx_jobs_job_category ON jobs (job_category);
    CREATE INDEX IF NOT EXISTS idx_jobs_seniority ON jobs (seniority);
    CREATE INDEX IF NOT EXISTS idx_jobs_yoe_min ON jobs (yoe_min);
    CREATE INDEX IF NOT EXISTS idx_jobs_group_active ON jobs (group_id) WHERE group_id IS NOT NULL AND status = 'active' AND is_flagged = false;
    CREATE INDEX IF NOT EXISTS idx_jobs_visible_created ON jobs (created_at DESC)
      WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
    CREATE INDEX IF NOT EXISTS idx_jobs_active_company ON jobs (LOWER(TRIM(company)), posted_at DESC NULLS LAST, created_at DESC)
      INCLUDE (company, id, hidden_reason, country_code) WHERE status = 'active' AND is_flagged = false;
    CREATE INDEX IF NOT EXISTS idx_jobs_visible_id ON jobs (id)
      WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
    CREATE INDEX IF NOT EXISTS idx_jobs_visible_sort ON jobs ((COALESCE(posted_at, created_at)) DESC NULLS LAST)
      WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
    CREATE INDEX IF NOT EXISTS idx_jobs_feed_cover ON jobs ((COALESCE(posted_at, created_at)) DESC NULLS LAST)
      INCLUDE (id, region, country_code, workplace_type, location, group_id, company, posted_at, created_at)
      WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
    CREATE INDEX IF NOT EXISTS idx_jobs_active_company_key ON jobs (public.company_key(company), posted_at DESC NULLS LAST, created_at DESC)
      INCLUDE (company, id, hidden_reason, country_code) WHERE status = 'active' AND is_flagged = false;
    CREATE INDEX IF NOT EXISTS idx_jobs_visible_country_sort ON jobs (country_code, (COALESCE(posted_at, created_at)) DESC NULLS LAST)
      WHERE status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
    CREATE INDEX IF NOT EXISTS idx_jobs_visible_nocity ON jobs (country_code)
      WHERE cities IS NULL AND status = 'active' AND is_flagged = false AND hidden_reason IS NULL;
    CREATE INDEX IF NOT EXISTS idx_jobs_not_active ON jobs (status) WHERE status IS DISTINCT FROM 'active';
  END IF;
END $$;

-- 5. Heavy GIN/FTS/trigram indexes strictly on jobs_in (drop parent copy if replayed by 0011..0078).
DO $$
DECLARE
  idx text;
BEGIN
  FOREACH idx IN ARRAY ARRAY['idx_jobs_search_tsv', 'idx_jobs_company_trgm', 'idx_jobs_title_tsv', 'idx_jobs_location_trgm'] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = idx AND i.indrelid = 'public.jobs'::regclass
    ) THEN
      EXECUTE format('DROP INDEX public.%I', idx);
    END IF;
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_jobs_company_trgm ON jobs_in USING gin (LOWER(company) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_jobs_search_tsv ON jobs_in USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_jobs_title_tsv ON jobs_in USING GIN (to_tsvector('english', coalesce(title, '')));
CREATE INDEX IF NOT EXISTS idx_jobs_location_trgm ON jobs_in USING gin (location gin_trgm_ops);

-- 6. Null any stray search_tsv outside jobs_in (no-op when already NULL).
UPDATE public.jobs SET search_tsv = NULL WHERE region <> 'IN' AND search_tsv IS NOT NULL;

-- 7. Region-aware triggers (pinned search_path for search_path = '' safety).
CREATE OR REPLACE FUNCTION jobs_before_write() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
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

CREATE OR REPLACE FUNCTION jobs_after_delete_cleanup() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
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

ALTER FUNCTION jobs_promote_cols() SET search_path = public;

DROP TRIGGER IF EXISTS jobs_before_write ON jobs;
CREATE TRIGGER jobs_before_write BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_before_write();
DROP TRIGGER IF EXISTS jobs_promote_cols ON jobs;
CREATE TRIGGER jobs_promote_cols BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_promote_cols();
DROP TRIGGER IF EXISTS jobs_after_delete_cleanup ON jobs;
CREATE TRIGGER jobs_after_delete_cleanup AFTER DELETE ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_after_delete_cleanup();
