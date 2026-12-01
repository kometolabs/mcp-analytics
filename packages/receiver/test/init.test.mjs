import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { describeInit, initDeployment, InitError } from '../dist/init.js';
import { runInit } from '../dist/cli.js';

let root;
before(async () => { root = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-init-test-')); });
after(async () => { await rm(root, { recursive: true, force: true }); });

let counter = 0;
const random = bytes => `secret${++counter}`.padEnd(Math.ceil(bytes * 4 / 3), 'x');

test('init writes the templates and a private .env, and prints the application settings', async () => {
  const directory = path.join(root, 'My Analytics!');
  const result = await initDeployment({ directory, random, now: () => new Date('2026-11-30T00:00:00Z') });
  assert.deepEqual(result.created, ['compose.yaml', 'grafana/bootstrap-viewer.mjs', 'grafana/dashboards/overview.json',
    'grafana/provisioning/dashboards/overview.yaml', 'grafana/provisioning/datasources/postgres.yaml', '.env']);
  const env = await readFile(path.join(directory, '.env'), 'utf8');
  assert.equal((await stat(path.join(directory, '.env'))).mode & 0o777, 0o600);
  assert.match(env, /^MCP_ANALYTICS_PROJECT_ID=my-analytics$/m, 'the directory name becomes a slug');
  // The default image tag is the receiver's own version.
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(env.split('\n').includes(`MCP_ANALYTICS_IMAGE=ghcr.io/kometolabs/mcp-analytics-receiver:${version}`));
  const writeKey = /^MCP_ANALYTICS_WRITE_KEY=(.+)$/m.exec(env)[1];
  assert.equal(result.application.url, `http://${writeKey}@localhost:4319/my-analytics`);
  assert.equal(result.application.identitySecret, /^MCP_ANALYTICS_IDENTITY_SECRET=(.+)$/m.exec(env)[1]);
  assert.deepEqual(result.grafana, { url: 'http://localhost:3000', user: 'viewer', password: /^GRAFANA_VIEWER_PASSWORD=(.+)$/m.exec(env)[1] });
  const text = describeInit(result, root);
  assert.ok(text.includes("cd 'My Analytics!' && docker compose up -d"), text);
  assert.ok(text.includes(`MCP_ANALYTICS_URL=${result.application.url}`));
  assert.equal(await readFile(path.join(directory, 'compose.yaml'), 'utf8'),
    await readFile(new URL('../deploy/compose.yaml', import.meta.url), 'utf8'));
});

test('rerunning keeps .env and edited templates unless --force; .env is never overwritten', async () => {
  const directory = path.join(root, 'rerun');
  await initDeployment({ directory, random, project: 'product', publicUrl: 'https://analytics.example.com/base/' });
  const env = await readFile(path.join(directory, '.env'), 'utf8');
  await writeFile(path.join(directory, 'compose.yaml'), '# edited\n');
  const again = await initDeployment({ directory, random });
  assert.deepEqual(again.created, []);
  assert.equal(await readFile(path.join(directory, 'compose.yaml'), 'utf8'), '# edited\n');
  assert.match(again.application.url, /^https:\/\/[^@]+@analytics\.example\.com\/base\/product$/);
  const forced = await initDeployment({ directory, random, force: true });
  assert.ok(forced.created.includes('compose.yaml') && !forced.created.includes('.env'));
  assert.notEqual(await readFile(path.join(directory, 'compose.yaml'), 'utf8'), '# edited\n');
  assert.equal(await readFile(path.join(directory, '.env'), 'utf8'), env);
  await assert.rejects(initDeployment({ directory, project: 'other' }), new InitError('.env already exists; edit it instead of passing --project'));
});

test('invalid options and targets fail with a message and exit code, never a secret', async () => {
  for (const [options, message] of [
    [{ project: 'not a slug' }, /--project must be/],
    [{ publicUrl: 'ftp://host' }, /--public-url must be/],
    [{ publicUrl: 'https://user:pass@host' }, /--public-url must be/],
    [{ image: 'image; rm -rf /' }, /--image must be/],
  ]) await assert.rejects(initDeployment({ directory: path.join(root, `bad-${++counter}`), ...options }), message);
  const file = path.join(root, 'a-file');
  await writeFile(file, '');
  await assert.rejects(initDeployment({ directory: file }), /not a directory/);
  // A broken .env symlink is refused instead of followed.
  const linked = path.join(root, 'linked');
  await mkdir(linked);
  await symlink(path.join(root, 'elsewhere.env'), path.join(linked, '.env'));
  await assert.rejects(initDeployment({ directory: linked, random }), /remove it and rerun init/);
  await assert.rejects(stat(path.join(root, 'elsewhere.env')), { code: 'ENOENT' });
  const lines = [];
  const io = { stdout: line => lines.push(line), stderr: line => lines.push(line) };
  assert.equal(await runInit([], io), 2);
  assert.equal(await runInit(['a', 'b'], io), 2);
  assert.equal(await runInit(['--bogus', 'x'], io), 2);
  assert.equal(await runInit([path.join(root, 'cli'), '--project', 'bad slug'], io), 1);
  assert.equal(await runInit([path.join(root, 'cli'), '--project', 'cli-project'], io), 0);
  assert.match(lines.at(-1), /MCP_ANALYTICS_URL=http:\/\/[A-Za-z0-9_-]{43}@localhost:4319\/cli-project/);
});
