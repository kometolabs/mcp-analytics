import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const { createAnalytics, hashSubject, validateEvent } = await import(process.env.SDK_TEST_SOURCE === '1' ? '../src/index.ts' : '../dist/index.js');
const secret = 'demo-only-identity-secret-32-characters';
const subject = { issuer: 'https://identity.example.test', tenant: 'workspace', id: 'private.person@example.test' };
const canary = 'PRIVATE_PAYLOAD_TOKEN_very_sensitive';

function setup(options = {}) {
  const batches = [];
  const analytics = createAnalytics({
    projectId: 'demo', serverId: 'demo-server', environment: 'demo', identitySecret: secret,
    tools: ['search', 'create_report'], clients: ['claude', 'chatgpt'], sources: ['directory'],
    flushIntervalMs: 0, retryDelayMs: 1, sinkTimeoutMs: 100, flushTimeoutMs: 500,
    sink: async (events) => { batches.push(events); }, ...options,
  });
  return { analytics, batches, events: () => batches.flat() };
}

function validEvent() {
  return {
    schemaVersion: 1, eventId: randomUUID(), projectId: 'demo', serverId: 'demo-server',
    environment: 'demo', occurredAt: '2026-11-29T00:00:00.000Z', kind: 'tool_call',
    toolName: 'search', outcome: 'ok', durationMs: 12.5,
  };
}

test('validates and detaches only the fixed event schema', () => {
  const input = validEvent();
  const event = validateEvent(input);
  assert.deepEqual(event, input);
  assert.notEqual(event, input);
  assert.equal(Object.isFrozen(event), true);
  input.toolName = 'other';
  assert.equal(event.toolName, 'search');
  for (const extra of ['arguments', 'result', 'error', 'prompt', '__proto__']) {
    const malicious = { ...validEvent(), [extra]: canary };
    assert.throws(() => validateEvent(malicious), (error) => error.message === 'Invalid analytics event' && !String(error).includes(canary));
  }
});

test('event validation does not invoke accessors or leak rejected data', () => {
  let accessed = false;
  const event = validEvent();
  Object.defineProperty(event, 'toolName', { get() { accessed = true; throw new Error(canary); }, enumerable: true });
  assert.throws(() => validateEvent(event), { message: 'Invalid analytics event' });
  assert.equal(accessed, false);
  assert.throws(() => validateEvent(new Proxy({}, { ownKeys() { throw new Error(canary); } })), { message: 'Invalid analytics event' });
});

test('rejects malformed, nonfinite, unsafe and inconsistent event fields', () => {
  for (const update of [
    { eventId: 'not-uuid' }, { projectId: 'person@example.test' }, { occurredAt: '2026-11-29' },
    { kind: 'anything' }, { durationMs: NaN }, { durationMs: -1 }, { durationMs: Infinity },
    { outcome: 'raw-error-text' }, { subjectHash: 'email@example.test' }, { operationHash: 'raw' },
    { clientApplication: 'https://host.example.test' }, { identityKeyVersion: 'unsafe/key' },
    { subjectType: 'person@example.test' }, { toolName: undefined },
    { subjectHash: 'a'.repeat(64) }, { identityKeyVersion: 'v1' }, { subjectType: 'user' },
  ]) assert.throws(() => validateEvent({ ...validEvent(), ...update }), { message: 'Invalid analytics event' });
  assert.throws(() => validateEvent({ ...validEvent(), kind: 'authorization' }), { message: 'Invalid analytics event' });
});

test('HMAC separates projects, namespaces, subject types, and tuple components', () => {
  const hash = hashSubject(secret, 'demo', subject);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hashSubject(secret, 'demo', { ...subject, type: 'user' }), hash);
  assert.notEqual(hashSubject(secret, 'other', subject), hash);
  assert.notEqual(hashSubject(secret, 'demo', { ...subject, type: 'service' }), hash);
  assert.notEqual(hashSubject(secret, 'demo', { ...subject, issuer: 'other' }), hash);
  assert.notEqual(hashSubject(secret, 'demo', { issuer: 'a:b', tenant: 'c', id: 'd' }), hashSubject(secret, 'demo', { issuer: 'a', tenant: 'b:c', id: 'd' }));
  assert.throws(() => hashSubject('short', 'demo', subject), { message: 'Invalid subject configuration' });
  assert.throws(() => hashSubject(secret, 'demo', { ...subject, id: '' }), { message: 'Invalid subject configuration' });
});

test('fails configuration early without echoing configuration secrets', () => {
  for (const overrides of [
    { identitySecret: canary.slice(0, 10) }, { clients: ['person@example.test'] },
    { tools: ['https://secret.example.test'] }, { maxQueueEvents: -1 }, { batchSize: 0 },
    { maxRetries: 0.5 }, { retryDelayMs: 0 }, { now: 'invalid' },
  ]) assert.throws(() => setup(overrides), (error) => error.message === 'Invalid analytics configuration' && !String(error).includes(canary));
});

test('preserves exact tool result and thrown value, collecting only metadata', async () => {
  const { analytics, events } = setup();
  const result = { content: [{ text: canary }], arguments: { password: canary } };
  const thrown = { message: canary, token: canary };
  assert.equal(await analytics.observeTool('search', () => result), result);
  await assert.rejects(analytics.observeTool('search', () => { throw thrown; }), (error) => error === thrown);
  let rejected = false;
  try { await analytics.observeTool('search', () => { throw undefined; }); } catch (error) { rejected = true; assert.equal(error, undefined); }
  assert.equal(rejected, true);
  await analytics.close();
  assert.deepEqual(events().map((event) => event.outcome), ['ok', 'exception', 'exception']);
  assert.equal(JSON.stringify(events()).includes(canary), false);
  assert.equal(events().every((event) => event.durationMs >= 0), true);
});

test('classifies tool errors and intermediate results without changing them', async () => {
  const { analytics, events } = setup();
  const failure = { isError: true, content: [{ text: canary }] };
  const intermediate = { resultType: 'input_required', inputRequests: [{ prompt: canary }] };
  assert.equal(await analytics.observeTool('search', () => failure), failure);
  assert.equal(await analytics.observeTool('search', () => intermediate), intermediate);
  await analytics.close();
  assert.deepEqual(events().map((event) => event.outcome), ['tool_error', 'input_required']);
  assert.equal(JSON.stringify(events()).includes(canary), false);
});

test('hashes subject and operation IDs locally and preserves safe labels', async () => {
  const { analytics, events } = setup({ identityKeyVersion: 'key-2', now: () => new Date('2026-11-29T00:00:00.000Z') });
  await analytics.observeTool('search', () => 'ok', { subject, clientApplication: 'claude', sourceTag: 'directory', operationId: canary });
  analytics.recordMilestone('authorization', { subject, clientApplication: 'chatgpt' });
  analytics.recordMilestone('value_completed', { subject, operationId: canary }, { toolName: 'create_report' });
  await analytics.close();
  const first = events()[0];
  assert.equal(first.subjectHash, hashSubject(secret, 'demo', subject));
  assert.equal(first.subjectType, 'user');
  assert.equal(first.identityKeyVersion, 'key-2');
  assert.equal(first.clientApplication, 'claude');
  assert.equal(first.sourceTag, 'directory');
  assert.equal(first.occurredAt, '2026-11-29T00:00:00.000Z');
  assert.match(first.operationHash, /^[a-f0-9]{64}$/);
  assert.notEqual(first.operationHash, first.subjectHash);
  assert.equal(events()[2].operationHash, first.operationHash);
  assert.equal(JSON.stringify(events()).includes(subject.id), false);
  assert.equal(JSON.stringify(events()).includes(canary), false);
  assert.equal(events()[1].outcome, undefined);
});

test('unknown tool/client/source values never reach the sink', async () => {
  const { analytics, events } = setup();
  await analytics.observeTool(canary, () => true, { clientApplication: canary, sourceTag: canary });
  await analytics.close();
  assert.equal(events()[0].toolName, '__unknown_tool__');
  assert.equal(events()[0].clientApplication, 'unknown');
  assert.equal(events()[0].sourceTag, undefined);
  assert.equal(JSON.stringify(events()).includes(canary), false);
});

test('context, clock and result accessor failures do not alter handler behavior', async () => {
  const brokenContext = { get subject() { throw new Error(canary); } };
  const { analytics, events } = setup();
  assert.equal(await analytics.observeTool('search', () => 42, () => { throw new Error(canary); }), 42);
  assert.equal(await analytics.observeTool('search', () => 43, brokenContext), 43);
  const result = { get isError() { throw new Error(canary); } };
  assert.equal(await analytics.observeTool('search', () => result), result);
  analytics.recordMilestone('authorization', brokenContext);
  await analytics.close();
  assert.equal(events().length, 0);
  assert.equal(analytics.getStats().dropped, 4);
  const brokenClock = setup({ now: () => { throw new Error(canary); } });
  assert.equal(await brokenClock.analytics.observeTool('search', () => 'ok'), 'ok');
  await brokenClock.analytics.close();
  assert.equal(brokenClock.analytics.getStats().dropped, 1);
});

test('failed delivery retries the same immutable IDs and then succeeds', async () => {
  const attempts = [];
  const { analytics } = setup({ sink: async (events) => {
    attempts.push(events);
    if (attempts.length === 1) throw new Error(canary);
  } });
  await analytics.observeTool('search', () => true);
  await analytics.flush();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0][0], attempts[1][0]);
  assert.equal(attempts[0][0].eventId, attempts[1][0].eventId);
  assert.equal(Object.isFrozen(attempts[0]), true);
  assert.deepEqual(analytics.getStats(), { queued: 0, queuedBytes: 0, sent: 1, dropped: 0, retries: 1, sinkErrors: 1 });
  await analytics.close();
});

test('exhausted delivery drops events within a finite retry budget', async () => {
  let attempts = 0;
  const { analytics } = setup({ maxRetries: 2, sink: async () => { attempts += 1; throw new Error(canary); } });
  assert.equal(await analytics.observeTool('search', () => true), true);
  await analytics.flush();
  assert.equal(attempts, 3);
  assert.equal(analytics.getStats().dropped, 1);
  assert.equal(analytics.getStats().queued, 0);
  assert.equal(analytics.getStats().sinkErrors, 3);
  await analytics.close();
});

test('bounds event count and bytes without blocking tools', async () => {
  const limited = setup({ maxQueueEvents: 2 });
  await limited.analytics.observeTool('search', () => true);
  await limited.analytics.observeTool('search', () => true);
  await limited.analytics.observeTool('search', () => true);
  assert.equal(limited.analytics.getStats().queued, 2);
  assert.equal(limited.analytics.getStats().dropped, 1);
  await limited.analytics.close();
  assert.equal(limited.events().length, 2);
  const bytes = setup({ maxQueueBytes: 10 });
  assert.equal(await bytes.analytics.observeTool('search', () => true), true);
  assert.equal(bytes.analytics.getStats().queuedBytes, 0);
  assert.equal(bytes.analytics.getStats().dropped, 1);
  await bytes.analytics.close();
});

test('flush deadlines bound hung sinks and do not overlap actual sink writes', async () => {
  let calls = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { analytics } = setup({ sinkTimeoutMs: 15, sink: async () => { calls += 1; await pending; } });
  assert.equal(await analytics.observeTool('search', () => 'instant'), 'instant');
  const began = performance.now();
  await analytics.flush({ timeoutMs: 25 });
  assert.ok(performance.now() - began < 200);
  await analytics.flush({ timeoutMs: 25 });
  assert.equal(calls, 1);
  assert.equal(analytics.getStats().sinkErrors, 1);
  release();
  await analytics.close();
  assert.equal(analytics.getStats().sent, 1);
});

test('concurrent flushes serialize batches and include events queued during a write', async () => {
  let concurrent = 0;
  let maximum = 0;
  const seen = [];
  const { analytics } = setup({ batchSize: 1, sink: async (events) => {
    concurrent += 1;
    maximum = Math.max(maximum, concurrent);
    await delay(3);
    seen.push(...events);
    concurrent -= 1;
  } });
  await analytics.observeTool('search', () => true);
  const flushing = analytics.flush();
  await analytics.observeTool('create_report', () => true);
  await Promise.all([flushing, analytics.flush(), analytics.flush()]);
  assert.equal(maximum, 1);
  assert.equal(seen.length, 2);
  assert.equal(new Set(seen.map((event) => event.eventId)).size, 2);
  await analytics.close();
});

test('a short flush deadline is not a sink failure and repeated flushes retain the original sink deadline', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  let calls = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { analytics } = setup({ sinkTimeoutMs: 1000, sink: async () => { calls++; await pending; } });
  try {
    await analytics.observeTool('search', () => 'unchanged');
    await analytics.flush({ timeoutMs: 5 });
    await delay(1); // Let the bounded pump settle independently of its caller.
    assert.equal(analytics.getStats().sinkErrors, 0);
    assert.equal(analytics.getStats().queued, 1);
    clock = 999;
    await analytics.flush({ timeoutMs: 5 });
    await delay(1);
    assert.equal(analytics.getStats().sinkErrors, 0);
    clock = 1000;
    await analytics.flush({ timeoutMs: 5 });
    assert.equal(analytics.getStats().sinkErrors, 1);
    await analytics.flush({ timeoutMs: 5 });
    assert.equal(analytics.getStats().sinkErrors, 1);
    assert.equal(calls, 1);
    release();
    await analytics.close();
    assert.equal(analytics.getStats().sent, 1);
    assert.equal(analytics.getStats().retries, 0);
  } finally {
    release();
    await analytics.close();
    t.mock.restoreAll();
  }
});

test('expired queue entries are dropped without further delivery', async () => {
  const { analytics, events } = setup({ maxRetryAgeMs: 5 });
  await analytics.observeTool('search', () => true);
  await delay(10);
  await analytics.flush();
  assert.equal(events().length, 0);
  assert.equal(analytics.getStats().dropped, 1);
  await analytics.close();
});

test('close is idempotent, bounded, and stops accepting telemetry', async () => {
  const { analytics, events } = setup();
  await analytics.observeTool('search', () => true);
  await Promise.all([analytics.close(), analytics.close()]);
  assert.equal(events().length, 1);
  assert.equal(await analytics.observeTool('search', () => 7), 7);
  analytics.recordMilestone('authorization', { subject });
  assert.equal(analytics.getStats().dropped, 2);
  const hanging = setup({ sinkTimeoutMs: 10, sink: async () => new Promise(() => {}) });
  await hanging.analytics.observeTool('search', () => true);
  await hanging.analytics.close({ timeoutMs: 15 });
  assert.equal(hanging.analytics.getStats().queued, 0);
  assert.equal(hanging.analytics.getStats().dropped, 1);
});
