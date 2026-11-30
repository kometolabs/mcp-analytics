import { timingSafeEqual } from 'node:crypto';
import { gunzip } from 'node:zlib';
import { validateEvent, type AnalyticsEvent, type EventSink } from '@kometolabs/mcp-analytics';
import { decodeOtlpJson, decodeOtlpProtobuf } from '@kometolabs/mcp-analytics/otlp';
import { byteLimit, invalidConfiguration, positiveInteger, ReceiverError } from './errors.js';

export { serveOtlpReceiver, type OtlpServerOptions } from './http.js';
export { createRejectionLog, type RejectionLogOptions } from './rejections.js';

/** Outcome of one ingestion request: the HTTP status and decoded event count. */
export interface ReceiverResult {
  status: number;
  events: number;
}

export interface OtlpReceiverOptions {
  projectId: string;
  writeKey: string;
  sink: EventSink;
  maxBodyBytes?: number;
  maxEvents?: number;
  maxConcurrentRequests?: number;
  maxConcurrentWrites?: number;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
  healthcheck?: () => Promise<unknown>;
  /** Called after every non-health request; errors it throws are ignored. */
  onResult?: (result: ReceiverResult) => void;
}

type Encoding = 'json' | 'protobuf';
const NOOP = () => {};

function genericFailure(): ReceiverError {
  return new ReceiverError(400, 3, 'Invalid analytics request');
}

function unavailable(): ReceiverError {
  return new ReceiverError(503, 14, 'Analytics storage is unavailable');
}

// google.rpc.Status uses field1 (code, varint) and field2 (message, UTF-8).
function statusProtobuf(code: number, message: string): ArrayBuffer {
  const bytes = Buffer.from(message);
  // All public status messages and RPC codes are intentionally below128 bytes.
  return Uint8Array.from([8, code, 18, bytes.length, ...bytes]).buffer;
}

function response(encoding: Encoding, error?: ReceiverError): Response {
  const headers: Record<string, string> = {
    'content-type': encoding === 'json' ? 'application/json' : 'application/x-protobuf',
    'cache-control': 'no-store',
  };
  if (error?.status === 503) headers['retry-after'] = '1';
  if (error?.status === 401) headers['www-authenticate'] = 'Bearer';
  if (error?.status === 405) headers['allow'] = 'POST';
  const body = encoding === 'json'
    ? JSON.stringify(error ? { code: error.rpcCode, message: error.message } : {})
    : statusProtobuf(error?.rpcCode ?? 0, error?.message ?? '');
  // A successful ExportLogsServiceResponse is an empty protobuf message.
  return new Response(encoding === 'protobuf' && !error ? new ArrayBuffer(0) : body,
    { status: error?.status ?? 200, headers });
}

async function within<T>(operation: Promise<T>, timeoutMs: number, expired: () => void,
  timeoutError: ReceiverError): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired(); reject(timeoutError); }, timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function readBody(request: Request, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) {
    throw genericFailure();
  }
  if (declared !== null && Number(declared) > maxBytes) throw byteLimit();
  if (request.signal.aborted) throw genericFailure();
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const cancel = () => { void reader.cancel().catch(NOOP); };
  let abort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => { cancel(); reject(genericFailure()); };
    request.signal.addEventListener('abort', abort, { once: true });
  });
  const consume = (async () => {
    let size = 0;
    const chunks: Buffer[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) { cancel(); throw byteLimit(); }
      chunks.push(Buffer.from(value));
    }
  })();
  try {
    return await within(Promise.race([consume, aborted]), timeoutMs, cancel,
      new ReceiverError(408, 4, 'Analytics request timed out'));
  } catch (error) {
    if (error instanceof ReceiverError) throw error;
    throw genericFailure();
  } finally {
    if (abort) request.signal.removeEventListener('abort', abort);
  }
}

async function inflate(body: Buffer, maxBytes: number): Promise<Buffer> {
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      // Convenience gunzip enforces a cumulative output bound, including members.
      gunzip(body, { maxOutputLength: maxBytes }, (error, value) => error ? reject(error) : resolve(value));
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') throw byteLimit();
    throw genericFailure();
  }
}

/** OTLP/HTTP logs receiver for the versioned MCP analytics event profile. */
export function createOtlpHandler(options: OtlpReceiverOptions): (request: Request) => Promise<Response> {
  if (!options || typeof options.projectId !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(options.projectId) ||
      typeof options.writeKey !== 'string' || !/^[\x21-\x7e]{16,4096}$/.test(options.writeKey) ||
      typeof options.sink !== 'function' ||
      (options.healthcheck !== undefined && typeof options.healthcheck !== 'function') ||
      (options.onResult !== undefined && typeof options.onResult !== 'function')) invalidConfiguration();
  const maxBodyBytes = positiveInteger(options.maxBodyBytes, 1_048_576);
  const maxEvents = positiveInteger(options.maxEvents, 1000);
  const maxRequests = positiveInteger(options.maxConcurrentRequests, 16);
  const maxWrites = positiveInteger(options.maxConcurrentWrites, 4);
  const readTimeoutMs = positiveInteger(options.readTimeoutMs, 10_000);
  const writeTimeoutMs = positiveInteger(options.writeTimeoutMs, 5000);
  const projectId = options.projectId;
  const expectedKey = Buffer.from(options.writeKey);
  const sink = options.sink;
  const healthcheck = options.healthcheck;
  const onResult = options.onResult;
  let requests = 0;
  let writes = 0;
  const report = (result: Response, events: number): Response => {
    if (onResult) {
      try { onResult({ status: result.status, events }); } catch { /* reporting never affects ingestion */ }
    }
    return result;
  };

  return async request => {
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    const encoding: Encoding = mediaType === 'application/x-protobuf' ? 'protobuf' : 'json';
    if (requests >= maxRequests) return report(response(encoding, new ReceiverError(503, 14, 'Analytics receiver is busy')), 0);
    requests += 1;
    let decodedEvents = 0;
    let health = false;
    try {
      const path = new URL(request.url).pathname;
      if (path === '/health' && request.method === 'GET') {
        health = true;
        if (healthcheck) await within(Promise.resolve().then(healthcheck), writeTimeoutMs, NOOP, unavailable());
        return new Response('{"status":"ok"}', { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      }
      if (path !== '/v1/logs') throw new ReceiverError(404, 5, 'Not found');
      if (request.method !== 'POST') throw new ReceiverError(405, 12, 'Method not allowed');
      const authorization = /^Bearer ([\x21-\x7e]+)$/i.exec(request.headers.get('authorization') ?? '');
      const suppliedKey = Buffer.from(authorization?.[1] ?? '');
      if (!authorization || suppliedKey.length !== expectedKey.length || !timingSafeEqual(suppliedKey, expectedKey)) {
        throw new ReceiverError(401, 16, 'Analytics write authentication failed');
      }
      // An optional declared project lets a sender (such as the SDK's doctor)
      // check the project with an empty batch, without writing data.
      const declared = request.headers.get('mcp-analytics-project');
      if (declared !== null && declared !== projectId) throw new ReceiverError(403, 7, 'Analytics project is not authorized');
      if (mediaType !== 'application/json' && mediaType !== 'application/x-protobuf') {
        throw new ReceiverError(415, 3, 'Unsupported analytics content type');
      }
      const compression = request.headers.get('content-encoding')?.trim().toLowerCase();
      if (compression && compression !== 'identity' && compression !== 'gzip') {
        throw new ReceiverError(415, 3, 'Unsupported analytics content encoding');
      }
      if (writes >= maxWrites) throw new ReceiverError(503, 14, 'Analytics receiver is busy');
      let body = await readBody(request, maxBodyBytes, readTimeoutMs);
      if (compression === 'gzip') body = await within(inflate(body, maxBodyBytes), readTimeoutMs, NOOP,
        new ReceiverError(408, 4, 'Analytics request timed out'));
      let decoded: unknown[];
      try {
        decoded = encoding === 'protobuf'
          ? decodeOtlpProtobuf(body)
          : decodeOtlpJson(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
      } catch { throw genericFailure(); }
      decodedEvents = decoded.length;
      if (decoded.length > maxEvents) throw new ReceiverError(413, 8, 'Analytics batch exceeds the configured limit');
      let events: AnalyticsEvent[];
      try { events = decoded.map(validateEvent); } catch { throw genericFailure(); }
      if (events.some(event => event.projectId !== projectId)) {
        throw new ReceiverError(403, 7, 'Analytics project is not authorized');
      }
      if (events.length === 0) return report(response(encoding), 0);
      if (request.signal.aborted) throw genericFailure();
      if (writes >= maxWrites) throw new ReceiverError(503, 14, 'Analytics receiver is busy');
      writes += 1;
      // This slot stays occupied until the actual write settles, even after a
      // deadline response. Repeated requests cannot accumulate hung sink writes.
      const write = Promise.resolve().then(() => sink(events));
      void write.then(() => { writes -= 1; }, () => { writes -= 1; });
      try { await within(write, writeTimeoutMs, NOOP, unavailable()); }
      catch { throw unavailable(); }
      return report(response(encoding), events.length);
    } catch (error) {
      const failure = response(encoding, error instanceof ReceiverError ? error : unavailable());
      // A failed health check is not an ingestion result.
      return health ? failure : report(failure, decodedEvents);
    } finally { requests -= 1; }
  };
}
