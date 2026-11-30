# MCP Analytics SDK

A small Node.js/TypeScript SDK for metadata-only MCP analytics. It has no runtime dependencies and sends OTLP/HTTP logs to your self-hosted analytics receiver. Configure the receiver endpoint and its write key; the application needs no database driver or database credentials. It does not proxy MCP traffic, change tool schemas, or collect arguments, results, prompts, raw identities, credentials, or error messages.

## MCP servers

For servers built on the MCP TypeScript SDK v2, the `/mcp` subpath wraps `registerTool`. It has no dependency on the MCP SDK and does not patch the server:

```ts
import { createAnalytics } from '@kometolabs/mcp-analytics';
import { observeTools } from '@kometolabs/mcp-analytics/mcp';

// Reads MCP_ANALYTICS_PROJECT_ID, _SERVER_ID, _ENVIRONMENT, _ENDPOINT,
// _WRITE_KEY, and _IDENTITY_SECRET; explicit options win.
const analytics = createAnalytics({ clients: ['claude', 'chatgpt', 'cursor'] });

const register = observeTools(server, analytics, {
  // Verified claims only, never a token. May be async.
  subject: (ctx) => verifiedSubjectFrom(ctx.http?.authInfo),
});
register('create_report', config, handler); // instead of server.registerTool(...)
```

Each registered tool name is written once and added to the tool allowlist (`analytics.allowTools`); it is a static code name, not client input. The client label comes from the request's `io.modelcontextprotocol/clientInfo` metadata (MCP 2026-07-28), or from the initialize handshake on older connections. It is self-reported and still passes through the `clients` allowlist. An optional `context: (ctx) => ({ sourceTag, ... })` supplies or overrides other safe fields. Callbacks with and without an input schema are supported. `verifiedSubjectFrom` belongs to your application. A complete small stdio server is in the repository's [`examples/minimal-server`](../../examples/minimal-server/README.md).

## Other execution boundaries

```ts
import { createAnalytics } from '@kometolabs/mcp-analytics';

const analytics = createAnalytics({
  projectId: 'demo',
  serverId: 'demo-server',
  environment: 'demo',
  identitySecret: process.env.MCP_ANALYTICS_IDENTITY_SECRET,
  tools: ['search', 'create_report'],
  clients: ['claude', 'chatgpt'],
  clientAliases: { 'claude-ai': 'claude' },
  sources: ['directory'],
  endpoint: process.env.MCP_ANALYTICS_ENDPOINT, // base URL; /v1/logs is appended
  writeKey: process.env.MCP_ANALYTICS_WRITE_KEY,
});

// Add this at an existing tool dispatcher or execution boundary.
const result = await analytics.observeTool('search', () => handleSearch(input), {
  subject: { issuer: 'my-auth-provider', tenant: 'workspace', id: authenticatedUser.id },
  clientApplication: 'claude',
});

// Optional application milestones use the same identity mapping.
analytics.recordMilestone('authorization', {
  subject: { issuer: 'my-auth-provider', tenant: 'workspace', id: authenticatedUser.id },
  clientApplication: 'claude',
});

// After in-flight application work settles, flush during graceful shutdown.
await analytics.close({ timeoutMs: 5000 });
```

The example references the host application's `handleSearch`, `input`, and `authenticatedUser`; the SDK does not supply or inspect those application objects. Pass only the displayed safe context, not the request or authentication token.

Context can also be a function, sync or async: `observeTool('search', handler, async () => ({ subject: await lookUpSubject() }))`. It is resolved while the handler runs, and the tool result never waits for it. Synchronous fields are copied when the call starts. A resolver that throws, rejects, or returns invalid data drops only that event (`invalid_context`); one that never settles produces no event. `occurredAt` is always the call start.

## Configuration

Options fall back to environment variables: `MCP_ANALYTICS_PROJECT_ID`, `MCP_ANALYTICS_SERVER_ID`, `MCP_ANALYTICS_ENVIRONMENT`, `MCP_ANALYTICS_ENDPOINT`, `MCP_ANALYTICS_WRITE_KEY`, and `MCP_ANALYTICS_IDENTITY_SECRET`. Explicit options win, and an empty variable counts as unset. The `env` option replaces `process.env` for these lookups, mainly in tests. With a custom `sink`, the endpoint and write-key variables are ignored.

`endpoint` may be the receiver's base URL; `/v1/logs` is appended unless the path already ends with it. `createOtlpSink` applies the same rule.

Invalid configuration throws `Invalid analytics configuration: <field> <rule>` (or `Invalid OTLP configuration: ...`) naming only the first failing field and rule, never its value. List entries are named by index (`clients[1] ...`). When a value came from an environment variable, the message names the variable.

`identitySecret` and `tools` are optional. Without a secret, events omit subject and operation hashes, so they count in usage totals but not in user metrics, and `identity_unavailable` is reported. Without `tools`, every tool name is recorded as `__unknown_tool__` with an `unknown_tool` diagnostic, unless the MCP adapter or `allowTools` adds it.

Client labels match `clients` ignoring case. `clientAliases` maps other observed names (keys matched ignoring case) to configured clients; an alias that names an unconfigured client, or conflicts with another entry, is a configuration error. Labels that still do not match, or are longer than 256 characters, become `unknown` with an `unknown_client` diagnostic. An explicit `unknown` raises none. There is no built-in vendor name table: exact client names are not verified, so check what your clients send (for example with a temporary `onDiagnostic` in development) before configuring aliases.

For this local alpha, build and pack the SDK with `pnpm --filter @kometolabs/mcp-analytics pack --pack-destination ./artifacts`, then install the resulting `.tgz` in your application. The package has not been published to npm. `pnpm test:packages` verifies clean runtime and TypeScript consumers using the actual SDK and adapter tarballs.

`observeTool` preserves the handler's returned value or thrown value. It records `isError: true` as a tool error, and `resultType: 'input_required'` as an intermediate outcome. It sees the chosen execution boundary only; it cannot infer client timeouts, full conversations, OAuth grants, or business completion from a successful tool call.

`recordMilestone('value_completed', context, { toolName: 'create_report' })` can record an explicit application completion when a tool merely starts asynchronous work. `operationId` in context is optional and HMAC-hashed locally for correlation.

## Identity and collection contract

Use a persistent, customer-held identity secret of at least 32 UTF-8 bytes. The SDK computes HMAC-SHA-256 over a canonical tuple containing project, subject type, issuer, tenant, and subject ID. It exports only `subjectHash`, `subjectType`, and `identityKeyVersion` (default `v1`). Different projects, identity secrets, or subject namespaces yield different hashes. Rotation breaks identity continuity; keep historical key versions available for local deletion-hash calculations.

`hashSubject(secret, projectId, subject)` is exported for deletion tools and synthetic fixtures. Hashes are pseudonymous, not anonymous. Do not use credential/token hashes as identities.

Project, server, environment, key-version, tool, client, and source aliases must be 1-64 ASCII letters, digits, underscores, dots, or hyphens. Configure only public, non-sensitive aliases. Unknown tool names become `__unknown_tool__`; unknown client names become `unknown`; unrecognized source tags are omitted. This prevents arbitrary incoming names from entering telemetry.

`validateEvent(unknown)` validates and copies the fixed schema, rejects unknown properties/accessors and incomplete identity fields, and returns an immutable event. Errors contain no submitted values. Persistence adapters should validate independently before writing.

## Delivery and shutdown

The default queue holds at most 1,000 events or 1 MiB, batching at most 100 records. A one-second unreferenced timer flushes in the background. Tool calls do not wait for sink I/O. Set `flushIntervalMs: 0` for explicit-only delivery. Each flush sends the events queued up to its latest call; events arriving during a write wait for the next flush, so continuous load produces full batches rather than a stream of tiny requests.

Network errors and HTTP 429/502/503/504 are retried with bounded exponential delays, honoring `Retry-After`, up to three retries and a 30-second queue lifetime by default. Retries reuse the same immutable event IDs. Other HTTP errors, redirects, invalid acknowledgments, and partial rejection are permanent delivery failures. A partially accepted batch is never retransmitted; `dropped` counts the entire unconfirmed batch because OTLP does not identify which individual events were rejected. Response bodies and error messages never enter diagnostics. Write keys are never forwarded on redirects. Only one actual sink write may be outstanding, including after a timeout; a hung sink cannot create an unlimited sequence of overlapping requests.

The SDK exports JSON OTLP/HTTP logs and expects a JSON OTLP acknowledgment. The receiver also accepts Protobuf/gzip from an existing Collector. Events are independent of trace sampling. See the shipped [OTLP event profile](OTLP.md) for names, types, limits, and compatibility boundaries. Use HTTPS outside a trusted local deployment.

`flush({ timeoutMs })` waits within its deadline and resolves even if records remain pending. Inspect `getStats()` for `queued`, `queuedBytes`, `sent`, `dropped`, `retries`, `sinkErrors`, `unknownTools`, and `unknownClients`. `close({ timeoutMs })` stops accepting telemetry, stops the timer, attempts a flush, and discards any records still queued when that attempt ends. It is idempotent.

`sinkErrors` counts rejected delivery attempts and delivery waits that reach
the attempt's own `sinkTimeoutMs`, once per attempt. Reaching a shorter caller-supplied flush
deadline leaves the write pending and does not count as a delivery error.
Repeated flushes retain the original attempt's sink deadline and never start
an overlapping write.

## Diagnostics

`onDiagnostic: ({ code, events, status? }) => { ... }` receives delivery and configuration signals asynchronously, outside the tool path. Errors it throws are ignored. Diagnostics contain only a code, an event count, and an HTTP status where one was received: never submitted values, identities, tool names, or response bodies.

| Code | Meaning |
|---|---|
| `authentication_failed` | HTTP 401: check the write key. |
| `project_rejected` | HTTP 403: the receiver is configured for another project. |
| `delivery_rejected` | Another permanent rejection (other HTTP errors, redirects, invalid or partial acknowledgments); the batch was discarded. |
| `delivery_failed` | Retries or the queue lifetime were exhausted. |
| `queue_full` | The bounded queue had no room. |
| `unknown_tool` | A tool name outside the allowlist was recorded as `__unknown_tool__`. |
| `unknown_client` | A client label outside `clients` was recorded as `unknown`. |
| `invalid_context` | A context resolver failed or returned invalid data; the event was dropped. |
| `identity_unavailable` | No identity secret; subject and operation hashes were omitted. |
| `closed` | Telemetry after `close`, or events still queued when `close` ended. |

Without `onDiagnostic`, the SDK emits one `process.emitWarning` per instance for each configuration-class code (`authentication_failed`, `project_rejected`, `delivery_rejected`, `unknown_tool`, `invalid_context`, `identity_unavailable`), with warning codes such as `MCP_ANALYTICS_AUTHENTICATION_FAILED`. Transient failures do not warn. Pass `onDiagnostic: () => {}` to silence the warnings.

## Options

Defaults and tunable options:

| Option | Default |
|---|---:|
| `maxQueueEvents` | 1,000 |
| `maxQueueBytes` | 1,048,576 |
| `batchSize` | 100 |
| `flushIntervalMs` | 1,000 |
| `maxRetries` | 3 |
| `retryDelayMs` | 100 |
| `maxRetryAgeMs` | 30,000 |
| `sinkTimeoutMs` | 2,000 |
| `requestTimeoutMs` | `sinkTimeoutMs` |
| `flushTimeoutMs` | 5,000 |

Delivery is best effort before sink acknowledgment. Process termination can lose buffered records. A timed-out sink may still finish and commit; `dropped` measures client-side discard decisions, not proven missing database rows. Stable event IDs and idempotent storage handle ambiguous delivery. This SDK is not a billing meter or a durable queue.

Call `close` after the application's in-flight tools finish. Node serverless runtimes require an explicit supported lifecycle/flush integration; they are outside this release's long-lived Node profile.

## Advanced direct sinks

Tests and existing storage integrations can supply `sink: async (events) => { ... }` instead of `endpoint` and `writeKey`. These configurations are mutually exclusive. Persist the whole validated batch atomically, resolve only after commit, and deduplicate on `(projectId, eventId)`. A custom sink rejection uses the bounded retry policy; it must not log original application data or credentials.

`createOtlpSink({ endpoint, writeKey, timeoutMs?, fetch? })` exposes validated OTLP delivery as an explicit sink. The `/otlp` subpath exports the profile codecs for server-side ingestion and interoperability checks; applications normally need only `createAnalytics`.
