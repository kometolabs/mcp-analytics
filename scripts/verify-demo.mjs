import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { exerciseFetch } from '../examples/demo/dist/server.js';

// The one-command demo: `docker compose --profile demo up -d` with no .env and
// no host build. A unique project name and ephemeral ports keep it apart from
// a demo that is already running.
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-demo-'));
const project = `mcp-analytics-demo-verify-${randomUUID().slice(0, 8)}`;
const override = path.join(temporary, 'compose.override.yaml');
await writeFile(override, `services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
  receiver:
    ports: !override ["127.0.0.1::4318"]
  grafana:
    ports: !override ["127.0.0.1::3000"]
  demo-server:
    ports: !override ["127.0.0.1::4318"]
`);
// An empty env file stands in for "no .env": every value comes from the Compose defaults.
const emptyEnv = path.join(temporary, 'empty.env');
await writeFile(emptyEnv, '');
const compose = ['compose', '--project-name', project, '--env-file', emptyEnv,
  '-f', path.join(root, 'compose.yaml'), '-f', override, '--profile', 'demo'];
const environment = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !key.startsWith('MCP_ANALYTICS_') && !key.startsWith('GRAFANA_') && !key.startsWith('POSTGRES_')));

function docker(args) {
  try {
    return execFileSync('docker', [...compose, ...args], { cwd: root, env: environment, encoding: 'utf8',
      timeout: 600_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    process.stderr.write(error.stdout ?? '');
    process.stderr.write(error.stderr ?? '');
    throw new Error(`Demo verification command failed: docker compose ${args[0]}`, { cause: error });
  }
}

const { Client } = createRequire(new URL('../packages/receiver/package.json', import.meta.url))('pg');
let database;
try {
  docker(['up', '-d', '--build']);
  docker(['up', '-d', '--wait', '--wait-timeout', '180', 'postgres', 'receiver', 'grafana', 'demo-server']);
  let state = '';
  for (let attempt = 0; attempt < 240 && !/exited/.test(state); attempt++) {
    state = docker(['ps', '--all', '--format', '{{.State}} {{.Status}}', 'demo-seed']).trim();
    if (!/exited/.test(state)) await delay(500);
  }
  assert.match(state, /Exited \(0\)/, `demo-seed finished: ${state}`);
  assert.match(docker(['logs', '--no-log-prefix', 'demo-seed']), /Sent \d+ synthetic events through OTLP/);

  const port = Number(docker(['port', 'postgres', '5432']).trim().split(':')[1]);
  database = new Client({ host: '127.0.0.1', port, database: 'mcp_analytics', user: 'mcp_reader', password: 'local-demo-reader' });
  await database.connect();
  const count = async () => Number((await database.query('SELECT count(*) FROM mcp_analytics.grafana_events')).rows[0].count);
  const seeded = await count();
  assert.ok(seeded > 200, `synthetic history is visible to the Grafana reader (${seeded} events)`);
  const settings = (await database.query('SELECT value_tool FROM mcp_analytics.grafana_settings')).rows;
  assert.deepEqual(settings.map(row => row.value_tool), ['create_report'], 'the demo value action is configured');

  // The containerized demo MCP server answers on the published loopback port.
  const server = `http://${docker(['port', 'demo-server', '4318']).trim()}/mcp`;
  assert.deepEqual(await exerciseFetch(request => fetch(request), server), ['ok', 'tool_error', 'exception']);
  let live = seeded;
  for (let attempt = 0; attempt < 40 && live < seeded + 3; attempt++) { await delay(250); live = await count(); }
  assert.equal(live, seeded + 3, 'live demo calls reach the receiver');
  console.log(`docker compose --profile demo up -d: ${seeded} synthetic events seeded, value action configured, demo MCP server recorded 3 live calls`);
} catch (error) {
  // The demo's own output is metadata-only; show it so a CI failure is diagnosable.
  try { process.stderr.write(docker(['logs', '--no-color', '--tail', '40', 'migrate', 'demo-seed', 'receiver', 'demo-server'])); } catch { /* reported above */ }
  throw error;
} finally {
  await database?.end().catch(() => {});
  try { docker(['down', '--volumes', '--remove-orphans']); } finally { await rm(temporary, { recursive: true, force: true }); }
}
