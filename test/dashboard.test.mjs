import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { CASES } from './fixtures/dashboard.mjs';
import { panels, reconcileCase, reconcileLateEvents, reconcileRetentionPurge } from './helpers/dashboard-reconciliation.mjs';
import { dashboard } from '../grafana/build-dashboard.mjs';
import { interpolateDashboardVariables } from '../examples/demo/dist/verify.js';

let db;
before(async () => {
  db = new PGlite();
  for (const name of ['001-schema.sql', '002-demo-roles.sql']) await db.exec(await readFile(new URL(`../sql/${name}`, import.meta.url), 'utf8'));
});
after(async () => { await db?.close(); });

for (const scenario of CASES) test(`dashboard reconciliation: ${scenario.name}`, async () => {
  await reconcileCase((sql, values) => db.query(sql, values), scenario);
});
test('dashboard reconciliation: late events update values once and preserve cohort attribution', async () => {
  await reconcileLateEvents((sql, values) => db.query(sql, values));
});
test('dashboard reconciliation: retention purge moves the existing-user window', async () => {
  await reconcileRetentionPurge((sql, values) => db.query(sql, values));
});

test('dashboard presentation preserves units, rounding, nulls, and explicit last-value reduction', () => {
  const byTitle = title => panels.find(panel => panel.title === title);
  for (const panel of panels) {
    assert.equal(panel.fieldConfig.defaults.noValue, '—', panel.title);
    assert.deepEqual(panel.fieldConfig.defaults.mappings, [], `${panel.title}: never map missing values to zero`);
    if (panel.type === 'stat' || panel.type === 'bargauge') {
      assert.deepEqual(panel.options.reduceOptions.calcs, ['lastNotNull'], panel.title);
      assert.equal(panel.options.reduceOptions.values, false, panel.title);
    }
  }
  // 'short' would scale and round 1,131 to "1 K".
  for (const title of ['Active users', 'Tool calls', 'Activation window still open', '7-day activation', 'Activity',
    'Tools', 'Clients', 'Coverage & cohort denominators']) {
    assert.equal(byTitle(title).fieldConfig.defaults.unit, 'locale', title);
    assert.equal(byTitle(title).fieldConfig.defaults.decimals, 0, title);
  }
  for (const title of ['Success rate', 'Week-two return']) {
    assert.equal(byTitle(title).fieldConfig.defaults.unit, 'percent');
    assert.equal(byTitle(title).fieldConfig.defaults.decimals, 1);
  }
  // Grafana picks duration decimals: 211 ms stays "211 ms", 1,234 ms reads "1.23 s" rather than "1 s".
  assert.equal(byTitle('p95 server duration').fieldConfig.defaults.unit, 'ms');
  assert.ok(!('decimals' in byTitle('p95 server duration').fieldConfig.defaults));
  assert.deepEqual(byTitle('Tools').fieldConfig.overrides.find(rule => rule.matcher.options === 'p95')?.properties,
    [{ id: 'unit', value: 'ms' }, { id: 'decimals', value: null }]);
  for (const title of ['Tools', 'Clients']) {
    const overrides = byTitle(title).fieldConfig.overrides;
    assert.deepEqual(overrides.find(rule => rule.matcher.options === 'Success')?.properties,
      [{ id: 'unit', value: 'percent' }, { id: 'decimals', value: 1 }]);
  }
  for (const field of ['Identified calls', 'Known-client calls']) {
    assert.deepEqual(byTitle('Coverage & cohort denominators').fieldConfig.overrides.find(rule => rule.matcher.options === field)?.properties,
      [{ id: 'unit', value: 'percent' }, { id: 'decimals', value: 1 }]);
  }
});

test('dashboard heading names a selection and omits a dimension only when all of several values are selected', async () => {
  const { query } = dashboard.templating.list.find(variable => variable.name === 'heading');
  const heading = async selection => (await db.query(interpolateDashboardVariables(query, undefined, selection))).rows[0].heading;
  await db.exec('BEGIN');
  try {
    await db.exec(`INSERT INTO mcp_analytics.events (schema_version, event_id, project_id, server_id, environment, occurred_at, kind)
      VALUES (1, gen_random_uuid(), 'alpha', 'only-mcp', 'prod', now(), 'authorization')`);
    // A single dataset is always named, whether it was picked or reached through All.
    assert.equal(await heading({ project: ['alpha'], server: ['only-mcp'] }), 'MCP analytics · alpha · only-mcp');
    await db.exec(`INSERT INTO mcp_analytics.events (schema_version, event_id, project_id, server_id, environment, occurred_at, kind)
      SELECT 1, gen_random_uuid(), project_id, server_id, 'prod', now(), 'authorization'
      FROM (VALUES ('alpha', 'second-mcp'), ('beta', 'only-mcp'), ('gamma', 'third-mcp')) datasets (project_id, server_id)`);
    const every = { project: ['alpha', 'beta', 'gamma'], server: ['only-mcp', 'second-mcp', 'third-mcp'] };
    assert.equal(await heading(every), 'MCP analytics');
    assert.equal(await heading({ ...every, project: ['alpha', 'gamma'] }), 'MCP analytics · alpha + gamma');
    // Servers are counted within the selected projects.
    assert.equal(await heading({ project: ['alpha'], server: ['only-mcp', 'second-mcp'] }), 'MCP analytics · alpha');
    assert.equal(await heading({ project: ['alpha'], server: ['second-mcp'] }), 'MCP analytics · alpha · second-mcp');
    assert.equal(await heading({ project: ['beta'], server: ['only-mcp'] }), 'MCP analytics · beta · only-mcp');
    assert.equal(await heading({ ...every, server: ['only-mcp'] }), 'MCP analytics · only-mcp');
  } finally { await db.exec('ROLLBACK'); }
});
