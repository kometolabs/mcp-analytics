import type { AnalyticsEvent } from './analytics.js';

// A deliberately narrow OTLP Logs profile. Resource/scope metadata and trace
// context are transport metadata, never analytics fields. Protocol definitions:
// https://github.com/open-telemetry/opentelemetry-proto/tree/main/opentelemetry/proto
const MAX_RECORDS = 1_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CONTAINERS = 4_000;
const MAX_UINT64 = (1n << 64n) - 1n;
const PREFIX = 'mcp_analytics.';
const fields = {
  'mcp_analytics.schema.version': 'schemaVersion',
  'mcp_analytics.event.id': 'eventId',
  'mcp_analytics.project.id': 'projectId',
  'mcp_analytics.server.id': 'serverId',
  'mcp_analytics.environment': 'environment',
  'gen_ai.tool.name': 'toolName',
  'mcp_analytics.outcome': 'outcome',
  'mcp_analytics.duration_ms': 'durationMs',
  'mcp_analytics.user.hash': 'subjectHash',
  'mcp_analytics.identity.key_version': 'identityKeyVersion',
  'mcp_analytics.subject.type': 'subjectType',
  'mcp_analytics.client.application': 'clientApplication',
  'mcp_analytics.source': 'sourceTag',
  'mcp_analytics.operation.hash': 'operationHash',
} as const;
const required = ['schemaVersion', 'eventId', 'projectId', 'serverId', 'environment'];
const kinds = new Set(['tool_call', 'authorization', 'value_completed']);
const anyValueFields = ['stringValue', 'boolValue', 'intValue', 'doubleValue', 'arrayValue', 'kvlistValue', 'bytesValue'];
type RecordValue = Record<string, unknown>;

function invalid(): never { throw new TypeError('Invalid MCP analytics OTLP payload'); }
function safe<T>(operation: () => T): T {
  try { return operation(); } catch { return invalid(); }
}
function object(value: unknown): RecordValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalid();
  return value as RecordValue;
}
function get(value: RecordValue, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!('value' in descriptor)) return invalid();
  return descriptor.value;
}
function array(value: unknown, limit = MAX_RECORDS): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > limit) return invalid();
  return value;
}
function string(value: unknown): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 4096) return invalid();
  return value;
}
function integer(value: unknown): bigint {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return invalid();
    return BigInt(value);
  }
  if (typeof value !== 'string' || !/^-?\d{1,20}$/.test(value)) return invalid();
  return BigInt(value);
}
function timestamp(value: unknown): string {
  const nanos = integer(value);
  if (nanos <= 0n || nanos > MAX_UINT64) return invalid();
  return new Date(Number(nanos / 1_000_000n)).toISOString();
}
function nanos(value: unknown): bigint {
  if (typeof value !== 'string') return invalid();
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) return invalid();
  const result = BigInt(ms) * 1_000_000n;
  if (result <= 0n || result > MAX_UINT64) return invalid();
  return result;
}
function valueVariant(value: unknown): { key: string; value: unknown } | undefined {
  const record = object(value);
  const present = anyValueFields.filter(key => get(record, key) !== undefined && get(record, key) !== null);
  if (present.length > 1) return invalid();
  const key = present[0];
  return key === undefined ? undefined : { key, value: get(record, key) };
}
function emptyBody(value: unknown): void {
  if (value === undefined || value === null) return;
  const variant = valueVariant(value);
  if (variant === undefined || ((variant.key === 'stringValue' || variant.key === 'bytesValue') && variant.value === '')) return;
  if (variant.key === 'arrayValue' && array(get(object(variant.value), 'values')).length === 0) return;
  if (variant.key === 'kvlistValue' && array(get(object(variant.value), 'values')).length === 0) return;
  return invalid();
}
function attributeValue(value: unknown, canonical: string): unknown {
  const variant = valueVariant(value);
  if (!variant) return invalid();
  if (canonical === 'schemaVersion') {
    if (variant.key !== 'intValue' || integer(variant.value) !== 1n) return invalid();
    return 1;
  }
  if (canonical === 'durationMs') {
    const result = variant.key === 'intValue' ? Number(integer(variant.value)) : variant.value;
    if (!['intValue', 'doubleValue'].includes(variant.key) || typeof result !== 'number' ||
      !Number.isFinite(result) || result < 0 || result > Number.MAX_SAFE_INTEGER) return invalid();
    return result;
  }
  if (variant.key !== 'stringValue') return invalid();
  return string(variant.value);
}
function logRecord(value: unknown): RecordValue {
  const record = object(value);
  const eventName = string(get(record, 'eventName'));
  const kind = eventName.startsWith(PREFIX) ? eventName.slice(PREFIX.length) : '';
  if (!kinds.has(kind)) return invalid();
  emptyBody(get(record, 'body'));
  // An incomplete record cannot safely contribute to identity/cohort metrics.
  const dropped = get(record, 'droppedAttributesCount');
  if (dropped !== undefined && dropped !== null && integer(dropped) !== 0n) return invalid();
  const event: RecordValue = { kind, occurredAt: timestamp(get(record, 'timeUnixNano')) };
  const seen = new Set<string>();
  for (const entry of array(get(record, 'attributes'), Object.keys(fields).length)) {
    const attribute = object(entry);
    const key = string(get(attribute, 'key'));
    if (!Object.hasOwn(fields, key) || seen.has(key)) return invalid();
    seen.add(key);
    const canonical = fields[key as keyof typeof fields];
    event[canonical] = attributeValue(get(attribute, 'value'), canonical);
  }
  if (required.some(key => !Object.hasOwn(event, key))) return invalid();
  return event;
}

/** Decode only this metadata-only profile; callers validate canonical events too. */
export function decodeOtlpJson(value: unknown): unknown[] {
  return safe(() => {
    const events: unknown[] = [];
    let containers = 0;
    const request = object(value);
    for (const resource of array(get(request, 'resourceLogs'))) {
      if (++containers > MAX_CONTAINERS) return invalid();
      for (const scope of array(get(object(resource), 'scopeLogs'))) {
        if (++containers > MAX_CONTAINERS) return invalid();
        for (const record of array(get(object(scope), 'logRecords'))) {
          if (events.length >= MAX_RECORDS) return invalid();
          events.push(logRecord(record));
        }
      }
    }
    return events;
  });
}

/** Encode fixed fields only; never serialize a whole context, result, or Error. */
export function encodeOtlpJson(events: readonly AnalyticsEvent[]): object {
  return safe(() => {
    if (!Array.isArray(events) || events.length > MAX_RECORDS) return invalid();
    const logRecords = events.map(input => {
      const event = object(input);
      const kind = string(get(event, 'kind'));
      if (!kinds.has(kind)) return invalid();
      const attributes = Object.entries(fields).flatMap(([key, canonical]) => {
        const value = get(event, canonical);
        if (value === undefined) return [];
        const wire = canonical === 'schemaVersion' ? { intValue: value } :
          canonical === 'durationMs' ? { doubleValue: value } : { stringValue: value };
        attributeValue(wire, canonical);
        return [{ key, value: wire }];
      });
      if (required.some(key => get(event, key) === undefined)) return invalid();
      return { timeUnixNano: nanos(get(event, 'occurredAt')).toString(), eventName: `${PREFIX}${kind}`, attributes };
    });
    return { resourceLogs: [{ scopeLogs: [{ scope: { name: '@kometolabs/mcp-analytics' }, logRecords }] }] };
  });
}

// Minimal proto3 reader. No recursive parsing of ignored resource, scope, or
// unknown payloads: length-delimited fields are skipped as opaque bounded bytes.
class Reader {
  offset = 0;
  constructor(readonly bytes: Uint8Array, readonly depth = 0) {
    if (depth > 8 || bytes.byteLength > MAX_BYTES) invalid();
  }
  get done(): boolean { return this.offset === this.bytes.length; }
  take(length: number): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.bytes.length - this.offset) return invalid();
    const result = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return result;
  }
  varint(): bigint {
    let result = 0n;
    for (let i = 0; i < 10; i++) {
      const byte = this.take(1)[0]!;
      if (i === 9 && byte > 1) return invalid();
      result |= BigInt(byte & 127) << BigInt(i * 7);
      if ((byte & 128) === 0) return result;
    }
    return invalid();
  }
  tag(): { field: number; wire: number } {
    const tag = this.varint();
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field <= 0 || field > 0x1fffffff || ![0, 1, 2, 5].includes(wire)) return invalid();
    return { field, wire };
  }
  message(wire: number): Reader {
    if (wire !== 2) return invalid();
    const length = this.varint();
    if (length > BigInt(MAX_BYTES)) return invalid();
    return new Reader(this.take(Number(length)), this.depth + 1);
  }
  text(wire: number): string {
    const child = this.message(wire);
    if (child.bytes.byteLength > 4096) return invalid();
    return new TextDecoder('utf-8', { fatal: true }).decode(child.bytes);
  }
  fixed64(wire: number): bigint {
    if (wire !== 1) return invalid();
    const bytes = this.take(8);
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
  }
  skip(wire: number): void {
    if (wire === 0) { this.varint(); return; }
    if (wire === 1) { this.take(8); return; }
    if (wire === 5) { this.take(4); return; }
    if (wire === 2) { this.message(wire); return; }
    return invalid();
  }
}

function once(seen: Set<number>, field: number): void {
  if (seen.has(field)) return invalid();
  seen.add(field);
}
function readAny(reader: Reader): RecordValue {
  const result: RecordValue = {};
  let present = false;
  while (!reader.done) {
    const { field, wire } = reader.tag();
    if (field < 1 || field > 7) { reader.skip(wire); continue; }
    if (present) return invalid();
    present = true;
    if (field === 1) result.stringValue = reader.text(wire);
    else if (field === 3) {
      if (wire !== 0) return invalid();
      result.intValue = BigInt.asIntN(64, reader.varint()).toString();
    } else if (field === 4) {
      if (wire !== 1) return invalid();
      const bytes = reader.take(8);
      result.doubleValue = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
    } else if (field === 2) {
      if (wire !== 0) return invalid();
      const bool = reader.varint();
      if (bool > 1n) return invalid();
      result.boolValue = bool === 1n;
    } else if (field === 7) {
      const bytes = reader.message(wire).bytes;
      result.bytesValue = bytes.length ? 'nonempty' : '';
    } else {
      const child = reader.message(wire);
      // Structured attribute values are outside this profile. For Body, empty
      // arrays/maps are harmless, but any known member makes it nonempty.
      let nonempty = false;
      while (!child.done) {
        const tag = child.tag();
        if (tag.field === 1) nonempty = true;
        child.skip(tag.wire);
      }
      result[field === 5 ? 'arrayValue' : 'kvlistValue'] = { values: nonempty ? [null] : [] };
    }
  }
  return result;
}
function readAttribute(reader: Reader): RecordValue {
  const result: RecordValue = {};
  const seen = new Set<number>();
  while (!reader.done) {
    const { field, wire } = reader.tag();
    if (field === 1 || field === 2) once(seen, field);
    if (field === 1) result.key = reader.text(wire);
    else if (field === 2) result.value = readAny(reader.message(wire));
    else reader.skip(wire);
  }
  return result;
}
function readLog(reader: Reader): RecordValue {
  const result: RecordValue = { attributes: [] };
  const attributes = result.attributes as unknown[];
  const seen = new Set<number>();
  while (!reader.done) {
    const { field, wire } = reader.tag();
    if ([1, 5, 7, 12].includes(field)) once(seen, field);
    if (field === 1) result.timeUnixNano = reader.fixed64(wire).toString();
    else if (field === 5) result.body = readAny(reader.message(wire));
    else if (field === 6) {
      if (attributes.length >= Object.keys(fields).length) return invalid();
      attributes.push(readAttribute(reader.message(wire)));
    } else if (field === 7) {
      if (wire !== 0) return invalid();
      result.droppedAttributesCount = reader.varint().toString();
    } else if (field === 12) result.eventName = reader.text(wire);
    else reader.skip(wire);
  }
  return result;
}

/** Parse the standard ExportLogsServiceRequest protobuf envelope. */
export function decodeOtlpProtobuf(bytes: Uint8Array): unknown[] {
  return safe(() => {
    if (!(bytes instanceof Uint8Array)) return invalid();
    const root = new Reader(bytes);
    const events: unknown[] = [];
    let containers = 0;
    while (!root.done) {
      const tag = root.tag();
      if (tag.field !== 1) { root.skip(tag.wire); continue; }
      if (++containers > MAX_CONTAINERS) return invalid();
      const resource = root.message(tag.wire);
      while (!resource.done) {
        const resourceTag = resource.tag();
        if (resourceTag.field !== 2) { resource.skip(resourceTag.wire); continue; }
        if (++containers > MAX_CONTAINERS) return invalid();
        const scope = resource.message(resourceTag.wire);
        while (!scope.done) {
          const scopeTag = scope.tag();
          if (scopeTag.field !== 2) { scope.skip(scopeTag.wire); continue; }
          if (events.length >= MAX_RECORDS) return invalid();
          events.push(logRecord(readLog(scope.message(scopeTag.wire))));
        }
      }
    }
    return events;
  });
}

function varint(value: bigint): Uint8Array {
  const bytes: number[] = [];
  do {
    let byte = Number(value & 127n);
    value >>= 7n;
    if (value) byte |= 128;
    bytes.push(byte);
  } while (value);
  return Uint8Array.from(bytes);
}
function concat(parts: readonly Uint8Array[]): Uint8Array {
  const size = parts.reduce((total, part) => total + part.byteLength, 0);
  if (size > MAX_BYTES) return invalid();
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
function message(field: number, bytes: Uint8Array): Uint8Array {
  return concat([varint(BigInt(field * 8 + 2)), varint(BigInt(bytes.length)), bytes]);
}
function text(field: number, value: string): Uint8Array { return message(field, new TextEncoder().encode(value)); }
function fixed(field: number, value: bigint | number): Uint8Array {
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  if (typeof value === 'bigint') view.setBigUint64(0, value, true);
  else view.setFloat64(0, value, true);
  return concat([varint(BigInt(field * 8 + 1)), bytes]);
}

/** Encode standard protobuf wire fields without introducing a protobuf runtime. */
export function encodeOtlpProtobuf(events: readonly AnalyticsEvent[]): Uint8Array {
  return safe(() => {
    const encoded = encodeOtlpJson(events) as { resourceLogs: { scopeLogs: { logRecords: RecordValue[] }[] }[] };
    const records = encoded.resourceLogs[0]!.scopeLogs[0]!.logRecords;
    const logs = records.map(record => {
      const attributes = (record.attributes as { key: string; value: RecordValue }[]).map(attribute => {
        const value = attribute.value;
        const any = value.stringValue !== undefined ? text(1, value.stringValue as string) :
          value.intValue !== undefined ? concat([varint(24n), varint(integer(value.intValue))]) :
            fixed(4, value.doubleValue as number);
        return message(6, concat([text(1, attribute.key), message(2, any)]));
      });
      return message(2, concat([fixed(1, integer(record.timeUnixNano)), ...attributes, text(12, record.eventName as string)]));
    });
    const scope = concat([message(1, text(1, '@kometolabs/mcp-analytics')), ...logs]);
    return message(1, message(2, scope));
  });
}
