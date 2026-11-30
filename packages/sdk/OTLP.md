# MCP analytics OTLP event profile v1

This profile maps the SDK's fixed analytics schema to standard OTLP LogRecords.
It supports OTLP/HTTP logs at `/v1/logs`; traces, metrics, arbitrary logs, and
OTLP/gRPC are outside this receiver's scope. Schema version 1 is independent of
the npm package version. Unknown schema versions are rejected as a whole batch.

## Record envelope

`eventName` is one of `mcp_analytics.tool_call`, `mcp_analytics.authorization`, or
`mcp_analytics.value_completed`. `timeUnixNano` carries the observation timestamp
as a positive uint64 number of nanoseconds since Unix epoch; JSON uses a decimal
string. The SDK records tool calls at their start time, after execution settles.
Canonical storage has millisecond resolution. A LogRecord body must be absent or
empty. `droppedAttributesCount` must be absent or zero.

No trace or span is needed. The exporter does not depend on a global OTel
provider or tracing sampler. `eventId` is generated once per observation and
survives retries and Collector forwarding. `(projectId, eventId)` is the storage
deduplication key; a new MCP invocation is a new observation.

## Allowed record attributes

| OTLP attribute | Value type | Canonical SDK field / requirement |
|---|---|---|
| `mcp_analytics.schema.version` | int | `schemaVersion`, required, exactly 1 |
| `mcp_analytics.event.id` | string | `eventId`, required UUID |
| `mcp_analytics.project.id` | string | `projectId`, required, authorized by receiver write key |
| `mcp_analytics.server.id` | string | `serverId`, required configured alias |
| `mcp_analytics.environment` | string | `environment`, required configured alias |
| `gen_ai.tool.name` | string | `toolName`, required for tool calls |
| `mcp_analytics.outcome` | string | `outcome`: `ok`, `tool_error`, `exception`, `input_required`; tool calls only |
| `mcp_analytics.duration_ms` | double or int | `durationMs`, finite nonnegative number; tool calls only |
| `mcp_analytics.user.hash` | string | `subjectHash`, optional 64-character lowercase SHA-256 HMAC |
| `mcp_analytics.identity.key_version` | string | `identityKeyVersion`, required when subject hash is present |
| `mcp_analytics.subject.type` | string | `subjectType`: `user`, `account`, `service`; required when subject hash is present |
| `mcp_analytics.client.application` | string | `clientApplication`, configured alias or `unknown` |
| `mcp_analytics.source` | string | `sourceTag`, optional configured alias |
| `mcp_analytics.operation.hash` | string | `operationHash`, optional 64-character lowercase SHA-256 HMAC |

Except for the standard `gen_ai.tool.name`, these are custom versioned analytics
attributes. MCP semantic conventions are still Development; this profile does
not claim arbitrary MCP spans can supply identity, authorization, or activation.
Aliases use 1–64 ASCII letters, digits, underscores, dots, or hyphens, starting
with a letter, digit, or underscore. Configure public aliases locally; do not
put dynamic user input into tool or dimension names. All three subject fields
must be present together or absent together. Raw identity and HMAC secrets stay
inside the application. Authorization and value-completion events have no
duration or outcome; `toolName` is optional for those milestones.

Unknown or repeated record attributes are rejected. Resource/scope attributes,
trace context, severity, and unknown envelope fields are ignored by ingestion
and never become canonical analytics data. The SDK exports only this profile
and its instrumentation scope name; it does not capture arbitrary baggage,
resource metadata, arguments, responses, errors, credentials, or content.

## HTTP and delivery

The SDK sends `application/json` with `Authorization: Bearer <write key>` and
`Accept: application/json`. The receiver accepts JSON and `application/x-protobuf`,
each optionally gzip-compressed. Responses match the request encoding. Successful
committed batches receive HTTP 200 with `{}` for JSON or an empty Protobuf message.
The receiver validates every event and the authorized project before writing;
it uses whole-batch acceptance, rather than partial success.

Receiver defaults are 1 MiB for both compressed and decompressed bodies, 1000
events per request, 16 concurrent requests, and 4 outstanding writes. The profile
codecs themselves cap records at 1000. SDK defaults batch 100 records within a
1000-event/1 MiB queue. A write timeout may still commit later; retries must reuse
event IDs. Queues are in memory and process termination can lose unflushed data.

Collectors must preserve event names, attributes, timestamps, and IDs. Use a
dedicated logs pipeline without sampling or payload enrichment. The supplied
Collector configuration uses Protobuf/gzip and disables asynchronous sending
queues so the downstream result reaches the SDK. A Collector with a queue or
batch processor can acknowledge before the receiver commits; document that
different delivery boundary if you choose it.

References: [OTLP](https://opentelemetry.io/docs/specs/otlp/),
[LogRecord model](https://opentelemetry.io/docs/specs/otel/logs/data-model/),
[MCP conventions](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md).
