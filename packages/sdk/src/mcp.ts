import type { Analytics, EventContext, Subject } from './index.js';

/**
 * Optional adapter for the MCP TypeScript SDK v2 (`registerTool`). It has no
 * dependency on that SDK: the types below describe only the parts it uses.
 */

/** Reserved per-request `_meta` key for the self-reported client (MCP 2026-07-28). */
export const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';

/** The parts of an MCP tool-call context this adapter reads. */
export interface McpToolContext {
  readonly mcpReq?: { readonly envelope?: Readonly<Record<string, unknown>> };
  readonly http?: {
    readonly authInfo?: {
      readonly clientId?: string;
      readonly scopes?: readonly string[];
      readonly extra?: Readonly<Record<string, unknown>>;
    };
    readonly req?: Request;
  };
}

/** A server exposing `registerTool(name, config, callback)`, such as `McpServer`. */
export interface McpServerLike {
  registerTool(name: string, config: never, callback: never): unknown;
  /** Legacy (2025-era) servers report the client from the initialize handshake. */
  readonly server?: { getClientVersion?(): { readonly name?: unknown } | undefined };
}

export interface ObserveToolsOptions<Ctx> {
  /**
   * Returns the verified subject for a call, or undefined when unidentified.
   * Use verified claims only, never a token or credential. May be async.
   */
  subject?: (ctx: Ctx) => Subject | undefined | Promise<Subject | undefined>;
  /**
   * Supplies or overrides other safe context fields (client label, source tag,
   * operation ID). Its defined fields win over the defaults. May be async.
   */
  context?: (ctx: Ctx) => EventContext | undefined | Promise<EventContext | undefined>;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function';
}

function merge(clientApplication: string | undefined, subject: Subject | undefined, extra: EventContext | undefined): EventContext {
  const context: EventContext = {};
  if (clientApplication !== undefined) context.clientApplication = clientApplication;
  if (subject !== undefined) context.subject = subject;
  if (extra !== undefined) {
    if (extra === null || typeof extra !== 'object') throw new TypeError('Invalid analytics context');
    for (const key of ['subject', 'clientApplication', 'sourceTag', 'operationId'] as const) {
      if (extra[key] !== undefined) (context as Record<string, unknown>)[key] = extra[key];
    }
  }
  return context;
}

/**
 * Returns a `registerTool` replacement that records each call through
 * `analytics.observeTool`. The tool name is written once, at registration,
 * and added to the allowlist; it is a static code name, never client input.
 *
 * ```ts
 * const register = observeTools(server, analytics, {
 *   subject: (ctx) => verifiedSubjectFrom(ctx.http?.authInfo),
 * });
 * register('create_report', config, handler);
 * ```
 */
export function observeTools<S extends McpServerLike, Ctx = McpToolContext>(
  server: S, analytics: Analytics, options: ObserveToolsOptions<Ctx> = {},
): S['registerTool'] {
  if (server === null || typeof server !== 'object' || typeof server.registerTool !== 'function') {
    throw new TypeError('observeTools requires a server with registerTool');
  }
  if (analytics === null || typeof analytics !== 'object' || typeof analytics.observeTool !== 'function') {
    throw new TypeError('observeTools requires an analytics instance');
  }
  const { subject, context } = options;
  if ((subject !== undefined && typeof subject !== 'function') || (context !== undefined && typeof context !== 'function')) {
    throw new TypeError('observeTools options subject and context must be functions');
  }

  // The client label is self-reported and unverified; the SDK still maps it
  // through the configured client allowlist before it enters telemetry.
  const clientName = (ctx: unknown): string | undefined => {
    try {
      const envelope = (ctx as McpToolContext | undefined)?.mcpReq?.envelope;
      const info = envelope?.[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined;
      if (typeof info?.name === 'string') return info.name;
      const legacy = server.server?.getClientVersion?.()?.name;
      return typeof legacy === 'string' ? legacy : undefined;
    } catch { return undefined; }
  };

  const resolve = (ctx: Ctx): EventContext | Promise<EventContext> => {
    const client = clientName(ctx);
    const verified = subject?.(ctx);
    const extra = context?.(ctx);
    if (isThenable(verified) || isThenable(extra)) {
      return Promise.all([verified, extra]).then(([s, e]) => merge(client, s, e));
    }
    return merge(client, verified, extra);
  };

  const register = (name: string, config: unknown, callback: unknown): unknown => {
    if (typeof callback !== 'function') throw new TypeError('registerTool callback must be a function');
    analytics.allowTools([name]);
    // Mirror the SDK: callbacks receive (args, ctx) with an input schema, otherwise (ctx).
    const hasInput = config !== null && typeof config === 'object' && Boolean((config as { inputSchema?: unknown }).inputSchema);
    const wrapped = (...args: unknown[]) => {
      const ctx = args[hasInput ? 1 : 0] as Ctx;
      return analytics.observeTool(name, () => (callback as (...values: unknown[]) => unknown)(...args), () => resolve(ctx));
    };
    return (server.registerTool as unknown as (...values: unknown[]) => unknown).call(server, name, config, wrapped);
  };
  return register as S['registerTool'];
}
