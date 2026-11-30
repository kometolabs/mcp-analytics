import assert from 'node:assert/strict';
import { dashboard } from '../../grafana/build-dashboard.mjs';
import { expandDashboardQuery, interpolateDashboardVariables } from '../../examples/demo/dist/verify.js';
import { createPostgresSink } from '../../packages/receiver/dist/postgres.js';
import { AFTER_PURGE, BEFORE_PURGE, CASES, DATASET, FROM, FULL, LATE_CLAUDE, LATE_VALUE, PURGE_CUTOFF,
  PURGE_SETTINGS, SELECTION, TO, fixture, purgeEvents, report, settingsSql } from '../fixtures/dashboard.mjs';

export const panels = dashboard.panels.filter(panel => panel.targets?.some(target => target.rawSql));

export function assertRows(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: row count`);
  for (let row = 0; row < expected.length; row++) {
    assert.deepEqual(Object.keys(actual[row]).sort(), Object.keys(expected[row]).sort(), `${label}: columns`);
    for (const [field, wanted] of Object.entries(expected[row])) {
      const got = actual[row][field];
      const description = `${label}, row ${row}, ${field}`;
      if (typeof wanted === 'number') {
        assert.ok(got !== null && got !== undefined && Number.isFinite(Number(got)), `${description}: expected a number, got ${got}`);
        assert.ok(Math.abs(Number(got) - wanted) <= 1e-9 * Math.max(1, Math.abs(wanted)), `${description}: expected ${wanted}, got ${got}`);
      } else if (field === 'time') assert.equal(new Date(got).toISOString(), wanted, description);
      else assert.equal(got, wanted, description);
    }
  }
}

export async function checkPanels(query, scenario, expected = scenario.expected) {
  assert.equal(panels.length, 11);
  assert.deepEqual(Object.keys(expected).sort(), panels.map(panel => panel.title).sort(), 'every data panel needs independently expected results');
  await query('SET LOCAL ROLE mcp_reader');
  try {
    for (const panel of panels) {
      assert.equal(panel.targets.length, 1, `${panel.title}: fixture must cover every target`);
      const sql = expandDashboardQuery(panel.targets[0].rawSql,
        new Date(scenario.from ?? FROM), new Date(scenario.to ?? TO), scenario.client,
        { ...SELECTION, ...scenario.selection });
      assert.ok(!sql.includes('${') && !sql.includes('$__'), 'all Grafana macros must be expanded');
      assertRows((await query(sql)).rows, expected[panel.title], `${scenario.name}: ${panel.title}`);
    }
  } finally { await query('RESET ROLE'); }
}

export async function configure(query, scenario) {
  const rows = scenario.settings ?? [DATASET];
  if (rows.length > 0) await query(settingsSql(rows));
}

// Simulates the retention job for the fixture project only; the deployment
// database also holds synthetic demo events that must survive.
export async function purgeFixture(query, before) {
  await query("DELETE FROM mcp_analytics.events WHERE project_id = 'reconciliation' AND occurred_at < $1::timestamptz", [before]);
}

export async function withFixture(query, scenario, work) {
  await query('BEGIN');
  try {
    await configure(query, scenario);
    const f = fixture();
    const sink = createPostgresSink(query);
    const batch = scenario.events ? scenario.events(f) : f.base;
    await sink(batch);
    if (scenario.duplicate) await sink(batch);
    await work({ ...f, sink });
  } finally { await query('ROLLBACK'); }
}

export async function reconcileCase(query, scenario) {
  await withFixture(query, scenario, () => checkPanels(query, scenario));
}

export async function reconcileLateEvents(query) {
  const scenario = { name: 'late value event, replay, and historical cohort correction' };
  await withFixture(query, scenario, async ({ sink, value, auth }) => {
    await checkPanels(query, scenario, report(FULL));
    const late = value('C', '11', 230, 'ok', 'cursor');
    await sink([late]);
    await checkPanels(query, scenario, LATE_VALUE);
    await sink([late]);
    await checkPanels(query, scenario, LATE_VALUE);
    const grant = auth('D', '19', 'claude');
    await sink([grant]);
    // D's newly received, backdated grant changes cohort entry to Jan19/Claude.
    // Its actual tool calls remain under their original clients.
    await checkPanels(query, { ...scenario, client: 'claude' }, LATE_CLAUDE);
  });
}

export async function reconcileRetentionPurge(query) {
  const scenario = { name: 'retention purge moves the existing-user window', settings: PURGE_SETTINGS, events: purgeEvents };
  await withFixture(query, scenario, async () => {
    await checkPanels(query, scenario, BEFORE_PURGE);
    await purgeFixture(query, PURGE_CUTOFF);
    await checkPanels(query, scenario, AFTER_PURGE);
  });
}

// Late events check four states; the purge checks two.
const STAGED_STATES = 6;

export async function reconcileDashboard(query) {
  for (const scenario of CASES) await reconcileCase(query, scenario);
  await reconcileLateEvents(query);
  await reconcileRetentionPurge(query);
  return { scenarios: CASES.length + STAGED_STATES, queries: (CASES.length + STAGED_STATES) * panels.length };
}

/** Also exercise Grafana's PostgreSQL macro expansion and returned data frames. */
export async function reconcileGrafana(query, request, inspectBrowser) {
  const projects = ['reconciliation', 'second-project', 'other-project'];
  assert.equal(Number((await query('SELECT count(*) FROM mcp_analytics.events WHERE project_id = ANY($1::text[])', [projects])).rows[0].count), 0,
    'Grafana reconciliation requires an isolated fixture project');
  const reset = async () => {
    await query('DELETE FROM mcp_analytics.events WHERE project_id = ANY($1::text[])', [projects]);
    await query('DELETE FROM mcp_analytics.project_settings WHERE project_id = ANY($1::text[])', [projects]);
  };
  const sink = createPostgresSink(query);
  let scenarios = 0;
  let queries = 0;
  const check = async scenario => {
    const from = new Date(scenario.from ?? FROM);
    const to = new Date(scenario.to ?? TO);
    for (const panel of panels) {
      const target = panel.targets[0];
      const refId = 'A';
      const response = await request({ from: String(from.getTime()), to: String(to.getTime()), queries: [{
        ...target, refId, intervalMs: 86_400_000, maxDataPoints: 1000,
        rawSql: interpolateDashboardVariables(target.rawSql, scenario.client, { ...SELECTION, ...scenario.selection }),
      }] });
      const result = response.results?.[refId];
      assert.ok(result && !result.error && (!result.status || result.status < 400), `${scenario.name}: ${panel.title}: Grafana query failed`);
      const rows = (result.frames ?? []).flatMap(frame => {
        const values = frame.data.values;
        return Array.from({ length: values[0]?.length ?? 0 }, (_, index) =>
          Object.fromEntries(frame.schema.fields.map((field, column) =>
            [field.type === 'time' ? 'time' : field.name, values[column][index]])));
      });
      assertRows(rows, scenario.expected[panel.title], `Grafana: ${scenario.name}: ${panel.title}`);
      queries++;
    }
    scenarios++;
  };
  try {
    for (const scenario of CASES) {
      await reset();
      await configure(query, scenario);
      const f = fixture();
      const batch = scenario.events ? scenario.events(f) : f.base;
      await sink(batch);
      if (scenario.duplicate) await sink(batch);
      await check(scenario);
    }
    await reset();
    await configure(query, {});
    const f = fixture();
    await sink(f.base);
    const name = 'late delivery through Grafana';
    await check({ name, expected: report(FULL) });
    const late = f.value('C', '11', 230, 'ok', 'cursor');
    await sink([late]);
    await check({ name, expected: LATE_VALUE });
    await sink([late]);
    await check({ name, expected: LATE_VALUE });
    await sink([f.auth('D', '19', 'claude')]);
    await check({ name, client: 'claude', expected: LATE_CLAUDE });
    await reset();
    await configure(query, { settings: PURGE_SETTINGS });
    await sink(purgeEvents(fixture()));
    await check({ name: 'retention purge through Grafana', expected: BEFORE_PURGE });
    await purgeFixture(query, PURGE_CUTOFF);
    await check({ name: 'retention purge through Grafana', expected: AFTER_PURGE });
    await reset();
    await configure(query, {});
    await sink(fixture().base);
    if (inspectBrowser) await inspectBrowser();
  } finally {
    await reset();
  }
  return { scenarios, queries };
}
