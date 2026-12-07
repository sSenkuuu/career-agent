-- Throwaway schema for the self-host crawler tests (tests/test_selfhost.py). NOT the real schema: the API owns all DDL
-- (career-agent-api schema.selfhost.sql). The selfhost_* tables are the contract's (SELFHOST_CONTRACT.md section 5);
-- the jobs table, its triggers and promoted/generated columns are copied from career-agent-api schema.sql at origin/main
-- d8eba77 (uploader_node_id's foreign key to client_nodes dropped). Re-copy when that DDL changes.

CREATE TABLE IF NOT EXISTS selfhost_catalog (id text PRIMARY KEY, company text NOT NULL, provider text, domain text, country text,
    url text, api text, extra jsonb NOT NULL DEFAULT '{}'::jsonb, source text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS selfhost_boards (catalog_id text PRIMARY KEY, selected boolean NOT NULL DEFAULT true,
    custom boolean NOT NULL DEFAULT false, added_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS selfhost_crawl_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), board_ids text[],
    requested_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz);
CREATE TABLE IF NOT EXISTS selfhost_crawl_runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz, boards int NOT NULL DEFAULT 0, jobs_seen int NOT NULL DEFAULT 0, jobs_new int NOT NULL DEFAULT 0,
    jobs_expired int NOT NULL DEFAULT 0, errors jsonb NOT NULL DEFAULT '[]'::jsonb);
CREATE TABLE IF NOT EXISTS selfhost_state (key text PRIMARY KEY, value jsonb);

CREATE OR REPLACE FUNCTION job_region(cc text, loc text) RETURNS text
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

CREATE TABLE IF NOT EXISTS jobs (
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
    uploader_node_id UUID,
    uploader_ip_hash VARCHAR(64),
    is_flagged BOOLEAN DEFAULT FALSE,
    search_tsv tsvector,
    PRIMARY KEY (id, region),
    CONSTRAINT jobs_job_fingerprint_region_key UNIQUE (job_fingerprint, region)
) PARTITION BY LIST (region);

CREATE TABLE IF NOT EXISTS jobs_in    PARTITION OF jobs FOR VALUES IN ('IN');
CREATE TABLE IF NOT EXISTS jobs_us    PARTITION OF jobs FOR VALUES IN ('US');
CREATE TABLE IF NOT EXISTS jobs_eu    PARTITION OF jobs FOR VALUES IN ('EU');
CREATE TABLE IF NOT EXISTS jobs_apac  PARTITION OF jobs FOR VALUES IN ('APAC');
CREATE TABLE IF NOT EXISTS jobs_other PARTITION OF jobs FOR VALUES IN ('OTHER');

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE OR REPLACE FUNCTION jobs_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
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
    NEW.region := job_region(NEW.country_code, NEW.location);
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

DROP TRIGGER IF EXISTS jobs_before_write ON jobs;
CREATE TRIGGER jobs_before_write BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_before_write();

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS core_title text,
  ADD COLUMN IF NOT EXISTS job_category text,
  ADD COLUMN IF NOT EXISTS seniority text,
  ADD COLUMN IF NOT EXISTS yoe_min int,
  ADD COLUMN IF NOT EXISTS yoe_max int,
  ADD COLUMN IF NOT EXISTS skills text[],
  ADD COLUMN IF NOT EXISTS cities text[];

-- One definition, used by the trigger and the backfill so they cannot disagree.
-- Text only when the JSON value is a string; ints only when it is a number in 0..100 (a wild value
-- must not make an INSERT fail); lists keep string elements only; empty lists become NULL.
CREATE OR REPLACE FUNCTION jobs_promoted_cols(m jsonb)
RETURNS TABLE (core_title text, job_category text, seniority text, yoe_min int, yoe_max int, skills text[], cities text[])
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT
    CASE WHEN jsonb_typeof(m->'core_title') = 'string' THEN m->>'core_title' END,
    CASE WHEN jsonb_typeof(m->'job_category') = 'string' THEN m->>'job_category' END,
    CASE WHEN jsonb_typeof(m->'seniority') = 'string' THEN m->>'seniority' END,
    CASE WHEN jsonb_typeof(m->'yoe_min') = 'number' AND (m->>'yoe_min')::numeric BETWEEN 0 AND 100
         THEN round((m->>'yoe_min')::numeric)::int END,
    CASE WHEN jsonb_typeof(m->'yoe_max') = 'number' AND (m->>'yoe_max')::numeric BETWEEN 0 AND 100
         THEN round((m->>'yoe_max')::numeric)::int END,
    (SELECT array_agg(DISTINCT s ORDER BY s) FROM (
       SELECT lower(btrim(e.v #>> '{}')) AS s
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m->'tech_stack') = 'array' THEN m->'tech_stack' ELSE '[]' END) e(v)
        WHERE jsonb_typeof(e.v) = 'string'
       UNION ALL
       SELECT lower(btrim(e.v #>> '{}'))
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m->'required_skills') = 'array' THEN m->'required_skills' ELSE '[]' END) e(v)
        WHERE jsonb_typeof(e.v) = 'string') x WHERE s <> ''),
    (SELECT array_agg(c.v #>> '{}' ORDER BY c.n)
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m->'cities') = 'array' THEN m->'cities' ELSE '[]' END)
            WITH ORDINALITY c(v, n)
      WHERE jsonb_typeof(c.v) = 'string' AND btrim(c.v #>> '{}') <> '')
$$;

CREATE OR REPLACE FUNCTION jobs_promote_cols() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.structured_metadata IS NOT DISTINCT FROM OLD.structured_metadata THEN
    RETURN NEW;
  END IF;
  SELECT p.core_title, p.job_category, p.seniority, p.yoe_min, p.yoe_max, p.skills, p.cities
    INTO NEW.core_title, NEW.job_category, NEW.seniority, NEW.yoe_min, NEW.yoe_max, NEW.skills, NEW.cities
    FROM jobs_promoted_cols(NEW.structured_metadata) p;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS jobs_promote_cols ON jobs;
CREATE TRIGGER jobs_promote_cols BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_promote_cols();

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS group_id text;
ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS hidden_reason text GENERATED ALWAYS AS (structured_metadata->>'hidden_reason') STORED,
  ADD COLUMN IF NOT EXISTS apply_process text GENERATED ALWAYS AS (structured_metadata->>'apply_process') STORED,
  ADD COLUMN IF NOT EXISTS source text GENERATED ALWAYS AS (structured_metadata->>'source') STORED,
  ADD COLUMN IF NOT EXISTS source_url text GENERATED ALWAYS AS (structured_metadata->>'source_url') STORED;
