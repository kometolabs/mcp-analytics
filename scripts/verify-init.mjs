import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { closeAnalytics, observe } from '../packages/sdk/dist/index.js';

// The operator path end to end: build the receiver image, run `init`, then
// `docker compose up` in the generated directory, send events with the printed
// connection string, and read them back through Grafana as the Viewer.
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-init-'));
const directory = path.join(temporary, `analytics-${randomUUID().slice(0, 8)}`);
const image = `mcp-analytics-receiver:verify-${randomUUID().slice(0, 8)}`;

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', timeout: 600_000, maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], ...options });
  } catch (error) {
    process.stderr.write(error.stdout ?? '');
    process.stderr.write(error.stderr ?? '');
    throw new Error(`Init verification command failed: ${command} ${args[0]}`, { cause: error });
  }
}
const compose = (args) => run('docker', ['compose', ...args], { cwd: directory });

async function ready(url, attempts = 120, init = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) });
      if (response.ok) return response;
    } catch { /* still starting */ }
    await delay(500);
  }
  throw new Error(`Service did not become ready: ${url}`);
}

let started = false;
try {
  run('docker', ['build', '-f', 'packages/receiver/Dockerfile', '--target', 'receiver', '-t', image, '.'], { cwd: root });
  console.log(`Built ${image}`);

  // Command 1: init (the packaged bin, as npx runs it).
  const init = spawnSync(process.execPath, [path.join(root, 'packages/receiver/dist/cli.js'), 'init', directory,
    '--project', 'verify-project', '--image', image], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const printed = init.stdout;
  const url = /MCP_ANALYTICS_URL=(\S+)/.exec(printed)?.[1];
  const identitySecret = /MCP_ANALYTICS_IDENTITY_SECRET=(\S+)/.exec(printed)?.[1];
  assert.ok(url && identitySecret, printed);
  assert.equal((await stat(path.join(directory, '.env'))).mode & 0o777, 0o600, '.env is private');
  const envText = await readFile(path.join(directory, '.env'), 'utf8');
  const setting = key => new RegExp(`^${key}=(.*)$`, 'm').exec(envText)?.[1];
  for (const key of ['POSTGRES_PASSWORD', 'MCP_ANALYTICS_WRITER_PASSWORD', 'MCP_ANALYTICS_READER_PASSWORD',
    'GRAFANA_ADMIN_PASSWORD', 'GRAFANA_VIEWER_PASSWORD', 'MCP_ANALYTICS_WRITE_KEY']) {
    assert.match(setting(key) ?? '', /^[A-Za-z0-9_-]{32,}$/, `${key} is generated`);
  }
  // Ephemeral host ports keep the check independent of anything already running.
  await writeFile(path.join(directory, 'compose.override.yaml'), `services:
  receiver:
    ports: !override ["127.0.0.1::4318"]
  grafana:
    ports: !override ["127.0.0.1::3000"]
`);

  // Command 2: docker compose up. `--wait` treats a finished one-shot service
  // as a failure unless another service depends on it, so the check waits for
  // the long-running services separately (grafana-setup is checked below).
  started = true;
  const up = () => {
    compose(['up', '-d']);
    compose(['up', '-d', '--wait', '--wait-timeout', '180', 'postgres', 'receiver', 'grafana']);
  };
  up();
  const published = service => compose(['port', service, service === 'receiver' ? '4318' : '3000']).trim();
  const receiver = `http://${published('receiver')}`;
  const grafana = `http://${published('grafana')}`;
  assert.match(compose(['logs', '--no-log-prefix', 'migrate']), /Installed the analytics schema \(version 2\) and roles\. Login enabled for mcp_writer and mcp_reader\./);
  await ready(`${receiver}/health`);

  // The application side: the printed connection string, pointed at the ephemeral port.
  const target = new URL(url);
  target.host = published('receiver');
  const tools = new Map();
  const server = observe({ registerTool(name, _config, callback) { tools.set(name, callback); } },
    { env: { MCP_ANALYTICS_URL: target.href, MCP_ANALYTICS_IDENTITY_SECRET: identitySecret }, user: () => 'init-verify-user' });
  server.registerTool('create_report', {}, () => ({ content: [{ type: 'text', text: 'PRIVATE_RESULT' }] }));
  server.registerTool('search', {}, () => ({ content: [], isError: true }));
  const ctx = { mcpReq: { envelope: { 'io.modelcontextprotocol/clientInfo': { name: 'claude-ai' } } } };
  await tools.get('create_report')(ctx);
  await tools.get('search')(ctx);
  await tools.get('create_report')(ctx);
  await closeAnalytics();

  // Grafana: the Viewer account, its home page, and the provisioned datasource.
  const viewer = { authorization: `Basic ${Buffer.from(`viewer:${setting('GRAFANA_VIEWER_PASSWORD')}`).toString('base64')}` };
  await ready(`${grafana}/api/health`);
  let preferences;
  for (let attempt = 0; attempt < 120 && preferences?.homeDashboardUID !== 'mcp-analytics-overview'; attempt++) {
    const response = await fetch(`${grafana}/api/user/preferences`, { headers: viewer }).catch(() => undefined);
    preferences = response?.ok ? await response.json() : undefined;
    if (preferences?.homeDashboardUID !== 'mcp-analytics-overview') await delay(500);
  }
  assert.deepEqual([preferences?.homeDashboardUID, preferences?.theme], ['mcp-analytics-overview', 'dark'], 'grafana-setup configured the Viewer');
  const answer = await fetch(`${grafana}/api/ds/query`, { method: 'POST', headers: { ...viewer, 'content-type': 'application/json' },
    body: JSON.stringify({ from: 'now-1h', to: 'now', queries: [{ refId: 'A', format: 'table', datasource: { uid: 'mcp-analytics-postgres' },
      rawSql: `SELECT tool_name, outcome, client_application, count(*)::int AS n FROM mcp_analytics.grafana_events
        WHERE project_id = 'verify-project' GROUP BY 1, 2, 3 ORDER BY 1, 2` }] }) }).then(response => response.json());
  const values = answer.results.A.frames[0].data.values;
  assert.deepEqual(values[0].map((_, index) => values.map(column => column[index])),
    [['create_report', 'ok', 'claude', 2], ['search', 'tool_error', 'claude', 1]]);
  console.log('init + docker compose up: migrate, receiver, and Grafana Viewer ready; SDK events visible through the Grafana datasource');

  // doctor against the real receiver: pass, then a wrong key (401) and a wrong project (403).
  const doctor = (connection) => spawnSync(process.execPath, [path.join(root, 'packages/sdk/dist/cli.js'), 'doctor', '--url', connection, '--json'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, MCP_ANALYTICS_IDENTITY_SECRET: identitySecret } });
  const codes = (result) => JSON.parse(result.stdout).checks.map(check => check.code);
  const healthy = doctor(target.href);
  assert.equal(healthy.status, 0, healthy.stdout);
  assert.deepEqual(codes(healthy), ['configuration_ok', 'identity_ok', 'receiver_ok', 'write_key_ok', 'project_ok']);
  const wrongKey = new URL(target); wrongKey.username = 'wrong-write-key-0123456789';
  assert.deepEqual([doctor(wrongKey.href).status, codes(doctor(wrongKey.href))[3]], [1, 'write_key_rejected']);
  const wrongProject = new URL(target); wrongProject.pathname = '/another-project';
  assert.deepEqual([doctor(wrongProject.href).status, codes(doctor(wrongProject.href))[4]], [1, 'project_rejected']);
  for (const result of [healthy, doctor(wrongKey.href)]) assert.ok(!result.stdout.includes(setting('MCP_ANALYTICS_WRITE_KEY')));
  console.log('doctor: passes against the deployment and reports write_key_rejected (401) and project_rejected (403)');

  // Rerunning both commands is safe: .env and data are kept, migrate reapplies.
  const again = spawnSync(process.execPath, [path.join(root, 'packages/receiver/dist/cli.js'), 'init', directory], { encoding: 'utf8' });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^Nothing new to write/);
  assert.equal(await readFile(path.join(directory, '.env'), 'utf8'), envText);
  up();
  assert.match(compose(['logs', '--no-log-prefix', 'migrate']), /Analytics schema is at version 2 \(was 2\); roles and grants reapplied\. Login enabled/);
  const logs = compose(['logs', '--no-color', 'receiver', 'migrate']);
  for (const secret of [setting('MCP_ANALYTICS_WRITE_KEY'), setting('MCP_ANALYTICS_WRITER_PASSWORD'), setting('POSTGRES_PASSWORD'), 'PRIVATE_RESULT']) {
    assert.ok(!logs.includes(secret), 'service logs contain no secrets or results');
  }
  console.log('Rerunning init and docker compose up keeps .env and data; logs contain no secrets');
} finally {
  if (started) {
    try { compose(['down', '--volumes', '--remove-orphans']); } catch { /* reported above */ }
  }
  spawnSync('docker', ['image', 'rm', image], { stdio: 'ignore' });
  await rm(temporary, { recursive: true, force: true });
}
