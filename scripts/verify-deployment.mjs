import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createOtlpSink } from '../packages/sdk/dist/index.js';
import { createFixtures } from '../examples/demo/dist/fixtures.js';
import { createDemo, exerciseFetch } from '../examples/demo/dist/server.js';
import { expandDashboardQuery } from '../examples/demo/dist/verify.js';
import { dashboard } from '../grafana/build-dashboard.mjs';
import { reconcileDashboard, reconcileGrafana } from '../test/helpers/dashboard-reconciliation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-deployment-'));
const project = `mcp-analytics-verify-${randomUUID().slice(0, 8)}`;
// Use only the public synthetic defaults, regardless of an operator's .env.
const env = { ...process.env };
for (const line of (await readFile(path.join(root, '.env.example'), 'utf8')).split('\n')) {
  const match = /^([A-Z_]+)=(.*)$/.exec(line);
  if (match) env[match[1]] = match[2];
}
const override = path.join(temporary, 'compose.yaml');
await writeFile(override, `services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
  receiver:
    ports: !override ["127.0.0.1::4318"]
  collector:
    ports: !override ["127.0.0.1::4318"]
  grafana:
    ports: !override ["127.0.0.1::3000"]
`);
const compose = ['compose', '--project-name', project, '--env-file', path.join(root, '.env.example'),
  '-f', path.join(root, 'compose.yaml'), '-f', override, '--profile', 'collector'];

function docker(args, input) {
  try {
    return execFileSync('docker', [...compose, ...args], {
      cwd: root, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
      input, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    process.stderr.write(error.stdout ?? '');
    process.stderr.write(error.stderr ?? '');
    throw new Error('Deployment verification command failed', { cause: error });
  }
}

// The packaged admin CLI, as an operator runs it, with an owner connection.
function admin(args, database = 'mcp_analytics', expectedStatus = 0) {
  const port = address('postgres', 5432).split(':')[1];
  const result = spawnSync(process.execPath, [path.join(root, 'packages/receiver/dist/admin.js'), ...args], {
    cwd: temporary, encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', MCP_ANALYTICS_ADMIN_DATABASE_URL: `postgresql://postgres:${env.POSTGRES_PASSWORD}@127.0.0.1:${port}/${database}` },
  });
  assert.equal(result.status, expectedStatus, `mcp-analytics-admin ${args[0]}: ${result.stderr}`);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(env.POSTGRES_PASSWORD), 'admin output must not contain credentials');
  return result;
}

function address(service, port) {
  const published = docker(['port', service, String(port)]).trim();
  assert.match(published, /^127\.0\.0\.1:\d+$/);
  return published;
}

async function ready(url, attempts = 40, accept = response => response.ok) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (accept(response)) return;
    } catch { /* Services may still be starting or reconnecting. */ }
    await delay(250);
  }
  throw new Error('Deployment service did not become ready');
}

// Use the same installed driver as the receiver, against a real PostgreSQL18.
const { Pool } = createRequire(new URL('../packages/receiver/package.json', import.meta.url))('pg');
let db;
let reader;
let restored;
let demo;
try {
  docker(['up', '-d', '--build', '--wait', '--wait-timeout', '90', 'postgres', 'receiver', 'collector', 'grafana']);
  const databasePort = Number(address('postgres', 5432).split(':')[1]);
  const connection = { host: '127.0.0.1', port: databasePort, database: 'mcp_analytics',
    max: 2, connectionTimeoutMillis: 5000 };
  db = new Pool({ ...connection, user: 'postgres', password: env.POSTGRES_PASSWORD });
  reader = new Pool({ ...connection, user: 'mcp_reader', password: env.MCP_ANALYTICS_READER_PASSWORD });
  // Restarting PostgreSQL can close an idle connection; pg will reconnect.
  db.on('error', () => {});
  reader.on('error', () => {});
  const query = (sql, values) => db.query(sql, values);
  // The migrate service installed version 2; the host-side admin CLI reapplies it in place.
  assert.equal(admin(['migrate']).stdout.trim(), 'Analytics schema is at version 2 (was 2); roles and grants reapplied.');
  const demoDataset = ['--project', 'demo', '--server', 'synthetic-mcp', '--environment', 'demo'];
  assert.match(admin(['configure', ...demoDataset, '--value-tool', 'create_report']).stdout, /^Created the dataset definition/);
  assert.match(admin(['configure', ...demoDataset, '--application'], 'mcp_analytics', 1).stderr, /Definitions cannot change/);
  let endpoint = `http://${address('receiver', 4318)}`;
  let collector = `http://${address('collector', 4318)}/v1/logs`;
  await ready(`${endpoint}/health`);
  // The Collector has no health check, and Docker publishes its port before it
  // listens. Any HTTP answer (GET gets 405) means its receiver has started, which
  // the Collector does only after its exporter.
  const listening = () => true;
  await ready(collector, 40, listening);
  const fixtures = createFixtures();
  const direct = createOtlpSink({ endpoint: `${endpoint}/v1/logs`, writeKey: env.MCP_ANALYTICS_WRITE_KEY });
  let forward = createOtlpSink({ endpoint: collector, writeKey: env.MCP_ANALYTICS_WRITE_KEY, timeoutMs: 15_000 });
  for (let start = 0; start < fixtures.length; start += 100) await forward(fixtures.slice(start, start + 100));
  await direct(fixtures.slice(0, 100));
  const count = async () => Number((await query('SELECT count(*) FROM mcp_analytics.events')).rows[0].count);
  assert.equal(await count(), fixtures.length, 'Collector Protobuf/gzip forwarding and direct retries must deduplicate');
  demo = createDemo({ endpoint: collector, writeKey: env.MCP_ANALYTICS_WRITE_KEY });
  assert.deepEqual(await exerciseFetch(request => demo.handler.fetch(request)), ['ok', 'tool_error', 'exception']);
  await demo.analytics.flush();
  assert.equal(demo.analytics.getStats().sent, 3);
  assert.equal(await count(), fixtures.length + 3);
  await demo.close(); demo = undefined;
  const dump = JSON.stringify((await query('SELECT * FROM mcp_analytics.events')).rows);
  for (const canary of ['SENSITIVE_CANARY_NOT_ANALYTICS', 'exercise-user', env.MCP_ANALYTICS_WRITE_KEY]) {
    assert.ok(!dump.includes(canary));
  }
  const now = new Date();
  let queries = 0;
  for (const [end, client] of [[now, undefined], [now, 'claude'],
    [new Date(now.getTime() - 10 * 86_400_000), undefined], [now, "unmatched'client"]]) {
    for (const panel of dashboard.panels) for (const target of panel.targets ?? []) {
      if (target.rawSql) {
        await reader.query(expandDashboardQuery(target.rawSql, new Date(now.getTime() - 30 * 86_400_000), end, client));
        queries++;
      }
    }
  }
  assert.equal(queries, 44);
  await assert.rejects(reader.query('SELECT * FROM mcp_analytics.events'));
  await assert.rejects(reader.query('DELETE FROM mcp_analytics.events'));
  console.log('SDK → Collector 0.166.0 → Protobuf/gzip receiver → PostgreSQL 18.7: 44 dashboard-query scenarios passed');
  const fixtureConnection = await db.connect();
  try {
    const reconciled = await reconcileDashboard((sql, values) => fixtureConnection.query(sql, values));
    console.log(`PostgreSQL dashboard reconciliation: ${reconciled.queries} exact-result queries across ${reconciled.scenarios} scenarios passed`);
  } finally { fixtureConnection.release(); }

  const beforeRestart = await count();
  await Promise.all([db.end(), reader.end()]); db = undefined; reader = undefined;
  docker(['restart', 'postgres', 'receiver', 'collector']);
  // Docker may assign new ephemeral host ports after a container restart.
  connection.port = Number(address('postgres', 5432).split(':')[1]);
  db = new Pool({ ...connection, user: 'postgres', password: env.POSTGRES_PASSWORD });
  db.on('error', () => {});
  endpoint = `http://${address('receiver', 4318)}`;
  collector = `http://${address('collector', 4318)}/v1/logs`;
  forward = createOtlpSink({ endpoint: collector, writeKey: env.MCP_ANALYTICS_WRITE_KEY, timeoutMs: 15_000 });
  await ready(`${endpoint}/health`);
  await ready(collector, 40, listening);
  await forward(fixtures.slice(0, 100));
  assert.equal(await count(), beforeRestart, 'committed data and duplicate suppression survive process restarts');
  // Exercise actual host-app process termination on both sides of the SDK's
  // best-effort boundary. No queued memory is recovered by a later process.
  const sdkUrl = new URL('../packages/sdk/dist/index.js', import.meta.url).href;
  const child = `import { createAnalytics } from ${JSON.stringify(sdkUrl)};
    const analytics = createAnalytics({ projectId: 'demo', serverId: 'synthetic-mcp', environment: 'demo',
      identitySecret: 'synthetic-process-test-secret-at-least32bytes', tools: ['search_documents'],
      endpoint: process.env.VERIFY_ENDPOINT, writeKey: process.env.MCP_ANALYTICS_WRITE_KEY, flushIntervalMs: 0 });
    await analytics.observeTool('search_documents', () => ({}));
    if (process.env.VERIFY_FLUSH === 'yes') { await analytics.close();
      if (analytics.getStats().sent !== 1) process.exit(1); }
    process.exit(0);`;
  for (const [flush, expected] of [['no', beforeRestart], ['yes', beforeRestart + 1]]) {
    execFileSync(process.execPath, ['--input-type=module', '-e', child], {
      cwd: temporary, env: { ...env, VERIFY_ENDPOINT: `${endpoint}/v1/logs`, VERIFY_FLUSH: flush }, timeout: 10_000,
    });
    assert.equal(await count(), expected);
  }
  console.log('Receiver/database restarts, idempotent retries, abrupt SDK exit, and graceful SDK shutdown verified');

  const backup = docker(['exec', '-T', 'postgres', 'pg_dump', '-U', 'postgres', '--no-owner', '--no-acl', 'mcp_analytics']);
  const subjectHash = fixtures.find(event => event.subjectHash).subjectHash;
  const forgotten = admin(['forget-subject', '--project', 'demo', '--subject-hash', subjectHash]);
  const deletions = path.join(temporary, 'deletions.jsonl');
  await writeFile(deletions, forgotten.stdout);
  assert.equal(JSON.parse(forgotten.stdout).subjectHash, subjectHash);
  const afterDeletion = await count();
  assert.ok(afterDeletion < beforeRestart + 1);
  await query('CREATE DATABASE analytics_restore_check');
  docker(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'analytics_restore_check', '-v', 'ON_ERROR_STOP=1'], backup);
  restored = new Pool({ ...connection, database: 'analytics_restore_check', user: 'postgres', password: env.POSTGRES_PASSWORD });
  assert.equal(Number((await restored.query('SELECT count(*) FROM mcp_analytics.events')).rows[0].count), beforeRestart + 1);
  // The saved deletion record removes the subject from the restored copy again.
  assert.match(admin(['reapply-deletions', deletions], 'analytics_restore_check').stdout.trim(), /^Reapplied 1 deletion record; deleted [1-9]\d* events?\.$/);
  assert.equal(Number((await restored.query('SELECT count(*) FROM mcp_analytics.events')).rows[0].count), afterDeletion);
  for (const view of ['grafana_events', 'subject_cohorts']) {
    assert.equal(Number((await restored.query(`SELECT count(*) FROM mcp_analytics.${view} WHERE subject_hash = $1`, [subjectHash])).rows[0].count), 0);
  }
  // Retention runs on the restored copy, so the live data for Grafana stays intact.
  assert.match(admin(['retention', '--days', '1'], 'analytics_restore_check').stdout.trim(), /^Deleted \d+ events? older than 1 day\.$/);
  assert.equal(Number((await restored.query("SELECT count(*) FROM mcp_analytics.events WHERE occurred_at < now() - INTERVAL '1 day'")).rows[0].count), 0);
  console.log('Admin CLI: migrate, configure, forget-subject, reapply-deletions after backup/restore, and retention verified');

  const grafana = `http://${address('grafana', 3000)}`;
  await ready(`${grafana}/api/health`, 120);
  docker(['run', '--rm', '-e', `GRAFANA_PUBLIC_URL=${grafana}`, 'grafana-setup']);
  const headers = { authorization: `Basic ${Buffer.from(`${env.GRAFANA_VIEWER_USER}:${env.GRAFANA_VIEWER_PASSWORD}`).toString('base64')}` };
  const user = await fetch(`${grafana}/api/user`, { headers }).then(result => result.json());
  assert.equal(user.login, env.GRAFANA_VIEWER_USER);
  const organizations = await fetch(`${grafana}/api/user/orgs`, { headers }).then(result => result.json());
  assert.equal(organizations.find(org => org.orgId === 1)?.role, 'Viewer');
  const preferences = await fetch(`${grafana}/api/user/preferences`, { headers }).then(result => result.json());
  assert.equal(preferences.theme, 'dark');
  assert.equal(preferences.homeDashboardUID, dashboard.uid);
  assert.equal((await fetch(`${grafana}/api/dashboards/uid/${dashboard.uid}`, { headers })).status, 200);
  const reconciled = await reconcileGrafana(query, async body => {
    const response = await fetch(`${grafana}/api/ds/query`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200, 'Grafana datasource request must succeed as Viewer');
    return response.json();
  }, process.argv.includes('--browser') ? async () => {
    const { verifyDashboardBrowser } = await import('../test/helpers/dashboard-browser.mjs');
    await verifyDashboardBrowser({ url: grafana, session: project,
      username: env.GRAFANA_VIEWER_USER, password: env.GRAFANA_VIEWER_PASSWORD });
  } : undefined);
  console.log(`Grafana PostgreSQL datasource reconciliation: ${reconciled.queries} exact-result queries across ${reconciled.scenarios} scenarios passed`);
  const logs = docker(['logs', '--no-color', 'receiver', 'collector']);
  for (const canary of ['SENSITIVE_CANARY_NOT_ANALYTICS', 'exercise-user', env.MCP_ANALYTICS_WRITE_KEY]) assert.ok(!logs.includes(canary));
  console.log('Provisioned Grafana dashboard, Viewer role, dark theme, and metadata-only service logs verified');
} catch (error) {
  process.stderr.write(docker(['ps', '--all']));
  process.stderr.write(docker(['logs', '--no-color', '--tail', '30', 'grafana']));
  throw error;
} finally {
  await Promise.allSettled([demo?.close(), db?.end(), reader?.end(), restored?.end()]);
  try { docker(['down', '--volumes', '--remove-orphans']); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}
