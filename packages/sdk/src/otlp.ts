import { encodeOtlpJson } from './otlp-protocol.js';
import type { AnalyticsEvent, EventSink } from './analytics.js';

export interface OtlpSinkOptions {
  /** OTLP logs URL, or a base URL to which /v1/logs is appended. */
  endpoint: string;
  writeKey: string;
  timeoutMs?: number;
  /** A standard fetch implementation; useful for custom runtimes and tests. */
  fetch?: typeof globalThis.fetch;
}

interface DeliveryFailure {
  retryable: boolean;
  retryAfterMs: number;
  /** HTTP status of a rejected response; absent for network and acknowledgment failures. */
  status?: number;
}

// Classification is private, so arbitrary exceptions from application sinks do
// not need to be inspected and cannot impersonate a server retry instruction.
const failures = new WeakMap<object, Readonly<DeliveryFailure>>();
const RESPONSE_LIMIT = 16_384;
const TIMER_LIMIT = 2_147_483_647;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

function deliveryError(retryable: boolean, retryAfterMs = 0, status?: number): Error {
  const error = new Error('OTLP event delivery failed');
  failures.set(error, Object.freeze(status === undefined ? { retryable, retryAfterMs } : { retryable, retryAfterMs, status }));
  return error;
}

export function getOtlpFailure(error: unknown): Readonly<DeliveryFailure> | undefined {
  return error !== null && (typeof error === 'object' || typeof error === 'function')
    ? failures.get(error) : undefined;
}

/** Reports a configuration rule by field name; never include the value. */
export type ConfigurationFailure = (problem: string) => never;

const otlpConfigurationFailure: ConfigurationFailure = problem => {
  throw new TypeError(`Invalid OTLP configuration: ${problem}`);
};

function parseEndpoint(value: string): URL | undefined {
  try { return new URL(value); } catch { return undefined; }
}

/** The logs URL for a validated endpoint: a base URL receives /v1/logs. */
export function otlpLogsUrl(value: string): string {
  const endpoint = new URL(value);
  if (!endpoint.pathname.endsWith('/v1/logs')) endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/v1/logs`;
  return endpoint.href;
}

function configuration(options: OtlpSinkOptions, fail: ConfigurationFailure, timeoutName: string): {
  endpoint: string; writeKey: string; timeoutMs: number; fetch: typeof globalThis.fetch;
} {
  if (options === null || typeof options !== 'object') fail('options must be an object');
  const endpointRule = 'endpoint must be an absolute http or https URL of at most 4096 characters without credentials, query, or fragment';
  if (typeof options.endpoint !== 'string' || options.endpoint.length > 4096) fail(endpointRule);
  const endpoint = parseEndpoint(options.endpoint);
  if (!endpoint || !['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) fail(endpointRule);
  // A base URL such as https://collector.example:4318 receives the standard logs path.
  if (!endpoint.pathname.endsWith('/v1/logs')) endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/v1/logs`;
  if (typeof options.writeKey !== 'string' || options.writeKey.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(options.writeKey)) {
    fail('writeKey must be 1-4096 characters of letters, digits, or ._~+/- with optional trailing =');
  }
  const timeoutMs = options.timeoutMs ?? 2000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMER_LIMIT) fail(`${timeoutName} must be an integer from 1 to ${TIMER_LIMIT}`);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') fail('fetch must be a function');
  return { endpoint: endpoint.href, writeKey: options.writeKey, timeoutMs, fetch: fetchImpl };
}

function retryAfter(value: string | null): number {
  if (!value) return 0;
  const seconds = /^\d+$/.test(value) ? Number(value) : undefined;
  const wait = seconds === undefined ? Date.parse(value) - Date.now() : seconds * 1000;
  if (!Number.isFinite(wait) || wait <= 0) return 0;
  return Math.min(Math.ceil(wait), TIMER_LIMIT);
}

function cancel(response: Response): void {
  // Cancellation releases a native fetch connection without reading an error
  // body that may contain arbitrary server or proxy data.
  try { void response.body?.cancel().catch(() => {}); } catch { /* no diagnostics contain response content */ }
}

async function acknowledgement(response: Response): Promise<void> {
  if ((response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    cancel(response);
    throw deliveryError(false);
  }
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > RESPONSE_LIMIT) {
    cancel(response);
    throw deliveryError(false);
  }
  const reader = response.body?.getReader();
  if (!reader) throw deliveryError(false);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > RESPONSE_LIMIT) {
        void reader.cancel().catch(() => {});
        throw deliveryError(false);
      }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw deliveryError(false); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw deliveryError(false);
  const partial = (value as Record<string, unknown>).partialSuccess;
  if (partial === undefined || partial === null) return;
  if (typeof partial !== 'object' || Array.isArray(partial)) throw deliveryError(false);
  const rejected = (partial as Record<string, unknown>).rejectedLogRecords;
  if (rejected === undefined || rejected === null) return;
  const text = typeof rejected === 'number' && Number.isSafeInteger(rejected) ? String(rejected) : rejected;
  if (typeof text !== 'string' || !/^\d{1,19}$/.test(text) || BigInt(text) > 9_223_372_036_854_775_807n) throw deliveryError(false);
  // OTLP forbids retrying a partially accepted batch. The SDK reports a discard
  // for the unconfirmed batch; it cannot identify which individual IDs failed.
  if (BigInt(text) > 0n) throw deliveryError(false);
}

/** Internal transport. Public createOtlpSink validates canonical events first. */
export function createOtlpTransport(options: OtlpSinkOptions,
  fail: ConfigurationFailure = otlpConfigurationFailure, timeoutName = 'timeoutMs'): EventSink {
  const config = configuration(options, fail, timeoutName);
  return async (events: readonly AnalyticsEvent[]) => {
    if (events.length === 0) return;
    let body: string;
    try { body = JSON.stringify(encodeOtlpJson(events)); }
    catch { throw deliveryError(false); }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      // Native fetch settles when aborted. A custom fetch that ignores abort
      // remains outstanding, allowing the SDK to retain its no-overlap guard.
      const response = await config.fetch(config.endpoint, {
        method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${config.writeKey}` },
        body,
      });
      if (response.status !== 200) {
        const retryable = RETRYABLE_STATUS.has(response.status);
        const retryAfterMs = retryable ? retryAfter(response.headers.get('retry-after')) : 0;
        cancel(response);
        throw deliveryError(retryable, retryAfterMs, response.status);
      }
      await acknowledgement(response);
    } catch (error) {
      if (getOtlpFailure(error)) throw error;
      // Network failures, including aborts, may have committed remotely. Retry
      // with unchanged event IDs and let canonical storage deduplicate them.
      throw deliveryError(true);
    } finally { clearTimeout(timer); }
  };
}
