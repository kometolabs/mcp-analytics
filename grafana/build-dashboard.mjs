import { mkdir, writeFile } from 'node:fs/promises';

// Dashboard JSON is generated from this file so the queries stay reviewable.
const datasource = { type: 'grafana-postgresql-datasource', uid: 'mcp-analytics-postgres' };
const datasets = (alias) => `${alias}.project_id IN (\${project:sqlstring})
  AND ${alias}.server_id IN (\${server:sqlstring})
  AND ${alias}.environment IN (\${environment:sqlstring})`;
const scope = (alias = 'e') => `${datasets(alias)}
  AND COALESCE(${alias}.client_application, 'unknown') IN (\${client:sqlstring})`;
const events = `FROM mcp_analytics.grafana_events e
WHERE e.occurred_at >= $__timeFrom()::timestamptz
  AND e.occurred_at < LEAST(NOW(), $__timeTo()::timestamptz)
  AND ${scope()}
  AND e.kind = 'tool_call'`;
// Existing users entered before the retained history window closed. They are
// counted in coverage only; the Cohort variable offers the two new-user kinds.
// The function receives the selected datasets and range start so it skips
// other datasets and earlier cohorts; the client filter applies afterwards
// because the entry client is only known once entry is computed.
const cohorts = `WITH cutoff AS (
  SELECT LEAST(NOW(), $__timeTo()::timestamptz) AS as_of
), in_range AS (
  SELECT c.*, cutoff.as_of
  FROM cutoff CROSS JOIN LATERAL mcp_analytics.subject_cohorts_at(cutoff.as_of,
    ARRAY[\${project:sqlstring}], ARRAY[\${server:sqlstring}], ARRAY[\${environment:sqlstring}],
    $__timeFrom()::timestamptz) c
  WHERE c.cohort_started_at >= $__timeFrom()::timestamptz
    AND c.cohort_started_at < cutoff.as_of
    AND ${scope('c')}
), selected AS (
  SELECT * FROM in_range WHERE cohort_kind IN (\${cohort:sqlstring})
), configured AS (
  SELECT EXISTS (SELECT 1 FROM mcp_analytics.grafana_settings s
    WHERE ${datasets('s')}) AS value_configured
)`;
const target = (rawSql, format = 'table') => ({
  refId: 'A', datasource, editorMode: 'code', format, rawQuery: true, rawSql,
});
const defaults = {
  color: { mode: 'fixed', fixedColor: '#635bff' },
  mappings: [], noValue: '—',
  thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }] },
};
let panelId = 0;
const panel = (type, title, gridPos, sql, options = {}, config = {}, description) => ({
  id: ++panelId, type, title, gridPos, datasource,
  transparent: true, description,
  fieldConfig: { defaults: { ...defaults, ...config }, overrides: [] },
  options, targets: sql ? [target(sql, type === 'timeseries' ? 'time_series' : 'table')] : [],
});
// Counts use 'locale' rather than 'short' so 1,131 is not scaled and rounded to "1 K".
// Durations leave decimals to Grafana: 211 ms stays "211 ms", 1,234 ms becomes "1.23 s".
const stat = (title, sql, x, unit = 'locale', description) => panel(
  'stat', title, { x, y: 2, w: 6, h: 4 }, sql,
  { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
    colorMode: 'none', graphMode: 'none', justifyMode: 'left', textMode: 'auto',
    wideLayout: true, orientation: 'horizontal' },
  { unit, ...(unit === 'ms' ? {} : { decimals: unit === 'percent' ? 1 : 0 }) }, description,
);
const tableOptions = { showHeader: true, cellHeight: 'sm', footer: { show: false }, sortBy: [] };
const numericTable = (title, gridPos, sql, description) => {
  const p = panel('table', title, gridPos, sql, tableOptions, { unit: 'locale', decimals: 0 }, description);
  p.fieldConfig.overrides = [
    { matcher: { id: 'byName', options: 'Success' }, properties: [{ id: 'unit', value: 'percent' }, { id: 'decimals', value: 1 }] },
    // A null value removes the table-wide decimals: 0, as for the p95 stat.
    { matcher: { id: 'byName', options: 'p95' }, properties: [{ id: 'unit', value: 'ms' }, { id: 'decimals', value: null }] },
  ];
  return p;
};
const countSubjects = `COUNT(DISTINCT (e.project_id, e.subject_hash, e.identity_key_version))
  FILTER (WHERE e.subject_hash IS NOT NULL)`;
const successRate = `100.0 * COUNT(*) FILTER (WHERE e.outcome = 'ok')
  / NULLIF(COUNT(*) FILTER (WHERE e.outcome IN ('ok', 'tool_error', 'exception')), 0)`;
const duration = `percentile_cont(0.95) WITHIN GROUP (ORDER BY e.duration_ms)
  FILTER (WHERE e.duration_ms IS NOT NULL AND e.outcome IN ('ok', 'tool_error', 'exception'))`;

// Names the selected projects and servers, but omits a part when every one of
// two or more values is selected, so the header never reads "All · All".
const scopePart = (column, variable, within) => `(SELECT CASE
    WHEN COUNT(*) = 1 OR COUNT(*) FILTER (WHERE ${column} IN (\${${variable}:sqlstring})) < COUNT(*)
    THEN string_agg(${column}, ' + ' ORDER BY ${column}) FILTER (WHERE ${column} IN (\${${variable}:sqlstring})) END
  FROM (SELECT DISTINCT ${column} FROM datasets${within ? ` WHERE ${within}` : ''}) choices)`;
const headingQuery = `WITH datasets AS (SELECT DISTINCT project_id, server_id FROM mcp_analytics.grafana_events)
SELECT concat_ws(' · ', 'MCP Analytics',
  ${scopePart('project_id', 'project')},
  ${scopePart('server_id', 'server', 'project_id IN (${project:sqlstring})')}) AS heading`;
const heading = {
  name: 'heading', label: 'Heading', type: 'query', datasource, query: headingQuery, definition: headingQuery,
  refresh: 1, sort: 0, hide: 2, multi: false, includeAll: false, skipUrlSync: true,
  options: [], current: { text: 'MCP Analytics', value: 'MCP Analytics' },
};
const HEADER = '## ${heading}';
const header = panel('text', '', { x: 0, y: 0, w: 24, h: 2 }, undefined,
  { mode: 'markdown', content: HEADER });

const trend = panel('timeseries', 'Activity', { x: 0, y: 6, w: 24, h: 8 },
  `SELECT $__timeGroupAlias(e.occurred_at, '1d'),
  COUNT(*) AS "Tool calls",
  ${countSubjects} AS "Active users"
${events}
GROUP BY 1
ORDER BY 1`,
  { tooltip: { mode: 'multi', sort: 'none' }, legend: { displayMode: 'list', placement: 'bottom', showLegend: true } },
  { unit: 'locale', decimals: 0, custom: {
    drawStyle: 'line', lineInterpolation: 'smooth', lineWidth: 2, fillOpacity: 8,
    gradientMode: 'none', spanNulls: false, showPoints: 'never', pointSize: 4,
    axisPlacement: 'auto', axisLabel: '', scaleDistribution: { type: 'linear' },
    hideFrom: { legend: false, tooltip: false, viz: false },
  } },
  'Distinct tool attempts and identified users per UTC day. Intermediate input-required attempts remain attempts; calls without an identity stay out of user counts.');
trend.fieldConfig.overrides = [
  { matcher: { id: 'byName', options: 'Tool calls' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: '#635bff' } }] },
  { matcher: { id: 'byName', options: 'Active users' }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: '#00a389' } }] },
];

const funnel = panel('bargauge', '7-day activation', { x: 0, y: 21, w: 14, h: 6 },
  `${cohorts}
SELECT
  COUNT(*) FILTER (WHERE cohort_started_at <= as_of - INTERVAL '7 days') AS "Eligible users",
  COUNT(*) FILTER (WHERE cohort_started_at <= as_of - INTERVAL '7 days'
    AND first_tool_at >= cohort_started_at
    AND first_tool_at < cohort_started_at + INTERVAL '7 days'
    AND first_tool_at < as_of) AS "First tool attempt",
  CASE WHEN (SELECT value_configured FROM configured) THEN
    COUNT(*) FILTER (WHERE cohort_started_at <= as_of - INTERVAL '7 days'
      AND activated_at < as_of) END AS "Successful value action"
FROM selected`,
  { orientation: 'horizontal', displayMode: 'basic', showUnfilled: true,
    reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
    text: {}, minVizWidth: 0, minVizHeight: 10 },
  { unit: 'locale', decimals: 0, min: 0 },
  'Users who authorized or were first observed during the selected range (see the Cohort filter), grouped by their entry client. Existing users from the start of retained history are excluded. Only cohorts with seven complete days before the range end (or now) enter these bars. The value action comes from the configured dataset definition and is unavailable when none is configured.');

const retention = panel('stat', 'Week-two return', { x: 14, y: 21, w: 10, h: 3 },
  `${cohorts}
SELECT 100.0 * COUNT(*) FILTER (WHERE activated_at + INTERVAL '14 days' <= as_of
    AND returned_week_two_at < as_of)
  / NULLIF(COUNT(*) FILTER (WHERE activated_at + INTERVAL '14 days' <= as_of), 0)
  AS "Week-two return"
FROM selected`,
  { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode: 'none', graphMode: 'none', textMode: 'auto', justifyMode: 'left', wideLayout: true },
  { unit: 'percent', decimals: 1, min: 0, max: 100 },
  'Among activated users with 14 complete follow-up days at the range end (or now), the share returning for another successful value action in [activation + 7 days, activation + 14 days). No eligible denominator, including an unconfigured value action, is shown as unavailable.');
const pending = panel('stat', 'Activation window still open', { x: 14, y: 24, w: 10, h: 3 },
  `${cohorts}
SELECT COUNT(*) FILTER (WHERE cohort_started_at > as_of - INTERVAL '7 days') AS "Pending users"
FROM selected`,
  { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode: 'none', graphMode: 'none', textMode: 'auto', justifyMode: 'left', wideLayout: true },
  { unit: 'locale', decimals: 0 },
  'Newer cohorts have not had a complete seven-day opportunity to activate. They are pending, not failures. Existing users are not counted.');

const coverage = numericTable('Coverage & cohort denominators', { x: 0, y: 27, w: 24, h: 4 },
  `${cohorts}, calls AS (
  SELECT e.* ${events}
), call_totals AS (
  SELECT COUNT(*) AS calls,
    COUNT(*) FILTER (WHERE subject_hash IS NOT NULL) AS identified,
    COUNT(*) FILTER (WHERE COALESCE(client_application, 'unknown') <> 'unknown') AS known_client
  FROM calls
), definitions AS (
  SELECT CASE WHEN s.value_mode = 'application' THEN 'Application completion'
    ELSE s.value_tool || ' (tool)' END AS definition
  FROM mcp_analytics.grafana_settings s
  WHERE ${datasets('s')}
  UNION
  SELECT 'Not configured' FROM in_range WHERE NOT value_configured
)
SELECT
  100.0 * MAX(identified) / NULLIF(MAX(calls), 0) AS "Identified calls",
  100.0 * MAX(known_client) / NULLIF(MAX(calls), 0) AS "Known-client calls",
  (SELECT COUNT(*) FROM in_range WHERE cohort_kind = 'existing') AS "Existing users",
  COUNT(*) FILTER (WHERE cohort_started_at <= as_of - INTERVAL '7 days') AS "Activation eligible",
  COUNT(*) FILTER (WHERE cohort_started_at > as_of - INTERVAL '7 days') AS "Activation pending",
  COUNT(*) FILTER (WHERE activated_at + INTERVAL '14 days' <= as_of) AS "Retention eligible",
  COUNT(*) FILTER (WHERE activated_at < as_of AND activated_at + INTERVAL '14 days' > as_of) AS "Retention pending",
  (SELECT CASE COUNT(*) WHEN 0 THEN 'Not configured' WHEN 1 THEN MIN(definition) ELSE 'Mixed' END
    FROM definitions) AS "Value action"
FROM call_totals LEFT JOIN selected ON TRUE`,
  'Coverage describes observed tool attempts. Existing users were already active when the retained history began, or within the configured window after it; they are excluded from adoption. Adoption denominators describe users who authorized or were first observed in the selected range. Value action states the configured definition for the selected datasets. Missing identity/client evidence is never treated as a new person or silently discarded from usage totals.');
coverage.fieldConfig.overrides = ['Identified calls', 'Known-client calls'].map(name => ({
  matcher: { id: 'byName', options: name }, properties: [{ id: 'unit', value: 'percent' }, { id: 'decimals', value: 1 }],
}));

const variable = (name, label, query) => ({
  name, label, type: 'query', datasource, query, definition: query,
  refresh: 1, sort: 1, hide: 0, multi: true, includeAll: true,
  allValue: null, options: [], current: { selected: true, text: ['All'], value: ['$__all'] },
});
const cohortKinds = [['Authorization', 'authorization'], ['First observed', 'first_observed']];
// A static filter for the adoption panels only; usage panels ignore it.
const cohortVariable = {
  name: 'cohort', label: 'Cohort', type: 'custom',
  query: cohortKinds.map(([text, value]) => `${text} : ${value}`).join(', '),
  hide: 0, multi: true, includeAll: true, allValue: null, skipUrlSync: false,
  current: { selected: true, text: ['All'], value: ['$__all'] },
  options: [{ selected: true, text: 'All', value: '$__all' },
    ...cohortKinds.map(([text, value]) => ({ selected: false, text, value }))],
};

const DEMO_LABEL = 'Synthetic demo';

export const dashboard = {
  id: null, uid: 'mcp-analytics-overview', title: 'MCP Analytics',
  description: 'A single-page, metadata-only MCP analytics overview.',
  tags: ['mcp-analytics'], editable: false,
  graphTooltip: 1, schemaVersion: 40, version: 1,
  timezone: 'utc', weekStart: 'monday', refresh: '30s',
  time: { from: 'now-30d', to: 'now' }, timepicker: { refresh_intervals: ['30s', '1m', '5m', '15m'] },
  annotations: { list: [] }, links: [],
  templating: { list: [
    variable('project', 'Project', 'SELECT DISTINCT project_id FROM mcp_analytics.grafana_events ORDER BY 1'),
    variable('server', 'Server', 'SELECT DISTINCT server_id FROM mcp_analytics.grafana_events WHERE project_id IN (${project:sqlstring}) ORDER BY 1'),
    variable('environment', 'Environment', 'SELECT DISTINCT environment FROM mcp_analytics.grafana_events WHERE project_id IN (${project:sqlstring}) AND server_id IN (${server:sqlstring}) ORDER BY 1'),
    variable('client', 'Client', "SELECT DISTINCT COALESCE(client_application, 'unknown') FROM mcp_analytics.grafana_events WHERE project_id IN (${project:sqlstring}) AND server_id IN (${server:sqlstring}) AND environment IN (${environment:sqlstring}) ORDER BY 1"),
    cohortVariable,
    heading,
  ] },
  panels: [
    header,
    stat('Active users', `SELECT ${countSubjects} AS "Active users" ${events}`, 0, 'locale', 'Distinct identified users attempting a tool during the selected period. Counts follow the configured user or account identity; shared and service accounts count as one user.'),
    stat('Tool calls', `SELECT COUNT(*) AS "Tool calls" ${events}`, 6, 'locale', 'Observed tool attempts, including intermediate input-required attempts. Telemetry delivery retries are deduplicated before this view.'),
    stat('Success rate', `SELECT ${successRate} AS "Success rate" ${events}`, 12, 'percent', 'Successful terminal tool attempts / all successful or failed terminal attempts. Intermediate/pending results do not enter this denominator.'),
    stat('p95 server duration', `SELECT ${duration} AS "p95 server duration" ${events}`, 18, 'ms', 'Observed terminal handler duration, not client-perceived latency. Missing duration samples are unavailable, not zero.'),
    trend,
    numericTable('Tools', { x: 0, y: 14, w: 14, h: 7 }, `SELECT COALESCE(e.tool_name, '__unknown_tool__') AS "Tool",
  COUNT(*) AS "Calls", ${successRate} AS "Success", ${duration} AS "p95"
${events}
GROUP BY 1 ORDER BY "Calls" DESC, "Tool" LIMIT 20`, 'Configured aliases only. No arguments, results, or raw errors. Counts include all attempts; success and latency use known terminal results.'),
    numericTable('Clients', { x: 14, y: 14, w: 10, h: 7 }, `SELECT COALESCE(e.client_application, 'unknown') AS "Client",
  COUNT(*) AS "Calls", ${countSubjects} AS "Active users", ${successRate} AS "Success"
${events}
GROUP BY 1 ORDER BY "Calls" DESC, "Client" LIMIT 20`, 'Observed client application labels. Client identity is evidence, not verified end-user host identity. A user can appear under several clients in this breakdown.'),
    funnel, retention, pending, coverage,
  ],
};

// The demo variant keeps the UID and every query; it only labels synthetic data.
export const demoDashboard = {
  ...dashboard,
  description: `${dashboard.description} This installation uses synthetic demo data.`,
  tags: [...dashboard.tags, 'synthetic-demo'],
  panels: dashboard.panels.map(item => item === header
    ? { ...header, options: { ...header.options, content: `${HEADER} · ${DEMO_LABEL}` } } : item),
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  // Generic dashboard for existing Grafana installations.
  await writeFile(new URL('./dashboards/overview.json', import.meta.url), `${JSON.stringify(dashboard, null, 2)}\n`);
  // Mounted by the synthetic Compose demo.
  await mkdir(new URL('./demo/', import.meta.url), { recursive: true });
  await writeFile(new URL('./demo/overview.json', import.meta.url), `${JSON.stringify(demoDashboard, null, 2)}\n`);
}
