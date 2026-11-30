import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createOtlpSink } from '../packages/sdk/dist/index.js';
import { createPostgresSink } from '../packages/receiver/dist/postgres.js';
import { expandDashboardQuery } from '../examples/demo/dist/verify.js';
import { dashboard } from '../grafana/build-dashboard.mjs';
import { percentile, summarize } from './performance/stats.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(path.join(os.tmpdir(), 'mcp-analytics-performance-'));
const project = `mcp-analytics-perf-${randomUUID().slice(0, 8)}`;
const execute = promisify(execFile);
const focused = process.argv.includes('--queries-only');
const env = { ...process.env };
for (const line of (await readFile(path.join(root, '.env.example'), 'utf8')).split('\n')) {
  const match = /^([A-Z_]+)=(.*)$/.exec(line);
  if (match) env[match[1]] = match[2];
}
const override = path.join(temporary, 'compose.yaml');
await writeFile(override, `services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
    cpus: 2.0
    mem_limit: 1g
  receiver:
    ports: !override ["127.0.0.1::4318"]
    cpus: 1.0
    mem_limit: 256m
`);
const compose = ['compose', '--project-name', project, '--env-file', path.join(root, '.env.example'),
  '-f', path.join(root, 'compose.yaml'), '-f', override];
function docker(args) {
  try {
    return execFileSync('docker', [...compose, ...args], { cwd: root, env, encoding: 'utf8',
      timeout: 180_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    process.stderr.write(error.stderr ?? '');
    throw new Error('Isolated performance deployment command failed', { cause: error });
  }
}
const address = (service, port) => {
  const value = docker(['port', service, String(port)]).trim();
  assert.match(value, /^127\.0\.0\.1:\d+$/);
  return value;
};
function resources(service) {
  try {
    const output = docker(['exec', '-T', service, 'cat', '/sys/fs/cgroup/cpu.stat',
      '/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory.peak']);
    const memory = output.split('\n').filter(line => /^\d+$/.test(line)).map(Number);
    return { cpuUsageUsec: Number(/^usage_usec (\d+)$/m.exec(output)?.[1]),
      memoryCurrentBytes: memory[0], memoryPeakBytes: memory[1] };
  } catch { return null; } // Other Docker platforms may not expose cgroup v2.
}
const cpuDeltaMs = (before, after) => before && after ? (after.cpuUsageUsec - before.cpuUsageUsec) / 1000 : null;
const panels = dashboard.panels.filter(panel => panel.targets?.some(target => target.rawSql));
const now = new Date();
const anchor = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
const DAY = 86_400_000;
const from = new Date(anchor - 30 * DAY);
const to = now;
const clients = ['claude', 'chatgpt', 'cursor', 'unknown'];
const subjects = new Map();
function events(count, start = 0) {
  return Array.from({ length: count }, (_, offset) => {
    const index = start + offset;
    const subject = Math.floor(index / 10);
    const step = index % 10;
    if (!subjects.has(subject)) subjects.set(subject, createHash('sha256').update(`synthetic-performance-${subject}`).digest('hex'));
    const days = [0, 0, 1, 2, 3, 4, 8, 10, 12, 13][step];
    const entry = anchor - (28 - subject % 15) * DAY;
    return {
      schemaVersion: 1, eventId: `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      projectId: 'demo', serverId: 'synthetic-mcp', environment: 'demo',
      occurredAt: new Date(entry + days * DAY + step * 60_000).toISOString(),
      subjectHash: subjects.get(subject), subjectType: 'user', identityKeyVersion: 'v1',
      clientApplication: clients[subject % clients.length], sourceTag: subject % 2 ? 'direct' : 'directory',
      ...(step === 0 ? { kind: 'authorization' } : { kind: 'tool_call',
        toolName: [2, 3, 6, 8].includes(step) ? 'create_report' : 'search_documents',
        outcome: step === 3 ? 'tool_error' : step === 7 ? 'exception' : step === 4 ? 'input_required' : 'ok',
        durationMs: 10 + index * 37 % 500 }),
    };
  });
}
const batch = values => Array.from({ length: Math.ceil(values.length / 100) }, (_, index) => values.slice(index * 100, index * 100 + 100));
async function ingest(sink, batches, concurrency) {
  let cursor = 0;
  const latencies = [];
  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < batches.length) {
      const values = batches[cursor++];
      const begin = performance.now();
      await sink(values);
      latencies.push(performance.now() - begin);
    }
  }));
  const elapsedMs = performance.now() - started;
  const count = batches.reduce((sum, values) => sum + values.length, 0);
  return { events: count, batchSize: 100, concurrency, elapsedMs, eventsPerSecond: count * 1000 / elapsedMs,
    batchLatencyMs: summarize(latencies) };
}
async function worker(mode, rate, kind, endpoint, seconds = 10) {
  const args = ['--expose-gc', path.join(root, 'scripts/performance/sdk.mjs'), mode];
  if (rate) args.push(String(rate), kind, String(seconds));
  const { stdout } = await execute(process.execPath, args, { cwd: root, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...env, PERFORMANCE_ENDPOINT: endpoint, PERFORMANCE_WRITE_KEY: env.MCP_ANALYTICS_WRITE_KEY } });
  return JSON.parse(stdout);
}

// Evaluation budgets are fixed before measurement. They describe this narrow
// reference profile, not universal production SLAs or maximum capacity.
const budgets = { sdkAddedP95Ms: 1, blockedExporterP95Ms: 1, retainedQueueHeapBytes: 8 * 1024 * 1024,
  receiverSingleWriterEventsPerSecond: 500, receiverBatchP95Ms: 250,
  warmPanelP95Ms: 1000, fullDashboardRefreshMs: 2500 };
const report = { measuredAt: now.toISOString(), synthetic: true, kind: focused ? 'query-profile' : 'full',
  source: { commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    dirty: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()) },
  environment: { node: process.version, v8: process.versions.v8, platform: process.platform, release: os.release(),
    cpuModel: os.cpus()[0]?.model, availableParallelism: os.availableParallelism(), hostMemoryBytes: os.totalmem(),
    limits: { receiver: { cpus: 1, memoryBytes: 256 * 1024 ** 2 }, postgres: { cpus: 2, memoryBytes: 1024 ** 3 } } },
  budgets, sdk: {}, ingestion: [], corpus: [], mixed: [], gates: [] };
let phase = 'initialization';
async function save(record = false) {
  const directory = path.join(root, 'artifacts/performance');
  await mkdir(directory, { recursive: true });
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(path.join(directory, 'latest.json'), serialized);
  await writeFile(path.join(directory, `${now.toISOString().replace(/[:.]/g, '-')}-${project}.json`), serialized);
  if (record) await writeFile(path.join(root, 'docs/performance-baseline.json'), serialized);
}
for (const [key, name] of Object.entries({ sdk: 'packages/sdk/src/index.ts', schema: 'sql/001-schema.sql',
  dashboard: 'grafana/build-dashboard.mjs', benchmark: 'scripts/benchmark.mjs',
  worker: 'scripts/performance/sdk.mjs', stats: 'scripts/performance/stats.mjs' })) {
  report.source[`${key}Sha256`] = createHash('sha256').update(await readFile(path.join(root, name))).digest('hex');
}
const { Pool } = createRequire(new URL('../packages/receiver/package.json', import.meta.url))('pg');
let db; let writer; let reader;
try {
  console.log('Building isolated reference profile: receiver 1 CPU/256 MiB, PostgreSQL 2 CPU/1 GiB');
  docker(['up', '-d', '--build', '--wait', '--wait-timeout', '90', 'postgres', 'receiver']);
  const connection = { host: '127.0.0.1', port: Number(address('postgres', 5432).split(':')[1]), database: 'mcp_analytics',
    ssl: false, connectionTimeoutMillis: 5000, statement_timeout: 15_000, query_timeout: 20_000 };
  db = new Pool({ ...connection, user: 'postgres', password: env.POSTGRES_PASSWORD, max: 1 });
  writer = new Pool({ ...connection, user: 'mcp_writer', password: env.MCP_ANALYTICS_WRITER_PASSWORD, max: 4 });
  reader = new Pool({ ...connection, user: 'mcp_reader', password: env.MCP_ANALYTICS_READER_PASSWORD, max: 5 });
  for (const pool of [db, writer, reader]) pool.on('error', () => {});
  const query = (sql, values) => db.query(sql, values);
  await query("INSERT INTO mcp_analytics.project_settings(project_id,server_id,environment,value_tool) VALUES ('demo','synthetic-mcp','demo','create_report')");
  report.environment.postgres = (await query('SELECT version()')).rows[0].version;
  report.environment.receiverNode = docker(['exec', '-T', 'receiver', 'node', '--version']).trim();
  report.environment.postgresSettings = {};
  for (const name of ['shared_buffers', 'work_mem', 'fsync', 'synchronous_commit', 'jit']) {
    report.environment.postgresSettings[name] = (await query(`SHOW ${name}`)).rows[0][name];
  }
  for (const [service, limit] of Object.entries(report.environment.limits)) {
    const id = docker(['ps', '-q', service]).trim();
    const output = execFileSync('docker', ['inspect', '--format', '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}', id], { encoding: 'utf8' }).trim().split(' ').map(Number);
    assert.deepEqual(output, [limit.cpus * 1e9, limit.memoryBytes], 'reference CPU/memory limits must be enforced');
  }
  const endpoint = `http://${address('receiver', 4318)}/v1/logs`;
  if (!focused) {
    phase = 'sdk';
    console.log('Measuring seven paired SDK rounds and retained memory with a blocked exporter');
    report.sdk.micro = await worker('micro');
    report.sdk.queue = await worker('queue');
    report.sdk.paced = [];
    for (const rate of [100, 500]) {
      const enabledFirst = rate === 100;
      const modes = enabledFirst ? ['sdk', 'baseline'] : ['baseline', 'sdk'];
      for (const kind of modes) {
        console.log(`Measuring ${kind} handler at ${rate} events/s for 10 seconds`);
        const result = await worker('paced', rate, kind, endpoint);
        report.sdk.paced.push(result);
        await save();
      }
    }
    assert.equal(Number((await query('SELECT count(*) FROM mcp_analytics.events')).rows[0].count), 6000, 'paced SDK events must commit without loss');
  }
  const direct = createPostgresSink((sql, values) => writer.query(sql, values));
  const otlp = createOtlpSink({ endpoint, writeKey: env.MCP_ANALYTICS_WRITE_KEY, timeoutMs: 10_000 });
  const warm = batch(events(1000));
  const measured = batch(events(10_000, 1000));
  const methods = [{ name: 'direct-postgres', sink: direct, concurrency: 1 },
    { name: 'otlp-json-1', sink: otlp, concurrency: 1 }, { name: 'otlp-json-4', sink: otlp, concurrency: 4 }];
  phase = 'ingestion';
  for (let trial = 0; trial < (focused ? 0 : 3); trial++) {
    for (let offset = 0; offset < methods.length; offset++) {
      const method = methods[(offset + trial) % methods.length];
      await query('TRUNCATE mcp_analytics.events');
      await ingest(method.sink, warm, method.concurrency);
      const walBefore = (await query('SELECT pg_current_wal_lsn()::text AS lsn')).rows[0].lsn;
      const cpuBefore = { receiver: resources('receiver'), postgres: resources('postgres') };
      const result = await ingest(method.sink, measured, method.concurrency);
      const cpuAfter = { receiver: resources('receiver'), postgres: resources('postgres') };
      const stored = Number((await query('SELECT count(*) FROM mcp_analytics.events')).rows[0].count);
      assert.equal(stored, 11_000, `${method.name}: every batch must commit`);
      const walBytes = Number((await query('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(),$1::pg_lsn) AS bytes', [walBefore])).rows[0].bytes);
      report.ingestion.push({ method: method.name, trial: trial + 1, ...result, storedRows: stored, walBytes,
        receiverCpuMs: cpuDeltaMs(cpuBefore.receiver, cpuAfter.receiver), postgresCpuMs: cpuDeltaMs(cpuBefore.postgres, cpuAfter.postgres), resources: cpuAfter });
      console.log(`${method.name}, trial ${trial + 1}: ${Math.round(result.eventsPerSecond)} events/s, batch p95 ${result.batchLatencyMs.p95.toFixed(1)} ms`);
      await save();
    }
  }
  const sqls = panels.map(panel => ({ title: panel.title, sql: expandDashboardQuery(panel.targets[0].rawSql, from, to) }));
  async function refresh() {
    let cursor = 0;
    const started = performance.now();
    await Promise.all(Array.from({ length: 5 }, async () => {
      while (cursor < sqls.length) await reader.query(sqls[cursor++].sql);
    }));
    return performance.now() - started;
  }
  for (const count of (focused ? [100_000] : [1000, 10_000, 100_000])) {
    phase = `corpus-${count}`;
    await query('TRUNCATE mcp_analytics.events');
    const values = batch(events(count));
    console.log(`Loading ${count} synthetic events for dashboard/query measurements`);
    const load = await ingest(otlp, values, 4);
    await query('ANALYZE mcp_analytics.events');
    const rows = Number((await query('SELECT count(*) FROM mcp_analytics.events')).rows[0].count);
    assert.equal(rows, count);
    const storage = (await query(`SELECT pg_relation_size('mcp_analytics.events')::float8 AS table_bytes,
      pg_indexes_size('mcp_analytics.events')::float8 AS index_bytes,
      pg_total_relation_size('mcp_analytics.events')::float8 AS total_bytes`)).rows[0];
    if (focused) {
      // The first function body is the filtered canonical overload; explain it
      // with the dashboard's arguments substituted for its parameters.
      const schema = await readFile(path.join(root, 'sql/001-schema.sql'), 'utf8');
      const argumentsByName = { cutoff_at: `'${to.toISOString()}'::timestamptz`, projects: "ARRAY['demo']::text[]",
        servers: "ARRAY['synthetic-mcp']::text[]", environments: "ARRAY['demo']::text[]",
        started_from: `'${from.toISOString()}'::timestamptz` };
      const body = /AS \$function\$([\s\S]*?)\$function\$/.exec(schema)[1]
        .replace(/\b(cutoff_at|projects|servers|environments|started_from)\b/g, name => argumentsByName[name]);
      report.cohortPlan = (await query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${body}`)).rows[0]['QUERY PLAN'][0];
      await save();
    }
    const measurements = new Map(sqls.map(panel => [panel.title, []]));
    const first = [];
    for (const panel of sqls) {
      const started = performance.now();
      const response = await reader.query(panel.sql);
      first.push({ title: panel.title, clientMs: performance.now() - started, rows: response.rows.length });
      if (panel.title === 'Tool calls') assert.equal(Number(response.rows[0]['Tool calls']), count * 0.9);
      if (panel.title === 'Active users') assert.equal(Number(response.rows[0]['Active users']), count / 10);
    }
    for (let repeat = 0; repeat < 5; repeat++) {
      for (let offset = 0; offset < sqls.length; offset++) {
        const panel = sqls[(offset + repeat) % sqls.length];
        const started = performance.now();
        await reader.query(panel.sql);
        measurements.get(panel.title).push(performance.now() - started);
      }
    }
    const timings = [];
    for (const panel of sqls) {
      const plan = (await reader.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${panel.sql}`)).rows[0]['QUERY PLAN'][0];
      timings.push({ title: panel.title, clientMs: summarize(measurements.get(panel.title)),
        samplesMs: measurements.get(panel.title), planningMs: plan['Planning Time'], executionMs: plan['Execution Time'],
        buffers: { sharedHit: plan.Plan['Shared Hit Blocks'] ?? 0, sharedRead: plan.Plan['Shared Read Blocks'] ?? 0,
          tempRead: plan.Plan['Temp Read Blocks'] ?? 0, tempWritten: plan.Plan['Temp Written Blocks'] ?? 0 } });
    }
    const page = [];
    for (let repeat = 0; repeat < 5; repeat++) page.push(await refresh());
    report.corpus.push({ events: count, subjects: count / 10, load, storage, firstExecution: first,
      panels: timings, dashboardRefreshMs: summarize(page), dashboardRefreshSamplesMs: page,
      databaseResources: resources('postgres'), receiverResources: resources('receiver') });
    const slowest = [...timings].sort((a, b) => b.clientMs.p95 - a.clientMs.p95)[0];
    console.log(`${count} events: slowest panel ${slowest.title} p95 ${slowest.clientMs.p95.toFixed(1)} ms; full refresh p95 ${percentile(page, 0.95).toFixed(1)} ms`);
    await save();
  }
  const concurrentPages = [];
  for (const startingEvents of (focused ? [100_000] : [10_000, 100_000])) {
    console.log(`Measuring three dashboard refreshes at ${startingEvents} rows while the default SDK exports 500 events/s`);
    phase = `mixed-${startingEvents}`;
    await query('TRUNCATE mcp_analytics.events');
    await ingest(otlp, batch(events(startingEvents)), 4);
    await query('ANALYZE mcp_analytics.events');
    const seconds = startingEvents === 10_000 ? 10 : 30;
    const mixedProducer = worker('paced', 500, 'sdk', endpoint, seconds).then(value => ({ value }), error => ({ error }));
    await delay(2000);
    const pages = [];
    const refreshes = [];
    for (let repeat = 0; repeat < 3; repeat++) {
      const start = performance.timeOrigin + performance.now();
      const elapsedMs = await refresh();
      pages.push(elapsedMs);
      refreshes.push({ startedAtUnixMs: start, endedAtUnixMs: start + elapsedMs, elapsedMs });
      await delay(500);
    }
    const completedProducer = await mixedProducer;
    if (completedProducer.error) throw completedProducer.error;
    const producer = completedProducer.value;
    const finalRows = Number((await query('SELECT count(*) FROM mcp_analytics.events')).rows[0].count);
    assert.equal(finalRows, startingEvents + 500 * seconds);
    for (const page of refreshes) {
      page.overlapMs = Math.max(0, Math.min(page.endedAtUnixMs, producer.producerEndedAtUnixMs) - Math.max(page.startedAtUnixMs, producer.startedAtUnixMs));
      page.fullyDuringProduction = page.startedAtUnixMs >= producer.startedAtUnixMs && page.endedAtUnixMs <= producer.producerEndedAtUnixMs;
    }
    report.mixed.push({ startingEvents, finalEvents: finalRows, producer,
      dashboardRefreshMs: summarize(pages), dashboardRefreshSamplesMs: pages, refreshes,
      postgres: resources('postgres'), receiver: resources('receiver') });
    concurrentPages.push(...pages);
    await save();
  }

  const gate = (id, actual, expected, pass) => report.gates.push({ id, actual, expected, pass });
  if (!focused) {
    gate('sdk-added-p95-ms', report.sdk.micro.medianP95DifferenceMs, budgets.sdkAddedP95Ms, report.sdk.micro.medianP95DifferenceMs <= budgets.sdkAddedP95Ms);
    gate('blocked-exporter-p95-ms', report.sdk.queue.overflowLatencyMs.p95, budgets.blockedExporterP95Ms, report.sdk.queue.overflowLatencyMs.p95 <= budgets.blockedExporterP95Ms);
    gate('retained-queue-heap-bytes', report.sdk.queue.retainedOverflowHeapBytes, budgets.retainedQueueHeapBytes, report.sdk.queue.retainedOverflowHeapBytes <= budgets.retainedQueueHeapBytes);
    const single = report.ingestion.filter(item => item.method === 'otlp-json-1');
    const receiverRate = Math.min(...single.map(item => item.eventsPerSecond));
    gate('receiver-single-writer-events-per-second', receiverRate, budgets.receiverSingleWriterEventsPerSecond, receiverRate >= budgets.receiverSingleWriterEventsPerSecond);
    const batchP95 = Math.max(...report.ingestion.filter(item => item.method.startsWith('otlp')).map(item => item.batchLatencyMs.p95));
    gate('receiver-batch-p95-ms', batchP95, budgets.receiverBatchP95Ms, batchP95 <= budgets.receiverBatchP95Ms);
  }
  const panelP95 = Math.max(...report.corpus.flatMap(item => item.panels.map(panel => panel.clientMs.p95)));
  gate('warm-panel-p95-ms', panelP95, budgets.warmPanelP95Ms, panelP95 <= budgets.warmPanelP95Ms);
  const pageMax = Math.max(...report.corpus.flatMap(item => item.dashboardRefreshSamplesMs), ...concurrentPages);
  gate('full-dashboard-refresh-ms', pageMax, budgets.fullDashboardRefreshMs, pageMax <= budgets.fullDashboardRefreshMs);
  phase = 'complete';
  report.completed = true;
  report.outcome = report.gates.every(item => item.pass) ? 'within-budgets' : 'budget-exceeded';
  await save(process.argv.includes('--record') && !focused);
  console.log(`Performance report: artifacts/performance/latest.json; ${report.gates.filter(item => item.pass).length}/${report.gates.length} budgets passed`);
  assert.ok(report.gates.every(item => item.pass), 'A reference-profile performance budget failed; inspect the recorded measurements');
} catch (error) {
  if (phase !== 'complete') report.failure = { phase, code: typeof error.code === 'string' && /^[A-Z0-9_]{1,50}$/.test(error.code) ? error.code : 'BENCHMARK_FAILED' };
  await save();
  throw error;
} finally {
  await Promise.allSettled([db?.end(), writer?.end(), reader?.end()]);
  try { docker(['down', '--volumes', '--remove-orphans']); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}
