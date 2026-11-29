#!/usr/bin/env bash
set -euo pipefail
: "${ANALYTICS_WRITER_PASSWORD:?Set the synthetic demo writer password}"
: "${ANALYTICS_READER_PASSWORD:?Set the synthetic demo reader password}"
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 \
  --set=writer_password="$ANALYTICS_WRITER_PASSWORD" --set=reader_password="$ANALYTICS_READER_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE mcp_writer LOGIN PASSWORD %L', :'writer_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_writer') \gexec
SELECT format('CREATE ROLE mcp_reader LOGIN PASSWORD %L', :'reader_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_reader') \gexec
SQL
