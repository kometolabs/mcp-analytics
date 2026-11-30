import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { CASES } from './fixtures/dashboard.mjs';
import { panels, reconcileCase, reconcileLateEvents, reconcileRetentionPurge } from './helpers/dashboard-reconciliation.mjs';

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
  for (const title of ['Active users', 'Tool calls', 'Activation window still open', '7-day activation']) {
    assert.equal(byTitle(title).fieldConfig.defaults.unit, 'short');
    assert.equal(byTitle(title).fieldConfig.defaults.decimals, 0);
  }
  for (const title of ['Success rate', 'Week-two return']) {
    assert.equal(byTitle(title).fieldConfig.defaults.unit, 'percent');
    assert.equal(byTitle(title).fieldConfig.defaults.decimals, 1);
  }
  assert.equal(byTitle('p95 server duration').fieldConfig.defaults.unit, 'ms');
  assert.equal(byTitle('p95 server duration').fieldConfig.defaults.decimals, 0);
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
