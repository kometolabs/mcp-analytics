import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresSink, deleteSubjectEvents, purgeEventsBefore } from '../dist/postgres.js';

let db;
let nextId = 0;
let sink;
const schemaUrl = new URL('../../../sql/001-schema.sql', import.meta.url);
const rolesUrl = new URL('../../../sql/002-roles.sql', import.meta.url);

before(async () => {
  db = new PGlite();
  await db.exec(await readFile(schemaUrl, 'utf8'));
  await db.exec(await readFile(rolesUrl, 'utf8'));
  sink = createPostgresSink((sql, values) => db.query(sql, values));
});
beforeEach(async () => {
  await db.exec('RESET ROLE; TRUNCATE mcp_analytics.events, mcp_analytics.project_settings;');
  nextId = 0;
});
after(async () => { await db?.close(); });

function event(overrides = {}) {
  const kind = overrides.kind ?? 'tool_call';
  return {
    schemaVersion: 1,
    eventId: `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
    projectId: 'demo', serverId: 'demo-server', environment: 'demo',
    occurredAt: '2026-11-01T00:00:00.000Z', kind,
    ...(kind === 'tool_call' ? { toolName: 'create_report', outcome: 'ok', durationMs: 20 } : {}),
    subjectHash: 'a'.repeat(64), identityKeyVersion: 'v1', subjectType: 'user',
    clientApplication: 'claude', sourceTag: 'directory', ...overrides,
  };
}

async function rows(sql, params) { return (await db.query(sql, params)).rows; }
async function configure({ days = 0, tool = 'create_report', mode = 'tool', projectId = 'demo', serverId = 'demo-server', environment = 'demo' } = {}) {
  await db.query(`INSERT INTO mcp_analytics.project_settings
    (project_id, server_id, environment, value_tool, value_mode, existing_user_days) VALUES ($1, $2, $3, $4, $5, $6)`,
  [projectId, serverId, environment, tool, mode, days]);
}
const iso = value => value && new Date(value).toISOString();

test('schema can be applied again without losing data', async () => {
  await sink([event()]);
  await db.exec(await readFile(schemaUrl, 'utf8'));
  assert.equal((await rows('SELECT count(*)::int AS n FROM mcp_analytics.events'))[0].n, 1);
});

test('schema records its version, keeps it private, and refuses a newer schema', async () => {
  const version = async () => (await rows('SELECT version FROM mcp_analytics.schema_info')).map(row => row.version);
  assert.deepEqual(await version(), [2]);
  await db.exec(await readFile(schemaUrl, 'utf8'));
  assert.deepEqual(await version(), [2]);
  for (const role of ['mcp_reader', 'mcp_writer']) {
    await db.exec(`SET ROLE ${role}`);
    await assert.rejects(db.query('SELECT version FROM mcp_analytics.schema_info'), /permission denied/);
    await db.exec('RESET ROLE');
  }
  // Grafana's reader queries are bounded at the role level.
  assert.deepEqual((await rows("SELECT rolconfig FROM pg_roles WHERE rolname = 'mcp_reader'"))[0].rolconfig,
    ['statement_timeout=30s']);
  await db.exec('UPDATE mcp_analytics.schema_info SET version = 3');
  try {
    await assert.rejects(db.exec(await readFile(schemaUrl, 'utf8')), /newer than this file \(version 2\)/);
    assert.deepEqual(await version(), [3]);
  } finally { await db.exec('UPDATE mcp_analytics.schema_info SET version = 2'); }
});

test('committed batch retries do not inflate canonical counts', async () => {
  const batch = [event(), event({ outcome: 'tool_error' })];
  await sink(batch);
  await sink(batch);
  assert.equal((await rows('SELECT count(*)::int AS n FROM mcp_analytics.grafana_events'))[0].n, 2);
});

test('cohort entry freezes auth client/source and retention uses half-open windows', async () => {
  await configure();
  await sink([
    event({ kind: 'authorization' }),
    event({ toolName: 'search_documents', occurredAt: '2026-11-01T01:00:00.000Z', clientApplication: 'chatgpt', sourceTag: 'other' }),
    event({ occurredAt: '2026-11-03T00:00:00.000Z', clientApplication: 'chatgpt' }),
    event({ occurredAt: '2026-11-09T23:59:59.999Z' }),
    event({ occurredAt: '2026-11-10T00:00:00.000Z' }),
    event({ occurredAt: '2026-11-17T00:00:00.000Z' }),
  ]);
  const [cohort] = await rows('SELECT * FROM mcp_analytics.subject_cohorts');
  assert.equal(cohort.cohort_kind, 'authorization');
  assert.equal(cohort.client_application, 'claude');
  assert.equal(cohort.source_tag, 'directory');
  assert.equal(new Date(cohort.first_tool_at).toISOString(), '2026-11-01T01:00:00.000Z');
  assert.equal(new Date(cohort.activated_at).toISOString(), '2026-11-03T00:00:00.000Z');
  assert.equal(new Date(cohort.returned_week_two_at).toISOString(), '2026-11-10T00:00:00.000Z');
  assert.equal(cohort.returned_week_two, true);
});

test('value calls exactly seven days after entry do not activate', async () => {
  await configure();
  await sink([
    event({ kind: 'authorization' }),
    event({ occurredAt: '2026-11-08T00:00:00.000Z' }),
  ]);
  assert.equal((await rows('SELECT activated_at FROM mcp_analytics.subject_cohorts'))[0].activated_at, null);
});

test('week-two returns exclude calls before day seven and exactly on day fourteen', async () => {
  await configure();
  await sink([
    event({ kind: 'authorization' }),
    event({ occurredAt: '2026-11-03T00:00:00.000Z' }),
    event({ occurredAt: '2026-11-09T23:59:59.999Z' }),
    event({ occurredAt: '2026-11-17T00:00:00.000Z' }),
  ]);
  const [cohort] = await rows('SELECT * FROM mcp_analytics.subject_cohorts');
  assert.equal(cohort.returned_week_two_at, null);
  assert.equal(cohort.returned_week_two, false);
});

test('intermediate and failed tool results do not count as activation', async () => {
  await configure();
  await sink([
    event({ kind: 'authorization' }),
    event({ outcome: 'input_required', occurredAt: '2026-11-02T00:00:00.000Z' }),
    event({ outcome: 'exception', occurredAt: '2026-11-03T00:00:00.000Z' }),
    event({ outcome: 'tool_error', occurredAt: '2026-11-04T00:00:00.000Z' }),
  ]);
  const [cohort] = await rows('SELECT * FROM mcp_analytics.subject_cohorts');
  assert.equal(cohort.activated_at, null);
  assert.equal(cohort.returned_week_two, false);
});

test('first observed cohorts preserve unknown client and isolate identity scopes', async () => {
  await configure();
  await sink([
    event({ toolName: 'search_documents', clientApplication: undefined }),
    event({ environment: 'test', occurredAt: '2026-11-02T00:00:00.000Z' }),
    event({ serverId: 'other-server', occurredAt: '2026-11-03T00:00:00.000Z' }),
    event({ projectId: 'other-project', occurredAt: '2026-11-04T00:00:00.000Z' }),
    event({ identityKeyVersion: 'v2', occurredAt: '2026-11-05T00:00:00.000Z' }),
    event({ subjectType: 'account', occurredAt: '2026-11-06T00:00:00.000Z' }),
  ]);
  const cohorts = await rows('SELECT * FROM mcp_analytics.subject_cohorts');
  assert.equal(cohorts.length, 6);
  const original = cohorts.find((c) => c.project_id === 'demo' && c.server_id === 'demo-server' && c.environment === 'demo' && c.identity_key_version === 'v1' && c.subject_type === 'user');
  assert.equal(original.cohort_kind, 'first_observed');
  assert.equal(original.client_application, 'unknown');
  assert.equal(original.activated_at, null);
});

test('cohort entry is the earliest event; authorization wins only on an equal timestamp', async () => {
  await configure();
  await sink([
    event({ toolName: 'search_documents', clientApplication: 'claude', sourceTag: undefined }),
    event({ kind: 'authorization', clientApplication: 'chatgpt', occurredAt: '2026-11-20T00:00:00.000Z' }),
    event({ subjectHash: 'b'.repeat(64), toolName: 'search_documents', clientApplication: 'claude', occurredAt: '2026-11-05T00:00:00.000Z' }),
    event({ subjectHash: 'b'.repeat(64), kind: 'authorization', clientApplication: 'cursor', occurredAt: '2026-11-05T00:00:00.000Z' }),
    // Equal-time tool calls: the lowest event ID supplies the entry labels.
    event({ subjectHash: 'c'.repeat(64), toolName: 'search_documents', clientApplication: 'cursor', sourceTag: 'first', occurredAt: '2026-11-07T00:00:00.000Z' }),
    event({ subjectHash: 'c'.repeat(64), toolName: 'search_documents', clientApplication: 'chatgpt', sourceTag: 'second', occurredAt: '2026-11-07T00:00:00.000Z' }),
  ]);
  const cohorts = await rows('SELECT * FROM mcp_analytics.subject_cohorts ORDER BY subject_hash');
  assert.deepEqual(cohorts.map(c => [c.cohort_kind, iso(c.cohort_started_at), c.client_application, c.source_tag]), [
    ['first_observed', '2026-11-01T00:00:00.000Z', 'claude', null],
    ['authorization', '2026-11-05T00:00:00.000Z', 'cursor', 'directory'],
    ['first_observed', '2026-11-07T00:00:00.000Z', 'cursor', 'first'],
  ]);
});

test('without settings the 14-day existing-user window applies and value metrics are unconfigured', async () => {
  const subject = letter => ({ subjectHash: letter.repeat(64) });
  await sink([
    event({ ...subject('a'), occurredAt: '2026-11-01T00:00:00.000Z' }),
    event({ ...subject('b'), occurredAt: '2026-11-14T23:59:59.999Z' }),
    event({ ...subject('c'), occurredAt: '2026-11-15T00:00:00.000Z' }),
    event({ ...subject('d'), kind: 'authorization', occurredAt: '2026-11-02T00:00:00.000Z' }),
    event({ ...subject('d'), occurredAt: '2026-11-03T00:00:00.000Z' }),
    // A separate key version has its own retained history and window.
    event({ ...subject('c'), identityKeyVersion: 'v2', occurredAt: '2026-11-20T00:00:00.000Z' }),
  ]);
  const cohorts = await rows('SELECT * FROM mcp_analytics.subject_cohorts ORDER BY subject_hash, identity_key_version');
  assert.deepEqual(cohorts.map(c => [c.subject_hash[0], c.identity_key_version, c.cohort_kind]), [
    ['a', 'v1', 'existing'], ['b', 'v1', 'existing'], ['c', 'v1', 'first_observed'],
    ['c', 'v2', 'existing'], ['d', 'v1', 'authorization'],
  ]);
  assert.ok(cohorts.every(c => c.value_configured === false && c.activated_at === null));
  await configure({ days: 0 });
  const configured = await rows('SELECT cohort_kind, value_configured, activated_at FROM mcp_analytics.subject_cohorts');
  assert.ok(configured.every(c => c.value_configured === true && c.cohort_kind !== 'existing'));
  assert.equal(configured.filter(c => c.activated_at !== null).length, 5);
});

test('filtered cohort function returns the canonical rows for the selected datasets and range', async () => {
  const subject = letter => ({ subjectHash: letter.repeat(64) });
  await configure({ days: 3 });
  await configure({ days: 3, environment: 'test' });
  await sink([
    // demo/demo-server/demo: history starts on Nov 1, so b (Nov 2) is existing
    // even when started_from excludes a's earlier entry.
    event({ ...subject('a'), occurredAt: '2026-11-01T00:00:00.000Z' }),
    event({ ...subject('b'), occurredAt: '2026-11-02T00:00:00.000Z' }),
    event({ ...subject('c'), occurredAt: '2026-11-05T00:00:00.000Z' }),
    event({ ...subject('c'), occurredAt: '2026-11-06T00:00:00.000Z', clientApplication: 'chatgpt' }),
    event({ ...subject('d'), kind: 'authorization', occurredAt: '2026-11-02T12:00:00.000Z' }),
    // Other datasets with their own histories.
    event({ ...subject('e'), environment: 'test', occurredAt: '2026-11-04T00:00:00.000Z' }),
    event({ ...subject('f'), environment: 'test', occurredAt: '2026-11-08T00:00:00.000Z' }),
    event({ ...subject('1'), serverId: 'other-server', occurredAt: '2026-11-06T00:00:00.000Z' }),
    event({ ...subject('2'), projectId: 'other-project', occurredAt: '2026-11-07T00:00:00.000Z' }),
    // Events at or after the cutoff are ignored by both functions.
    event({ ...subject('3'), occurredAt: '2026-11-20T00:00:00.000Z' }),
  ]);
  const order = 'ORDER BY project_id, server_id, environment, subject_hash, identity_key_version, subject_type';
  const canonical = async where => rows(`SELECT * FROM mcp_analytics.subject_cohorts_at('2026-11-20T00:00:00Z') WHERE ${where} ${order}`);
  const filtered = async (...args) => rows(`SELECT * FROM mcp_analytics.subject_cohorts_at('2026-11-20T00:00:00Z',
    $1::text[], $2::text[], $3::text[], $4::timestamptz) ${order}`, args);
  await db.exec('SET ROLE mcp_reader');
  const all = await filtered(['demo', 'other-project'], ['demo-server', 'other-server'], ['demo', 'test'], '-infinity');
  assert.equal(all.length, 8);
  assert.deepEqual(all, await canonical('true'));
  // Every argument is required; a missing filter returns no cohorts.
  assert.deepEqual(await filtered(null, ['demo-server'], ['demo'], '-infinity'), []);
  const scoped = await filtered(['demo'], ['demo-server'], ['demo', 'test'], '2026-11-02T00:00:00Z');
  assert.deepEqual(scoped, await canonical(`project_id = 'demo' AND server_id = 'demo-server'
    AND environment IN ('demo', 'test') AND cohort_started_at >= '2026-11-02T00:00:00Z'`));
  assert.deepEqual(scoped.map(c => [c.environment, c.subject_hash[0], c.cohort_kind, c.client_application]), [
    ['demo', 'b', 'existing', 'claude'], ['demo', 'c', 'first_observed', 'claude'],
    ['demo', 'd', 'authorization', 'claude'], ['test', 'e', 'existing', 'claude'], ['test', 'f', 'first_observed', 'claude'],
  ]);
  assert.equal(iso(scoped[1].activated_at), '2026-11-05T00:00:00.000Z');
  assert.deepEqual(await filtered(['missing'], ['demo-server'], ['demo'], '-infinity'), []);
  assert.deepEqual(await filtered(['demo'], ['demo-server'], ['demo'], '2026-11-20T00:00:00Z'), []);
});

test('settings require an explicit value definition and a bounded existing-user window', async () => {
  for (const sql of [
    "INSERT INTO mcp_analytics.project_settings(project_id,server_id,environment) VALUES ('demo','demo-server','demo')",
    "INSERT INTO mcp_analytics.project_settings(project_id,server_id,environment,value_tool,existing_user_days) VALUES ('demo','demo-server','demo','create_report',366)",
    "INSERT INTO mcp_analytics.project_settings(project_id,server_id,environment,value_tool,existing_user_days) VALUES ('demo','demo-server','demo','create_report',-1)",
  ]) await assert.rejects(db.exec(sql), error => error.code === '23514');
  await configure({ tool: null, mode: 'application', days: 365 });
  assert.deepEqual(await rows('SELECT value_tool, value_mode, existing_user_days FROM mcp_analytics.project_settings'),
    [{ value_tool: null, value_mode: 'application', existing_user_days: 365 }]);
});

test('unidentified calls stay out of subject funnels', async () => {
  await sink([event({ subjectHash: undefined, identityKeyVersion: undefined, subjectType: undefined })]);
  assert.equal((await rows('SELECT count(*)::int AS n FROM mcp_analytics.grafana_events'))[0].n, 1);
  assert.equal((await rows('SELECT count(*)::int AS n FROM mcp_analytics.subject_cohorts'))[0].n, 0);
});

test('application mode requires an explicit value-completion milestone', async () => {
  await db.query("INSERT INTO mcp_analytics.project_settings(project_id,server_id,environment,value_mode) VALUES ('demo','demo-server','demo','application')");
  await sink([
    event({ kind: 'authorization' }),
    event({ occurredAt: '2026-11-02T00:00:00.000Z' }),
    event({ kind: 'value_completed', occurredAt: '2026-11-03T00:00:00.000Z' }),
    event({ kind: 'value_completed', occurredAt: '2026-11-10T00:00:00.000Z' }),
  ]);
  const [cohort] = await rows('SELECT * FROM mcp_analytics.subject_cohorts');
  assert.equal(new Date(cohort.activated_at).toISOString(), '2026-11-03T00:00:00.000Z');
  assert.equal(new Date(cohort.returned_week_two_at).toISOString(), '2026-11-10T00:00:00.000Z');
});

test('reader can query only approved views and cannot write', async () => {
  await sink([event()]);
  await configure({ days: 7 });
  await db.exec('SET ROLE mcp_reader');
  assert.equal((await rows('SELECT count(*)::int AS n FROM mcp_analytics.grafana_events'))[0].n, 1);
  assert.equal((await rows('SELECT count(*)::int AS n FROM mcp_analytics.subject_cohorts'))[0].n, 1);
  assert.deepEqual(await rows('SELECT * FROM mcp_analytics.grafana_settings'), [{ project_id: 'demo', server_id: 'demo-server',
    environment: 'demo', value_mode: 'tool', value_tool: 'create_report', existing_user_days: 7 }]);
  for (const sql of [
    'SELECT * FROM mcp_analytics.events',
    'SELECT * FROM mcp_analytics.project_settings',
    'DELETE FROM mcp_analytics.events',
    "UPDATE mcp_analytics.grafana_settings SET existing_user_days = 0",
    'CREATE TABLE mcp_analytics.extra(id int)',
  ]) await assert.rejects(db.exec(sql), (error) => error.code === '42501');
});

test('writer may insert and deduplicate but cannot read analytics rows or mutate settings', async () => {
  const batch = [event()];
  await db.exec('SET ROLE mcp_writer');
  await sink(batch);
  await sink(batch);
  assert.equal((await rows('SELECT event_id FROM mcp_analytics.events')).length, 1);
  await assert.rejects(db.exec('SELECT subject_hash FROM mcp_analytics.events'), (error) => error.code === '42501');
  await assert.rejects(db.exec("UPDATE mcp_analytics.project_settings SET value_tool='other'"), (error) => error.code === '42501');
});

test('historical cohort function is restricted and cannot be redirected through the search path', async () => {
  await configure();
  await sink([event({ toolName: 'search_documents', occurredAt: '2026-11-01T00:00:00.000Z' }),
    event({ kind: 'authorization', clientApplication: 'chatgpt', occurredAt: '2026-11-20T00:00:00.000Z' })]);
  const filteredSignature = 'mcp_analytics.subject_cohorts_at(timestamptz, text[], text[], text[], timestamptz)';
  const permissions = await rows(`SELECT
    has_function_privilege('mcp_reader', 'mcp_analytics.subject_cohorts_at(timestamptz)', 'EXECUTE') AS reader,
    has_function_privilege('mcp_writer', 'mcp_analytics.subject_cohorts_at(timestamptz)', 'EXECUTE') AS writer,
    has_function_privilege('mcp_reader', $1, 'EXECUTE') AS filtered_reader,
    has_function_privilege('mcp_writer', $1, 'EXECUTE') AS filtered_writer,
    has_function_privilege('public', $1, 'EXECUTE') AS filtered_public`, [filteredSignature]);
  assert.deepEqual(permissions, [{ reader: true, writer: false, filtered_reader: true, filtered_writer: false, filtered_public: false }]);
  await db.exec('SET ROLE mcp_reader');
  await db.exec('CREATE TEMP TABLE events(subject_hash text); SET search_path = pg_temp, public');
  const [historical] = await rows("SELECT * FROM mcp_analytics.subject_cohorts_at('2026-11-15T00:00:00Z')");
  assert.equal(historical.cohort_kind, 'first_observed');
  assert.equal(historical.client_application, 'claude');
  // The later authorization does not re-date the earlier first-observed cohort.
  const [current] = await rows("SELECT * FROM mcp_analytics.subject_cohorts_at('2026-11-25T00:00:00Z')");
  assert.equal(current.cohort_kind, 'first_observed');
  assert.equal(current.client_application, 'claude');
  const [filtered] = await rows(`SELECT * FROM mcp_analytics.subject_cohorts_at('2026-11-25T00:00:00Z',
    ARRAY['demo'], ARRAY['demo-server'], ARRAY['demo'], '2026-11-01T00:00:00Z')`);
  assert.deepEqual(filtered, current);
  await assert.rejects(db.exec('SELECT * FROM mcp_analytics.events'), error => error.code === '42501');
  await db.exec('RESET ROLE; SET search_path = public; DROP TABLE pg_temp.events; SET ROLE mcp_writer');
  await assert.rejects(db.exec("SELECT * FROM mcp_analytics.subject_cohorts_at('2026-11-25T00:00:00Z')"), error => error.code === '42501');
  await assert.rejects(db.exec("SELECT * FROM mcp_analytics.subject_cohorts_at('2026-11-25T00:00:00Z', ARRAY['demo'], ARRAY['demo-server'], ARRAY['demo'], '-infinity')"), error => error.code === '42501');
});

test('deletion and retention immediately update ordinary views', async () => {
  await sink([
    event(),
    event({ subjectHash: 'b'.repeat(64), occurredAt: '2026-11-15T00:00:00.000Z' }),
    event({ subjectHash: 'c'.repeat(64), occurredAt: '2026-11-16T00:00:00.000Z' }),
  ]);
  await purgeEventsBefore((sql, values) => db.query(sql, values), '2026-11-15T00:00:00.000Z');
  assert.equal((await rows('SELECT count(*)::int AS n FROM mcp_analytics.subject_cohorts'))[0].n, 2);
  await deleteSubjectEvents((sql, values) => db.query(sql, values), { projectId: 'demo', subjectHash: 'b'.repeat(64) });
  const cohorts = await rows('SELECT subject_hash FROM mcp_analytics.subject_cohorts');
  assert.deepEqual(cohorts.map((c) => c.subject_hash), ['c'.repeat(64)]);
});
