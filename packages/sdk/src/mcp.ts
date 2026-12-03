import { createAnalytics, debugLine, enabledFlag, instanceInfo } from './analytics.js';
import type { Analytics, AnalyticsConfig, EventContext, FlushOptions, Subject } from './analytics.js';

/**
 * `observe()` for servers built on the MCP TypeScript SDK, v1
 * (`@modelcontextprotocol/sdk`) and v2 (`@modelcontextprotocol/server`). It
 * has no dependency on either: the types below describe only the parts it uses.
 */

/** Reserved per-request `_meta` key for the self-reported client (MCP 2026-07-28). */
export const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';

interface AuthInfoLike {
  readonly clientId?: string;
  readonly scopes?: readonly string[];
  /** Claims the token verifier chose to expose; `sub` and `iss` are typed as the usual JWT strings. */
  readonly extra?: Readonly<Record<string, unknown>> & { readonly sub?: string; readonly iss?: string };
}

/** The parts of an MCP tool-call context `observe()` reads, in either SDK version. */
export interface McpToolContext {
  /** SDK v2: the request envelope, including per-request `_meta`. */
  readonly mcpReq?: { readonly envelope?: Readonly<Record<string, unknown>> };
  /** SDK v2: verified bearer-token information and the HTTP request. */
  readonly http?: { readonly authInfo?: AuthInfoLike; readonly req?: Request };
  /** SDK v1: verified bearer-token information. */
  readonly authInfo?: AuthInfoLike;
  /** SDK v1: the HTTP request headers, with lowercase names. */
  readonly requestInfo?: { readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>> };
  /** SDK v1: the request's `_meta`. */
  readonly _meta?: Readonly<Record<string, unknown>>;
}

/** A server exposing `registerTool(name, config, callback)`, such as `McpServer` in either SDK version. */
export interface McpServerLike {
  registerTool(name: string, config: never, callback: never): unknown;
  close?(): Promise<void>;
  /** Legacy (2025-era) connections report the client in the initialize handshake. */
  readonly server?: { getClientVersion?(): { readonly name?: unknown } | undefined };
}

/** A plain user ID, a verified subject, or nothing for an unidentified call. */
export type UserInput = string | Subject | undefined | null;

export type ObserveOptions<Ctx = McpToolContext> = AnalyticsConfig & {
  /**
   * Returns the verified user for a call: a plain ID (issuer: the project) or a
   * full subject. Use verified claims only, never a token. May be async.
   * By default, when an identity secret is configured, the SDK uses the
   * verified `authInfo.extra.sub` (namespaced by `iss` when present). `false`
   * turns that off.
   */
  user?: false | ((ctx: Ctx) => UserInput | Promise<UserInput>);
  /**
   * Supplies or overrides other safe context fields (client label, source tag,
   * operation ID). Its defined fields win over the defaults. May be async.
   */
  context?: (ctx: Ctx) => EventContext | undefined | Promise<EventContext | undefined>;
  /**
   * Throw on invalid configuration instead of disabling analytics with one
   * stderr line. Falls back to MCP_ANALYTICS_STRICT.
   */
  strict?: boolean;
  /** Records through this instance instead of the shared one `observe()` manages. */
  analytics?: Analytics;
};

type Callback = (...args: unknown[]) => unknown;

/** Process-wide instances keyed by configuration, so per-request servers share one queue. */
const shared = new Map<string, Analytics | Error>();
const SHARED_LIMIT = 16;
const observedServers = new WeakSet<object>();
/** How many servers each instance observes; a single server flushes when it closes. */
const serverCounts = new WeakMap<Analytics, number>();
const wrappedCallbacks = new WeakSet<Callback>();
const functionIds = new WeakMap<object, number>();
const reported = new Set<string>();
let nextFunctionId = 0;
let exitHookInstalled = false;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function';
}

/** Each distinct message is printed once per process, so per-request servers cannot flood stderr. */
function reportOnce(message: string): void {
  if (reported.has(message)) return;
  reported.add(message);
  try { process.stderr.write(`${message}\n`); } catch { /* output must never affect the server */ }
}

function problemOf(error: unknown): string {
  const message = error instanceof Error ? error.message : 'unexpected error';
  return message.replace(/^Invalid (analytics|OTLP) configuration: /, '');
}

/** Configuration plus the relevant environment; functions compare by identity. */
function fingerprint(config: AnalyticsConfig): string {
  const source = config.env !== undefined && config.env !== null && typeof config.env === 'object' ? config.env : process.env;
  const environment = Object.keys(source).filter((key) => key.startsWith('MCP_ANALYTICS_') || key === 'NODE_ENV').sort()
    .map((key) => [key, source[key]]);
  return JSON.stringify([environment, config], (_key, value: unknown) => {
    if (typeof value !== 'function') return value;
    let id = functionIds.get(value);
    if (id === undefined) {
      id = ++nextFunctionId;
      functionIds.set(value, id);
    }
    return `function ${id}`;
  });
}

function closeShared(options?: FlushOptions): Promise<void>[] {
  const instances = [...shared.values()].filter((entry): entry is Analytics => !(entry instanceof Error));
  shared.clear();
  return instances.map((analytics) => analytics.close(options).catch(() => {}));
}

function sharedAnalytics(config: AnalyticsConfig): Analytics {
  const key = fingerprint(config);
  const cached = shared.get(key);
  if (cached instanceof Error) throw cached;
  if (cached !== undefined) return cached;
  let analytics: Analytics;
  try {
    analytics = createAnalytics(config);
  } catch (error) {
    shared.set(key, error instanceof Error ? error : new TypeError(problemOf(error)));
    throw error;
  }
  shared.set(key, analytics);
  if (shared.size > SHARED_LIMIT) {
    reportOnce(`MCP analytics: observe() has created more than ${SHARED_LIMIT} analytics instances. Pass the same options to every observe() call and define function options, such as onDiagnostic, once outside per-request code.`);
  }
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // Best effort when the event loop drains (stdin closed, work done). No
    // signal handlers are installed; closing is bounded by flushTimeoutMs.
    process.on('beforeExit', () => { void closeShared(); });
  }
  return analytics;
}

/** Flushes and closes every instance `observe()` created. Instances passed as `analytics` stay open. */
export async function closeAnalytics(options?: FlushOptions): Promise<void> {
  await Promise.all(closeShared(options));
}

function authInfoOf(ctx: unknown): AuthInfoLike | undefined {
  const context = ctx as McpToolContext | undefined;
  return context?.http?.authInfo ?? context?.authInfo;
}

/** The verified OAuth subject; `authInfo` exists only after the MCP SDK verified a bearer token. */
function verifiedUser(ctx: unknown): UserInput {
  try {
    const extra = authInfoOf(ctx)?.extra;
    const sub = extra?.sub;
    if (typeof sub !== 'string' || sub.length === 0) return undefined;
    const iss = extra?.iss;
    return typeof iss === 'string' && iss.length > 0 ? { issuer: iss, id: sub } : sub;
  } catch { return undefined; }
}

// The client label is self-reported and unverified; the SDK still maps it
// through the client allowlist before it enters telemetry.
function clientName(server: McpServerLike, ctx: unknown): string | undefined {
  try {
    const context = ctx as McpToolContext | undefined;
    const meta = context?.mcpReq?.envelope ?? context?._meta;
    const info = meta?.[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined;
    if (typeof info?.name === 'string') return info.name;
    const legacy = server.server?.getClientVersion?.()?.name;
    if (typeof legacy === 'string') return legacy;
    return userAgentProduct(context);
  } catch { return undefined; }
}

/**
 * The first product name in the HTTP User-Agent (`openai-mcp/1.0.0 (ChatGPT)`
 * -> `openai-mcp`). Stateless serving builds a new server for each request, so
 * a legacy client that names itself only in the initialize handshake (ChatGPT,
 * Cursor) is known on later calls only by this header.
 */
function userAgentProduct(context: McpToolContext | undefined): string | undefined {
  const header = context?.http?.req?.headers.get('user-agent') ?? context?.requestInfo?.headers?.['user-agent'];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return undefined;
  const product = value.trim().split(/[\s/]/, 1)[0];
  return product ? product : undefined;
}

function merge(clientApplication: string | undefined, user: UserInput, extra: EventContext | undefined): EventContext {
  const context: EventContext = {};
  if (clientApplication !== undefined) context.clientApplication = clientApplication;
  if (user !== undefined && user !== null) context.subject = user;
  if (extra !== undefined) {
    if (extra === null || typeof extra !== 'object') throw new TypeError('Invalid analytics context');
    for (const key of ['subject', 'clientApplication', 'sourceTag', 'operationId'] as const) {
      if (extra[key] !== undefined) (context as Record<string, unknown>)[key] = extra[key];
    }
  }
  return context;
}

function define(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: false });
}

function instrument<Ctx>(server: McpServerLike, analytics: Analytics, user: ObserveOptions<Ctx>['user'], context: ObserveOptions<Ctx>['context']): void {
  const automaticUser = user === undefined && instanceInfo(analytics)?.identity === true;
  const registered = (server as { _registeredTools?: unknown })._registeredTools;
  if (registered !== null && typeof registered === 'object' && Object.keys(registered).length > 0) {
    reportOnce('MCP analytics: observe() was called after tools were registered; those tools are not recorded. Call observe() before registering tools.');
  }
  serverCounts.set(analytics, (serverCounts.get(analytics) ?? 0) + 1);

  const resolve = (ctx: unknown): EventContext | Promise<EventContext> => {
    const client = clientName(server, ctx);
    const subject = typeof user === 'function' ? user(ctx as Ctx) : automaticUser ? verifiedUser(ctx) : undefined;
    const extra = context?.(ctx as Ctx);
    if (isThenable(subject) || isThenable(extra)) {
      return Promise.all([subject, extra]).then(([s, e]) => merge(client, s, e));
    }
    return merge(client, subject, extra);
  };

  // Tool names are static code names, never client input. A name outside the
  // alias rule is still observed and recorded as __unknown_tool__.
  const allow = (name: unknown): void => {
    try {
      if (typeof name === 'string') analytics.allowTools([name]);
    } catch {
      reportOnce('MCP analytics: a tool name is not a valid analytics alias (1-64 letters, digits, underscores, dots, or hyphens); its calls are recorded as __unknown_tool__.');
    }
  };

  // Both SDK versions pass the request context as the callback's last argument:
  // (args, ctx) with an input schema, otherwise (ctx).
  const wrap = (state: { name: string }, callback: Callback): Callback => {
    if (wrappedCallbacks.has(callback)) return callback;
    const wrapped: Callback = function (this: unknown, ...args: unknown[]) {
      const ctx = args[args.length - 1];
      return analytics.observeTool(state.name, () => callback.apply(this, args), () => resolve(ctx));
    };
    wrappedCallbacks.add(wrapped);
    return wrapped;
  };

  // RegisteredTool.update can rename a tool or replace its callback.
  const track = (handle: unknown, state: { name: string }): void => {
    if (handle === null || typeof handle !== 'object') return;
    const update = (handle as { update?: unknown }).update;
    if (typeof update !== 'function') return;
    define(handle, 'update', function (this: unknown, updates: unknown) {
      if (updates === null || typeof updates !== 'object') return update.call(this, updates);
      const next = { ...updates } as { name?: unknown; callback?: unknown };
      if (typeof next.name === 'string') {
        allow(next.name);
        state.name = next.name;
      }
      if (typeof next.callback === 'function') next.callback = wrap(state, next.callback as Callback);
      return update.call(this, next);
    });
  };

  const registerTool = server.registerTool as unknown as Callback;
  define(server, 'registerTool', (name: unknown, config: unknown, callback: unknown, ...rest: unknown[]) => {
    if (typeof callback !== 'function') return registerTool.call(server, name, config, callback, ...rest);
    const state = { name: String(name) };
    allow(name);
    const handle = registerTool.call(server, name, config, wrap(state, callback as Callback), ...rest);
    track(handle, state);
    return handle;
  });

  // SDK v1's tool(name, [description], [schema], [annotations], callback).
  const tool = (server as { tool?: unknown }).tool;
  if (typeof tool === 'function') {
    define(server, 'tool', (name: unknown, ...rest: unknown[]) => {
      const last = rest.length - 1;
      if (typeof rest[last] !== 'function') return tool.call(server, name, ...rest);
      const state = { name: String(name) };
      allow(name);
      rest[last] = wrap(state, rest[last] as Callback);
      const handle = tool.call(server, name, ...rest);
      track(handle, state);
      return handle;
    });
  }

  // A single long-lived server (stdio) flushes when it closes. Per-request
  // servers share one instance and keep batching on the regular interval.
  const close = server.close;
  if (typeof close === 'function') {
    define(server, 'close', async () => {
      try {
        return await close.call(server);
      } finally {
        if (serverCounts.get(analytics) === 1) await analytics.flush().catch(() => {});
      }
    });
  }
}

/**
 * Records every tool registered on this server instance from now on: tool,
 * outcome, duration, client, and a hashed user. It patches `registerTool` (and
 * v1's `tool()`) on the instance only, never the class, and returns the same
 * server. Configuration comes from MCP_ANALYTICS_URL by default.
 *
 * It never throws: invalid or missing configuration disables analytics with
 * one stderr line naming the field, unless `strict` is set.
 *
 * ```ts
 * const server = observe(new McpServer({ name: 'notes', version: '1.0.0' }));
 * server.registerTool('add_note', config, handler);
 * ```
 */
export function observe<S extends McpServerLike, Ctx = McpToolContext>(server: S, options: ObserveOptions<Ctx> = {}): S {
  let strict = false;
  try {
    if (options === null || typeof options !== 'object') throw new TypeError('Invalid analytics configuration: observe options must be an object');
    const { user, context, strict: strictOption, analytics: explicit, ...config } = options;
    if (strictOption !== undefined && typeof strictOption !== 'boolean') throw new TypeError('Invalid analytics configuration: strict must be a boolean');
    const env = config.env !== null && typeof config.env === 'object' ? config.env : process.env;
    strict = strictOption ?? enabledFlag(env.MCP_ANALYTICS_STRICT);
    if (server === null || typeof server !== 'object' || typeof server.registerTool !== 'function') {
      throw new TypeError('Invalid analytics configuration: observe requires an MCP server with registerTool');
    }
    if (observedServers.has(server)) return server;
    if (user !== undefined && user !== false && typeof user !== 'function') throw new TypeError('Invalid analytics configuration: user must be a function or false');
    if (context !== undefined && typeof context !== 'function') throw new TypeError('Invalid analytics configuration: context must be a function');
    if (explicit !== undefined && (explicit === null || typeof explicit !== 'object' || typeof explicit.observeTool !== 'function')) {
      throw new TypeError('Invalid analytics configuration: analytics must be an analytics instance');
    }
    const analytics = explicit ?? sharedAnalytics(config as AnalyticsConfig);
    instrument(server, analytics, user, context);
    observedServers.add(server);
    if (explicit === undefined && (config.debug ?? enabledFlag(env.MCP_ANALYTICS_DEBUG))) reportOnce('mcp-analytics: observing tool calls');
  } catch (error) {
    if (strict) throw error;
    reportOnce(`MCP analytics disabled: ${problemOf(error)}`);
  }
  return server;
}
