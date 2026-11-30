-- Run as the owner of the isolated analytics database, not the application writer.
CREATE SCHEMA IF NOT EXISTS mcp_analytics;
REVOKE ALL ON SCHEMA mcp_analytics FROM PUBLIC;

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

-- Treat these definitions as immutable within a dataset in the alpha. Use a new
-- project/server/environment key when choosing a different activation definition.
CREATE TABLE IF NOT EXISTS mcp_analytics.project_settings (
  project_id text NOT NULL CHECK (project_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  server_id text NOT NULL CHECK (server_id ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  environment text NOT NULL CHECK (environment ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  value_tool text NOT NULL DEFAULT 'create_report' CHECK (value_tool ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'),
  value_mode text NOT NULL DEFAULT 'tool' CHECK (value_mode IN ('tool', 'application')),
  PRIMARY KEY (project_id, server_id, environment)
);

-- Deliberately list approved columns rather than exposing future table fields.
CREATE OR REPLACE VIEW mcp_analytics.grafana_events WITH (security_barrier = true) AS
SELECT schema_version, event_id, project_id, server_id, environment, occurred_at,
  received_at, kind, tool_name, outcome, duration_ms, subject_hash,
  identity_key_version, subject_type, client_application, source_tag, operation_hash
FROM mcp_analytics.events;

-- Define and restrict the function atomically, including when this file is run
-- by psql without an outer transaction. Only the approved cohort columns leave
-- this owner-executed function; callers retain no access to the base tables.
DO $migration$
BEGIN
  EXECUTE $definition$
CREATE OR REPLACE FUNCTION mcp_analytics.subject_cohorts_at(cutoff_at timestamptz)
RETURNS TABLE (
  project_id text, server_id text, environment text, subject_hash text,
  identity_key_version text, subject_type text, cohort_started_at timestamptz,
  cohort_kind text, client_application text, source_tag text,
  first_tool_at timestamptz, activated_at timestamptz,
  returned_week_two_at timestamptz, returned_week_two boolean
)
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH entry AS (
  SELECT DISTINCT ON (project_id, server_id, environment, subject_hash, identity_key_version, subject_type)
    project_id, server_id, environment, subject_hash, identity_key_version, subject_type,
    occurred_at AS cohort_started_at,
    CASE WHEN kind = 'authorization' THEN 'authorization' ELSE 'first_observed' END AS cohort_kind,
    client_application, source_tag
  FROM mcp_analytics.events
  WHERE subject_hash IS NOT NULL AND kind IN ('authorization', 'tool_call')
    AND occurred_at < cutoff_at
  ORDER BY project_id, server_id, environment, subject_hash, identity_key_version, subject_type,
    CASE WHEN kind = 'authorization' THEN 0 ELSE 1 END, occurred_at, event_id
), cohort AS (
  SELECT e.*, COALESCE(s.value_tool, 'create_report') AS value_tool,
    COALESCE(s.value_mode, 'tool') AS value_mode
  FROM entry e
  LEFT JOIN mcp_analytics.project_settings s USING (project_id, server_id, environment)
)
SELECT c.project_id, c.server_id, c.environment, c.subject_hash, c.identity_key_version,
  c.subject_type, c.cohort_started_at, c.cohort_kind, c.client_application, c.source_tag,
  first_tool.first_tool_at, activation.activated_at,
  repeat_use.returned_week_two_at,
  (repeat_use.returned_week_two_at IS NOT NULL) AS returned_week_two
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
  REVOKE ALL ON FUNCTION mcp_analytics.subject_cohorts_at(timestamptz) FROM PUBLIC;
END
$migration$;

-- Keep the existing current-state view/API. Historical reports call the same
-- canonical logic with their selected exclusive end time.
CREATE OR REPLACE VIEW mcp_analytics.subject_cohorts WITH (security_barrier = true) AS
SELECT * FROM mcp_analytics.subject_cohorts_at(CURRENT_TIMESTAMP);

REVOKE ALL ON ALL TABLES IN SCHEMA mcp_analytics FROM PUBLIC;
