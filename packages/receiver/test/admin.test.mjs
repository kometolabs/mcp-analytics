import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresSink } from '../dist/postgres.js';
import { hashSubject } from '@kometolabs/mcp-analytics';
import { ADMIN_USAGE, runAdmin } from '../dist/admin.js';

let db;
let directory;
// PGlite runs multi-statement scripts through exec and parameterized SQL through query.
const query = async (text, values) => values?.length ? db.query(text, values) : (await db.exec(text)).at(-1) ?? { rows: [] };
const NOW = new Date('2026-11-30T12:00:00.000Z');
const SECRET = 'admin-test-identity-secret-at-least-32-bytes';

async function admin(argv, env = {}) {
  const stdout = []; const stderr = [];
  const code = await runAdmin(argv, { query, env, now: () => NOW,
    stdout: line => stdout.push(line), stderr: line => stderr.push(line) });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}
const count = async (where = 'TRUE') => (await db.query(`SELECT count(*)::int AS n FROM mcp_analytics.events WHERE ${where}`)).rows[0].n;
let sequence = 0;
function event(subjectHash, occurredAt, projectId = 'demo') {
  return { schemaVersion: 1, eventId: `30000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    projectId, serverId: 'admin-server', environment: 'test', occurredAt, kind: 'tool_call',
    toolName: 'search', outcome: 'ok', durationMs: 5, subjectHash, identityKeyVersion: 'v1', subjectType: 'user' };
}

before(async () => {
  db = new PGlite();
  directory = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-admin-'));
});
after(async () => {
  await db?.close();
  await rm(directory, { recursive: true, force: true });
});

test('help and argument errors need no database', async () => {
  const unused = async () => assert.fail('no query expected');
  for (const [argv, code] of [[['--help'], 0], [[], 2]]) {
    const lines = [];
    assert.equal(await runAdmin(argv, { query: unused, stdout: line => lines.push(line), stderr: line => lines.push(line) }), code);
    assert.equal(lines.join('\n'), ADMIN_USAGE.trimEnd());
  }
  for (const argv of [['unknown'], ['retention', '--days', '0'], ['retention', '--bogus'], ['configure', '--project', 'demo'],
    ['forget-subject', '--project', 'demo'], ['migrate', 'extra']]) {
    const lines = [];
    assert.equal(await runAdmin(argv, { query: unused, stderr: line => lines.push(line) }), 2, argv.join(' '));
    assert.equal(lines.length, 1);
  }
});

test('migrate installs, records, and reapplies the schema and roles', async () => {
  const first = await admin(['migrate']);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout, 'Installed the analytics schema (version 2) and roles.');
  assert.deepEqual((await db.query('SELECT version FROM mcp_analytics.schema_info')).rows, [{ version: 2 }]);
  assert.deepEqual((await db.query("SELECT rolname FROM pg_roles WHERE rolname IN ('mcp_reader', 'mcp_writer') ORDER BY 1")).rows,
    [{ rolname: 'mcp_reader' }, { rolname: 'mcp_writer' }]);
  assert.equal((await admin(['migrate'])).stdout, 'Analytics schema is at version 2 (was 2); roles and grants reapplied.');
  // An earlier alpha schema had no version table.
  await db.exec('DROP TABLE mcp_analytics.schema_info');
  assert.equal((await admin(['migrate'])).stdout, 'Analytics schema is at version 2 (was 1); roles and grants reapplied.');
});

test('migrate enables login for the roles whose password is set, quoting it on the server', async () => {
  const canLogin = async () => Object.fromEntries((await db.query("SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('mcp_reader', 'mcp_writer')")).rows
    .map(row => [row.rolname, row.rolcanlogin]));
  assert.deepEqual(await canLogin(), { mcp_reader: false, mcp_writer: false });
  const password = "PRIVATE_pass'word; DROP ROLE mcp_reader; --";
  const result = await admin(['migrate'], { MCP_ANALYTICS_WRITER_PASSWORD: password });
  assert.equal(result.stdout, 'Analytics schema is at version 2 (was 2); roles and grants reapplied. Login enabled for mcp_writer.');
  assert.deepEqual(await canLogin(), { mcp_reader: false, mcp_writer: true });
  const both = await admin(['migrate'], { MCP_ANALYTICS_WRITER_PASSWORD: password, MCP_ANALYTICS_READER_PASSWORD: 'reader-password' });
  assert.match(both.stdout, /Login enabled for mcp_writer and mcp_reader\.$/);
  assert.deepEqual(await canLogin(), { mcp_reader: true, mcp_writer: true });
  assert.ok(!`${result.stdout}${result.stderr}${both.stdout}${both.stderr}`.includes('PRIVATE_'), 'passwords are never printed');
  await db.exec('ALTER ROLE mcp_writer NOLOGIN; ALTER ROLE mcp_reader NOLOGIN');
});

test('migrate refuses a newer schema and leaves it untouched', async () => {
  await db.exec('UPDATE mcp_analytics.schema_info SET version = 3');
  try {
    const result = await admin(['migrate']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /newer than this release \(version 2\)/);
    assert.deepEqual((await db.query('SELECT version FROM mcp_analytics.schema_info')).rows, [{ version: 3 }]);
  } finally { await db.exec('UPDATE mcp_analytics.schema_info SET version = 2'); }
});

test('configure creates a definition once and only changes the existing-user window', async () => {
  const dataset = ['--project', 'demo', '--server', 'admin-server', '--environment', 'test'];
  const created = await admin(['configure', ...dataset, '--value-tool', 'create_report']);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(created.stdout, 'Created the dataset definition. Existing-user window: 14 days.');
  assert.equal(created.stderr, '');
  assert.equal((await admin(['configure', ...dataset, '--value-tool', 'create_report'])).stdout,
    'The dataset definition is unchanged. Existing-user window: 14 days.');
  assert.equal((await admin(['configure', ...dataset, '--value-tool', 'create_report', '--existing-user-days', '3'])).stdout,
    'Updated the existing-user window. Existing-user window: 3 days.');
  for (const change of [['--value-tool', 'search'], ['--application']]) {
    const refused = await admin(['configure', ...dataset, ...change]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /Definitions cannot change/);
  }
  assert.deepEqual((await db.query(`SELECT value_mode, value_tool, existing_user_days FROM mcp_analytics.project_settings
    WHERE project_id = 'demo' AND server_id = 'admin-server'`)).rows, [{ value_mode: 'tool', value_tool: 'create_report', existing_user_days: 3 }]);
  assert.equal((await admin(['configure', ...dataset, '--value-tool', 'x', '--application'])).code, 2);
  // A window that leaves no time to mature before retention warns.
  const app = ['--project', 'demo', '--server', 'admin-server', '--environment', 'app', '--application'];
  const warned = await admin(['configure', ...app, '--existing-user-days', '23']);
  assert.equal(warned.code, 0);
  assert.match(warned.stderr, /^Warning: an existing-user window of 23 days plus the 7-day activation window reaches the 30-day retention/);
  assert.equal((await admin(['configure', ...app, '--existing-user-days', '23', '--retention-days', '31'])).stderr, '');
});

test('retention deletes events older than the window', async () => {
  const sink = createPostgresSink(query);
  await sink([event('a'.repeat(64), '2026-10-01T00:00:00.000Z'), event('a'.repeat(64), '2026-11-29T00:00:00.000Z')]);
  const result = await admin(['retention', '--days', '30']);
  assert.equal(result.stdout, 'Deleted 1 event older than 30 days.');
  assert.equal(await count(), 1);
  await db.exec('TRUNCATE mcp_analytics.events');
});

test('forget-subject deletes by hash or identity and prints a reapplicable record', async () => {
  const sink = createPostgresSink(query);
  const tupleHash = hashSubject(SECRET, 'demo', { issuer: 'PRIVATE_ISSUER', id: 'PRIVATE_USER_ID', tenant: 'PRIVATE_TENANT' });
  const batch = [event('b'.repeat(64), '2026-11-29T00:00:00.000Z'), event('b'.repeat(64), '2026-11-29T01:00:00.000Z'),
    event(tupleHash, '2026-11-29T02:00:00.000Z'), event('b'.repeat(64), '2026-11-29T03:00:00.000Z', 'other')];
  await sink(batch);
  const byHash = await admin(['forget-subject', '--project', 'demo', '--subject-hash', 'b'.repeat(64)]);
  assert.equal(byHash.code, 0, byHash.stderr);
  assert.deepEqual(JSON.parse(byHash.stdout), { type: 'mcp-analytics.subject-deletion', version: 1, projectId: 'demo',
    subjectHash: 'b'.repeat(64), deletedAt: NOW.toISOString() });
  assert.match(byHash.stderr, /^Deleted 2 events/);
  assert.equal(await count(`subject_hash = '${'b'.repeat(64)}'`), 1, 'other projects keep their events');

  const identity = ['--project', 'demo', '--issuer', 'PRIVATE_ISSUER', '--tenant', 'PRIVATE_TENANT', '--id', 'PRIVATE_USER_ID'];
  assert.equal((await admin(['forget-subject', ...identity])).code, 2, 'the identity form needs the secret');
  const byIdentity = await admin(['forget-subject', ...identity, '--key-version', 'v1'], { MCP_ANALYTICS_IDENTITY_SECRET: SECRET });
  assert.equal(byIdentity.code, 0, byIdentity.stderr);
  const record = JSON.parse(byIdentity.stdout);
  assert.equal(record.subjectHash, tupleHash);
  assert.equal(record.identityKeyVersion, 'v1');
  assert.ok(!`${byIdentity.stdout}${byIdentity.stderr}`.includes('PRIVATE_'), 'the identity never appears in output');
  assert.equal(await count(`subject_hash = '${tupleHash}'`), 0);
  assert.equal((await admin(['forget-subject', '--project', 'demo', '--subject-hash', 'b'.repeat(64), '--id', 'x'])).code, 2);

  // After a restore, the saved records delete the same events again.
  await sink(batch);
  const file = path.join(directory, 'deletions.jsonl');
  await writeFile(file, `${byHash.stdout}\n\n${byIdentity.stdout}\n`);
  const reapplied = await admin(['reapply-deletions', file]);
  assert.equal(reapplied.stdout, 'Reapplied 2 deletion records; deleted 3 events.');
  assert.equal(await count(), 1);
  // A malformed file is rejected before anything is deleted.
  await sink(batch);
  await writeFile(file, `${byHash.stdout}\nnot a record\n`);
  const rejected = await admin(['reapply-deletions', file]);
  assert.equal(rejected.code, 2);
  assert.equal(rejected.stderr, 'Line 2 is not a deletion record');
  assert.equal(await count(), 4);
  await db.exec('TRUNCATE mcp_analytics.events');
});

test('database errors are reported without their details', async () => {
  const lines = [];
  const code = await runAdmin(['retention'], { query: async () => { throw new Error('password=PRIVATE_SECRET host=db'); },
    stderr: line => lines.push(line) });
  assert.equal(code, 1);
  assert.equal(lines.join('\n'), 'Admin command failed. Check the database connection and owner permissions; no credentials or event data are logged.');
});
