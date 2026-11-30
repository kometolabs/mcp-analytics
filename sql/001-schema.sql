-- Run as the owner of the isolated analytics database, not the application writer.
-- Safe to rerun: it creates a new schema or converges an earlier alpha schema
-- without deleting events, then records its version in schema_info. Reapply the
-- roles file afterwards (`mcp-analytics-admin migrate` applies both together).
CREATE SCHEMA IF NOT EXISTS mcp_analytics;
REVOKE ALL ON SCHEMA mcp_analytics FROM PUBLIC;

-- Schema version 2. Version 1 was the first, unversioned alpha. Refuse to run
-- over a newer schema, whose changes this file would partly undo.
DO $version$
BEGIN
  -- Nested: PL/pgSQL plans a whole condition, so the inner query must only run
  -- once the table exists.
  IF to_regclass('mcp_analytics.schema_info') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM mcp_analytics.schema_info WHERE version > 2) THEN
      RAISE EXCEPTION 'The mcp_analytics schema is newer than this file (version 2); use the matching release';
    END IF;
  END IF;
END
$version$;

CREATE TABLE IF NOT EXISTS mcp_analytics.events (
  schema_version integer NOT NULL CHECK (schema_version = 1),
  event_id uuid NOT NULL,
  project_id text NOT NULL CHECK (project_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  server_id text NOT NULL CHECK (server_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  environment text NOT NULL CHECK (environment ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  occurred_at timestamptz NOT NULL CHECK (isfinite(occurred_at)),
  received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  kind text NOT NULL CHECK (kind IN ('tool_call', 'authorization', 'value_completed')),
  tool_name text CHECK (tool_name ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  outcome text CHECK (outcome IN ('ok', 'tool_error', 'exception', 'input_required')),
  duration_ms double precision CHECK (duration_ms >= 0 AND duration_ms < 'Infinity'::double precision),
  subject_hash text CHECK (subject_hash ~ '^[a-f0-9]{64}$'),
  identity_key_version text CHECK (identity_key_version ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  subject_type text CHECK (subject_type IN ('user', 'account', 'service')),
  client_application text NOT NULL DEFAULT 'unknown' CHECK (client_application ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  source_tag text CHECK (source_tag ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  operation_hash text CHECK (operation_hash ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (project_id, event_id),
  CHECK (
    (kind = 'tool_call' AND tool_name IS NOT NULL AND outcome IS NOT NULL AND duration_ms IS NOT NULL)
    OR (kind <> 'tool_call' AND outcome IS NULL AND duration_ms IS NULL)
  ),
  CHECK (
    (subject_hash IS NULL AND identity_key_version IS NULL AND subject_type IS NULL)
    OR (subject_hash IS NOT NULL AND identity_key_version IS NOT NULL AND subject_type IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS events_project_time ON mcp_analytics.events (project_id, server_id, environment, occurred_at);
CREATE INDEX IF NOT EXISTS events_tool_time ON mcp_analytics.events (project_id, server_id, environment, tool_name, occurred_at) WHERE kind = 'tool_call';
CREATE INDEX IF NOT EXISTS events_subject_time ON mcp_analytics.events (project_id, server_id, environment, subject_hash, identity_key_version, subject_type, occurred_at) WHERE subject_hash IS NOT NULL;

-- Treat the value definition as immutable within a dataset in the alpha. Use a
-- new project/server/environment key when choosing a different definition.
-- There is no default value action: a dataset without a row reports value
-- metrics as unavailable. existing_user_days labels tool-call cohort entries
-- that begin within that many days of the start of retained identified history
-- as existing users rather than new first-observed cohorts.
CREATE TABLE IF NOT EXISTS mcp_analytics.project_settings (
  project_id text NOT NULL CHECK (project_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  server_id text NOT NULL CHECK (server_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  environment text NOT NULL CHECK (environment ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  value_tool text CHECK (value_tool ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  value_mode text NOT NULL DEFAULT 'tool' CHECK (value_mode IN ('tool', 'application')),
  existing_user_days integer NOT NULL DEFAULT 14 CHECK (existing_user_days BETWEEN 0 AND 365),
  PRIMARY KEY (project_id, server_id, environment),
  CONSTRAINT project_settings_value_definition CHECK (value_mode = 'application' OR value_tool IS NOT NULL)
);

-- Converge an earlier alpha table: remove the demo value-action default and add
-- the existing-user window. Existing rows keep their explicit definitions.
ALTER TABLE mcp_analytics.project_settings
  ALTER COLUMN value_tool DROP DEFAULT,
  ALTER COLUMN value_tool DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS existing_user_days integer NOT NULL DEFAULT 14
    CHECK (existing_user_days BETWEEN 0 AND 365);
DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'mcp_analytics.project_settings'::regclass
      AND conname = 'project_settings_value_definition'
  ) THEN
    ALTER TABLE mcp_analytics.project_settings ADD CONSTRAINT project_settings_value_definition
      CHECK (value_mode = 'application' OR value_tool IS NOT NULL);
  END IF;
END
$migration$;

-- Deliberately list approved columns rather than exposing future table fields.
CREATE OR REPLACE VIEW mcp_analytics.grafana_events WITH (security_barrier = true) AS
SELECT schema_version, event_id, project_id, server_id, environment, occurred_at,
  received_at, kind, tool_name, outcome, duration_ms, subject_hash,
  identity_key_version, subject_type, client_application, source_tag, operation_hash
FROM mcp_analytics.events;

-- Lets the report state which value definition is in use.
CREATE OR REPLACE VIEW mcp_analytics.grafana_settings WITH (security_barrier = true) AS
SELECT project_id, server_id, environment, value_mode, value_tool, existing_user_days
FROM mcp_analytics.project_settings;

-- Define and restrict the functions atomically, including when this file is run
-- by psql without an outer transaction. Only the approved cohort columns leave
-- these owner-executed functions; callers retain no access to the base tables.
DO $migration$
DECLARE
  procedure regprocedure;
BEGIN
  -- CREATE OR REPLACE cannot change a result type. Recreate an earlier alpha
  -- function together with its dependent view; the roles file restores grants.
  FOREACH procedure IN ARRAY ARRAY[
    to_regprocedure('mcp_analytics.subject_cohorts_at(timestamptz)'),
    to_regprocedure('mcp_analytics.subject_cohorts_at(timestamptz, text[], text[], text[], timestamptz)')
  ] LOOP
    IF procedure IS NOT NULL AND pg_catalog.pg_get_function_result(procedure) <> 'TABLE(project_id text, '
        'server_id text, environment text, subject_hash text, identity_key_version text, subject_type text, '
        'cohort_started_at timestamp with time zone, cohort_kind text, client_application text, source_tag text, '
        'first_tool_at timestamp with time zone, activated_at timestamp with time zone, '
        'returned_week_two_at timestamp with time zone, returned_week_two boolean, value_configured boolean)' THEN
      DROP VIEW IF EXISTS mcp_analytics.subject_cohorts;
      EXECUTE format('DROP FUNCTION %s', procedure);
    END IF;
  END LOOP;
  -- The canonical cohort logic. Dashboards pass their selected datasets and
  -- range start, so unrelated datasets never enter the entry scan and only
  -- cohorts starting in the range get activation and return lookups. Every
  -- filter is a required plain = ANY so it can use the event indexes; an
  -- optional (NULL) filter would stop the planner from using them.
  EXECUTE $definition$
CREATE OR REPLACE FUNCTION mcp_analytics.subject_cohorts_at(
  cutoff_at timestamptz, projects text[], servers text[], environments text[], started_from timestamptz
)
RETURNS TABLE (
  project_id text, server_id text, environment text, subject_hash text,
  identity_key_version text, subject_type text, cohort_started_at timestamptz,
  cohort_kind text, client_application text, source_tag text,
  first_tool_at timestamptz, activated_at timestamptz,
  returned_week_two_at timestamptz, returned_week_two boolean,
  value_configured boolean
)
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH first_seen AS (
  -- The earliest retained authorization or tool call starts the cohort. A hash
  -- aggregate finds its timestamp without sorting every event by text keys.
  SELECT project_id, server_id, environment, subject_hash, identity_key_version, subject_type,
    MIN(occurred_at) AS cohort_started_at
  FROM mcp_analytics.events
  WHERE subject_hash IS NOT NULL AND kind IN ('authorization', 'tool_call')
    AND occurred_at < cutoff_at
    -- Entry and history are computed within a dataset, so dataset filters
    -- change which cohorts are returned, never how they are classified.
    AND project_id = ANY (projects) AND server_id = ANY (servers)
    AND environment = ANY (environments)
  GROUP BY project_id, server_id, environment, subject_hash, identity_key_version, subject_type
), entry AS (
  -- On equal timestamps an authorization wins, then the lowest event ID, so a
  -- later grant never re-dates a cohort and the entry labels are deterministic.
  SELECT f.*, pick.entry_kind, pick.client_application, pick.source_tag
  FROM first_seen f
  CROSS JOIN LATERAL (
    SELECT t.kind AS entry_kind, t.client_application, t.source_tag
    FROM mcp_analytics.events t
    WHERE t.project_id = f.project_id AND t.server_id = f.server_id AND t.environment = f.environment
      AND t.subject_hash = f.subject_hash AND t.identity_key_version = f.identity_key_version
      AND t.subject_type = f.subject_type AND t.occurred_at = f.cohort_started_at
      AND t.kind IN ('authorization', 'tool_call')
    ORDER BY CASE WHEN t.kind = 'authorization' THEN 0 ELSE 1 END, t.event_id
    LIMIT 1
  ) pick
), history AS (
  -- Retained identified history starts at the earliest entry in each identity
  -- scope. It moves after retention purges and restarts after key rotation.
  -- Entries before started_from still count here.
  SELECT project_id, server_id, environment, identity_key_version,
    MIN(cohort_started_at) AS history_started_at
  FROM entry
  GROUP BY project_id, server_id, environment, identity_key_version
), cohort AS (
  SELECT e.project_id, e.server_id, e.environment, e.subject_hash, e.identity_key_version,
    e.subject_type, e.cohort_started_at, e.client_application, e.source_tag,
    CASE
      WHEN e.entry_kind = 'authorization' THEN 'authorization'
      -- Users active since installation or since the retained history began
      -- are an existing population, not newly observed users.
      WHEN e.cohort_started_at < h.history_started_at
        + COALESCE(s.existing_user_days, 14) * INTERVAL '1 day' THEN 'existing'
      ELSE 'first_observed'
    END AS cohort_kind,
    s.value_tool, s.value_mode, (s.project_id IS NOT NULL) AS value_configured
  FROM entry e
  JOIN history h USING (project_id, server_id, environment, identity_key_version)
  LEFT JOIN mcp_analytics.project_settings s
    ON s.project_id = e.project_id AND s.server_id = e.server_id AND s.environment = e.environment
  WHERE e.cohort_started_at >= started_from
)
SELECT c.project_id, c.server_id, c.environment, c.subject_hash, c.identity_key_version,
  c.subject_type, c.cohort_started_at, c.cohort_kind, c.client_application, c.source_tag,
  first_tool.first_tool_at, activation.activated_at,
  repeat_use.returned_week_two_at,
  (repeat_use.returned_week_two_at IS NOT NULL) AS returned_week_two,
  c.value_configured
FROM cohort c
LEFT JOIN LATERAL (
  SELECT MIN(t.occurred_at) AS first_tool_at
  FROM mcp_analytics.events t
  WHERE t.project_id = c.project_id AND t.server_id = c.server_id AND t.environment = c.environment
    AND t.subject_hash = c.subject_hash AND t.identity_key_version = c.identity_key_version
    AND t.subject_type = c.subject_type AND t.kind = 'tool_call'
    AND t.occurred_at >= c.cohort_started_at
    AND t.occurred_at < cutoff_at
) first_tool ON true
-- An unconfigured dataset has no value definition and never activates.
LEFT JOIN LATERAL (
  SELECT MIN(v.occurred_at) AS activated_at
  FROM mcp_analytics.events v
  WHERE v.project_id = c.project_id AND v.server_id = c.server_id AND v.environment = c.environment
    AND v.subject_hash = c.subject_hash AND v.identity_key_version = c.identity_key_version
    AND v.subject_type = c.subject_type
    AND v.occurred_at >= c.cohort_started_at AND v.occurred_at < c.cohort_started_at + INTERVAL '7 days'
    AND v.occurred_at < cutoff_at
    AND ((c.value_mode = 'tool' AND v.kind = 'tool_call' AND v.tool_name = c.value_tool AND v.outcome = 'ok')
      OR (c.value_mode = 'application' AND v.kind = 'value_completed'))
) activation ON true
LEFT JOIN LATERAL (
  SELECT MIN(v.occurred_at) AS returned_week_two_at
  FROM mcp_analytics.events v
  WHERE v.project_id = c.project_id AND v.server_id = c.server_id AND v.environment = c.environment
    AND v.subject_hash = c.subject_hash AND v.identity_key_version = c.identity_key_version
    AND v.subject_type = c.subject_type
    AND v.occurred_at >= activation.activated_at + INTERVAL '7 days'
    AND v.occurred_at < activation.activated_at + INTERVAL '14 days'
    AND v.occurred_at < cutoff_at
    AND ((c.value_mode = 'tool' AND v.kind = 'tool_call' AND v.tool_name = c.value_tool AND v.outcome = 'ok')
      OR (c.value_mode = 'application' AND v.kind = 'value_completed'))
) repeat_use ON true;
$function$
  $definition$;
  REVOKE ALL ON FUNCTION mcp_analytics.subject_cohorts_at(timestamptz, text[], text[], text[], timestamptz) FROM PUBLIC;
  -- Kept for compatibility: every dataset and cohort at the cutoff.
  EXECUTE $definition$
CREATE OR REPLACE FUNCTION mcp_analytics.subject_cohorts_at(cutoff_at timestamptz)
RETURNS TABLE (
  project_id text, server_id text, environment text, subject_hash text,
  identity_key_version text, subject_type text, cohort_started_at timestamptz,
  cohort_kind text, client_application text, source_tag text,
  first_tool_at timestamptz, activated_at timestamptz,
  returned_week_two_at timestamptz, returned_week_two boolean,
  value_configured boolean
)
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
SELECT c.*
FROM (
  SELECT array_agg(DISTINCT project_id) AS projects, array_agg(DISTINCT server_id) AS servers,
    array_agg(DISTINCT environment) AS environments
  FROM mcp_analytics.events
  WHERE subject_hash IS NOT NULL
) every_dataset
CROSS JOIN LATERAL mcp_analytics.subject_cohorts_at(cutoff_at, every_dataset.projects,
  every_dataset.servers, every_dataset.environments, '-infinity'::timestamptz) c;
$function$
  $definition$;
  REVOKE ALL ON FUNCTION mcp_analytics.subject_cohorts_at(timestamptz) FROM PUBLIC;
  -- Keep the existing current-state view/API. Historical reports call the same
  -- canonical logic with their selected exclusive end time.
  CREATE OR REPLACE VIEW mcp_analytics.subject_cohorts WITH (security_barrier = true) AS
  SELECT * FROM mcp_analytics.subject_cohorts_at(CURRENT_TIMESTAMP);
END
$migration$;

-- One row: the version this file converged the schema to.
CREATE TABLE IF NOT EXISTS mcp_analytics.schema_info (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  version integer NOT NULL CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO mcp_analytics.schema_info (id, version) VALUES (true, 2)
ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, updated_at = CURRENT_TIMESTAMP;

REVOKE ALL ON ALL TABLES IN SCHEMA mcp_analytics FROM PUBLIC;
