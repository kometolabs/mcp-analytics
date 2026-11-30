import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { encodeOtlpJson, encodeOtlpProtobuf } from '@kometolabs/mcp-analytics/otlp';
import { createOtlpHandler, serveOtlpReceiver } from '../dist/index.js';

const key = 'PRIVATE_WRITE_KEY_123456789';
const fixture = {
  schemaVersion: 1,
  eventId: 'baf6d5a3-9652-46db-84ee-3a1c655fc3b6',
  projectId: 'demo', serverId: 'test-server', environment: 'test',
  occurredAt: '2026-11-29T12:00:00.123Z',
  kind: 'tool_call', toolName: 'search', outcome: 'ok', durationMs: 12.5,
  subjectHash: '1'.repeat(64), identityKeyVersion: 'v1', subjectType: 'user',
  clientApplication: 'claude',
};

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function request(events = [fixture], options = {}) {
  const binary = options.encoding === 'protobuf';
  let body = options.body ?? (binary ? encodeOtlpProtobuf(events) : JSON.stringify(encodeOtlpJson(events)));
  if (options.gzip) body = gzipSync(body);
  return new Request(options.url ?? 'http://receiver/v1/logs', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': binary ? 'application/x-protobuf' : 'application/json',
      ...(options.gzip ? { 'content-encoding': 'gzip' } : {}),
      ...options.headers,
    },
    body,
  });
}

function handler(sink, options = {}) {
  return createOtlpHandler({ projectId: 'demo', writeKey: key, sink, ...options });
}

test('acknowledges a validated JSON batch only after the sink commits', async () => {
  const started = deferred();
  const committed = deferred();
  let stored;
  const receive = handler(async events => { stored = events; started.resolve(); await committed.promise; });
  let acknowledged = false;
  const response = receive(request()).then(value => { acknowledged = true; return value; });
  await started.promise;
  assert.equal(acknowledged, false);
  assert.deepEqual(stored, [fixture]);
  assert.ok(Object.isFrozen(stored[0]));
  committed.resolve();
  const result = await response;
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'application/json');
  assert.deepEqual(await result.json(), {});
});

test('accepts Protobuf and gzip in either encoding, preserving canonical events', async () => {
  for (const encoding of ['json', 'protobuf']) {
    for (const gzip of [false, true]) {
      const stored = [];
      const receive = handler(async events => { stored.push(...events); });
      const result = await receive(request([fixture], { encoding, gzip }));
      assert.equal(result.status, 200, `${encoding}, gzip=${gzip}`);
      assert.deepEqual(stored, [fixture]);
      if (encoding === 'protobuf') {
        assert.equal(result.headers.get('content-type'), 'application/x-protobuf');
        assert.equal((await result.arrayBuffer()).byteLength, 0);
      }
    }
  }
});

test('validates the complete batch before persistence and authorizes its project', async () => {
  let calls = 0;
  const receive = handler(async () => { calls += 1; });
  const invalid = structuredClone(encodeOtlpJson([fixture, fixture]));
  const record = invalid.resourceLogs[0].scopeLogs[0].logRecords[1];
  record.attributes.find(attribute => attribute.key === 'mcp_analytics.schema.version').value.intValue = '999';
  assert.equal((await receive(request([], { body: JSON.stringify(invalid) }))).status, 400);
  assert.equal(calls, 0);
  assert.equal((await receive(request([fixture, { ...fixture, projectId: 'other-project' }]))).status, 403);
  assert.equal(calls, 0);
});

test('rejects missing or invalid write keys before reading request bodies', async () => {
  let reads = 0;
  let writes = 0;
  const receive = handler(async () => { writes += 1; });
  for (const authorization of ['', 'Bearer wrong', 'Basic PRIVATE_WRITE_KEY_123456789']) {
    const body = new ReadableStream({ pull() { reads += 1; } }, { highWaterMark: 0 });
    const input = new Request('http://receiver/v1/logs', {
      method: 'POST', body, duplex: 'half',
      headers: { authorization, 'content-type': 'application/json' },
    });
    const result = await receive(input);
    assert.equal(result.status, 401);
    assert.equal(result.headers.get('www-authenticate'), 'Bearer');
    await input.body.cancel();
  }
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  assert.equal((await receive(request([fixture], { headers: { authorization: `bearer ${key}` } }))).status, 200);
});

test('rejects unsupported methods, paths, media, and compression with safe responses', async () => {
  const receive = handler(async () => assert.fail('unexpected persistence'));
  assert.equal((await receive(new Request('http://receiver/v1/logs'))).status, 405);
  assert.equal((await receive(request([], { url: 'http://receiver/v1/traces' }))).status, 404);
  assert.equal((await receive(request([], { headers: { 'content-type': 'text/plain' } }))).status, 415);
  assert.equal((await receive(request([], { headers: { 'content-encoding': 'br' } }))).status, 415);
});

test('limits compressed input, decompressed output, and event counts', async () => {
  const receive = handler(async () => assert.fail('unexpected persistence'), { maxBodyBytes: 128 });
  assert.equal((await receive(request())).status, 413);
  assert.equal((await receive(request([], { body: ' '.repeat(10_000), gzip: true }))).status, 413);
  const countLimited = handler(async () => assert.fail('unexpected persistence'), { maxEvents: 1 });
  assert.equal((await countLimited(request([fixture, fixture]))).status, 413);
  const declared = request([], { body: '{}', headers: { 'content-length': '999999999' } });
  assert.equal((await receive(declared)).status, 413);
});

test('rejects malformed JSON, UTF-8, Protobuf, gzip, profile, and body metadata without leaking content', async () => {
  const receive = handler(async () => assert.fail('unexpected persistence'));
  const canary = 'PRIVATE_CANARY_NOT_ANALYTICS';
  const payload = structuredClone(encodeOtlpJson([fixture]));
  payload.resourceLogs[0].scopeLogs[0].logRecords[0].body = { stringValue: canary };
  const inputs = [
    request([], { body: canary }),
    request([], { body: Uint8Array.of(0xff, 0xfe) }),
    request([], { encoding: 'protobuf', body: Uint8Array.of(0x0a, 0xff) }),
    request([], { body: canary, headers: { 'content-encoding': 'gzip' } }),
    request([], { body: JSON.stringify(payload) }),
  ];
  for (const input of inputs) {
    const result = await receive(input);
    assert.equal(result.status, 400);
    assert.ok(!(await result.text()).includes(canary));
  }
});

test('bounds slow request bodies and reacts to cancellation', async () => {
  for (const abort of [false, true]) {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } }, { highWaterMark: 0 });
    const controller = new AbortController();
    const input = new Request('http://receiver/v1/logs', {
      method: 'POST', body, duplex: 'half', signal: controller.signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    });
    const receive = handler(async () => assert.fail('unexpected persistence'), { readTimeoutMs: 10 });
    const pending = receive(input);
    if (abort) controller.abort();
    const result = await pending;
    assert.equal(result.status, abort ? 400 : 408);
    assert.equal(cancelled, true);
  }
});

test('bounds simultaneous body-reading requests', async () => {
  const body = new ReadableStream({}, { highWaterMark: 0 });
  const first = new Request('http://receiver/v1/logs', {
    method: 'POST', body, duplex: 'half',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  });
  const receive = handler(async () => {}, { maxConcurrentRequests: 1, readTimeoutMs: 10 });
  const reading = receive(first);
  assert.equal((await receive(request())).status, 503);
  assert.equal((await reading).status, 408);
  assert.equal((await receive(request())).status, 200);
});

test('retains a write slot after timeout until the actual sink settles', async () => {
  const started = deferred();
  const stored = deferred();
  let writes = 0;
  const receive = handler(async () => { writes += 1; started.resolve(); await stored.promise; }, {
    maxConcurrentWrites: 1, writeTimeoutMs: 10,
  });
  const first = receive(request());
  await started.promise;
  const busy = await receive(request());
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('retry-after'), '1');
  assert.equal((await first).status, 503);
  assert.equal((await receive(request())).status, 503);
  assert.equal(writes, 1);
  stored.resolve();
  await tick();
  assert.equal((await receive(request())).status, 200);
  assert.equal(writes, 2);
});

test('storage failures are retryable and never expose raw errors or credentials', async () => {
  const receive = handler(async () => { throw new Error(`PRIVATE_DB_CANARY ${key}`); });
  for (const encoding of ['json', 'protobuf']) {
    const result = await receive(request([fixture], { encoding }));
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('retry-after'), '1');
    const body = await result.text();
    assert.ok(!body.includes('PRIVATE_'));
  }
});

test('empty JSON and Protobuf export requests succeed without a database write', async () => {
  const receive = handler(async () => assert.fail('unexpected persistence'));
  assert.equal((await receive(request([], { body: '{}' }))).status, 200);
  assert.equal((await receive(request([], { body: new Uint8Array(), encoding: 'protobuf' }))).status, 200);
});

test('a declared project header is checked after the key, so an empty batch can verify both', async () => {
  const receive = handler(async () => assert.fail('unexpected persistence'));
  const empty = (headers) => receive(request([], { body: '{"resourceLogs":[]}', headers }));
  assert.equal((await empty({ 'mcp-analytics-project': 'demo' })).status, 200);
  assert.equal((await empty({ 'mcp-analytics-project': 'other' })).status, 403);
  assert.equal((await empty({ 'mcp-analytics-project': 'other', authorization: 'Bearer wrong-key-of-some-length' })).status, 401);
  // A batch whose events name another project is still refused without the header.
  assert.equal((await receive(request([{ ...fixture, projectId: 'other' }]))).status, 403);
});

test('health checks are bounded and sanitized', async () => {
  assert.equal((await handler(async () => {})(new Request('http://receiver/health'))).status, 200);
  for (const healthcheck of [async () => { throw new Error('PRIVATE_HEALTH_CANARY'); }, () => new Promise(() => {})]) {
    const receive = handler(async () => {}, { healthcheck, writeTimeoutMs: 10 });
    const result = await receive(new Request('http://receiver/health'));
    assert.equal(result.status, 503);
    assert.ok(!(await result.text()).includes('PRIVATE_'));
  }
});

test('rejects invalid receiver configuration before accepting requests', () => {
  const valid = { projectId: 'demo', writeKey: key, sink: async () => {} };
  for (const invalid of [
    { projectId: undefined }, { projectId: 'invalid project' }, { writeKey: '' },
    { writeKey: 'secret\nvalue' }, { sink: null }, { healthcheck: 1 },
    { maxBodyBytes: 0 }, { maxEvents: -1 }, { maxConcurrentRequests: 0 },
    { maxConcurrentWrites: Infinity }, { readTimeoutMs: 0 }, { writeTimeoutMs: -1 },
  ]) assert.throws(() => createOtlpHandler({ ...valid, ...invalid }), /Invalid analytics receiver configuration/);
});

test('Node HTTP adapter accepts an OTLP request and shuts down', async t => {
  let stored;
  let receiver;
  try {
    receiver = await serveOtlpReceiver({ handler: handler(async events => { stored = events; }), port: 0 });
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip('This environment blocks localhost listeners; run this check in the Compose development environment.');
      return;
    }
    throw error;
  }
  try {
    const address = receiver.server.address();
    const result = await fetch(`http://127.0.0.1:${address.port}/v1/logs`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(encodeOtlpJson([fixture])),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(stored, [fixture]);
  } finally { await receiver.close(); }
});

test('receiver CLI requires a project and names invalid variables without echoing values', async () => {
  const { startReceiverFromEnv, ReceiverConfigurationError } = await import('../dist/cli.js');
  const secret = 'PRIVATE value with spaces';
  await assert.rejects(startReceiverFromEnv({}), error => {
    assert.ok(error instanceof ReceiverConfigurationError);
    assert.deepEqual(error.problems, ['MCP_ANALYTICS_PROJECT_ID is required', 'MCP_ANALYTICS_WRITE_KEY is required']);
    return true;
  });
  await assert.rejects(startReceiverFromEnv({ MCP_ANALYTICS_PROJECT_ID: secret, MCP_ANALYTICS_WRITE_KEY: secret,
    MCP_ANALYTICS_PORT: secret, MCP_ANALYTICS_DATABASE_URL: `mysql://${secret}`, PGPORT: secret }), error => {
    assert.ok(error instanceof ReceiverConfigurationError);
    assert.deepEqual(error.problems.map(problem => problem.split(' ')[0]),
      ['MCP_ANALYTICS_PROJECT_ID', 'MCP_ANALYTICS_WRITE_KEY', 'MCP_ANALYTICS_PORT', 'MCP_ANALYTICS_DATABASE_URL', 'PGPORT']);
    assert.ok(!error.message.includes('PRIVATE') && !error.message.includes('mysql'));
    return true;
  });
});

test('onResult reports status and decoded event counts for ingestion requests only', async () => {
  const results = [];
  const receive = handler(async () => {}, { onResult: result => { results.push(result); throw new Error('ignored'); } });
  assert.equal((await receive(request([fixture, { ...fixture, eventId: '1af6d5a3-9652-46db-84ee-3a1c655fc3b6' }]))).status, 200);
  assert.equal((await receive(request([fixture], { headers: { authorization: 'Bearer wrong-key-1234567890' } }))).status, 401);
  assert.equal((await receive(request([{ ...fixture, projectId: 'other' }]))).status, 403);
  assert.equal((await receive(request([fixture], { url: 'http://receiver/elsewhere' }))).status, 404);
  assert.equal((await receive(new Request('http://receiver/health'))).status, 200);
  assert.deepEqual(results, [{ status: 200, events: 2 }, { status: 401, events: 0 }, { status: 403, events: 1 }, { status: 404, events: 0 }]);
  const unhealthy = handler(async () => {}, { healthcheck: async () => { throw new Error('down'); }, onResult: result => results.push(result) });
  assert.equal((await unhealthy(new Request('http://receiver/health'))).status, 503);
  assert.equal(results.length, 4, 'health checks are not ingestion results');
});

test('rejection log reports the first rejection per status, then periodic summaries without values', async t => {
  const { createRejectionLog } = await import('../dist/index.js');
  const messages = [];
  const log = createRejectionLog({ log: message => messages.push(message), intervalMs: 10 });
  t.after(() => log.close());
  log.record({ status: 200, events: 5 });
  log.record({ status: 401, events: 0 });
  log.record({ status: 401, events: 0 });
  log.record({ status: 401, events: 0 });
  log.record({ status: 413, events: 0 });
  log.record({ status: 499, events: 3 });
  log.record({ status: 499, events: 4 });
  assert.deepEqual(messages, [
    'Analytics receiver rejected a request: HTTP 401 (check the write key), 0 events. Later rejections with this status are summarized periodically.',
    'Analytics receiver rejected a request: HTTP 413 (reduce the batch or request size), 0 events. Later rejections with this status are summarized periodically.',
    'Analytics receiver rejected a request: HTTP 499, 3 events. Later rejections with this status are summarized periodically.',
  ]);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(messages[3], 'Analytics receiver rejections since the last summary: HTTP 401 (check the write key): 2 requests, 0 events; HTTP 499: 1 request, 4 events.');
  assert.equal(messages.length, 4, 'quiet intervals log nothing');
  log.record({ status: 403, events: 1 });
  log.record({ status: 403, events: 2 });
  log.close();
  assert.equal(messages.at(-1), 'Analytics receiver rejections since the last summary: HTTP 403 (check MCP_ANALYTICS_PROJECT_ID and the sender projectId): 1 request, 2 events.');
});
