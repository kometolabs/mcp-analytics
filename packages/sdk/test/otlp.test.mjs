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
  for (const [invalid, field] of [
    [{ endpoint: undefined }, 'endpoint'], [{ writeKey: undefined }, 'writeKey'], [{ writeKey: '' }, 'writeKey'],
    [{ writeKey: `key\r\nAuthorization: ${canary}` }, 'writeKey'], [{ endpoint: `file:///${canary}` }, 'endpoint'],
    [{ endpoint: `https://user:${canary}@example.test/v1/logs` }, 'endpoint'],
    [{ endpoint: `https://example.test/v1/logs?token=${canary}` }, 'endpoint'],
    [{ endpoint: `https://example.test/v1/logs#${canary}` }, 'endpoint'],
    [{ requestTimeoutMs: 0 }, 'requestTimeoutMs'], [{ requestTimeoutMs: Infinity }, 'requestTimeoutMs'],
    [{ sink: async () => {} }, 'sink cannot be combined'],
  ]) {
    assert.throws(() => createAnalytics({ ...config, ...invalid }), error => {
      assert.ok(error.message.startsWith(`Invalid analytics configuration: ${field} `), error.message);
      assert.ok(!String(error).includes(canary));
      return true;
    });
  }
  assert.throws(() => createOtlpSink({ endpoint, writeKey, fetch: 'invalid' }), { message: 'Invalid OTLP configuration: fetch must be a function' });
  assert.throws(() => createOtlpSink({ endpoint, writeKey, timeoutMs: 0 }), /^TypeError: Invalid OTLP configuration: timeoutMs must be/);
});

test('permanent rejections and exhausted retries map to delivery diagnostics', async t => {
  const cases = [
    [() => ack({ message: canary }, 401), { code: 'authentication_failed', events: 2, status: 401 }],
    [() => ack({ message: canary }, 403), { code: 'project_rejected', events: 2, status: 403 }],
    [() => ack({ message: canary }, 400), { code: 'delivery_rejected', events: 2, status: 400 }],
    [() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.test' } }), { code: 'delivery_rejected', events: 2, status: 307 }],
    [() => ack({ partialSuccess: { rejectedLogRecords: 1, errorMessage: canary } }), { code: 'delivery_rejected', events: 2 }],
    [() => ack({}, 503), { code: 'delivery_failed', events: 2 }],
  ];
  for (const [respond, expected] of cases) {
    const seen = [];
    // The SDK captures fetch at creation, so mock it first.
    t.mock.method(globalThis, 'fetch', async () => respond());
    const analytics = createAnalytics({ ...config, maxRetries: 1, retryDelayMs: 1,
      onDiagnostic: diagnostic => seen.push(diagnostic) });
    try {
      await analytics.observeTool('search', () => true);
      await analytics.observeTool('search', () => true);
      await analytics.flush();
    } finally { await analytics.close(); t.mock.restoreAll(); }
    await delay(1);
    assert.deepEqual(seen, [expected], expected.code);
    assert.equal(JSON.stringify(seen).includes(canary), false);
  }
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

test('base endpoints receive /v1/logs and endpoint/write key fall back to the environment', async t => {
  const urls = [];
  const fetchMock = async (input, init) => { urls.push(String(input)); assert.equal(init.headers.Authorization, `Bearer ${writeKey}`); return ack(); };
  for (const [configured, expected] of [
    ['http://localhost:4319', 'http://localhost:4319/v1/logs'], ['http://localhost:4319/', 'http://localhost:4319/v1/logs'],
    ['https://collector.test/otel/', 'https://collector.test/otel/v1/logs'], [endpoint, endpoint],
  ]) {
    urls.length = 0;
    await createOtlpSink({ endpoint: configured, writeKey, fetch: fetchMock })([event()]);
    assert.deepEqual(urls, [expected]);
  }
  t.mock.method(globalThis, 'fetch', fetchMock);
  urls.length = 0;
  const env = { MCP_ANALYTICS_ENDPOINT: 'http://localhost:4319', MCP_ANALYTICS_WRITE_KEY: writeKey };
  const analytics = createAnalytics({ ...config, endpoint: undefined, writeKey: undefined, env });
  await analytics.observeTool('search', () => true);
  await analytics.close();
  assert.deepEqual(urls, ['http://localhost:4319/v1/logs']);
  for (const [overrides, message] of [
    [{ env: {} }, 'MCP_ANALYTICS_URL is not set (or pass url, or endpoint and writeKey)'],
    [{ env: { MCP_ANALYTICS_WRITE_KEY: writeKey } }, 'endpoint is required unless sink is supplied (set MCP_ANALYTICS_URL, the option, or MCP_ANALYTICS_ENDPOINT)'],
    [{ env: { MCP_ANALYTICS_ENDPOINT: 'http://localhost:4319' } }, 'writeKey is required unless sink is supplied (set MCP_ANALYTICS_URL, the option, or MCP_ANALYTICS_WRITE_KEY)'],
    [{ env: { ...env, MCP_ANALYTICS_ENDPOINT: `ftp://${canary}` } }, 'MCP_ANALYTICS_ENDPOINT must be an absolute http or https URL'],
    [{ env: { ...env, MCP_ANALYTICS_WRITE_KEY: `${canary} with spaces` } }, 'MCP_ANALYTICS_WRITE_KEY must be 1-4096 characters'],
  ]) assert.throws(() => createAnalytics({ ...config, endpoint: undefined, writeKey: undefined, ...overrides }), error => {
    assert.ok(error.message.startsWith(`Invalid analytics configuration: ${message}`), error.message);
    assert.ok(!error.message.includes(canary));
    return true;
  });
});

test('a connection string supplies endpoint, write key, and project; credentials never reach the URL', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => { requests.push({ url: String(input), init }); return ack(); });
  const base = { serverId: 'test-server', environment: 'test', identitySecret: secret, flushIntervalMs: 0 };
  for (const [url, expected] of [
    [`http://${writeKey}@localhost:4319/demo`, 'http://localhost:4319/v1/logs'],
    [`https://${writeKey}@analytics.test/base/path/demo/`, 'https://analytics.test/base/path/v1/logs'],
    [`https://${encodeURIComponent('key+with/slash=')}@analytics.test:8443/demo`, 'https://analytics.test:8443/v1/logs'],
  ]) {
    requests.length = 0;
    const analytics = createAnalytics({ ...base, env: { MCP_ANALYTICS_URL: url } });
    await analytics.observeTool('search', () => true);
    await analytics.close();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, expected);
    assert.equal(decodeOtlpJson(JSON.parse(requests[0].init.body))[0].projectId, 'demo');
  }
  assert.equal(requests[0].init.headers.Authorization, 'Bearer key+with/slash=');

  // Explicit options win over the connection string, which wins over the separate variables.
  requests.length = 0;
  const env = { MCP_ANALYTICS_URL: `http://${writeKey}@localhost:4319/demo`, MCP_ANALYTICS_PROJECT_ID: 'ignored',
    MCP_ANALYTICS_ENDPOINT: 'http://ignored.test', MCP_ANALYTICS_WRITE_KEY: 'ignored' };
  const explicit = createAnalytics({ ...base, env, projectId: 'explicit', writeKey: 'explicit-key' });
  await explicit.observeTool('search', () => true);
  await explicit.close();
  assert.equal(requests[0].url, 'http://localhost:4319/v1/logs');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer explicit-key');
  assert.equal(decodeOtlpJson(JSON.parse(requests[0].init.body))[0].projectId, 'explicit');

  const rule = 'must look like https://<write-key>@<host>[:port][/base-path]/<project-id>';
  for (const [url, message] of [
    [`https://analytics.test/${canary}`, `MCP_ANALYTICS_URL ${rule}`],
    [`https://key:${canary}@analytics.test/demo`, `MCP_ANALYTICS_URL ${rule}`],
    [`https://key@analytics.test/demo?token=${canary}`, `MCP_ANALYTICS_URL ${rule}`],
    ['https://key@analytics.test/', `MCP_ANALYTICS_URL ${rule}`],
    [`ftp://key@analytics.test/${canary}`, `MCP_ANALYTICS_URL ${rule}`],
    [`https://key@analytics.test/${canary}@`, 'MCP_ANALYTICS_URL project ID must be 1-64 ASCII letters'],
    [`https://${canary}%20space@analytics.test/demo`, 'MCP_ANALYTICS_URL write key must be 1-4096 characters'],
  ]) assert.throws(() => createAnalytics({ ...base, env: { MCP_ANALYTICS_URL: url } }), error => {
    assert.ok(error.message.startsWith(`Invalid analytics configuration: ${message}`), error.message);
    assert.ok(!error.message.includes(canary));
    return true;
  });
  assert.throws(() => createAnalytics({ ...base, url: `https://${canary}`, sink: async () => {} }), /sink cannot be combined with url/);
});
