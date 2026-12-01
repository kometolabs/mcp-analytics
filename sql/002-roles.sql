-- The writer and reader roles and their grants. Run as the database owner after
-- 001-schema.sql; safe to rerun. Roles are created NOLOGIN: the operator enables
-- LOGIN and sets passwords outside this file (`mcp-analytics-admin migrate` does
-- so when the role password variables are set).
-- Never commit credentials here.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_writer') THEN
    CREATE ROLE mcp_writer NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_reader') THEN
    CREATE ROLE mcp_reader NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA mcp_analytics TO mcp_writer, mcp_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA mcp_analytics FROM mcp_writer, mcp_reader;
GRANT INSERT ON mcp_analytics.events TO mcp_writer;
-- PostgreSQL checks the conflict-target columns for ON CONFLICT as well.
GRANT SELECT (project_id, event_id) ON mcp_analytics.events TO mcp_writer;
GRANT SELECT ON mcp_analytics.grafana_events, mcp_analytics.grafana_settings,
  mcp_analytics.subject_cohorts TO mcp_reader;
REVOKE ALL ON FUNCTION mcp_analytics.subject_cohorts_at(timestamptz),
  mcp_analytics.subject_cohorts_at(timestamptz, text[], text[], text[], timestamptz) FROM mcp_writer, mcp_reader;
GRANT EXECUTE ON FUNCTION mcp_analytics.subject_cohorts_at(timestamptz),
  mcp_analytics.subject_cohorts_at(timestamptz, text[], text[], text[], timestamptz) TO mcp_reader;

-- Grafana runs the page's SQL as the reader; bound each query. The benchmark's
-- slowest full refresh takes under 2 s. A query can still SET its own value, so
-- this stops accidental runaway queries, not a dashboard editor.
ALTER ROLE mcp_reader SET statement_timeout = '30s';
