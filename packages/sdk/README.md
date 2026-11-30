# MCP Analytics SDK

A small Node.js/TypeScript SDK for metadata-only MCP analytics. It has no runtime dependencies and sends OTLP/HTTP logs to your self-hosted analytics receiver. Configure the complete logs endpoint and its write key; the application needs no database driver or database credentials. It does not proxy MCP traffic, change tool schemas, or collect arguments, results, prompts, raw identities, credentials, or error messages.

```ts
import { createAnalytics } from '@mcp-analytics/sdk';

const analytics = createAnalytics({
  projectId: 'demo',
  serverId: 'demo-server',
  environment: 'demo',
  identitySecret: process.env.ANALYTICS_IDENTITY_SECRET!,
  tools: ['search', 'create_report'],
  clients: ['claude', 'chatgpt'],
  sources: ['directory'],
  endpoint: process.env.ANALYTICS_OTLP_ENDPOINT!, // complete URL ending in /v1/logs
  writeKey: process.env.ANALYTICS_WRITE_KEY!,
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

For this local alpha, build and pack the SDK with `pnpm --filter @mcp-analytics/sdk pack --pack-destination ./artifacts`, then install the resulting `.tgz` in your application. The package has not been published to npm. `pnpm test:packages` verifies clean runtime and TypeScript consumers using the actual SDK and adapter tarballs.

`observeTool` preserves the handler's returned value or thrown value. It records `isError: true` as a tool error, and `resultType: 'input_required'` as an intermediate outcome. It sees the chosen execution boundary only; it cannot infer client timeouts, full conversations, OAuth grants, or business completion from a successful tool call.

`recordMilestone('value_completed', context, { toolName: 'create_report' })` can record an explicit application completion when a tool merely starts asynchronous work. `operationId` in context is optional and HMAC-hashed locally for correlation.

## Identity and collection contract

Use a persistent, customer-held identity secret of at least 32 UTF-8 bytes. The SDK computes HMAC-SHA-256 over a canonical tuple containing project, subject type, issuer, tenant, and subject ID. It exports only `subjectHash`, `subjectType`, and `identityKeyVersion` (default `v1`). Different projects, identity secrets, or subject namespaces yield different hashes. Rotation breaks identity continuity; keep historical key versions available for local deletion-hash calculations.

`hashSubject(secret, projectId, subject)` is exported for deletion tools and synthetic fixtures. Hashes are pseudonymous, not anonymous. Do not use credential/token hashes as identities.

Project, server, environment, key-version, tool, client, and source aliases must be 1–64 ASCII letters, digits, underscores, dots, or hyphens. Configure only public, non-sensitive aliases. Unknown tool names become `__unknown_tool__`; unknown client names become `unknown`; unrecognized source tags are omitted. This prevents arbitrary incoming names from entering telemetry.

`validateEvent(unknown)` validates and copies the fixed schema, rejects unknown properties/accessors and incomplete identity fields, and returns an immutable event. Errors contain no submitted values. Persistence adapters should validate independently before writing.

## Delivery and shutdown

The default queue holds at most 1,000 events or 1 MiB, batching at most 100 records. A one-second unreferenced timer flushes in the background. Tool calls do not wait for sink I/O. Set `flushIntervalMs: 0` for explicit-only delivery.

Network errors and HTTP 429/502/503/504 are retried with bounded exponential delays, honoring `Retry-After`, up to three retries and a 30-second queue lifetime by default. Retries reuse the same immutable event IDs. Other HTTP errors, redirects, invalid acknowledgments, and partial rejection are permanent delivery failures. A partially accepted batch is never retransmitted; `dropped` counts the entire unconfirmed batch because OTLP does not identify which individual events were rejected. Response bodies and error messages never enter diagnostics. Write keys are never forwarded on redirects. Only one actual sink write may be outstanding, including after a timeout; a hung sink cannot create an unlimited sequence of overlapping requests.

The SDK exports JSON OTLP/HTTP logs and expects a JSON OTLP acknowledgment. The receiver also accepts Protobuf/gzip from an existing Collector. Events are independent of trace sampling. See the shipped [OTLP event profile](OTLP.md) for names, types, limits, and compatibility boundaries. Use HTTPS outside a trusted local deployment.

`flush({ timeoutMs })` waits within its deadline and resolves even if records remain pending. Inspect `getStats()` for `queued`, `queuedBytes`, `sent`, `dropped`, `retries`, and `sinkErrors`. `close({ timeoutMs })` stops accepting telemetry, stops the timer, attempts a flush, and discards any records still queued when that attempt ends. It is idempotent.

`sinkErrors` counts rejected delivery attempts and delivery waits that reach
the attempt's own `sinkTimeoutMs`, once per attempt. Reaching a shorter caller-supplied flush
deadline leaves the write pending and does not count as a delivery error.
Repeated flushes retain the original attempt's sink deadline and never start
an overlapping write.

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
