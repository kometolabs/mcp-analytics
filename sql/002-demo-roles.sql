-- Isolated demo roles only. The owner enables LOGIN and supplies passwords in the
-- environment-specific init script; do not commit production credentials here.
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
