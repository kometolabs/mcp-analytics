import assert from 'node:assert/strict';
import test from 'node:test';
import { createPostgresSink, deleteSubjectEvents, purgeEventsBefore } from '../dist/postgres.js';

const event = (overrides = {}) => ({
  schemaVersion: 1,
  eventId: '1bb82a86-54f9-4e88-a2dc-8ab752321c8b',
  projectId: 'demo', serverId: 'demo-server', environment: 'demo',
  occurredAt: '2026-11-29T12:00:00.000Z', kind: 'tool_call',
  toolName: 'create_report', outcome: 'ok', durationMs: 19,
  subjectHash: 'a'.repeat(64), identityKeyVersion: 'v1', subjectType: 'user',
  clientApplication: 'claude', ...overrides,
});

test('batch is a single parameterized insert with explicit allowed fields', async () => {
  const calls = [];
  const sink = createPostgresSink(async (...args) => { calls.push(args); });
  await sink([event(), event({ eventId: '2bb82a86-54f9-4e88-a2dc-8ab752321c8b', kind: 'authorization', toolName: undefined, outcome: undefined, durationMs: undefined })]);
  assert.equal(calls.length, 1);
  const [sql, values] = calls[0];
  assert.match(sql, /ON CONFLICT \(project_id, event_id\) DO NOTHING/);
  assert.match(sql, /jsonb_to_recordset\(\$1::jsonb\)/);
  assert.equal(values.length, 1);
  const rows = JSON.parse(values[0]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tool_name, 'create_report');
  assert.equal(rows[1].outcome, null);
  assert.equal(rows[0].source_tag, null);
  assert.deepEqual(Object.keys(rows[0]), [
    'schema_version', 'event_id', 'project_id', 'server_id', 'environment', 'occurred_at',
    'kind', 'tool_name', 'outcome', 'duration_ms', 'subject_hash', 'identity_key_version',
    'subject_type', 'client_application', 'source_tag', 'operation_hash',
  ]);
});

test('empty batches do not query', async () => {
  await createPostgresSink(async () => assert.fail('unexpected query'))([]);
});

test('unknown payload fields reject the entire batch before any query', async () => {
  const secret = 'PRIVATE_CANARY_ARGUMENT';
  await assert.rejects(
    createPostgresSink(async () => assert.fail('unexpected query'))([event(), event({ arguments: { secret } })]),
    (error) => error.message === 'Invalid analytics batch' && !String(error).includes(secret),
  );
});

test('invalid event values and getters cannot leak through the adapter', async () => {
  for (const invalid of [
    event({ durationMs: Number.NaN }),
    event({ projectId: "demo'; DROP TABLE events; --" }),
    { get schemaVersion() { throw new Error('PRIVATE_GETTER'); } },
  ]) {
    await assert.rejects(createPostgresSink(async () => assert.fail('unexpected query'))([invalid]), /^Error: Invalid analytics batch$/);
  }
});

test('sink waits for the application query and hides database error details', async () => {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  let finished = false;
  const promise = createPostgresSink(async () => wait)([event()]).then(() => { finished = true; });
  await Promise.resolve();
  assert.equal(finished, false);
  release();
  await promise;
  assert.equal(finished, true);
  await assert.rejects(createPostgresSink(async () => { throw new Error('postgres://secret/password'); })([event()]), /^Error: Analytics batch write failed$/);
});

test('retrying a batch retains the same event identity and parameter content', async () => {
  const calls = [];
  const sink = createPostgresSink(async (sql, values) => {
    calls.push(values[0]);
    if (calls.length === 1) throw new Error('transient failure');
  });
  await assert.rejects(sink([event()]));
  await sink([event()]);
  assert.equal(calls[0], calls[1]);
});

test('deletion is project scoped, parameterized, and optionally key-version scoped', async () => {
  const calls = [];
  const query = async (...args) => { calls.push(args); };
  await deleteSubjectEvents(query, { projectId: 'demo', subjectHash: 'b'.repeat(64), identityKeyVersion: 'v2' });
  assert.match(calls[0][0], /project_id = \$1 AND subject_hash = \$2 AND identity_key_version = \$3$/);
  assert.deepEqual(calls[0][1], ['demo', 'b'.repeat(64), 'v2']);
  await assert.rejects(deleteSubjectEvents(query, { projectId: "x' OR true--", subjectHash: 'b'.repeat(64) }), /Invalid subject deletion request/);
  assert.equal(calls.length, 1);
  // The deleted-row count comes from the driver result (pg: rowCount, PGlite: affectedRows).
  assert.equal(await deleteSubjectEvents(async () => ({ rowCount: 3 }), { projectId: 'demo', subjectHash: 'b'.repeat(64) }), 3);
  assert.equal(await deleteSubjectEvents(async () => ({ affectedRows: 2 }), { projectId: 'demo', subjectHash: 'b'.repeat(64) }), 2);
  assert.equal(await deleteSubjectEvents(async () => undefined, { projectId: 'demo', subjectHash: 'b'.repeat(64) }), undefined);
});

test('retention cutoff is validated and bound rather than interpolated', async () => {
  let captured;
  await purgeEventsBefore(async (...args) => { captured = args; }, new Date('2026-10-30T00:00:00Z'));
  assert.match(captured[0], /occurred_at < \$1::timestamptz/);
  assert.deepEqual(captured[1], ['2026-10-30T00:00:00.000Z']);
  await assert.rejects(purgeEventsBefore(async () => assert.fail('unexpected query'), 'invalid-date'), /Invalid retention cutoff/);
  assert.equal(await purgeEventsBefore(async () => ({ rowCount: 5 }), new Date('2026-10-30T00:00:00Z')), 5);
});
