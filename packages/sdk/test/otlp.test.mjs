import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createAnalytics, createOtlpSink } from '../dist/index.js';
import { decodeOtlpJson } from '../dist/otlp-protocol.js';

const endpoint = 'http://localhost:4319/v1/logs';
const writeKey = 'test-write-key-not-a-production-secret';
const secret = 'local-only-identity-secret-over-32-bytes';
const canary = 'PRIVATE_USER_PAYLOAD_AND_ERROR';
const config = {
  projectId: 'demo', serverId: 'test-server', environment: 'test', identitySecret: secret,
  tools: ['search'], clients: ['claude'], endpoint, writeKey,
  flushIntervalMs: 0, retryDelayMs: 1, sinkTimeoutMs: 200, flushTimeoutMs: 500,
};
const event = () => ({
  schemaVersion: 1, eventId: randomUUID(), projectId: 'demo', serverId: 'test-server',
  environment: 'test', occurredAt: '2026-11-29T00:00:00.000Z', kind: 'tool_call',
  toolName: 'search', outcome: 'ok', durationMs: 12.5,
});
const ack = (body = {}, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
});

test('normal endpoint/key configuration emits only hashed metadata over OTLP', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    requests.push({ input, init });
    return ack();
  });
  const analytics = createAnalytics(config);
  const result = { content: [{ text: canary }] };
  assert.equal(await analytics.observeTool('search', () => result, {
    subject: { issuer: 'test', id: canary }, operationId: canary, clientApplication: 'claude',
  }), result);
  analytics.recordMilestone('authorization', { subject: { issuer: 'test', id: canary } });
  analytics.recordMilestone('value_completed', { subject: { issuer: 'test', id: canary } }, { toolName: 'search' });
  await analytics.close();
  assert.equal(requests.length, 1);
  const { input, init } = requests[0];
  assert.equal(input, endpoint);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.headers.Authorization, `Bearer ${writeKey}`);
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.ok(init.signal instanceof AbortSignal);
  assert.ok(!init.body.includes(canary));
  assert.ok(!init.body.includes(secret));
  assert.ok(!init.body.includes(writeKey));
  const decoded = decodeOtlpJson(JSON.parse(init.body));
  assert.deepEqual(decoded.map(item => item.kind), ['tool_call', 'authorization', 'value_completed']);
  assert.match(decoded[0].subjectHash, /^[a-f0-9]{64}$/);
  assert.equal(analytics.getStats().sent, 3);
});

test('rejects invalid or ambiguous transport configuration before any request', () => {
  for (const invalid of [
    { endpoint: undefined }, { writeKey: undefined }, { writeKey: '' },
    { writeKey: 'key\r\nAuthorization: private' }, { endpoint: `file:///${canary}` },
    { endpoint: `https://user:${canary}@example.test/v1/logs` },
    { endpoint: `https://example.test/v1/logs?token=${canary}` },
    { endpoint: `https://example.test/v1/logs#${canary}` },
    { requestTimeoutMs: 0 }, { requestTimeoutMs: Infinity },
    { sink: async () => {} },
  ]) {
    assert.throws(() => createAnalytics({ ...config, ...invalid }), error => {
      assert.equal(error.message, 'Invalid analytics configuration');
      assert.ok(!String(error).includes(canary));
      return true;
    });
  }
  assert.throws(() => createOtlpSink({ endpoint, writeKey, fetch: 'invalid' }), /Invalid OTLP configuration/);
});

test('explicit OTLP sink validates the complete batch before transport', async () => {
  let requests = 0;
  const sink = createOtlpSink({ endpoint, writeKey, fetch: async () => { requests++; return ack(); } });
  await sink([]);
  for (const malicious of [{ ...event(), arguments: canary }, { ...event(), subjectHash: canary }]) {
    await assert.rejects(sink([event(), malicious]), error => !String(error).includes(canary));
  }
  assert.equal(requests, 0);
});

test('temporary delivery failures retry identical event UUIDs', async t => {
  for (const failure of ['network', 429, 502, 503, 504]) {
    const bodies = [];
    t.mock.method(globalThis, 'fetch', async (_input, init) => {
      bodies.push(init.body);
      if (bodies.length === 1) {
        if (failure === 'network') throw new Error(canary);
        return ack({ message: canary }, failure);
      }
      return ack();
    });
    const analytics = createAnalytics(config);
    await analytics.observeTool('search', () => true);
    await analytics.close();
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
    assert.equal(analytics.getStats().sent, 1);
    assert.equal(analytics.getStats().retries, 1);
    t.mock.restoreAll();
  }
});

test('permanent HTTP failures and redirects discard once without forwarding keys', async t => {
  for (const status of [301, 302, 307, 308, 400, 401, 403, 404, 413, 500, 501]) {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      requests++;
      assert.equal(input, endpoint);
      assert.equal(init.redirect, 'manual');
      return ack({ message: canary }, status, { location: 'https://unrelated.example.test/v1/logs' });
    });
    const analytics = createAnalytics(config);
    await analytics.observeTool('search', () => true);
    await analytics.close();
    assert.equal(requests, 1, `HTTP ${status} must not be retried`);
    assert.equal(analytics.getStats().dropped, 1);
    assert.equal(analytics.getStats().sinkErrors, 1);
    assert.equal(analytics.getStats().sent, 0);
    t.mock.restoreAll();
  }
});

test('partially accepted batches are never retransmitted; warnings with zero rejects succeed', async t => {
  for (const [body, sent, dropped] of [
    [{ partialSuccess: { rejectedLogRecords: '1', errorMessage: canary } }, 0, 2],
    [{ partialSuccess: { rejectedLogRecords: 1 } }, 0, 2],
    [{ partialSuccess: { rejectedLogRecords: '0', errorMessage: canary } }, 2, 0],
    [{ partialSuccess: {} }, 2, 0],
  ]) {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => { requests++; return ack(body); });
    const analytics = createAnalytics(config);
    await analytics.observeTool('search', () => true);
    await analytics.observeTool('search', () => true);
    await analytics.close();
    assert.equal(requests, 1);
    assert.equal(analytics.getStats().sent, sent);
    assert.equal(analytics.getStats().dropped, dropped);
    t.mock.restoreAll();
  }
});

test('malformed, oversized, or non-JSON acknowledgements do not trigger retries', async t => {
  for (const response of [
    new Response(canary, { headers: { 'content-type': 'application/json' } }),
    new Response('{}'),
    ack([]), ack(null), ack({ partialSuccess: [] }),
    ack({ partialSuccess: { rejectedLogRecords: '-1' } }),
    ack({ partialSuccess: { rejectedLogRecords: 'invalid' } }),
    ack({ partialSuccess: { rejectedLogRecords: '9223372036854775808' } }),
    ack({ warning: canary.repeat(2000) }),
  ]) {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => { requests++; return response; });
    const analytics = createAnalytics(config);
    await analytics.observeTool('search', () => true);
    await analytics.close();
    assert.equal(requests, 1);
    assert.equal(analytics.getStats().dropped, 1);
    t.mock.restoreAll();
  }
});

test('Retry-After prevents an early retry while flush and shutdown remain bounded', async t => {
  for (const header of ['1', new Date(Date.now() + 60_000).toUTCString(), '9999999999']) {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      requests++;
      return ack({}, 503, { 'retry-after': header });
    });
    const analytics = createAnalytics({ ...config, maxRetryAgeMs: 500 });
    await analytics.observeTool('search', () => true);
    const start = performance.now();
    await analytics.flush({ timeoutMs: 15 });
    await analytics.close({ timeoutMs: 15 });
    assert.equal(requests, 1);
    assert.ok(performance.now() - start < 250);
    assert.equal(analytics.getStats().dropped, 1);
    t.mock.restoreAll();
  }
});

test('request timeout aborts fetch; errors never disclose request/server details', async () => {
  let aborted = false;
  const sink = createOtlpSink({ endpoint, writeKey, timeoutMs: 5, fetch: async (_input, { signal }) => {
    return await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new Error(`${canary} ${writeKey}`)); }, { once: true });
    });
  } });
  await assert.rejects(sink([event()]), error => {
    assert.equal(error.message, 'OTLP event delivery failed');
    assert.ok(!String(error).includes(canary));
    assert.ok(!String(error).includes(writeKey));
    return true;
  });
  assert.equal(aborted, true);
  const denied = createOtlpSink({ endpoint, writeKey, fetch: async () => ack({ message: canary }, 401) });
  await assert.rejects(denied([event()]), { message: 'OTLP event delivery failed' });
});

test('a fetch implementation ignoring abort cannot cause overlapping requests', async () => {
  let requests = 0;
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const sink = createOtlpSink({ endpoint, writeKey, timeoutMs: 5, fetch: async () => { requests++; return response; } });
  const analytics = createAnalytics({ ...config, endpoint: undefined, writeKey: undefined, sink, sinkTimeoutMs: 5 });
  await analytics.observeTool('search', () => true);
  await analytics.flush({ timeoutMs: 15 });
  await delay(10);
  await analytics.flush({ timeoutMs: 15 });
  assert.equal(requests, 1);
  release(ack());
  await analytics.close();
  assert.equal(analytics.getStats().sent, 1);
});
