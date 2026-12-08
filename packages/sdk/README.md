# MCP Analytics SDK

By [Kometo Labs](https://kometo.co). Part of [MCP Analytics](https://github.com/kometolabs/mcp-analytics#readme).

A small Node.js/TypeScript SDK for metadata-only MCP analytics. It has no runtime dependencies and sends OTLP/HTTP logs to your self-hosted analytics receiver. One connection string configures it; the application needs no database driver or database credentials. It does not proxy MCP traffic, change tool schemas, or collect arguments, results, prompts, raw identities, credentials, or error messages.

## With a coding agent

```sh
npx skills add kometolabs/mcp-analytics
```

Then ask your agent to add analytics to your MCP server. The [skill](../../skills/mcp-analytics/SKILL.md) detects your SDK version, adds `observe()`, sets up user metrics, asks you for `MCP_ANALYTICS_URL`, and runs `doctor`. On a server that already has analytics, it upgrades the SDK instead. Keep the skill current with `npx skills update mcp-analytics`. To integrate by hand, read on.

## MCP servers

```ts
import { observe } from '@kometolabs/mcp-analytics';

const server = observe(new McpServer({ name: 'notes', version: '1.0.0' }));
server.registerTool('add_note', config, handler); // existing code, unchanged
```

```sh
MCP_ANALYTICS_URL=https://<write-key>@analytics.example.com/<project-id>
MCP_ANALYTICS_IDENTITY_SECRET=<at least 32 bytes>   # optional: enables user metrics
```

`observe(server, options?)` works with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and v1 (`@modelcontextprotocol/sdk`). It patches `registerTool` (and v1's `tool()`) on that server instance only, never the class, and returns the same server. It adds nothing to tool schemas and registers no tools. Call it before registering tools; tools registered earlier are not recorded, and a one-time stderr line says so. Renames and callback replacements through the returned tool handle's `update()` are followed.

Each registered tool name is written once and added to the tool allowlist; it is a static code name, not client input. A name outside the alias rule is still observed and recorded as `__unknown_tool__`. The client label comes from the request's `io.modelcontextprotocol/clientInfo` metadata (MCP 2026-07-28), or from the initialize handshake on older connections. When a stateless server builds a new instance for each request (such as Vercel's `mcp-handler`), an older client's handshake is gone by the time it calls a tool, so the label falls back to the first product name in the HTTP `User-Agent` (`openai-mcp/1.0.0` gives `openai-mcp`). It is self-reported and passes through the client allowlist.

**Users.** `user: (ctx) => ...` returns a plain user ID (namespaced by the project) or a full `Subject`, sync or async. Use verified claims only, never a token:

```ts
observe(server, { user: (ctx) => ctx.http?.authInfo?.extra?.sub });   // SDK v2
observe(server, { user: (extra) => extra.authInfo?.extra?.sub });     // SDK v1
```

When an identity secret is configured and `user` is not given, the verified `authInfo.extra.sub` is used automatically, namespaced by `authInfo.extra.iss` when present. `authInfo` exists only after the MCP SDK verified a bearer token. `user: false` turns this off. Without a secret, no user is recorded and nothing warns.

**Other options.** `context: (ctx) => ({ sourceTag, ... })` supplies or overrides other safe fields. Any `createAnalytics` option (below) can be passed too. `analytics: createAnalytics(...)` records through your own instance instead of the shared one.

**Never throws.** Missing or invalid configuration disables analytics: the server is returned unpatched and one stderr line names the field, never its value, for example `MCP analytics disabled: MCP_ANALYTICS_URL is not set`. Each distinct line is printed once per process. `strict: true` or `MCP_ANALYTICS_STRICT=1` (for CI) throws instead.

**Per-request servers.** `observe()` reuses one process-wide instance for the same configuration, so servers created per request (for example by `createMcpHandler`) share one queue and keep batching. Pass function options, such as `onDiagnostic`, as the same function every time.

**Shutdown.** With a single server, closing it flushes queued events. Per-request servers rely on the one-second flush. When the event loop drains (for example when a stdio client closes stdin), every instance `observe()` created is closed, bounded by `flushTimeoutMs`. No signal handlers are installed: in a server that exits on a signal, call `await closeAnalytics()` before exiting.

**See it working.** `npx @kometolabs/mcp-analytics doctor` checks the configuration, the identity secret, the receiver's health, the write key, and the project, using an empty batch that writes no data (`--env-file FILE`, `--url URL`, `--json`; exit code 1 on a failed check). Its codes are explained in the repository's [troubleshooting guide](../../docs/troubleshooting.md). `MCP_ANALYTICS_DEBUG=1` (or `debug: true`) prints one stderr line per recorded event, delivery result, and retried attempt, never values:

```text
mcp-analytics: tool_call add_note ok 3.2 ms client=claude user=4be1a8c09d2f
mcp-analytics: sent 1 event
```

A failed attempt that will be retried prints `retrying 1 event (HTTP 503)`, or `(no response)` for a network error or timeout.

A complete small stdio server is in the repository's [`examples/minimal-server`](../../examples/minimal-server/README.md).

## Other execution boundaries

```ts
import { createAnalytics } from '@kometolabs/mcp-analytics';

// Reads MCP_ANALYTICS_URL and the other MCP_ANALYTICS_* variables; explicit
// options win. Unlike observe(), createAnalytics throws on invalid configuration.
const analytics = createAnalytics({
  serverId: 'demo-server',
  tools: ['search', 'create_report'],
  sources: ['directory'],
});

// Add this at an existing tool dispatcher or execution boundary.
const result = await analytics.observeTool('search', () => handleSearch(input), {
  subject: { issuer: 'my-auth-provider', tenant: 'workspace', id: authenticatedUser.id },
  clientApplication: 'claude-ai', // a reported name; recorded as `claude`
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

`subject` may also be a plain user ID string, hashed in the project's namespace as `{ issuer: <project>, id, type: 'user' }`. Context can also be a function, sync or async: `observeTool('search', handler, async () => ({ subject: await lookUpSubject() }))`. It is resolved while the handler runs, and the tool result never waits for it. Synchronous fields are copied when the call starts. A resolver that throws, rejects, or returns invalid data drops only that event (`invalid_context`); one that never settles produces no event. `occurredAt` is always the call start.

## Configuration

One connection string configures delivery: `MCP_ANALYTICS_URL=https://<write-key>@<host>[:port][/base-path]/<project-id>` (or the `url` option). The SDK derives the OTLP endpoint (`<origin><base-path>/v1/logs`), the write key, and the project from it, and removes the credentials before any request: the key travels only in the `Authorization` header. A key containing `/` must be percent-encoded (`%2F`). The receiver still checks both the key and the project.

| Setting | Source, first match wins | Default |
|---|---|---|
| endpoint, write key, project | `endpoint` / `writeKey` / `projectId` option, connection string, `MCP_ANALYTICS_ENDPOINT` / `_WRITE_KEY` / `_PROJECT_ID` | required |
| `serverId` | option, `MCP_ANALYTICS_SERVER_ID` | `default` (set it when a project has several servers) |
| `environment` | option, `MCP_ANALYTICS_ENVIRONMENT`, `NODE_ENV` | `production` |
| `identitySecret` | option, `MCP_ANALYTICS_IDENTITY_SECRET` | none: no user metrics |
| `clients` | option | the built-in families below |
| `debug` | option, `MCP_ANALYTICS_DEBUG` | off |

An empty variable counts as unset. The `env` option replaces `process.env` for these lookups, mainly in tests. With a custom `sink`, the connection string, endpoint, and write-key variables are ignored.

`endpoint` may be the receiver's base URL; `/v1/logs` is appended unless the path already ends with it. `createOtlpSink` applies the same rule.

Invalid configuration makes `createAnalytics` throw `Invalid analytics configuration: <field> <rule>` (or `Invalid OTLP configuration: ...`) naming only the first failing field and rule, never its value. List entries are named by index (`clients[1] ...`). When a value came from an environment variable, the message names the variable. `observe()` prints the same text instead of throwing.

`identitySecret` and `tools` are optional. Without a secret, events omit subject and operation hashes, so they count in usage totals but not in user metrics; `identity_unavailable` is reported only when a subject or operation ID was supplied. Without `tools`, every tool name is recorded as `__unknown_tool__` with an `unknown_tool` diagnostic, unless `observe()` or `allowTools` adds it.

**Clients.** By default the SDK records these families (exported as `DEFAULT_CLIENTS`) and maps the names their applications report, ignoring case:

| Label | Also matches |
|---|---|
| `claude` | `claude-ai` (Claude Desktop), `Anthropic/ClaudeAI`, `Claude Desktop`, `claude.ai` |
| `claude-code` | `Claude Code` |
| `chatgpt` | `openai-mcp` |
| `cursor` | `cursor-vscode` |
| `vscode` | `Visual Studio Code`, `Visual Studio Code - Insiders`, `github-copilot-developer` |
| `windsurf` | `windsurf-client` |
| `codex` | `codex-mcp-client` |
| `gemini` | `gemini-cli`, `gemini-cli-mcp-client` |
| `zed`, `cline`, `goose` | their own names |

The reported names come from observed traffic collected by the community MCP client registry. They are self-reported and unverified, and clients can change them. A name with no exact match is tried again without a trailing parenthesized variant, so `openai-mcp (Codex)`, which ChatGPT desktop and Codex CLI (through ChatGPT's connector) report, records as `chatgpt`; an exact name or alias still wins. Everything else is recorded as `unknown` with an `unknown_client` diagnostic, so arbitrary names never enter telemetry. An explicit `clients` list replaces the defaults but keeps the reported names of any built-in family it lists; `clientAliases` maps further names (keys matched ignoring case) to configured clients and may override a built-in name. An alias that names an unconfigured client, or conflicts with another explicit entry, is a configuration error. Labels longer than 256 characters become `unknown`. An explicit `unknown` raises no diagnostic. `MCP_ANALYTICS_DEBUG=1` shows the label each call received.

`observeTool` preserves the handler's returned value or thrown value. It records `isError: true` as a tool error, and `resultType: 'input_required'` as an intermediate outcome. It sees the chosen execution boundary only; it cannot infer client timeouts, full conversations, OAuth grants, or business completion from a successful tool call.

`recordMilestone('value_completed', context, { toolName: 'create_report' })` can record an explicit application completion when a tool merely starts asynchronous work. `operationId` in context is optional and HMAC-hashed locally for correlation.

## Identity and collection contract

Use a persistent, customer-held identity secret of at least 32 UTF-8 bytes. The SDK computes HMAC-SHA-256 over a canonical tuple containing project, subject type, issuer, tenant, and subject ID. It exports only `subjectHash`, `subjectType`, and `identityKeyVersion` (default `v1`). Different projects, identity secrets, or subject namespaces yield different hashes. Rotation breaks identity continuity; keep historical key versions available for local deletion-hash calculations.

`hashSubject(secret, projectId, subject)` is exported for deletion tools and synthetic fixtures. Hashes are pseudonymous, not anonymous. Do not use credential/token hashes as identities.

Project, server, environment, key-version, tool, client, and source aliases must be 1-64 ASCII letters, digits, underscores, dots, or hyphens. Configure only public, non-sensitive aliases. Unknown tool names become `__unknown_tool__`; unknown client names become `unknown`; unrecognized source tags are omitted. This prevents arbitrary incoming names from entering telemetry.

`validateEvent(unknown)` validates and copies the fixed schema, rejects unknown properties/accessors and incomplete identity fields, and returns an immutable event. Errors contain no submitted values. Persistence adapters should validate independently before writing.

## Delivery and shutdown

The default queue holds at most 1,000 events or 1 MiB, batching at most 100 records. A one-second unreferenced timer flushes in the background. Tool calls do not wait for sink I/O. Set `flushIntervalMs: 0` for explicit-only delivery. Each flush sends the events queued up to its latest call; events arriving during a write wait for the next flush, so continuous load produces full batches rather than a stream of tiny requests.

Network errors and HTTP 429/502/503/504 are retried until the event has been queued for 30 seconds (`maxRetryAgeMs`), so a receiver restart or a short database outage drops nothing that fits in the queue. Delays start at `retryDelayMs`, double up to 5 seconds, and honor `Retry-After`. Set `maxRetries` to also cap the attempts. Retries reuse the same immutable event IDs. Other HTTP errors, redirects, invalid acknowledgments, and partial rejection are permanent delivery failures. A partially accepted batch is never retransmitted; `dropped` counts the entire unconfirmed batch because OTLP does not identify which individual events were rejected. Response bodies and error messages never enter diagnostics. Write keys are never forwarded on redirects. Only one actual sink write may be outstanding, including after a timeout; a hung sink cannot create an unlimited sequence of overlapping requests.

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
| `delivery_failed` | The queue lifetime, or `maxRetries` when set, ran out while retrying. |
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
| `maxRetries` | none (`maxRetryAgeMs` ends retries) |
| `retryDelayMs` | 100 |
| `maxRetryAgeMs` | 30,000 |
| `sinkTimeoutMs` | 2,000 |
| `requestTimeoutMs` | `sinkTimeoutMs` |
| `flushTimeoutMs` | 5,000 |

Delivery is best effort before sink acknowledgment. Process termination can lose buffered records. A timed-out sink may still finish and commit; `dropped` measures client-side discard decisions, not proven missing database rows. Stable event IDs and idempotent storage handle ambiguous delivery. This SDK is not a billing meter or a durable queue.

Call `close` after the application's in-flight tools finish. Node serverless runtimes require an explicit supported lifecycle/flush integration; they are outside this release's long-lived Node profile.

## Advanced direct sinks

Tests and existing storage integrations can supply `sink: async (events) => { ... }` instead of `endpoint` and `writeKey`. These configurations are mutually exclusive. Persist the whole validated batch atomically, resolve only after commit, and deduplicate on `(projectId, eventId)`. A custom sink rejection uses the bounded retry policy; it must not log original application data or credentials.

`createOtlpSink({ endpoint, writeKey, timeoutMs?, fetch? })` exposes validated OTLP delivery as an explicit sink. The `/otlp` subpath exports the profile codecs for server-side ingestion and interoperability checks; applications normally need only `observe` or `createAnalytics`.
