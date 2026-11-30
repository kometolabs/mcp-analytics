import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { encodeOtlpJson, decodeOtlpJson, encodeOtlpProtobuf, decodeOtlpProtobuf } from '../dist/otlp-protocol.js';
import { validateEvent } from '../dist/index.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/otlp-protobuf.json', import.meta.url), 'utf8'));
const events = fixture.events.map(validateEvent);
const clone = value => JSON.parse(JSON.stringify(value));
const firstLog = value => value.resourceLogs[0].scopeLogs[0].logRecords[0];
const attribute = (log, key) => log.attributes.find(entry => entry.key === key);
const invalid = operation => assert.throws(operation, error => {
  assert.equal(error.constructor, TypeError);
  assert.equal(error.message, 'Invalid MCP analytics OTLP payload');
  return true;
});

test('JSON profile preserves all three event kinds, original IDs and optional metadata', () => {
  const encoded = encodeOtlpJson(events);
  assert.deepEqual(decodeOtlpJson(encoded).map(validateEvent), events);
  const records = encoded.resourceLogs[0].scopeLogs[0].logRecords;
  assert.deepEqual(records.map(log => log.eventName), [
    'mcp_analytics.tool_call', 'mcp_analytics.authorization', 'mcp_analytics.value_completed',
  ]);
  assert.equal(attribute(records[0], 'mcp_analytics.user.hash').value.stringValue, 'a'.repeat(64));
  assert.equal(attribute(records[0], 'mcp_analytics.duration_ms').value.doubleValue, 12.5);
  assert.ok(records.every(log => !Object.hasOwn(log, 'body')));
  assert.equal(attribute(records[1], 'gen_ai.tool.name'), undefined);
  assert.equal(attribute(records[2], 'mcp_analytics.user.hash'), undefined);
});

test('protobuf matches an independently generated Google protobuf fixture byte for byte', () => {
  assert.match(fixture.generator, /google.protobuf/);
  assert.deepEqual(Buffer.from(encodeOtlpProtobuf(events)), Buffer.from(fixture.minimalHex, 'hex'));
  assert.deepEqual(decodeOtlpProtobuf(Buffer.from(fixture.minimalHex, 'hex')).map(validateEvent), events);
  assert.deepEqual(decodeOtlpProtobuf(Buffer.from(fixture.forwardedHex, 'hex')).map(validateEvent), events);
});

test('both decoders discard resource/scope enrichments, trace context, severity and unknown fields', () => {
  const encoded = encodeOtlpJson(events);
  encoded.unknownFutureField = { nested: 'PRIVATE_CANARY' };
  const resource = encoded.resourceLogs[0];
  resource.resource = { attributes: [{ key: 'secret', value: { stringValue: 'PRIVATE_RESOURCE_CANARY' } }] };
  resource.schemaUrl = 'https://example.test/schema';
  resource.scopeLogs[0].scope.attributes = [{ key: 'secret', value: { stringValue: 'PRIVATE_SCOPE_CANARY' } }];
  const log = firstLog(encoded);
  Object.assign(log, { traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef',
    flags: 1, severityNumber: 9, severityText: 'PRIVATE_SEVERITY_CANARY', unknownFutureField: 'PRIVATE_CANARY' });
  attribute(log, 'mcp_analytics.schema.version').value.unknownFutureField = 'PRIVATE_CANARY';
  const decoded = decodeOtlpJson(encoded);
  assert.deepEqual(decoded.map(validateEvent), events);
  assert.ok(!JSON.stringify(decoded).includes('PRIVATE_'));
  assert.ok(!JSON.stringify(decodeOtlpProtobuf(Buffer.from(fixture.forwardedHex, 'hex'))).includes('PRIVATE_'));
});

test('encoding projects fixed fields instead of serializing arbitrary event payloads', () => {
  const input = { ...events[0], arguments: { secret: 'PRIVATE_ARGUMENTS_CANARY' },
    result: 'PRIVATE_RESULT_CANARY', error: new Error('PRIVATE_ERROR_CANARY') };
  const encoded = encodeOtlpJson([input]);
  assert.ok(!JSON.stringify(encoded).includes('PRIVATE_'));
  assert.ok(!Buffer.from(encodeOtlpProtobuf([input])).toString().includes('PRIVATE_'));
  assert.deepEqual(decodeOtlpJson(encoded).map(validateEvent), [events[0]]);
});

test('JSON supports int64 strings/numbers and integer or double durations', () => {
  for (const duration of [{ intValue: '12' }, { intValue: 12 }, { doubleValue: 12.5 }]) {
    const encoded = encodeOtlpJson([events[0]]);
    const log = firstLog(encoded);
    log.timeUnixNano = Number(log.timeUnixNano);
    attribute(log, 'mcp_analytics.schema.version').value = { intValue: '1' };
    attribute(log, 'mcp_analytics.duration_ms').value = duration;
    const [decoded] = decodeOtlpJson(encoded);
    assert.equal(decoded.durationMs, duration.doubleValue ?? 12);
    assert.equal(decoded.occurredAt, events[0].occurredAt);
  }
});

test('nanosecond timestamps are bounded uint64 and retain milliseconds without Number precision loss', () => {
  const encoded = encodeOtlpJson([events[0]]);
  const log = firstLog(encoded);
  log.timeUnixNano = (BigInt(log.timeUnixNano) + 999_999n).toString();
  assert.equal(decodeOtlpJson(encoded)[0].occurredAt, events[0].occurredAt);
  log.timeUnixNano = '18446744073709551615';
  assert.equal(decodeOtlpJson(encoded)[0].occurredAt, '2554-07-21T23:34:33.709Z');
  log.timeUnixNano = '1';
  assert.equal(decodeOtlpJson(encoded)[0].occurredAt, '1970-01-01T00:00:00.000Z');
  for (const value of [undefined, null, 0, '0', '-1', -1, '1.5', 1.5, '18446744073709551616', Infinity, 'PRIVATE_TIMESTAMP']) {
    log.timeUnixNano = value;
    invalid(() => decodeOtlpJson(encoded));
  }
  for (const occurredAt of ['1969-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z',
    '9999-01-01T00:00:00.000Z', 'PRIVATE_TIMESTAMP']) {
    invalid(() => encodeOtlpJson([{ ...events[0], occurredAt }]));
  }
});

test('only absent or empty body values are accepted', () => {
  for (const body of [undefined, null, {}, { stringValue: '' }, { bytesValue: '' },
    { arrayValue: { values: [] } }, { kvlistValue: {} }]) {
    const encoded = encodeOtlpJson([events[0]]);
    firstLog(encoded).body = body;
    assert.deepEqual(decodeOtlpJson(encoded).map(validateEvent), [events[0]]);
  }
  for (const body of ['PRIVATE_BODY', { stringValue: 'PRIVATE_BODY' }, { intValue: '0' },
    { boolValue: false }, { bytesValue: 'c2VjcmV0' }, { arrayValue: { values: [{ stringValue: '' }] } },
    { kvlistValue: { values: [{ key: 'secret', value: { stringValue: 'PRIVATE_BODY' } }] } }]) {
    const encoded = encodeOtlpJson([events[0]]);
    firstLog(encoded).body = body;
    invalid(() => decodeOtlpJson(encoded));
  }
});

test('unknown and duplicate record attributes are rejected rather than silently persisted', () => {
  for (const extra of [
    { key: 'arguments', value: { stringValue: 'PRIVATE_ARGUMENTS_CANARY' } },
    { key: '__proto__', value: { stringValue: 'PRIVATE_CANARY' } },
    { key: 'mcp_analytics.event.id', value: { stringValue: 'PRIVATE_DUPLICATE_ID' } },
  ]) {
    const encoded = encodeOtlpJson([events[1]]);
    firstLog(encoded).attributes.push(extra);
    invalid(() => decodeOtlpJson(encoded));
  }
});

test('profile enforces exact event names, schema version, required fields and complete attributes', () => {
  const changes = [
    log => { log.eventName = 'mcp.tool_call'; },
    log => { log.eventName = 'mcp_analytics.tool_call.extra'; },
    log => { attribute(log, 'mcp_analytics.schema.version').value = { intValue: '2' }; },
    log => { attribute(log, 'mcp_analytics.schema.version').value = { doubleValue: 1 }; },
    log => { log.attributes = log.attributes.filter(entry => entry.key !== 'mcp_analytics.project.id'); },
    log => { attribute(log, 'mcp_analytics.project.id').value = { intValue: '12' }; },
    log => { attribute(log, 'mcp_analytics.project.id').value = { stringValue: 'demo', intValue: '12' }; },
    log => { attribute(log, 'mcp_analytics.project.id').value = {}; },
    log => { log.droppedAttributesCount = 1; },
    log => { attribute(log, 'mcp_analytics.duration_ms').value = { doubleValue: Infinity }; },
    log => { attribute(log, 'mcp_analytics.duration_ms').value = { intValue: '-1' }; },
  ];
  for (const change of changes) {
    const encoded = encodeOtlpJson([events[0]]);
    change(firstLog(encoded));
    invalid(() => decodeOtlpJson(encoded));
  }
});

test('canonical validation remains independent of wire-profile validation', () => {
  const encoded = encodeOtlpJson([events[0]]);
  attribute(firstLog(encoded), 'mcp_analytics.event.id').value.stringValue = 'not-a-uuid';
  const [decoded] = decodeOtlpJson(encoded);
  assert.throws(() => validateEvent(decoded), /Invalid analytics event/);
});

test('JSON validates relevant structure and never invokes relevant getters', () => {
  for (const value of [null, [], 'PRIVATE_REQUEST', { resourceLogs: {} },
    { resourceLogs: [null] }, { resourceLogs: [{ scopeLogs: {} }] },
    { resourceLogs: [{ scopeLogs: [{ logRecords: [null] }] }] }]) invalid(() => decodeOtlpJson(value));
  const encoded = encodeOtlpJson([events[0]]);
  Object.defineProperty(firstLog(encoded), 'eventName', { get: () => assert.fail('getter invoked') });
  invalid(() => decodeOtlpJson(encoded));
  const unknownGetter = { get unknownFutureField() { assert.fail('unknown getter invoked'); } };
  assert.deepEqual(decodeOtlpJson(unknownGetter), []);
});

test('empty OTLP requests and empty grouping messages are valid', () => {
  for (const input of [{}, { resourceLogs: [] }, { resourceLogs: null },
    { resourceLogs: [{}] }, { resourceLogs: [{ scopeLogs: [{}] }] }]) assert.deepEqual(decodeOtlpJson(input), []);
  assert.deepEqual(decodeOtlpProtobuf(new Uint8Array()), []);
  assert.deepEqual(decodeOtlpProtobuf(Uint8Array.from([0x0a, 0])), []);
  assert.deepEqual(decodeOtlpJson(encodeOtlpJson([])), []);
  assert.deepEqual(decodeOtlpProtobuf(encodeOtlpProtobuf([])), []);
});

test('record limits apply across all resources/scopes and both encodings', () => {
  const thousand = Array.from({ length: 1_000 }, () => events[1]);
  assert.equal(decodeOtlpJson(encodeOtlpJson(thousand)).length, 1_000);
  assert.equal(decodeOtlpProtobuf(encodeOtlpProtobuf(thousand)).length, 1_000);
  invalid(() => encodeOtlpJson([...thousand, events[1]]));
  invalid(() => encodeOtlpProtobuf([...thousand, events[1]]));
  const grouped = encodeOtlpJson(thousand);
  grouped.resourceLogs.push(encodeOtlpJson([events[1]]).resourceLogs[0]);
  invalid(() => decodeOtlpJson(grouped));
  const first = encodeOtlpProtobuf(thousand);
  const second = encodeOtlpProtobuf([events[1]]);
  invalid(() => decodeOtlpProtobuf(Buffer.concat([first, second])));
});

test('protobuf skips unknown varint, fixed64, bytes and fixed32 fields safely', () => {
  const unknown = Buffer.from([
    0x98, 0x06, 0x01,                         // field99 varint
    0xa1, 0x06, 0, 0, 0, 0, 0, 0, 0, 0,    // field100 fixed64
    0xaa, 0x06, 0x03, 1, 2, 3,              // field101 opaque bytes
    0xb5, 0x06, 0, 0, 0, 0,                 // field102 fixed32
  ]);
  const payload = Buffer.concat([Buffer.from(fixture.minimalHex, 'hex'), unknown]);
  assert.deepEqual(decodeOtlpProtobuf(payload).map(validateEvent), events);
});

test('protobuf rejects truncation, oversized lengths, invalid tags and overflowing varints', () => {
  const payload = Buffer.from(fixture.minimalHex, 'hex');
  for (const cut of [1, 2, 3, 8, 16, 32, 64, 128, 256, 512, payload.length - 1]) {
    invalid(() => decodeOtlpProtobuf(payload.subarray(0, cut)));
  }
  for (const bytes of [
    [0], [0x0b], [0x0e], [0x08, 0], [0x0a, 0x7f],
    [0x0a, ...Array(10).fill(0xff)], [0x0a, ...Array(9).fill(0xff), 2],
    [0x98, 0x06, ...Array(10).fill(0x80)],
  ]) invalid(() => decodeOtlpProtobuf(Uint8Array.from(bytes)));
  invalid(() => decodeOtlpProtobuf(new Uint8Array(4 * 1024 * 1024 + 1)));
});

test('all encoder failures use fixed messages without leaking input', () => {
  for (const event of [{ ...events[0], kind: 'PRIVATE_EVENT_KIND' },
    { ...events[0], schemaVersion: 'PRIVATE_SCHEMA' }, { ...events[0], projectId: new Error('PRIVATE_PROJECT') },
    { ...events[0], eventId: undefined }]) {
    invalid(() => encodeOtlpJson([event]));
    invalid(() => encodeOtlpProtobuf([event]));
  }
});
