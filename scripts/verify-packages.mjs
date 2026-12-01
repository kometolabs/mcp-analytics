import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-packages-'));
const compiler = path.join(root, 'node_modules/typescript/bin/tsc');
// `init` defaults to the image tag equal to the receiver version.
const receiverVersion = JSON.parse(await readFile(path.join(root, 'packages/receiver/package.json'), 'utf8')).version;

function run(command, args, cwd) {
  try {
    return execFileSync(command, args, { cwd, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, NODE_PATH: '', npm_config_update_notifier: 'false',
        npm_config_cache: path.join(temporary, 'npm-cache') },
      stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    process.stderr.write(error.stdout ?? '');
    process.stderr.write(error.stderr ?? '');
    throw new Error(`Package verification command failed: ${command}`, { cause: error });
  }
}

const sdkConsumer = `
import assert from 'node:assert/strict';
import { closeAnalytics, observe, type AnalyticsConfig } from '@kometolabs/mcp-analytics';
import { decodeOtlpJson } from '@kometolabs/mcp-analytics/otlp';

const bodies: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  // The connection string's key travels only in the Authorization header.
  assert.equal(String(input), 'http://receiver.example/v1/logs');
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer consumer-test-write-key');
  assert.equal(init?.redirect, 'manual');
  bodies.push(String(init?.body));
  return Response.json({});
};
// The advanced createAnalytics configuration type stays exported.
const advanced: AnalyticsConfig = { url: 'https://key@receiver.example/consumer', serverId: 'public-mcp' };
assert.equal(advanced.serverId, 'public-mcp');
const env = {
  MCP_ANALYTICS_URL: 'http://consumer-test-write-key@receiver.example/consumer',
  MCP_ANALYTICS_IDENTITY_SECRET: 'consumer-held-secret-at-least-32-bytes',
};
try {
  const result = { content: [{ type: 'text', text: 'PRIVATE_CONSUMER_RESULT' }] };
  // A structural stand-in for McpServer: observe() has no MCP SDK dependency.
  const callbacks = new Map<string, (ctx: unknown) => unknown>();
  const server = observe({ registerTool(name: string, _config: { description: string }, callback: (ctx: unknown) => unknown) {
    callbacks.set(name, callback); return name;
  } }, { env, flushIntervalMs: 0, user: () => 'PRIVATE_CONSUMER_ID' });
  assert.equal(server.registerTool('search', { description: 'Consumer search' }, () => result), 'search');
  // The documented one-liners type-check against the exported context type.
  const typed = { registerTool: (_name: string, _config: object, _callback: () => unknown) => undefined };
  observe(typed, { env: {}, user: (ctx) => ctx.http?.authInfo?.extra?.sub });
  observe(typed, { env: {}, user: (extra) => extra.authInfo?.extra?.sub });
  assert.equal(await callbacks.get('search')!({
    mcpReq: { envelope: { 'io.modelcontextprotocol/clientInfo': { name: 'claude-ai', version: '1' } } },
  }), result);
  await closeAnalytics();
  assert.equal(bodies.length, 1);
  assert.ok(!bodies[0]!.includes('PRIVATE_CONSUMER_'));
  const events = decodeOtlpJson(JSON.parse(bodies[0]!)) as { kind: string; projectId: string; clientApplication: string; subjectHash?: string }[];
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]!.kind, events[0]!.projectId, events[0]!.clientApplication], ['tool_call', 'consumer', 'claude']);
  assert.match(events[0]!.subjectHash ?? '', /^[a-f0-9]{64}$/);
} finally {
  await closeAnalytics();
  globalThis.fetch = originalFetch;
}
`;

const receiverConsumer = `
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateEvent } from '@kometolabs/mcp-analytics';
import { createOtlpHandler } from '@kometolabs/mcp-analytics-receiver';
import { ADMIN_USAGE, runAdmin } from '@kometolabs/mcp-analytics-receiver/admin';
import { createPostgresSink } from '@kometolabs/mcp-analytics-receiver/postgres';

// PostgreSQL storage ships in the receiver: the sink and both SQL files.
let writes = 0;
const sink = createPostgresSink(async (sql, values) => {
  assert.match(sql, /INSERT INTO mcp_analytics.events/);
  assert.ok(values?.length);
  writes++;
});
await sink([validateEvent({
  schemaVersion: 1, eventId: 'baf6d5a3-9652-46db-84ee-3a1c655fc3b6',
  projectId: 'consumer', serverId: 'public-mcp', environment: 'test',
  occurredAt: new Date().toISOString(), kind: 'tool_call',
  toolName: 'search', outcome: 'ok', durationMs: 12,
})]);
assert.equal(writes, 1);
for (const name of ['schema.sql', 'roles.sql']) {
  const content = await readFile(new URL(import.meta.resolve('@kometolabs/mcp-analytics-receiver/' + name)), 'utf8');
  assert.ok(content.includes('mcp_analytics'));
}

assert.equal(typeof createOtlpHandler({ projectId: 'consumer', writeKey: 'consumer-test-write-key', sink: async () => {} }), 'function');
// migrate reads the SQL files shipped in the installed adapter.
const scripts: string[] = [];
const code = await runAdmin(['migrate'], { stdout: () => {}, stderr: () => {}, query: async (text: string) => {
  if (text.startsWith('SELECT to_regclass')) return { rows: [{ versioned: scripts.length > 0, installed: scripts.length > 0 }] };
  if (text.startsWith('SELECT version')) return { rows: [{ version: 2 }] };
  scripts.push(text);
  return { rows: [] };
} });
assert.equal(code, 0);
assert.equal(scripts.length, 4);
assert.match(scripts[1]!, /CREATE TABLE IF NOT EXISTS mcp_analytics.schema_info/);
assert.match(scripts[2]!, /CREATE ROLE mcp_writer NOLOGIN/);
// Both bins start from the installed package; neither needs a database here.
const bin = (name: string, args: string[]) => spawnSync(path.join('node_modules', '.bin', name), args,
  { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
const receiver = bin('mcp-analytics-receiver', []);
assert.equal(receiver.status, 1);
assert.match(receiver.stderr, /MCP_ANALYTICS_PROJECT_ID is required/);
const admin = bin('mcp-analytics-admin', ['--help']);
assert.equal(admin.status, 0);
assert.equal(admin.stdout.trim(), ADMIN_USAGE.trim());
// init writes a complete deployment from the installed package's own templates.
const target = path.join(await mkdtemp(path.join(os.tmpdir(), 'consumer-init-')), 'analytics');
const init = bin('mcp-analytics-receiver', ['init', target]);
assert.equal(init.status, 0, init.stderr);
const printed = init.stdout.split('\\n').map(line => line.trim()).find(line => line.startsWith('MCP_ANALYTICS_URL='));
const connection = new URL(printed!.slice('MCP_ANALYTICS_URL='.length));
assert.deepEqual([connection.host, connection.pathname, connection.username.length], ['localhost:4319', '/analytics', 43]);
for (const file of ['compose.yaml', '.env', 'grafana/bootstrap-viewer.mjs', 'grafana/dashboards/overview.json',
  'grafana/provisioning/dashboards/overview.yaml', 'grafana/provisioning/datasources/postgres.yaml']) {
  assert.ok((await stat(path.join(target, file))).size > 0, file);
}
assert.ok((await readFile(path.join(target, '.env'), 'utf8')).split('\\n').includes('MCP_ANALYTICS_IMAGE=ghcr.io/kometolabs/mcp-analytics-receiver:${receiverVersion}'));
`;

// The receiver's third-party dependencies, packed from the local store so the
// consumer install stays offline. pnpm keeps a package's dependencies beside it.
async function packStoreClosure(name, from, destination) {
  const directories = new Map();
  const visit = async (directory, optional) => {
    let real;
    try { real = await realpath(directory); } catch (error) { if (optional) return; throw error; }
    const manifest = JSON.parse(await readFile(path.join(real, 'package.json'), 'utf8'));
    if (directories.has(manifest.name)) return;
    directories.set(manifest.name, real);
    const parent = manifest.name.startsWith('@') ? path.dirname(path.dirname(real)) : path.dirname(real);
    for (const dependency of Object.keys(manifest.dependencies ?? {})) await visit(path.join(parent, dependency), false);
    for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) await visit(path.join(parent, dependency), true);
  };
  await visit(path.join(from, 'node_modules', name), false);
  const tarballs = [];
  for (const directory of directories.values()) {
    const [packed] = JSON.parse(run('npm', ['pack', directory, '--json', '--ignore-scripts', '--pack-destination', destination], temporary));
    tarballs.push(path.join(destination, packed.filename));
  }
  return { names: [...directories.keys()], tarballs };
}

async function consumer(name, tarballs, source, expected, thirdParty = []) {
  const directory = path.join(temporary, name);
  await mkdir(directory);
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, private: true, type: 'module' }));
  // npm uses the actual tarballs, with no workspace config or registry fallback.
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--package-lock=false', ...tarballs], directory);
  const installed = JSON.parse(run('npm', ['ls', '--all', '--json'], directory));
  assert.deepEqual(Object.keys(installed.dependencies).sort(), [...expected, ...thirdParty].sort());
  for (const packageName of expected) {
    const location = path.join(directory, 'node_modules', packageName);
    assert.equal(await realpath(location), location, `${packageName} must be installed without workspace links`);
    const manifest = JSON.parse(await readFile(path.join(location, 'package.json'), 'utf8'));
    assert.ok(!JSON.stringify(manifest).includes('workspace:'));
    assert.equal(manifest.license, 'Apache-2.0');
    for (const file of ['LICENSE', 'NOTICE']) {
      assert.equal(await readFile(path.join(location, file), 'utf8'), await readFile(path.join(root, file), 'utf8'),
        `${packageName} must ship the repository ${file}`);
    }
    if (packageName === '@kometolabs/mcp-analytics') {
      assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0);
      assert.match(await readFile(path.join(location, 'OTLP.md'), 'utf8'), /OTLP event profile v1/);
    }
    if (packageName === '@kometolabs/mcp-analytics-receiver') {
      const sdkManifest = JSON.parse(await readFile(path.join(directory, 'node_modules/@kometolabs/mcp-analytics/package.json'), 'utf8'));
      assert.equal(manifest.dependencies['@kometolabs/mcp-analytics'], sdkManifest.version);
      for (const [entry, original] of [['schema.sql', '001-schema.sql'], ['roles.sql', '002-roles.sql']]) {
        assert.equal(await readFile(path.join(location, manifest.exports[`./${entry}`]), 'utf8'),
          await readFile(path.join(root, 'sql', original), 'utf8'));
      }
    }
  }
  await writeFile(path.join(directory, 'consumer.ts'), source);
  await writeFile(path.join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true,
    noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true,
    outDir: './output', types: ['node'], typeRoots: [path.join(root, 'node_modules/@types')],
  }, include: ['consumer.ts'] }));
  // Only the compiler and Node type definitions come from the development tree.
  // SDK/adapter declarations and runtime imports resolve inside this consumer.
  run(process.execPath, [compiler, '-p', directory], directory);
  run(process.execPath, ['output/consumer.js'], directory);
  console.log(`${name}: packed runtime, TypeScript imports, and dependency metadata verified`);
}

try {
  const packed = path.join(temporary, 'packed');
  await mkdir(packed);
  for (const name of ['sdk', 'receiver']) {
    run('pnpm', ['pack', '--pack-destination', packed], path.join(root, 'packages', name));
  }
  const files = await readdir(packed);
  const sdk = path.join(packed, files.find(name => /^kometolabs-mcp-analytics-\d.*\.tgz$/.test(name)) ?? 'missing-sdk');
  const receiver = path.join(packed, files.find(name => /^kometolabs-mcp-analytics-receiver-.*\.tgz$/.test(name)) ?? 'missing-receiver');
  await consumer('sdk-consumer', [sdk], sdkConsumer, ['@kometolabs/mcp-analytics']);
  const store = path.join(temporary, 'store');
  await mkdir(store);
  const pg = await packStoreClosure('pg', path.join(root, 'packages/receiver'), store);
  await consumer('receiver-consumer', [sdk, receiver, ...pg.tarballs], receiverConsumer,
    ['@kometolabs/mcp-analytics', '@kometolabs/mcp-analytics-receiver'], pg.names);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
