import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-packages-'));
const compiler = path.join(root, 'node_modules/typescript/bin/tsc');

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
import { createAnalytics, type AnalyticsConfig } from '@mcp-analytics/sdk';
import { decodeOtlpJson } from '@mcp-analytics/sdk/otlp';
import { observeTools } from '@mcp-analytics/sdk/mcp';

const bodies: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  assert.equal(String(input), 'http://receiver.example/v1/logs');
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer consumer-test-write-key');
  assert.equal(init?.redirect, 'manual');
  bodies.push(String(init?.body));
  return Response.json({});
};
const config: AnalyticsConfig = {
  projectId: 'consumer', serverId: 'public-mcp', environment: 'test',
  identitySecret: 'consumer-held-secret-at-least-32-bytes',
  clients: ['claude'], flushIntervalMs: 0, env: {},
  // A base URL receives the standard /v1/logs path.
  endpoint: 'http://receiver.example', writeKey: 'consumer-test-write-key',
};
const analytics = createAnalytics(config);
try {
  const result = { content: [{ type: 'text', text: 'PRIVATE_CONSUMER_RESULT' }] };
  // A structural stand-in for McpServer: the adapter has no MCP SDK dependency.
  const callbacks = new Map<string, (ctx: unknown) => unknown>();
  const server = { registerTool(name: string, _config: { description: string }, callback: (ctx: unknown) => unknown) {
    callbacks.set(name, callback); return name;
  } };
  const register = observeTools(server, analytics, { subject: () => ({ issuer: 'test-auth', id: 'PRIVATE_CONSUMER_ID' }) });
  assert.equal(register('search', { description: 'Consumer search' }, () => result), 'search');
  assert.equal(await callbacks.get('search')!({
    mcpReq: { envelope: { 'io.modelcontextprotocol/clientInfo': { name: 'Claude', version: '1' } } },
  }), result);
  await analytics.close();
  assert.equal(analytics.getStats().sent, 1);
  assert.equal(bodies.length, 1);
  assert.ok(!bodies[0]!.includes('PRIVATE_CONSUMER_'));
  const events = decodeOtlpJson(JSON.parse(bodies[0]!));
  assert.equal(events.length, 1);
  assert.equal((events[0] as { kind: string }).kind, 'tool_call');
} finally {
  await analytics.close();
  globalThis.fetch = originalFetch;
}
`;

const storageConsumer = `
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPostgresSink } from '@mcp-analytics/postgres';
import { validateEvent } from '@mcp-analytics/sdk';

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
for (const name of ['schema.sql', 'demo-roles.sql']) {
  const content = await readFile(new URL(import.meta.resolve('@mcp-analytics/postgres/' + name)), 'utf8');
  assert.ok(content.includes('mcp_analytics'));
}
`;

async function consumer(name, tarballs, source, expected) {
  const directory = path.join(temporary, name);
  await mkdir(directory);
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, private: true, type: 'module' }));
  // npm uses the actual tarballs, with no workspace config or registry fallback.
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--package-lock=false', ...tarballs], directory);
  const installed = JSON.parse(run('npm', ['ls', '--all', '--json'], directory));
  assert.deepEqual(Object.keys(installed.dependencies).sort(), expected.sort());
  for (const packageName of expected) {
    const location = path.join(directory, 'node_modules', packageName);
    assert.equal(await realpath(location), location, `${packageName} must be installed without workspace links`);
    const manifest = JSON.parse(await readFile(path.join(location, 'package.json'), 'utf8'));
    assert.ok(!JSON.stringify(manifest).includes('workspace:'));
    if (packageName.endsWith('/sdk')) {
      assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0);
      assert.match(await readFile(path.join(location, 'OTLP.md'), 'utf8'), /OTLP event profile v1/);
    }
    if (packageName.endsWith('/postgres')) {
      const sdkManifest = JSON.parse(await readFile(path.join(directory, 'node_modules/@mcp-analytics/sdk/package.json'), 'utf8'));
      assert.equal(manifest.dependencies['@mcp-analytics/sdk'], sdkManifest.version);
      for (const [entry, original] of [['schema.sql', '001-schema.sql'], ['demo-roles.sql', '002-demo-roles.sql']]) {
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
  for (const name of ['sdk', 'postgres']) {
    run('pnpm', ['pack', '--pack-destination', packed], path.join(root, 'packages', name));
  }
  const files = await readdir(packed);
  const sdk = path.join(packed, files.find(name => /^mcp-analytics-sdk-.*\.tgz$/.test(name)) ?? 'missing-sdk');
  const postgres = path.join(packed, files.find(name => /^mcp-analytics-postgres-.*\.tgz$/.test(name)) ?? 'missing-adapter');
  await consumer('sdk-consumer', [sdk], sdkConsumer, ['@mcp-analytics/sdk']);
  await consumer('storage-consumer', [sdk, postgres], storageConsumer,
    ['@mcp-analytics/sdk', '@mcp-analytics/postgres']);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
