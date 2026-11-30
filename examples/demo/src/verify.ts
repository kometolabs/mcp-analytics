import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresSink } from '@kometolabs/mcp-analytics-receiver/postgres';
import { createOtlpSink } from '@kometolabs/mcp-analytics';
import { encodeOtlpProtobuf } from '@kometolabs/mcp-analytics/otlp';
import { createOtlpHandler } from '@kometolabs/mcp-analytics-receiver';
import { createFixtures, SETTINGS_SQL } from './fixtures.js';
import { createDemo, exerciseFetch } from './server.js';

interface Dashboard { uid: string; panels: { title: string; targets?: { rawSql?: string }[] }[] }

export type DashboardSelection = Partial<Record<'project' | 'server' | 'environment' | 'client' | 'cohort', readonly string[]>>;

/** Substitute dashboard variables while leaving Grafana's own macros intact. */
export function interpolateDashboardVariables(sql: string, client?: string, selection: DashboardSelection = {}): string {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const values: Record<string, readonly string[]> = {
    project: ['demo'], server: ['synthetic-mcp'], environment: ['demo'],
    client: client ? [client] : ['claude', 'chatgpt', 'cursor', 'unknown'],
    cohort: ['authorization', 'first_observed'], ...selection,
  };
  return sql.replace(/\$\{(project|server|environment|client|cohort):sqlstring\}/g, (_, name: string) => values[name]!.map(quote).join(','));
}

/** Expand the small set of Grafana PostgreSQL macros for direct SQL checks. */
export function expandDashboardQuery(sql: string, from: Date, to: Date, client?: string,
  selection: DashboardSelection = {}): string {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  return interpolateDashboardVariables(sql, client, selection)
    .replaceAll('$__timeFrom()', quote(from.toISOString()))
    .replaceAll('$__timeTo()', quote(to.toISOString()))
    .replace(/\$__timeGroupAlias\(e\.occurred_at, '1d'\)/g, "date_trunc('day', e.occurred_at) AS time");
}

export async function verifyStandalone() {
  const db = new PGlite();
  let demo: ReturnType<typeof createDemo> | undefined;
  try {
    for (const file of ['001-schema.sql', '002-roles.sql']) {
      await db.exec(await readFile(new URL(`../../../sql/${file}`, import.meta.url), 'utf8'));
    }
    await db.exec(SETTINGS_SQL);
    const sink = createPostgresSink(async (sql, values) => db.query(sql, values));
    const writeKey = 'standalone-test-write-key-not-secret';
    const receive = createOtlpHandler({ projectId: 'demo', writeKey, sink });
    const wirePayloads: string[] = [];
    const localFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      wirePayloads.push(await request.clone().text());
      return receive(request);
    };
    const transport = createOtlpSink({ endpoint: 'http://receiver/v1/logs', writeKey, fetch: localFetch });
    const fixtures = createFixtures();
    for (let i = 0; i < fixtures.length; i += 100) await transport(fixtures.slice(i, i + 100));
    await transport(fixtures.slice(0, 100));
    const protobuf = await receive(new Request('http://receiver/v1/logs', {
      method: 'POST', headers: { 'content-type': 'application/x-protobuf', authorization: `Bearer ${writeKey}` },
      body: Uint8Array.from(encodeOtlpProtobuf(fixtures.slice(0, 100))).buffer,
    }));
    assert.equal(protobuf.status, 200, 'Collector-compatible binary OTLP must reach the same canonical storage');
    const count = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM mcp_analytics.events');
    assert.equal(count.rows[0]?.count, fixtures.length, 'seed retries must be idempotent');
    demo = createDemo(transport);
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
    assert.ok(!wirePayloads.join('').includes('SENSITIVE_CANARY_NOT_ANALYTICS'));
    assert.ok(!wirePayloads.join('').includes('exercise-user'), 'raw identity must be hashed before OTLP export');
    assert.ok(!wirePayloads.join('').includes(writeKey), 'write credentials must not enter event payloads');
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
      otlpExportVerified: true, otlpReceiverVerified: true, otlpProtobufVerified: true,
      readOnlyViews: true, grafanaUiVerified: false };
  } finally { await demo?.close(); await db.close(); }
}
