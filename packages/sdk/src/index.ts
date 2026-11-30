import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createOtlpTransport, getOtlpFailure, type OtlpSinkOptions } from './otlp.js';

export type { OtlpSinkOptions } from './otlp.js';

export type SubjectType = 'user' | 'account' | 'service';
export type Outcome = 'ok' | 'tool_error' | 'exception' | 'input_required';
export type EventKind = 'tool_call' | 'authorization' | 'value_completed';

export interface Subject {
  issuer: string;
  tenant?: string;
  id: string;
  type?: SubjectType;
}

export interface EventContext {
  subject?: Subject;
  clientApplication?: string;
  sourceTag?: string;
  operationId?: string;
}

export interface AnalyticsEvent {
  schemaVersion: 1;
  eventId: string;
  projectId: string;
  serverId: string;
  environment: string;
  occurredAt: string;
  kind: EventKind;
  toolName?: string;
  outcome?: Outcome;
  durationMs?: number;
  subjectHash?: string;
  identityKeyVersion?: string;
  subjectType?: SubjectType;
  clientApplication?: string;
  sourceTag?: string;
  operationHash?: string;
}

export type EventSink = (events: readonly AnalyticsEvent[]) => Promise<void>;

interface AnalyticsOptions {
  projectId: string;
  serverId: string;
  environment: string;
  identitySecret: string;
  identityKeyVersion?: string;
  tools: readonly string[];
  clients?: readonly string[];
  sources?: readonly string[];
  maxQueueEvents?: number;
  maxQueueBytes?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  maxRetryAgeMs?: number;
  sinkTimeoutMs?: number;
  flushTimeoutMs?: number;
  now?: () => Date;
}

export type AnalyticsConfig = AnalyticsOptions & (
  | { endpoint: string; writeKey: string; requestTimeoutMs?: number; sink?: never }
  | { sink: EventSink; endpoint?: never; writeKey?: never; requestTimeoutMs?: never }
);

/** Standard OTLP export, also available as an explicit sink for advanced use. */
export function createOtlpSink(options: OtlpSinkOptions): EventSink {
  const transport = createOtlpTransport(options);
  return async (events) => {
    const canonical = Object.freeze(events.map(validateEvent));
    await transport(canonical);
  };
}

export interface AnalyticsStats {
  queued: number;
  queuedBytes: number;
  sent: number;
  dropped: number;
  retries: number;
  sinkErrors: number;
}

export interface FlushOptions {
  timeoutMs?: number;
}

export interface Analytics {
  observeTool<T>(toolName: string, handler: () => T | Promise<T>, context?: EventContext | (() => EventContext)): Promise<T>;
  recordMilestone(kind: 'authorization' | 'value_completed', context?: EventContext | (() => EventContext), options?: { toolName?: string }): void;
  flush(options?: FlushOptions): Promise<void>;
  close(options?: FlushOptions): Promise<void>;
  getStats(): AnalyticsStats;
}

const SLUG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const OUTCOMES = new Set<unknown>(['ok', 'tool_error', 'exception', 'input_required']);
const KINDS = new Set<unknown>(['tool_call', 'authorization', 'value_completed']);
const SUBJECT_TYPES = new Set<unknown>(['user', 'account', 'service']);
const EVENT_KEYS = new Set([
  'schemaVersion', 'eventId', 'projectId', 'serverId', 'environment', 'occurredAt', 'kind',
  'toolName', 'outcome', 'durationMs', 'subjectHash', 'identityKeyVersion', 'subjectType',
  'clientApplication', 'sourceTag', 'operationHash',
]);

function invalidEvent(): never {
  throw new TypeError('Invalid analytics event');
}

function isSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG.test(value);
}

function rawString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 4096;
}

function validSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && Buffer.byteLength(secret) >= 32 && Buffer.byteLength(secret) <= 4096;
}

/** Returns a detached, immutable allowlisted event; rejection messages never echo data. */
export function validateEvent(value: unknown): AnalyticsEvent {
  try {
    if (value === null || typeof value !== 'object') return invalidEvent();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return invalidEvent();
    const record: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !EVENT_KEYS.has(key)) return invalidEvent();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) return invalidEvent();
      if (descriptor.value !== undefined) record[key] = descriptor.value;
    }
    if (record.schemaVersion !== 1 || typeof record.eventId !== 'string' || !UUID.test(record.eventId)) return invalidEvent();
    if (!isSlug(record.projectId) || !isSlug(record.serverId) || !isSlug(record.environment)) return invalidEvent();
    if (typeof record.occurredAt !== 'string' || new Date(record.occurredAt).toISOString() !== record.occurredAt) return invalidEvent();
    if (!KINDS.has(record.kind)) return invalidEvent();
    for (const key of ['toolName', 'identityKeyVersion', 'clientApplication', 'sourceTag']) {
      if (record[key] !== undefined && !isSlug(record[key])) return invalidEvent();
    }
    for (const key of ['subjectHash', 'operationHash']) {
      if (record[key] !== undefined && (typeof record[key] !== 'string' || !HASH.test(record[key] as string))) return invalidEvent();
    }
    if (record.subjectType !== undefined && !SUBJECT_TYPES.has(record.subjectType)) return invalidEvent();
    const identityFields = ['subjectHash', 'identityKeyVersion', 'subjectType'].filter((key) => record[key] !== undefined).length;
    if (identityFields !== 0 && identityFields !== 3) return invalidEvent();
    if (record.outcome !== undefined && !OUTCOMES.has(record.outcome)) return invalidEvent();
    if (record.durationMs !== undefined && (typeof record.durationMs !== 'number' || !Number.isFinite(record.durationMs) || record.durationMs < 0 || record.durationMs > Number.MAX_SAFE_INTEGER)) return invalidEvent();
    if (record.kind === 'tool_call') {
      if (record.toolName === undefined || record.outcome === undefined || record.durationMs === undefined) return invalidEvent();
    } else if (record.outcome !== undefined || record.durationMs !== undefined) return invalidEvent();
    return Object.freeze(record) as unknown as AnalyticsEvent;
  } catch {
    return invalidEvent();
  }
}

/** The tuple is hashed locally; the secret and original subject never enter an event. */
export function hashSubject(secret: string, projectId: string, subject: Subject): string {
  try {
    if (!validSecret(secret) || !isSlug(projectId) || !subject || typeof subject !== 'object') throw new Error();
    const { issuer, tenant, id, type = 'user' } = subject;
    if (!rawString(issuer) || !rawString(id) || (tenant !== undefined && !rawString(tenant)) || !SUBJECT_TYPES.has(type)) throw new Error();
    return createHmac('sha256', secret).update(JSON.stringify(['subject', projectId, type, issuer, tenant ?? null, id])).digest('hex');
  } catch {
    throw new TypeError('Invalid subject configuration');
  }
}

interface Entry {
  event: AnalyticsEvent;
  bytes: number;
  queuedAt: number;
  nextAttemptAt: number;
  attempts: number;
}

interface SinkAttempt {
  promise: Promise<void>;
  entries: readonly Entry[];
  startedAt: number;
  timeoutCounted: boolean;
}

function integerOption(value: number | undefined, fallback: number, min: number): number {
  const actual = value ?? fallback;
  if (!Number.isSafeInteger(actual) || actual < min || actual > 2_147_483_647) throw new TypeError('Invalid analytics configuration');
  return actual;
}

function configuredSet(value: readonly string[] | undefined): Set<string> {
  if (value !== undefined && !Array.isArray(value)) throw new TypeError('Invalid analytics configuration');
  const values = value ?? [];
  if (values.length > 1000 || values.some((item) => !isSlug(item))) throw new TypeError('Invalid analytics configuration');
  return new Set(values);
}

function waitFor(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.ceil(timeoutMs));
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    }, () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function sleep(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}

export function createAnalytics(config: AnalyticsConfig): Analytics {
  if (!config || !isSlug(config.projectId) || !isSlug(config.serverId) || !isSlug(config.environment) || !validSecret(config.identitySecret)) throw new TypeError('Invalid analytics configuration');
  const { projectId, serverId, environment, identitySecret } = config;
  const identityKeyVersion = config.identityKeyVersion ?? 'v1';
  if (!isSlug(identityKeyVersion) || (config.now !== undefined && typeof config.now !== 'function')) throw new TypeError('Invalid analytics configuration');
  const tools = configuredSet(config.tools);
  const clients = configuredSet(config.clients);
  const sources = configuredSet(config.sources);
  const maxQueueEvents = integerOption(config.maxQueueEvents, 1000, 1);
  const maxQueueBytes = integerOption(config.maxQueueBytes, 1_048_576, 1);
  const batchSize = Math.min(integerOption(config.batchSize, 100, 1), maxQueueEvents);
  const flushIntervalMs = integerOption(config.flushIntervalMs, 1000, 0);
  const maxRetries = integerOption(config.maxRetries, 3, 0);
  const retryDelayMs = integerOption(config.retryDelayMs, 100, 1);
  const maxRetryAgeMs = integerOption(config.maxRetryAgeMs, 30_000, 1);
  const sinkTimeoutMs = integerOption(config.sinkTimeoutMs, 2000, 1);
  const flushTimeoutMs = integerOption(config.flushTimeoutMs, 5000, 1);
  let sink: EventSink;
  try {
    if (config.sink !== undefined) {
      if (typeof config.sink !== 'function' || config.endpoint !== undefined || config.writeKey !== undefined || config.requestTimeoutMs !== undefined) throw new Error();
      sink = config.sink;
    } else {
      sink = createOtlpSink({ endpoint: config.endpoint, writeKey: config.writeKey,
        timeoutMs: integerOption(config.requestTimeoutMs, sinkTimeoutMs, 1) });
    }
  } catch { throw new TypeError('Invalid analytics configuration'); }
  const now = config.now ?? (() => new Date());
  const counts = { sent: 0, dropped: 0, retries: 0, sinkErrors: 0 };
  let queue: Entry[] = [];
  let queueBytes = 0;
  let accepting = true;
  let activeSink: SinkAttempt | undefined;
  let activePump: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;

  function remove(entries: readonly Entry[], reason: 'sent' | 'dropped'): void {
    const selected = new Set(entries);
    queue = queue.filter((entry) => {
      if (!selected.has(entry)) return true;
      queueBytes -= entry.bytes;
      counts[reason] += 1;
      return false;
    });
  }

  function expire(): void {
    const time = performance.now();
    remove(queue.filter((entry) => time - entry.queuedAt >= maxRetryAgeMs), 'dropped');
  }

  function enqueue(event: AnalyticsEvent): void {
    expire();
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (!accepting || queue.length >= maxQueueEvents || bytes > maxQueueBytes - queueBytes) {
      counts.dropped += 1;
      return;
    }
    const time = performance.now();
    queue.push({ event, bytes, queuedAt: time, nextAttemptAt: time, attempts: 0 });
    queueBytes += bytes;
  }

  function makeEvent(kind: EventKind, context?: EventContext | (() => EventContext), toolName?: string): AnalyticsEvent {
    const resolved = typeof context === 'function' ? context() : context;
    const date = now();
    const event: AnalyticsEvent = {
      schemaVersion: 1,
      eventId: randomUUID(),
      projectId,
      serverId,
      environment,
      occurredAt: date.toISOString(),
      kind,
      clientApplication: 'unknown',
    };
    if (toolName !== undefined) event.toolName = tools.has(toolName) ? toolName : '__unknown_tool__';
    if (resolved !== undefined) {
      if (resolved === null || typeof resolved !== 'object') throw new Error();
      const { subject, clientApplication, sourceTag, operationId } = resolved;
      if (clientApplication !== undefined && clients.has(clientApplication)) event.clientApplication = clientApplication;
      if (sourceTag !== undefined && sources.has(sourceTag)) event.sourceTag = sourceTag;
      if (subject !== undefined) {
        const { issuer, tenant, id, type = 'user' } = subject;
        const identity: Subject = { issuer, id, type };
        if (tenant !== undefined) identity.tenant = tenant;
        event.subjectHash = hashSubject(identitySecret, projectId, identity);
        event.subjectType = type;
        event.identityKeyVersion = identityKeyVersion;
      }
      if (operationId !== undefined) {
        if (!rawString(operationId)) throw new Error();
        event.operationHash = createHmac('sha256', identitySecret).update(JSON.stringify(['operation', projectId, operationId])).digest('hex');
      }
    }
    return event;
  }

  function startSink(entries: readonly Entry[]): void {
    for (const entry of entries) entry.attempts += 1;
    if (entries.some((entry) => entry.attempts > 1)) counts.retries += 1;
    const attempt: SinkAttempt = { entries, startedAt: performance.now(), timeoutCounted: false, promise: Promise.resolve() };
    activeSink = attempt;
    const batch = Object.freeze(entries.map((entry) => entry.event));
    attempt.promise = Promise.resolve().then(() => sink(batch)).then(() => {
      remove(entries, 'sent');
    }, (error: unknown) => {
      if (!attempt.timeoutCounted) counts.sinkErrors += 1;
      const failure = getOtlpFailure(error);
      if (failure?.retryable === false) { remove(entries, 'dropped'); return; }
      const time = performance.now();
      const exhausted = entries.filter((entry) => entry.attempts > maxRetries || time - entry.queuedAt >= maxRetryAgeMs);
      remove(exhausted, 'dropped');
      for (const entry of entries) {
        const backoff = retryDelayMs * 2 ** Math.min(entry.attempts - 1, 20);
        const remaining = Math.max(0, maxRetryAgeMs - (time - entry.queuedAt));
        entry.nextAttemptAt = time + Math.min(Math.max(backoff, failure?.retryAfterMs ?? 0), remaining);
      }
    }).finally(() => {
      if (activeSink === attempt) activeSink = undefined;
    });
  }

  async function pump(deadline: number): Promise<void> {
    while (performance.now() < deadline) {
      expire();
      if (queue.length === 0) return;
      if (activeSink) {
        const attempt = activeSink;
        const sinkDeadline = attempt.startedAt + sinkTimeoutMs;
        const time = performance.now();
        if (time >= sinkDeadline && !attempt.timeoutCounted) {
          counts.sinkErrors += 1;
          attempt.timeoutCounted = true;
        }
        // A timed-out attempt may still acknowledge during a later bounded
        // flush. Give that promise time to settle without starting a new write.
        const waitDeadline = attempt.timeoutCounted ? Math.min(time + sinkTimeoutMs, deadline) : Math.min(sinkDeadline, deadline);
        const completed = await waitFor(attempt.promise, Math.max(0, waitDeadline - time));
        if (!completed) {
          // A caller can stop waiting before a healthy sink's own deadline.
          // Count only an actual sink timeout, across all subsequent flushes.
          if (performance.now() >= sinkDeadline && !attempt.timeoutCounted) {
            counts.sinkErrors += 1;
            attempt.timeoutCounted = true;
          }
          return;
        }
        continue;
      }
      const time = performance.now();
      const ready = queue.filter((entry) => entry.nextAttemptAt <= time).slice(0, batchSize);
      if (ready.length > 0) {
        startSink(ready);
        continue;
      }
      const next = Math.min(...queue.map((entry) => entry.nextAttemptAt));
      await sleep(Math.max(1, Math.min(next - time, deadline - time)));
    }
  }

  async function flush(options: FlushOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? flushTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return;
    const deadline = performance.now() + Math.min(timeoutMs, 2_147_483_647);
    if (!activePump) {
      const task = pump(deadline);
      activePump = task;
      void task.finally(() => {
        if (activePump === task) activePump = undefined;
      }).catch(() => {});
    }
    await waitFor(activePump, Math.max(0, deadline - performance.now()));
  }

  const timer = flushIntervalMs > 0 ? setInterval(() => { void flush().catch(() => {}); }, flushIntervalMs) : undefined;
  timer?.unref();

  return {
    async observeTool<T>(toolName: string, handler: () => T | Promise<T>, context?: EventContext | (() => EventContext)): Promise<T> {
      let event: AnalyticsEvent | undefined;
      try {
        if (accepting) event = makeEvent('tool_call', context, toolName);
        else counts.dropped += 1;
      } catch {
        counts.dropped += 1;
      }
      const started = performance.now();
      let result: T;
      try {
        result = await handler();
      } catch (error) {
        try {
          if (event) enqueue(validateEvent({ ...event, outcome: 'exception', durationMs: Math.max(0, performance.now() - started) }));
        } catch { counts.dropped += 1; }
        throw error;
      }
      try {
        if (event) {
          let outcome: Outcome = 'ok';
          if (result !== null && typeof result === 'object') {
            const candidate = result as { isError?: unknown; resultType?: unknown };
            if (candidate.isError === true) outcome = 'tool_error';
            else if (candidate.resultType === 'input_required') outcome = 'input_required';
          }
          enqueue(validateEvent({ ...event, outcome, durationMs: Math.max(0, performance.now() - started) }));
        }
      } catch { counts.dropped += 1; }
      return result;
    },
    recordMilestone(kind, context, options = {}): void {
      try {
        if (kind !== 'authorization' && kind !== 'value_completed') throw new Error();
        if (!accepting) { counts.dropped += 1; return; }
        enqueue(validateEvent(makeEvent(kind, context, options.toolName)));
      } catch { counts.dropped += 1; }
    },
    flush,
    close(options = {}): Promise<void> {
      if (!closePromise) {
        accepting = false;
        if (timer) clearInterval(timer);
        closePromise = flush(options).finally(() => { remove([...queue], 'dropped'); });
      }
      return closePromise;
    },
    getStats(): AnalyticsStats {
      expire();
      return { queued: queue.length, queuedBytes: queueBytes, ...counts };
    },
  };
}
