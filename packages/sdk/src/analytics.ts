import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { builtInAliases, DEFAULT_CLIENTS } from './clients.js';
import { createOtlpTransport, getOtlpFailure, otlpLogsUrl, type ConfigurationFailure, type OtlpSinkOptions } from './otlp.js';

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
  /** A verified subject, or a plain user ID (issuer: the project, type: user). */
  subject?: Subject | string;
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

/**
 * Delivery and configuration signals. They never contain submitted values,
 * identities, tool names, or response bodies: only a code, an event count, and
 * an HTTP status where one was received.
 */
export type DiagnosticCode =
  | 'authentication_failed' // HTTP 401: check the write key.
  | 'project_rejected' // HTTP 403: the receiver is configured for another project.
  | 'delivery_rejected' // Another permanent rejection; the batch was discarded.
  | 'delivery_failed' // The queue lifetime, or maxRetries when set, was exhausted.
  | 'queue_full' // The bounded queue had no room.
  | 'unknown_tool' // A tool name outside `tools` was recorded as __unknown_tool__.
  | 'unknown_client' // A client label outside `clients` was recorded as unknown.
  | 'invalid_context' // A context resolver failed or returned invalid data; the event was dropped.
  | 'identity_unavailable' // No identity secret; subject and operation hashes were omitted.
  | 'closed'; // Telemetry after close, or events still queued when close ended.

export interface Diagnostic {
  readonly code: DiagnosticCode;
  readonly events: number;
  readonly status?: number;
}

/** Context, or a resolver for it. A resolver may be async; it runs while the handler executes. */
export type ContextInput = EventContext | (() => EventContext | undefined | Promise<EventContext | undefined>);

interface AnalyticsOptions {
  /** Falls back to the project in the connection string, then MCP_ANALYTICS_PROJECT_ID. */
  projectId?: string;
  /** Falls back to MCP_ANALYTICS_SERVER_ID, then `default`. Set it when one project has several servers. */
  serverId?: string;
  /** Falls back to MCP_ANALYTICS_ENVIRONMENT, then NODE_ENV, then `production`. */
  environment?: string;
  /**
   * Falls back to MCP_ANALYTICS_IDENTITY_SECRET. Without a secret, subject and
   * operation hashes are omitted and `identity_unavailable` is reported.
   */
  identitySecret?: string;
  identityKeyVersion?: string;
  /** Tool aliases; `observe()` adds registered tools automatically. */
  tools?: readonly string[];
  /**
   * Client labels to record. Defaults to DEFAULT_CLIENTS. A configured label
   * that matches a built-in family keeps that family's reported names.
   */
  clients?: readonly string[];
  /** Maps observed client names (matched ignoring case) to configured clients; overrides built-in names. */
  clientAliases?: Readonly<Record<string, string>>;
  sources?: readonly string[];
  maxQueueEvents?: number;
  maxQueueBytes?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  /** Caps the retries per event. Unset, retries continue until maxRetryAgeMs. */
  maxRetries?: number;
  /** The first retry delay; later delays double, up to 5 seconds or this value if larger. */
  retryDelayMs?: number;
  /** How long an event may stay queued, including retries, before it is dropped. */
  maxRetryAgeMs?: number;
  sinkTimeoutMs?: number;
  flushTimeoutMs?: number;
  now?: () => Date;
  /**
   * Receives delivery and configuration diagnostics asynchronously. Errors it
   * throws are ignored. Without it, the SDK emits one process warning per
   * configuration-class code; pass `() => {}` to silence them.
   */
  onDiagnostic?: (diagnostic: Diagnostic) => void;
  /**
   * Prints one stderr line per recorded event (kind, tool, outcome, duration,
   * client, and a hash prefix or `-` for the user), per delivery result, and
   * per failed attempt that will be retried.
   * Never prints arguments, results, or identities. Falls back to MCP_ANALYTICS_DEBUG.
   */
  debug?: boolean;
  /** Replaces process.env for the MCP_ANALYTICS_* fallbacks, mainly in tests. */
  env?: Readonly<Record<string, string | undefined>>;
}

export type AnalyticsConfig = AnalyticsOptions & (
  | {
    /**
     * Connection string `https://<write-key>@<host>[:port][/base-path]/<project-id>`,
     * which supplies the endpoint, write key, and project. Falls back to
     * MCP_ANALYTICS_URL. Explicit endpoint, writeKey, and projectId options win.
     */
    url?: string;
    /** OTLP logs URL or base URL; `/v1/logs` is appended unless present. Falls back to the connection string, then MCP_ANALYTICS_ENDPOINT. */
    endpoint?: string;
    /** Falls back to the connection string, then MCP_ANALYTICS_WRITE_KEY. */
    writeKey?: string;
    requestTimeoutMs?: number;
    sink?: never;
  }
  | { sink: EventSink; url?: never; endpoint?: never; writeKey?: never; requestTimeoutMs?: never }
);

function validatedSink(transport: EventSink): EventSink {
  return async (events) => {
    const canonical = Object.freeze(events.map(validateEvent));
    await transport(canonical);
  };
}

/** Standard OTLP export, also available as an explicit sink for advanced use. */
export function createOtlpSink(options: OtlpSinkOptions): EventSink {
  return validatedSink(createOtlpTransport(options));
}

export interface AnalyticsStats {
  queued: number;
  queuedBytes: number;
  sent: number;
  dropped: number;
  retries: number;
  sinkErrors: number;
  /** Tool names outside the `tools` allowlist, recorded as __unknown_tool__. */
  unknownTools: number;
  /** Client labels outside the `clients` allowlist, recorded as unknown. */
  unknownClients: number;
}

export interface FlushOptions {
  timeoutMs?: number;
}

export interface Analytics {
  observeTool<T>(toolName: string, handler: () => T | Promise<T>, context?: ContextInput): Promise<T>;
  recordMilestone(kind: 'authorization' | 'value_completed', context?: ContextInput, options?: { toolName?: string }): void;
  /**
   * Adds static tool aliases to the allowlist, for example at registration.
   * Never pass names received from clients.
   */
  allowTools(names: readonly string[]): void;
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

const ALIAS_RULE = 'must be 1-64 ASCII letters, digits, underscores, dots, or hyphens, starting with a letter, digit, or underscore';
const INTEGER_LIMIT = 2_147_483_647;
const MAX_TOOLS = 1000;
const MAX_CLIENT_LABEL = 256;
// Retry delays stop doubling here, so attempts keep coming through the queue
// lifetime and a receiver that returns is reached within a few seconds.
const MAX_RETRY_DELAY_MS = 5000;

// Messages name the field and its rule only, never the configured value.
const configurationFailure: ConfigurationFailure = (problem) => {
  throw new TypeError(`Invalid analytics configuration: ${problem}`);
};

type Environment = Readonly<Record<string, string | undefined>>;

/** An explicit option wins; an empty environment variable counts as unset. */
function fromEnvironment(value: unknown, env: Environment, name: string, variable: string): { value: unknown; label: string } {
  if (value !== undefined) return { value, label: name };
  const fallback = env[variable];
  return fallback === undefined || fallback === '' ? { value: undefined, label: name } : { value: fallback, label: variable };
}

function optionalAlias(value: unknown, env: Environment, name: string, variable: string): string | undefined {
  const option = fromEnvironment(value, env, name, variable);
  return option.value === undefined ? undefined : aliasOption(option.label, option.value);
}

function aliasOption(name: string, value: unknown): string {
  if (!isSlug(value)) configurationFailure(`${name} ${ALIAS_RULE}`);
  return value;
}

/** Common spellings of an enabled flag; anything else, including unset, is off. */
export function enabledFlag(value: string | undefined): boolean {
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

interface Connection { endpoint: string; writeKey: string; projectId: string }

const CONNECTION_RULE = 'must look like https://<write-key>@<host>[:port][/base-path]/<project-id>, without a password, query, or fragment';

/**
 * Splits a connection string into the OTLP logs endpoint (credentials
 * removed), the write key, and the project. Messages never echo the value.
 */
function parseConnection(label: string, value: unknown): Connection {
  if (typeof value !== 'string' || value.length > 4096) configurationFailure(`${label} ${CONNECTION_RULE}`);
  let url: URL | undefined;
  try { url = new URL(value); } catch { /* reported below */ }
  if (!url || !['https:', 'http:'].includes(url.protocol) || !url.username || url.password || url.search || url.hash) {
    return configurationFailure(`${label} ${CONNECTION_RULE}`);
  }
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
  const project = segments.pop();
  if (project === undefined) configurationFailure(`${label} ${CONNECTION_RULE}`);
  let projectId: string;
  let writeKey: string;
  try {
    projectId = decodeURIComponent(project);
    writeKey = decodeURIComponent(url.username);
  } catch { return configurationFailure(`${label} ${CONNECTION_RULE}`); }
  if (!isSlug(projectId)) configurationFailure(`${label} project ID ${ALIAS_RULE}`);
  const basePath = segments.length === 0 ? '' : `/${segments.join('/')}`;
  return { endpoint: `${url.protocol}//${url.host}${basePath}/v1/logs`, writeKey, projectId };
}

function integerOption(name: string, value: number | undefined, fallback: number, min: number): number {
  const actual = value ?? fallback;
  if (!Number.isSafeInteger(actual) || actual < min || actual > INTEGER_LIMIT) {
    configurationFailure(`${name} must be an integer from ${min} to ${INTEGER_LIMIT}`);
  }
  return actual;
}

function configuredList(name: string, value: readonly string[] | undefined): readonly string[] {
  if (value !== undefined && (!Array.isArray(value) || value.length > MAX_TOOLS)) {
    configurationFailure(`${name} must be an array of at most ${MAX_TOOLS} aliases`);
  }
  const values = value ?? [];
  values.forEach((item, index) => { if (!isSlug(item)) configurationFailure(`${name}[${index}] ${ALIAS_RULE}`); });
  return values;
}

function secretOption(name: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') configurationFailure(`${name} must be a string of at least 32 bytes`);
  const bytes = Buffer.byteLength(value);
  if (bytes < 32) configurationFailure(`${name} must contain at least 32 bytes`);
  if (bytes > 4096) configurationFailure(`${name} must contain at most 4096 bytes`);
  return value;
}

/** Case-insensitive lookup from observed client names to configured client aliases. */
function clientLookup(clients: readonly string[], aliases: unknown): Map<string, string> {
  const lookup = new Map<string, string>();
  clients.forEach((client, index) => {
    const key = client.toLowerCase();
    if (lookup.has(key)) configurationFailure(`clients[${index}] duplicates another client when compared ignoring case`);
    lookup.set(key, client);
  });
  // Built-in reported names never shadow a configured client, and explicit
  // aliases may override them.
  const builtIn = new Set<string>();
  for (const client of clients) {
    for (const name of builtInAliases(client)) {
      const key = name.toLowerCase();
      if (!lookup.has(key)) {
        lookup.set(key, client);
        builtIn.add(key);
      }
    }
  }
  if (aliases === undefined) return lookup;
  if (aliases === null || typeof aliases !== 'object' || Array.isArray(aliases)) configurationFailure('clientAliases must be an object');
  Object.entries(aliases).forEach(([name, target], index) => {
    if (name.length === 0 || name.length > MAX_CLIENT_LABEL) configurationFailure(`clientAliases entry ${index} must have a name of 1-${MAX_CLIENT_LABEL} characters`);
    if (typeof target !== 'string' || !clients.includes(target)) configurationFailure(`clientAliases entry ${index} must map to a configured client`);
    const key = name.toLowerCase();
    const existing = lookup.get(key);
    if (existing !== undefined && existing !== target && !builtIn.has(key)) configurationFailure(`clientAliases entry ${index} conflicts with another client or alias when compared ignoring case`);
    builtIn.delete(key);
    lookup.set(key, target);
  });
  return lookup;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function';
}

// Configuration-class codes warn once per instance when no callback is set.
// Transient delivery failures do not warn.
const WARNINGS: Partial<Record<DiagnosticCode, string>> = {
  authentication_failed: 'the analytics receiver rejected the write key (HTTP 401). Check the write key in MCP_ANALYTICS_URL against the receiver MCP_ANALYTICS_WRITE_KEY.',
  project_rejected: 'the analytics receiver rejected the project (HTTP 403). Check the project in MCP_ANALYTICS_URL against the receiver MCP_ANALYTICS_PROJECT_ID.',
  delivery_rejected: 'the analytics receiver permanently rejected a batch, which was discarded. Check the endpoint and the receiver logs.',
  unknown_tool: 'a tool name is not in the tools allowlist; it was recorded as __unknown_tool__.',
  invalid_context: 'an event context was invalid or its resolver failed; the event was dropped.',
  identity_unavailable: 'identitySecret is not configured; subject and operation hashes were omitted.',
};

function warningCode(code: DiagnosticCode): string {
  return `MCP_ANALYTICS_${code.toUpperCase()}`;
}

/** Marks a failure of customer context resolution, not of the SDK itself. */
class ContextFailure extends Error {}

/** An observation whose context may still be resolving. */
interface Pending {
  occurredAt: string;
  context: EventContext | undefined | Promise<EventContext | undefined>;
}

/**
 * Copies the supported context fields once, so later changes to the caller's
 * objects cannot alter the event. Accessor errors surface as context failures.
 */
function snapshot(value: unknown): EventContext | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') throw new ContextFailure();
  try {
    const { subject, clientApplication, sourceTag, operationId } = value as EventContext;
    const copy: EventContext = {};
    if (typeof subject === 'string') copy.subject = subject;
    else if (subject !== undefined) {
      if (subject === null || typeof subject !== 'object') throw new Error();
      const { issuer, tenant, id, type } = subject;
      copy.subject = { issuer, id };
      if (tenant !== undefined) copy.subject.tenant = tenant;
      if (type !== undefined) copy.subject.type = type;
    }
    if (clientApplication !== undefined) copy.clientApplication = clientApplication;
    if (sourceTag !== undefined) copy.sourceTag = sourceTag;
    if (operationId !== undefined) copy.operationId = operationId;
    return copy;
  } catch { throw new ContextFailure(); }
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

function outcomeOf(result: unknown): Outcome {
  if (result !== null && typeof result === 'object') {
    const candidate = result as { isError?: unknown; resultType?: unknown };
    if (candidate.isError === true) return 'tool_error';
    if (candidate.resultType === 'input_required') return 'input_required';
  }
  return 'ok';
}

/** Writes one diagnostic line to stderr, which stdio MCP servers keep free of protocol messages. */
export function debugLine(text: string): void {
  try { process.stderr.write(`mcp-analytics: ${text}\n`); } catch { /* output must never affect telemetry or tools */ }
}

/** Metadata only: the kind, tool alias, outcome, duration, client label, and a subject-hash prefix. */
function describeEvent(event: AnalyticsEvent): string {
  const parts: string[] = [event.kind];
  if (event.toolName !== undefined) parts.push(event.toolName);
  if (event.outcome !== undefined) parts.push(event.outcome);
  if (event.durationMs !== undefined) parts.push(`${event.durationMs.toFixed(1)} ms`);
  parts.push(`client=${event.clientApplication ?? 'unknown'}`);
  if (event.sourceTag !== undefined) parts.push(`source=${event.sourceTag}`);
  parts.push(`user=${event.subjectHash === undefined ? '-' : event.subjectHash.slice(0, 12)}`);
  return parts.join(' ');
}

interface InstanceInfo {
  readonly projectId: string;
  readonly serverId: string;
  readonly environment: string;
  readonly identity: boolean;
  /** The resolved OTLP delivery; absent with a custom sink. */
  readonly delivery?: { readonly endpoint: string; readonly writeKey: string };
}

const instances = new WeakMap<Analytics, InstanceInfo>();

/** @internal The project and whether identity hashing is enabled, for instances made by createAnalytics. */
export function instanceInfo(analytics: Analytics): InstanceInfo | undefined {
  return instances.get(analytics);
}

export function createAnalytics(config: AnalyticsConfig = {}): Analytics {
  if (config === null || typeof config !== 'object') configurationFailure('options must be an object');
  if (config.env !== undefined && (config.env === null || typeof config.env !== 'object')) configurationFailure('env must be an object');
  const env: Environment = config.env ?? process.env;
  // The connection string supplies the endpoint, write key, and project. With
  // a custom sink it is not read from the environment at all.
  const custom = config.sink !== undefined;
  if (custom && (config.url !== undefined || config.endpoint !== undefined || config.writeKey !== undefined || config.requestTimeoutMs !== undefined)) {
    configurationFailure('sink cannot be combined with url, endpoint, writeKey, or requestTimeoutMs');
  }
  const url = custom ? { value: undefined, label: 'url' } : fromEnvironment(config.url, env, 'url', 'MCP_ANALYTICS_URL');
  const connection = url.value === undefined ? undefined : parseConnection(url.label, url.value);
  const endpoint = config.endpoint !== undefined || connection === undefined
    ? fromEnvironment(config.endpoint, env, 'endpoint', 'MCP_ANALYTICS_ENDPOINT')
    : { value: connection.endpoint, label: `${url.label} endpoint` };
  const writeKey = config.writeKey !== undefined || connection === undefined
    ? fromEnvironment(config.writeKey, env, 'writeKey', 'MCP_ANALYTICS_WRITE_KEY')
    : { value: connection.writeKey, label: `${url.label} write key` };
  if (!custom && endpoint.value === undefined && writeKey.value === undefined) {
    configurationFailure('MCP_ANALYTICS_URL is not set (or pass url, or endpoint and writeKey)');
  }
  const projectId = config.projectId === undefined && connection !== undefined ? connection.projectId
    : optionalAlias(config.projectId, env, 'projectId', 'MCP_ANALYTICS_PROJECT_ID')
      ?? configurationFailure(`projectId is required (set ${custom ? '' : 'MCP_ANALYTICS_URL, '}the option, or MCP_ANALYTICS_PROJECT_ID)`);
  const serverId = optionalAlias(config.serverId, env, 'serverId', 'MCP_ANALYTICS_SERVER_ID') ?? 'default';
  const environment = optionalAlias(config.environment, env, 'environment', 'MCP_ANALYTICS_ENVIRONMENT')
    ?? optionalAlias(undefined, env, 'environment', 'NODE_ENV') ?? 'production';
  if (config.debug !== undefined && typeof config.debug !== 'boolean') configurationFailure('debug must be a boolean');
  const debug = config.debug ?? enabledFlag(env.MCP_ANALYTICS_DEBUG);
  const secret = fromEnvironment(config.identitySecret, env, 'identitySecret', 'MCP_ANALYTICS_IDENTITY_SECRET');
  const identitySecret = secretOption(secret.label, secret.value);
  const identityKeyVersion = aliasOption('identityKeyVersion', config.identityKeyVersion ?? 'v1');
  if (config.now !== undefined && typeof config.now !== 'function') configurationFailure('now must be a function');
  if (config.onDiagnostic !== undefined && typeof config.onDiagnostic !== 'function') configurationFailure('onDiagnostic must be a function');
  const tools = new Set(configuredList('tools', config.tools));
  const clients = clientLookup(config.clients === undefined ? DEFAULT_CLIENTS : configuredList('clients', config.clients), config.clientAliases);
  const sources = new Set(configuredList('sources', config.sources));
  const maxQueueEvents = integerOption('maxQueueEvents', config.maxQueueEvents, 1000, 1);
  const maxQueueBytes = integerOption('maxQueueBytes', config.maxQueueBytes, 1_048_576, 1);
  const batchSize = Math.min(integerOption('batchSize', config.batchSize, 100, 1), maxQueueEvents);
  const flushIntervalMs = integerOption('flushIntervalMs', config.flushIntervalMs, 1000, 0);
  // Unset, only the queue lifetime ends retries, so a receiver restart or a
  // short database outage does not drop events after a few fast attempts.
  const maxRetries = config.maxRetries === undefined ? Number.POSITIVE_INFINITY
    : integerOption('maxRetries', config.maxRetries, 0, 0);
  const retryDelayMs = integerOption('retryDelayMs', config.retryDelayMs, 100, 1);
  const maxRetryAgeMs = integerOption('maxRetryAgeMs', config.maxRetryAgeMs, 30_000, 1);
  const sinkTimeoutMs = integerOption('sinkTimeoutMs', config.sinkTimeoutMs, 2000, 1);
  const flushTimeoutMs = integerOption('flushTimeoutMs', config.flushTimeoutMs, 5000, 1);
  let sink: EventSink;
  let delivery: { endpoint: string; writeKey: string } | undefined;
  if (config.sink !== undefined) {
    if (typeof config.sink !== 'function') configurationFailure('sink must be a function');
    sink = config.sink;
  } else {
    if (endpoint.value === undefined) configurationFailure('endpoint is required unless sink is supplied (set MCP_ANALYTICS_URL, the option, or MCP_ANALYTICS_ENDPOINT)');
    if (writeKey.value === undefined) configurationFailure('writeKey is required unless sink is supplied (set MCP_ANALYTICS_URL, the option, or MCP_ANALYTICS_WRITE_KEY)');
    const timeoutMs = integerOption('requestTimeoutMs', config.requestTimeoutMs, sinkTimeoutMs, 1);
    // Rule messages name the environment variable when the value came from one.
    const fail: ConfigurationFailure = problem => configurationFailure(problem
      .replace(/^endpoint /, `${endpoint.label} `).replace(/^writeKey /, `${writeKey.label} `));
    // Queued events were validated and frozen at enqueue, so the internal
    // transport sends them without validating each one again.
    sink = createOtlpTransport({ endpoint: endpoint.value as string, writeKey: writeKey.value as string, timeoutMs }, fail, 'requestTimeoutMs');
    delivery = { endpoint: otlpLogsUrl(endpoint.value as string), writeKey: writeKey.value as string };
  }
  const now = config.now ?? (() => new Date());
  const onDiagnostic = config.onDiagnostic;
  const counts = { sent: 0, dropped: 0, retries: 0, sinkErrors: 0, unknownTools: 0, unknownClients: 0 };
  const warned = new Set<DiagnosticCode>();
  let queue: Entry[] = [];
  let queueBytes = 0;
  let accepting = true;
  let activeSink: SinkAttempt | undefined;
  let activePump: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  // A flush sends events queued up to its latest call. Under continuous load,
  // later arrivals wait for the next flush and form full batches instead of a
  // stream of tiny requests.
  let flushCutoff = 0;

  function diagnose(code: DiagnosticCode, events: number, status?: number): void {
    if (events <= 0) return;
    if (debug) debugLine(`${code} (${events} event${events === 1 ? '' : 's'}${status === undefined ? '' : `, HTTP ${status}`})`);
    if (onDiagnostic) {
      const diagnostic: Diagnostic = Object.freeze(status === undefined ? { code, events } : { code, events, status });
      // Deliver outside the SDK's own state changes and the caller's tool path.
      queueMicrotask(() => { try { onDiagnostic(diagnostic); } catch { /* callback errors never affect telemetry */ } });
      return;
    }
    const message = WARNINGS[code];
    if (message === undefined || warned.has(code)) return;
    warned.add(code);
    try {
      process.emitWarning(`MCP analytics: ${message} Later ${code} diagnostics from this instance are not repeated; pass onDiagnostic to handle or silence them.`,
        { type: 'McpAnalyticsWarning', code: warningCode(code) });
    } catch { /* a warning must never affect telemetry or tools */ }
  }

  function drop(code: DiagnosticCode, events = 1, status?: number): void {
    counts.dropped += events;
    diagnose(code, events, status);
  }

  function remove(entries: readonly Entry[], reason: 'sent' | 'dropped'): number {
    if (entries.length === 0) return 0;
    const selected = new Set(entries);
    let removed = 0;
    queue = queue.filter((entry) => {
      if (!selected.has(entry)) return true;
      queueBytes -= entry.bytes;
      counts[reason] += 1;
      removed += 1;
      return false;
    });
    return removed;
  }

  function expire(): void {
    // Entries keep their insertion order and original queuedAt, so the oldest
    // is first and an unexpired head means nothing has expired.
    const head = queue[0];
    if (head === undefined) return;
    const time = performance.now();
    if (time - head.queuedAt < maxRetryAgeMs) return;
    let count = 1;
    while (count < queue.length && time - queue[count]!.queuedAt >= maxRetryAgeMs) count += 1;
    for (const entry of queue.splice(0, count)) queueBytes -= entry.bytes;
    drop('delivery_failed', count);
  }

  function enqueue(event: AnalyticsEvent): void {
    expire();
    if (!accepting) { drop('closed'); return; }
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (queue.length >= maxQueueEvents || bytes > maxQueueBytes - queueBytes) {
      drop('queue_full');
      return;
    }
    const time = performance.now();
    queue.push({ event, bytes, queuedAt: time, nextAttemptAt: time, attempts: 0 });
    queueBytes += bytes;
    if (debug) debugLine(describeEvent(event));
  }

  /** Captures the time and starts context resolution; async resolvers run concurrently with the handler. */
  function begin(context: ContextInput | undefined): Pending {
    let resolved: unknown;
    let pendingContext: Pending['context'];
    try {
      resolved = typeof context === 'function' ? context() : context;
      if (isThenable(resolved)) {
        const promise = Promise.resolve(resolved).then(snapshot);
        promise.catch(() => {}); // Observed by finish(); never an unhandled rejection.
        pendingContext = promise;
      } else pendingContext = snapshot(resolved);
    } catch { throw new ContextFailure(); }
    // A clock failure is an SDK failure, not a context failure.
    return { occurredAt: now().toISOString(), context: pendingContext };
  }

  function buildEvent(kind: EventKind, resolved: EventContext | undefined, occurredAt: string, toolName?: string,
    outcome?: Outcome, durationMs?: number): AnalyticsEvent {
    const event: AnalyticsEvent = {
      schemaVersion: 1, eventId: randomUUID(), projectId, serverId, environment, occurredAt, kind,
      clientApplication: 'unknown',
    };
    const unknownTool = toolName !== undefined && !tools.has(toolName);
    if (toolName !== undefined) event.toolName = unknownTool ? '__unknown_tool__' : toolName;
    if (outcome !== undefined) event.outcome = outcome;
    if (durationMs !== undefined) event.durationMs = durationMs;
    let unknownClient = false;
    let identityUnavailable = false;
    if (resolved !== undefined) {
      try {
        const { subject, clientApplication, sourceTag, operationId } = resolved;
        if (clientApplication !== undefined) {
          const label = typeof clientApplication === 'string' && clientApplication.length <= MAX_CLIENT_LABEL
            ? clientApplication.toLowerCase() : undefined;
          // A name with no exact match falls back to the name without its
          // trailing parenthesized variant (`openai-mcp (Codex)` -> `openai-mcp`),
          // so an exact alias still wins.
          const configured = label === undefined ? undefined
            : clients.get(label) ?? clients.get(label.replace(/\s*\([^()]*\)$/, ''));
          if (configured !== undefined) event.clientApplication = configured;
          // An explicit 'unknown' is an honest answer, not a missing alias.
          else unknownClient = label !== 'unknown';
        }
        if (sourceTag !== undefined && sources.has(sourceTag)) event.sourceTag = sourceTag;
        if (subject !== undefined) {
          if (identitySecret === undefined) identityUnavailable = true;
          else {
            // A plain user ID belongs to the project's own namespace.
            const { issuer, tenant, id, type = 'user' }: Subject = typeof subject === 'string' ? { issuer: projectId, id: subject } : subject;
            const identity: Subject = { issuer, id, type };
            if (tenant !== undefined) identity.tenant = tenant;
            event.subjectHash = hashSubject(identitySecret, projectId, identity);
            event.subjectType = type;
            event.identityKeyVersion = identityKeyVersion;
          }
        }
        if (operationId !== undefined) {
          if (!rawString(operationId)) throw new Error();
          if (identitySecret === undefined) identityUnavailable = true;
          else event.operationHash = createHmac('sha256', identitySecret).update(JSON.stringify(['operation', projectId, operationId])).digest('hex');
        }
      } catch { throw new ContextFailure(); }
    }
    const validated = validateEvent(event);
    // Count allowlist misses only for events that are actually built.
    if (unknownTool) { counts.unknownTools += 1; diagnose('unknown_tool', 1); }
    if (unknownClient) { counts.unknownClients += 1; diagnose('unknown_client', 1); }
    if (identityUnavailable) diagnose('identity_unavailable', 1);
    return validated;
  }

  /** Context failures are diagnosed; clock and validation failures only count as drops. */
  function dropFailedEvent(error: unknown): void {
    if (error instanceof ContextFailure) drop('invalid_context');
    else counts.dropped += 1;
  }

  /** Builds and enqueues the event once its context is available; never blocks the caller. */
  function finish(pending: Pending, kind: EventKind, toolName?: string, outcome?: Outcome, durationMs?: number): void {
    const complete = (resolved: EventContext | undefined) => {
      try { enqueue(buildEvent(kind, resolved, pending.occurredAt, toolName, outcome, durationMs)); }
      catch (error) { dropFailedEvent(error); }
    };
    if (pending.context instanceof Promise) pending.context.then(complete, () => drop('invalid_context'));
    else complete(pending.context);
  }

  function startSink(entries: readonly Entry[]): void {
    for (const entry of entries) entry.attempts += 1;
    if (entries.some((entry) => entry.attempts > 1)) counts.retries += 1;
    const attempt: SinkAttempt = { entries, startedAt: performance.now(), timeoutCounted: false, promise: Promise.resolve() };
    activeSink = attempt;
    const batch = Object.freeze(entries.map((entry) => entry.event));
    attempt.promise = Promise.resolve().then(() => sink(batch)).then(() => {
      const sent = remove(entries, 'sent');
      if (debug && sent > 0) debugLine(`sent ${sent} event${sent === 1 ? '' : 's'}`);
    }, (error: unknown) => {
      if (!attempt.timeoutCounted) counts.sinkErrors += 1;
      const failure = getOtlpFailure(error);
      if (failure?.retryable === false) {
        const removed = remove(entries, 'dropped');
        const code = failure.status === 401 ? 'authentication_failed'
          : failure.status === 403 ? 'project_rejected' : 'delivery_rejected';
        diagnose(code, removed, failure.status);
        return;
      }
      const time = performance.now();
      const exhausted = entries.filter((entry) => entry.attempts > maxRetries || time - entry.queuedAt >= maxRetryAgeMs);
      diagnose('delivery_failed', remove(exhausted, 'dropped'));
      for (const entry of entries) {
        const backoff = Math.min(retryDelayMs * 2 ** Math.min(entry.attempts - 1, 20), Math.max(retryDelayMs, MAX_RETRY_DELAY_MS));
        const remaining = Math.max(0, maxRetryAgeMs - (time - entry.queuedAt));
        entry.nextAttemptAt = time + Math.min(Math.max(backoff, failure?.retryAfterMs ?? 0), remaining);
      }
      // Retries can last the whole queue lifetime, so debug output shows them
      // instead of staying silent until delivery succeeds or gives up.
      if (debug) {
        const queued = new Set(queue);
        const retrying = entries.filter((entry) => queued.has(entry)).length;
        const reason = failure?.status !== undefined ? `HTTP ${failure.status}` : failure ? 'no response' : 'sink error';
        if (retrying > 0) debugLine(`retrying ${retrying} event${retrying === 1 ? '' : 's'} (${reason})`);
      }
    }).finally(() => {
      if (activeSink === attempt) activeSink = undefined;
    });
  }

  /** Entries covered by the current flush; the queue is ordered by queuedAt. */
  function flushable(): Entry[] {
    let count = 0;
    while (count < queue.length && queue[count]!.queuedAt <= flushCutoff) count += 1;
    return queue.slice(0, count);
  }

  async function pump(deadline: number): Promise<void> {
    while (performance.now() < deadline) {
      expire();
      if (queue.length === 0 || queue[0]!.queuedAt > flushCutoff) return;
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
      const eligible = flushable();
      const ready = eligible.filter((entry) => entry.nextAttemptAt <= time).slice(0, batchSize);
      if (ready.length > 0) {
        startSink(ready);
        continue;
      }
      const next = Math.min(...eligible.map((entry) => entry.nextAttemptAt));
      await sleep(Math.max(1, Math.min(next - time, deadline - time)));
    }
  }

  async function flush(options: FlushOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? flushTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return;
    const deadline = performance.now() + Math.min(timeoutMs, 2_147_483_647);
    flushCutoff = performance.now();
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

  const instance: Analytics = {
    async observeTool<T>(toolName: string, handler: () => T | Promise<T>, context?: ContextInput): Promise<T> {
      let pending: Pending | undefined;
      try {
        if (accepting) pending = begin(context);
        else drop('closed');
      } catch (error) {
        dropFailedEvent(error);
      }
      const started = performance.now();
      let result: T;
      try {
        result = await handler();
      } catch (error) {
        if (pending) finish(pending, 'tool_call', toolName, 'exception', Math.max(0, performance.now() - started));
        throw error;
      }
      if (pending) {
        const durationMs = Math.max(0, performance.now() - started);
        let outcome: Outcome | undefined;
        try { outcome = outcomeOf(result); } catch { counts.dropped += 1; }
        if (outcome !== undefined) finish(pending, 'tool_call', toolName, outcome, durationMs);
      }
      return result;
    },
    recordMilestone(kind, context, options = {}): void {
      try {
        if (kind !== 'authorization' && kind !== 'value_completed') throw new Error();
        if (!accepting) { drop('closed'); return; }
        finish(begin(context), kind, options.toolName);
      } catch (error) { dropFailedEvent(error); }
    },
    allowTools(names): void {
      if (!Array.isArray(names)) configurationFailure('allowTools expects an array of tool aliases');
      names.forEach((name, index) => { if (!isSlug(name)) configurationFailure(`tool name ${index} ${ALIAS_RULE}`); });
      const added = names.filter((name) => !tools.has(name));
      if (tools.size + new Set(added).size > MAX_TOOLS) configurationFailure(`tools must contain at most ${MAX_TOOLS} aliases`);
      for (const name of added) tools.add(name);
    },
    flush,
    close(options = {}): Promise<void> {
      if (!closePromise) {
        accepting = false;
        if (timer) clearInterval(timer);
        closePromise = flush(options).finally(() => { diagnose('closed', remove([...queue], 'dropped')); });
      }
      return closePromise;
    },
    getStats(): AnalyticsStats {
      expire();
      return { queued: queue.length, queuedBytes: queueBytes, ...counts };
    },
  };
  instances.set(instance, Object.freeze({ projectId, serverId, environment, identity: identitySecret !== undefined,
    ...(delivery === undefined ? {} : { delivery: Object.freeze(delivery) }) }));
  return instance;
}
