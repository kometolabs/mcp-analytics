import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const { DEFAULT_CLIENTS, createAnalytics, hashSubject, validateEvent } = await import(process.env.SDK_TEST_SOURCE === '1' ? '../src/index.ts' : '../dist/index.js');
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

test('fails configuration early with field-specific messages that never echo values', () => {
  for (const [overrides, expected] of [
    [{ identitySecret: canary.slice(0, 10) }, 'identitySecret must contain at least 32 bytes'],
    [{ identitySecret: canary.repeat(200) }, 'identitySecret must contain at most 4096 bytes'],
    [{ identitySecret: 42 }, 'identitySecret must be a string of at least 32 bytes'],
    [{ projectId: canary + '@' }, 'projectId must be 1-64 ASCII letters'],
    [{ identityKeyVersion: 'unsafe/key' }, 'identityKeyVersion must be 1-64 ASCII letters'],
    [{ clients: ['claude', `${canary}@example.test`] }, 'clients[1] must be 1-64 ASCII letters'],
    [{ tools: 'search' }, 'tools must be an array of at most 1000 aliases'],
    [{ maxQueueEvents: -1 }, 'maxQueueEvents must be an integer from 1 to 2147483647'],
    [{ batchSize: 0 }, 'batchSize must be an integer from 1'], [{ maxRetries: 0.5 }, 'maxRetries must be an integer from 0'],
    [{ retryDelayMs: 0 }, 'retryDelayMs must be an integer from 1'], [{ now: canary }, 'now must be a function'],
    [{ onDiagnostic: canary }, 'onDiagnostic must be a function'], [{ sink: canary }, 'sink must be a function'],
  ]) assert.throws(() => setup(overrides), (error) => {
    assert.ok(error instanceof TypeError);
    assert.ok(error.message.startsWith(`Invalid analytics configuration: ${expected}`), error.message);
    assert.ok(!String(error).includes(canary));
    return true;
  });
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
  assert.deepEqual(analytics.getStats(), { queued: 0, queuedBytes: 0, sent: 1, dropped: 0, retries: 1, sinkErrors: 1,
    unknownTools: 0, unknownClients: 0 });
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

test('retries continue through the queue lifetime with delays capped at five seconds', async t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  let calls = 0;
  const { analytics } = setup({ retryDelayMs: 1000, sink: async () => { calls += 1; throw new Error(canary); } });
  const callsAt = async (time) => {
    clock = time;
    await delay(10); // Let the previous bounded pump see its deadline pass.
    await analytics.flush({ timeoutMs: 5 });
    await delay(1);
    return calls;
  };
  try {
    await analytics.observeTool('search', () => true);
    // Attempts at 0, 1, 3, and 7 seconds; the next delay is 5 seconds, not 8,
    // and a fifth attempt happens without a maxRetries default ending it.
    const observed = [];
    for (const time of [0, 999, 1000, 3000, 7000, 11_999, 12_000]) observed.push(await callsAt(time));
    assert.deepEqual(observed, [1, 1, 2, 3, 4, 4, 5]);
    assert.equal(analytics.getStats().dropped, 0);
    // The queue lifetime still ends delivery.
    assert.equal(await callsAt(30_000), 5);
    assert.equal(analytics.getStats().dropped, 1);
  } finally {
    await analytics.close({ timeoutMs: 5 });
    t.mock.restoreAll();
  }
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

test('diagnostics report codes and counts only, asynchronously, and survive callback errors', async () => {
  const seen = [];
  let calls = 0;
  const onDiagnostic = (diagnostic) => { calls += 1; seen.push(diagnostic); throw new Error(canary); };
  const { analytics } = setup({ onDiagnostic, maxQueueEvents: 3, maxRetries: 0,
    sink: async () => { throw new Error(canary); } });
  let callsDuringHandler;
  assert.equal(await analytics.observeTool(canary, () => { callsDuringHandler = calls; return 1; }, { clientApplication: canary }), 1);
  assert.equal(callsDuringHandler, 0, 'callbacks run outside the tool path');
  assert.equal(await analytics.observeTool('search', () => 2, { clientApplication: 'unknown' }), 2);
  assert.equal(await analytics.observeTool('search', () => 3, () => { throw new Error(canary); }), 3);
  analytics.recordMilestone('authorization', { subject: { issuer: canary, id: '' } });
  await analytics.observeTool('search', () => 4);
  await analytics.observeTool('search', () => 5);
  await analytics.flush();
  await analytics.close();
  assert.equal(await analytics.observeTool('search', () => 6), 6);
  await delay(1);
  assert.deepEqual(seen.map(({ code, events }) => [code, events]), [
    ['unknown_tool', 1], ['unknown_client', 1], ['invalid_context', 1], ['invalid_context', 1],
    ['queue_full', 1], ['delivery_failed', 3], ['closed', 1],
  ]);
  assert.ok(seen.every(diagnostic => Object.isFrozen(diagnostic) && diagnostic.status === undefined));
  assert.equal(JSON.stringify(seen).includes(canary), false);
  const stats = analytics.getStats();
  assert.equal(stats.unknownTools, 1);
  assert.equal(stats.unknownClients, 1);
  assert.equal(stats.dropped, 7);
});

test('events still queued when close ends are reported as closed', async () => {
  const seen = [];
  const { analytics } = setup({ onDiagnostic: diagnostic => seen.push(diagnostic), sinkTimeoutMs: 10,
    sink: async () => new Promise(() => {}) });
  await analytics.observeTool('search', () => true);
  await analytics.observeTool('search', () => true);
  await analytics.close({ timeoutMs: 15 });
  await delay(1);
  assert.deepEqual(seen, [{ code: 'closed', events: 2 }]);
});

test('without a callback, configuration-class codes warn once per instance and transient failures stay silent', async t => {
  const warnings = [];
  const listener = warning => { if (warning.name === 'McpAnalyticsWarning') warnings.push(warning); };
  process.on('warning', listener);
  t.after(() => process.off('warning', listener));
  const noisy = setup({ maxRetries: 0, maxQueueEvents: 1, sink: async () => { throw new Error(canary); } });
  await noisy.analytics.observeTool(canary, () => true);
  await noisy.analytics.observeTool(canary, () => true);
  await noisy.analytics.observeTool('search', () => true, () => { throw new Error(canary); });
  await noisy.analytics.flush();
  await noisy.analytics.close();
  const silenced = setup({ onDiagnostic: () => {} });
  await silenced.analytics.observeTool(canary, () => true);
  await silenced.analytics.close();
  await delay(5);
  assert.deepEqual(warnings.map(warning => warning.code), ['MCP_ANALYTICS_UNKNOWN_TOOL', 'MCP_ANALYTICS_INVALID_CONTEXT']);
  assert.ok(warnings.every(warning => !warning.message.includes(canary) && warning.message.includes('onDiagnostic')));
});

test('environment fallbacks: explicit options win and messages name the variable without its value', async t => {
  const batches = [];
  const sink = async events => { batches.push(...events); };
  const env = { MCP_ANALYTICS_PROJECT_ID: 'env-project', MCP_ANALYTICS_SERVER_ID: 'env-server',
    MCP_ANALYTICS_ENVIRONMENT: 'env-environment', MCP_ANALYTICS_IDENTITY_SECRET: secret, MCP_ANALYTICS_ENDPOINT: 'ignored with sink' };
  const fromEnv = createAnalytics({ env, sink, tools: ['search'], flushIntervalMs: 0 });
  await fromEnv.observeTool('search', () => true, { subject });
  await fromEnv.close();
  assert.deepEqual([batches[0].projectId, batches[0].serverId, batches[0].environment], ['env-project', 'env-server', 'env-environment']);
  assert.equal(batches[0].subjectHash, hashSubject(secret, 'env-project', subject));
  const explicit = createAnalytics({ env, sink, projectId: 'explicit', flushIntervalMs: 0 });
  await explicit.observeTool('search', () => true);
  await explicit.close();
  assert.equal(batches[1].projectId, 'explicit');
  for (const [settings, message] of [
    [{ env: {} }, 'projectId is required (set the option, or MCP_ANALYTICS_PROJECT_ID)'],
    [{ env: { ...env, NODE_ENV: 'not a slug', MCP_ANALYTICS_ENVIRONMENT: '' } }, 'NODE_ENV must be 1-64 ASCII letters'],
    [{ env: { ...env, MCP_ANALYTICS_PROJECT_ID: `${canary}@` } }, 'MCP_ANALYTICS_PROJECT_ID must be 1-64 ASCII letters'],
    [{ env: { ...env, MCP_ANALYTICS_IDENTITY_SECRET: canary.slice(0, 8) } }, 'MCP_ANALYTICS_IDENTITY_SECRET must contain at least 32 bytes'],
    [{ env: 'invalid' }, 'env must be an object'],
  ]) assert.throws(() => createAnalytics({ sink, ...settings }), error => {
    assert.ok(error.message.startsWith(`Invalid analytics configuration: ${message}`), error.message);
    assert.ok(!error.message.includes(canary));
    return true;
  });
  // Without the env option, process.env supplies the fallbacks.
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  t.after(() => { for (const key of Object.keys(env)) delete process.env[key]; });
  const processEnv = createAnalytics({ sink, flushIntervalMs: 0 });
  await processEnv.observeTool('search', () => true);
  await processEnv.close();
  assert.equal(batches[2].projectId, 'env-project');
});

test('without an identity secret, hashes are omitted and identity_unavailable is reported', async () => {
  const seen = [];
  const { analytics, events } = setup({ identitySecret: undefined, env: {}, onDiagnostic: diagnostic => seen.push(diagnostic) });
  await analytics.observeTool('search', () => true, { subject, operationId: canary, clientApplication: 'claude' });
  await analytics.observeTool('search', () => true, { clientApplication: 'claude' });
  analytics.recordMilestone('authorization', { subject });
  await analytics.close();
  await delay(1);
  assert.equal(events().length, 3);
  assert.ok(events().every(event => event.subjectHash === undefined && event.operationHash === undefined && event.identityKeyVersion === undefined));
  assert.equal(events()[0].clientApplication, 'claude');
  assert.deepEqual(seen, [{ code: 'identity_unavailable', events: 1 }, { code: 'identity_unavailable', events: 1 }]);
  assert.equal(JSON.stringify(events()).includes(subject.id), false);
});

test('tools are optional; allowTools adds static aliases and rejects invalid names', async () => {
  const seen = [];
  const { analytics, events } = setup({ tools: undefined, onDiagnostic: diagnostic => seen.push(diagnostic) });
  await analytics.observeTool('search', () => true);
  analytics.allowTools(['search', 'search']);
  await analytics.observeTool('search', () => true);
  assert.throws(() => analytics.allowTools(['ok', `${canary}@`]), error =>
    error.message === `Invalid analytics configuration: tool name 1 must be 1-64 ASCII letters, digits, underscores, dots, or hyphens, starting with a letter, digit, or underscore`);
  assert.throws(() => analytics.allowTools(Array.from({ length: 1000 }, (_, index) => `tool_${index}`)), /at most 1000/);
  await analytics.close();
  await delay(1);
  assert.deepEqual(events().map(event => event.toolName), ['__unknown_tool__', 'search']);
  assert.deepEqual(seen, [{ code: 'unknown_tool', events: 1 }]);
});

test('async context resolves concurrently with the handler and never delays the result', async () => {
  const seen = [];
  let clock = Date.parse('2026-11-29T00:00:00.000Z');
  const { analytics, events } = setup({ onDiagnostic: diagnostic => seen.push(diagnostic), now: () => new Date(clock) });
  let release;
  const order = [];
  const result = await analytics.observeTool('search', () => { order.push('handler'); clock += 60_000; return 'done'; },
    () => { order.push('resolver'); return new Promise(resolve => { release = resolve; }); });
  assert.equal(result, 'done', 'the result is returned while context is still resolving');
  assert.deepEqual(order, ['resolver', 'handler']);
  await analytics.flush();
  assert.equal(events().length, 0);
  release({ subject, clientApplication: 'claude' });
  await delay(1);
  await analytics.flush();
  assert.equal(events().length, 1);
  assert.equal(events()[0].subjectHash, hashSubject(secret, 'demo', subject));
  assert.equal(events()[0].occurredAt, '2026-11-29T00:00:00.000Z', 'time is captured when the call starts');
  await assert.rejects(analytics.observeTool('search', () => { throw new Error(canary); }, async () => ({ subject })), { message: canary });
  assert.equal(await analytics.observeTool('search', () => 'kept', async () => { throw new Error(canary); }), 'kept');
  assert.equal(await analytics.observeTool('search', () => 'never', () => new Promise(() => {})), 'never');
  analytics.recordMilestone('authorization', async () => ({ subject }));
  await delay(1);
  await analytics.close();
  await delay(1);
  assert.deepEqual(events().map(event => event.outcome ?? event.kind), ['ok', 'exception', 'authorization']);
  assert.deepEqual(seen, [{ code: 'invalid_context', events: 1 }]);
});

test('context is read when the call starts, not after the handler changes it', async () => {
  const { analytics, events } = setup();
  const context = { subject: { ...subject }, clientApplication: 'claude' };
  await analytics.observeTool('search', () => { context.clientApplication = 'chatgpt'; context.subject.id = canary; return true; }, context);
  await analytics.close();
  assert.equal(events()[0].clientApplication, 'claude');
  assert.equal(events()[0].subjectHash, hashSubject(secret, 'demo', subject));
});

test('client labels match configured clients ignoring case and through aliases', async () => {
  const seen = [];
  const { analytics, events } = setup({ clientAliases: { 'Claude Desktop': 'claude', 'chatgpt-WEB': 'chatgpt' },
    onDiagnostic: diagnostic => seen.push(diagnostic) });
  for (const label of ['CLAUDE', 'claude desktop', 'ChatGPT-web', 'UNKNOWN', canary, 'x'.repeat(300)]) {
    await analytics.observeTool('search', () => true, { clientApplication: label });
  }
  await analytics.close();
  await delay(1);
  assert.deepEqual(events().map(event => event.clientApplication), ['claude', 'claude', 'chatgpt', 'unknown', 'unknown', 'unknown']);
  assert.deepEqual(seen, [{ code: 'unknown_client', events: 1 }, { code: 'unknown_client', events: 1 }]);
  assert.equal(analytics.getStats().unknownClients, 2);
  for (const [overrides, message] of [
    [{ clients: ['claude', 'Claude'] }, 'clients[1] duplicates another client when compared ignoring case'],
    [{ clientAliases: { [canary]: 'cursor' } }, 'clientAliases entry 0 must map to a configured client'],
    [{ clientAliases: { CLAUDE: 'chatgpt' } }, 'clientAliases entry 0 conflicts with another client or alias'],
    [{ clientAliases: ['claude'] }, 'clientAliases must be an object'],
  ]) assert.throws(() => setup(overrides), error => {
    assert.ok(error.message.startsWith(`Invalid analytics configuration: ${message}`), error.message);
    assert.ok(!error.message.includes(canary));
    return true;
  });
});

test('a client name without an exact match falls back to its name without a trailing parenthesized variant', async () => {
  const seen = [];
  const { analytics, events } = setup({ clients: DEFAULT_CLIENTS, onDiagnostic: diagnostic => seen.push(diagnostic) });
  for (const label of ['openai-mcp (Codex)', 'OpenAI-MCP(Atlas)', 'Claude Code (beta)', 'openai-mcp (a) (b)', '(Codex)', 'some-new-client (x)']) {
    await analytics.observeTool('search', () => true, { clientApplication: label });
  }
  await analytics.close();
  assert.deepEqual(events().map(event => event.clientApplication), ['chatgpt', 'chatgpt', 'claude-code', 'unknown', 'unknown', 'unknown']);
  await delay(1);
  assert.equal(analytics.getStats().unknownClients, 3);

  const aliased = setup({ clients: DEFAULT_CLIENTS, clientAliases: { 'openai-mcp (Codex)': 'codex' } });
  for (const label of ['openai-mcp (Codex)', 'openai-mcp (Atlas)']) {
    await aliased.analytics.observeTool('search', () => true, { clientApplication: label });
  }
  await aliased.analytics.close();
  assert.deepEqual(aliased.events().map(event => event.clientApplication), ['codex', 'chatgpt'], 'an exact alias wins');
});

test('a flush sends events queued before it; arrivals during a write wait for the next flush', async () => {
  const sizes = [];
  const { analytics } = setup({ sink: async events => { sizes.push(events.length); await delay(5); } });
  for (let index = 0; index < 150; index++) await analytics.observeTool('search', () => true);
  const flushing = analytics.flush();
  for (let index = 0; index < 3; index++) await analytics.observeTool('search', () => true);
  await flushing;
  assert.deepEqual(sizes, [100, 50], 'no stream of tiny batches under continuous load');
  assert.equal(analytics.getStats().queued, 3);
  await analytics.flush();
  assert.deepEqual(sizes, [100, 50, 3]);
  await analytics.close();
});

test('defaults: server "default", environment from NODE_ENV or "production", and the built-in client families', async () => {
  const batches = [];
  const sink = async events => { batches.push(...events); };
  const labels = ['claude-ai', 'Claude Code', 'openai-mcp', 'Cursor', 'Visual Studio Code', 'windsurf-client',
    'codex-mcp-client', 'gemini-cli', 'Zed', 'Cline', 'goose', 'some-new-client'];
  const seen = [];
  const defaults = createAnalytics({ projectId: 'demo', env: {}, sink, flushIntervalMs: 0, onDiagnostic: d => seen.push(d.code) });
  for (const label of labels) await defaults.observeTool('search', () => true, { clientApplication: label });
  await defaults.close();
  assert.deepEqual(batches.map(event => event.clientApplication),
    ['claude', 'claude-code', 'chatgpt', 'cursor', 'vscode', 'windsurf', 'codex', 'gemini', 'zed', 'cline', 'goose', 'unknown']);
  assert.deepEqual([batches[0].serverId, batches[0].environment], ['default', 'production']);
  await delay(1);
  assert.equal(seen.filter(code => code === 'unknown_client').length, 1);

  batches.length = 0;
  const fromNodeEnv = createAnalytics({ projectId: 'demo', env: { NODE_ENV: 'development' }, sink, flushIntervalMs: 0, onDiagnostic: () => {} });
  await fromNodeEnv.observeTool('search', () => true);
  await fromNodeEnv.close();
  assert.equal(batches[0].environment, 'development');

  // An explicit list replaces the defaults but keeps built-in names for families it lists;
  // explicit aliases override a built-in name.
  batches.length = 0;
  const explicit = createAnalytics({ projectId: 'demo', env: {}, sink, flushIntervalMs: 0, onDiagnostic: () => {},
    clients: ['Claude', 'my-client'], clientAliases: { 'Claude Desktop': 'my-client', 'My Client App': 'my-client' } });
  for (const label of ['claude-ai', 'Claude Desktop', 'my client app', 'cursor-vscode']) {
    await explicit.observeTool('search', () => true, { clientApplication: label });
  }
  await explicit.close();
  assert.deepEqual(batches.map(event => event.clientApplication), ['Claude', 'my-client', 'my-client', 'unknown']);
});

test('a plain string subject is hashed as a user in the project namespace', async () => {
  const { analytics, events } = setup();
  await analytics.observeTool('search', () => true, { subject: 'user-1' });
  analytics.recordMilestone('authorization', async () => ({ subject: 'user-1' }));
  await analytics.observeTool('search', () => true, { subject: '' });
  await delay(1);
  await analytics.close();
  const expected = hashSubject(secret, 'demo', { issuer: 'demo', id: 'user-1', type: 'user' });
  assert.deepEqual(events().map(event => [event.subjectHash, event.subjectType]), [[expected, 'user'], [expected, 'user']]);
  assert.equal(analytics.getStats().dropped, 1, 'an empty ID is invalid context');
});
