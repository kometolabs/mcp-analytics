import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresSink } from '@mcp-analytics/postgres';
import { createFixtures, SETTINGS_SQL } from './fixtures.js';
import { createDemo, exerciseFetch } from './server.js';

interface Dashboard { uid: string; panels: { title: string; targets?: { rawSql?: string }[] }[] }

/** Expand the small set of Grafana PostgreSQL macros used by the shipped page. */
export function expandDashboardQuery(sql: string, from: Date, to: Date, client?: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const values: Record<string, readonly string[]> = {
    project: ['demo'], server: ['synthetic-mcp'], environment: ['demo'],
    client: client ? [client] : ['claude', 'chatgpt', 'cursor', 'unknown'],
  };
  return sql
    .replaceAll('$__timeFrom()', quote(from.toISOString()))
    .replaceAll('$__timeTo()', quote(to.toISOString()))
    .replace(/\$__timeGroupAlias\(e\.occurred_at, '1d'\)/g, "date_trunc('day', e.occurred_at) AS time")
    .replace(/\$\{(project|server|environment|client):sqlstring\}/g, (_, name: string) => values[name]!.map(quote).join(','));
}

export async function verifyStandalone() {
  const db = new PGlite();
  let demo: ReturnType<typeof createDemo> | undefined;
  try {
    for (const file of ['001-schema.sql', '002-demo-roles.sql']) {
      await db.exec(await readFile(new URL(`../../../sql/${file}`, import.meta.url), 'utf8'));
    }
    await db.exec(SETTINGS_SQL);
    const sink = createPostgresSink(async (sql, values) => db.query(sql, values));
    const fixtures = createFixtures();
    for (let i = 0; i < fixtures.length; i += 100) await sink(fixtures.slice(i, i + 100));
    await sink(fixtures.slice(0, 100));
    const count = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM mcp_analytics.events');
    assert.equal(count.rows[0]?.count, fixtures.length, 'seed retries must be idempotent');
    demo = createDemo(sink);
    const outcomes = await exerciseFetch(request => demo!.handler.fetch(request));
    await demo.analytics.flush();
    assert.equal(demo.analytics.getStats().queued, 0, 'live demo telemetry must flush');
    assert.equal(demo.analytics.getStats().sent, 3);
    const live = await db.query<{ outcome: string }>(`SELECT outcome FROM mcp_analytics.events
      WHERE occurred_at >= CURRENT_TIMESTAMP - INTERVAL '1 minute' AND client_application='claude'
      ORDER BY occurred_at,event_id`);
    assert.ok(['ok', 'tool_error', 'exception'].every(value => live.rows.some(row => row.outcome === value)));
    const dump = await db.query('SELECT row_to_json(e) AS event FROM mcp_analytics.events e');
    assert.ok(!JSON.stringify(dump.rows).includes('SENSITIVE_CANARY_NOT_ANALYTICS'));
    const moduleUrl = new URL('../../../grafana/build-dashboard.mjs', import.meta.url);
    const { dashboard } = await import(moduleUrl.href) as { dashboard: Dashboard };
    assert.equal(dashboard.uid, 'mcp-analytics-overview');
    await db.exec('SET ROLE mcp_reader');
    let queries = 0;
    const now = new Date();
    for (const [end, client] of [[now, undefined], [now, 'claude'], [new Date(now.getTime() - 10 * 86_400_000), undefined], [now, "unmatched'client"]] as const) {
      for (const panel of dashboard.panels) {
        for (const target of panel.targets ?? []) {
          if (!target.rawSql) continue;
          const sql = expandDashboardQuery(target.rawSql, new Date(now.getTime() - 30 * 86_400_000), end, client);
          assert.ok(!sql.includes('${') && !sql.includes('$__'), 'all macros must be expanded');
          await db.query(sql); queries++;
        }
      }
    }
    await assert.rejects(db.exec('SELECT * FROM mcp_analytics.events'));
    await db.exec('RESET ROLE');
    return { synthetic: true, fixtureEvents: fixtures.length, liveMcpOutcomes: outcomes,
      grafanaQueriesVerified: queries, duplicateSuppression: true, metadataOnly: true,
      readOnlyViews: true, grafanaUiVerified: false };
  } finally { await demo?.close(); await db.close(); }
}
