# OTLP analytics receiver

This self-hosted service accepts the kit's metadata-only analytics event profile
as OTLP/HTTP logs and writes canonical events through the internal PostgreSQL
adapter. Integrating applications use the SDK's endpoint and write key; they do
not need database credentials or a database driver.

The public handler is also usable in-process:

```ts
import { createOtlpHandler } from '@kometolabs/mcp-analytics-receiver';

const handler = createOtlpHandler({
  projectId: 'my-product',
  writeKey: process.env.ANALYTICS_WRITE_KEY!,
  sink: internalStorageSink,
});
const response = await handler(request);
```

`internalStorageSink` resolves only after the batch commits. The supplied CLI
creates this sink with the PostgreSQL adapter. The handler validates the whole
batch and its authorized project before calling it. PostgreSQL's
`(project_id, event_id)` uniqueness makes ambiguous retries idempotent.

An optional `onResult({ status, events })` callback runs after every non-health
request, including 404/405 and busy responses. It receives only the HTTP status
and the event count; errors it throws are ignored.

## HTTP interface

- `POST /v1/logs`: `Authorization: Bearer <write key>`, with `application/json`
  or `application/x-protobuf`. Both encodings accept `Content-Encoding: gzip`.
  A successful committed batch returns HTTP 200 and the matching empty OTLP
  response. This service returns whole-batch success or failure, not partial
  acceptance.
- `GET /health`: a bounded database health check in the CLI. It does not expose
  connection details or require the write key.

The receiver implements the kit's documented analytics profile, rather than
arbitrary application logs or trace/metric ingestion. It discards resource/scope
metadata and validates decoded events with the SDK's canonical schema. Unknown
record attributes and payload bodies are rejected. It never logs request bodies,
keys, or raw storage errors.

Defaults limit compressed and decompressed bodies to 1 MiB, events to 1000 per
request, simultaneous requests to 16, and simultaneous sink writes to 4. Body
reads have a 10-second deadline and writes a 5-second deadline. A timed-out write
continues to hold its slot until the underlying operation settles, so repeating
requests cannot accumulate unlimited hung writes. A late write can still commit;
clients retry with the same event IDs. Errors return sanitized OTLP statuses;
storage failures and overload return 503 with `Retry-After: 1`.

## CLI configuration

The package installs two commands: `mcp-analytics-receiver` (this service) and
`mcp-analytics-admin` (owner tasks, below). In this repository, build the
workspace and run `node packages/receiver/dist/cli.js`. Configure the receiver
with:

- `ANALYTICS_WRITE_KEY`: required visible ASCII token of at least 16 characters.
  Use an alphanumeric/base64url token for compatibility with the SDK.
- `ANALYTICS_PROJECT_ID`: required authorized project (1-64 letters, digits,
  underscores, dots, or hyphens). Compose supplies `demo` for the synthetic demo.
- `ANALYTICS_DATABASE_URL`: optional PostgreSQL URL. `DATABASE_URL` is a fallback;
  otherwise standard `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, and `PGPASSWORD`
  configure the pool. Compose uses separate variables so special characters in
  passwords do not need URI encoding.
- `ANALYTICS_HOST`: default `127.0.0.1`; the supplied Docker image uses `0.0.0.0`
  inside its container.
- `ANALYTICS_PORT`: default 4318. Compose exposes localhost 4319 to avoid the demo
  MCP server's existing 4318 port.

Startup fails with a message naming each missing or invalid variable
(`ANALYTICS_PROJECT_ID`, `ANALYTICS_WRITE_KEY`, `ANALYTICS_PORT`, `ANALYTICS_HOST`,
the database URL, or `PGPORT`); values are never echoed.

The CLI logs the first rejected request of each HTTP status at once, then a
per-minute summary of later rejections, and a final summary on shutdown. Each
line has the status, a count, and a short hint (for example 401 "check the write
key", 403 "check ANALYTICS_PROJECT_ID and the sender projectId"). Request bodies,
keys, and event values are never logged.

The receiver uses a restricted writer role and assumes the owner has applied
the schema and grants with `mcp-analytics-admin migrate`. It never migrates with
writer credentials. The supplied Compose deployment provides the schema and
database services.

From the repository root, run `docker compose up -d --build --wait receiver`
after migration. To run the CLI on the host alongside the MCP demo, use
`ANALYTICS_PORT=4319 pnpm receiver:serve`; the copied `.env` supplies its database
and write-key configuration. Both modes use the restricted `mcp_writer` role.
Packed adapter installations expose their SQL through the
`@kometolabs/mcp-analytics-postgres/schema.sql` and `roles.sql` exports.

An existing OpenTelemetry Collector can forward the analytics event stream to
`/v1/logs` with the matching write key and project. Both JSON and Protobuf are
supported, including the Collector's usual Protobuf/gzip output. Preserve event
attributes and event names. Never sample away user/milestone history needed by
the adoption queries.

The supplied [Collector setup](../../otel/README.md) and optional Compose profile
provide a pinned forwarding configuration. The complete event-name/attribute
mapping is documented in the SDK's [OTLP profile](../sdk/OTLP.md).

## Admin CLI

`mcp-analytics-admin` connects as the database owner with `ADMIN_DATABASE_URL`
or the standard `PG*` variables, on one session. It prints neither credentials
nor event data; database errors become a generic message. Help and argument
errors need no database. Exit codes: 0 success, 1 failure, 2 usage error.

```sh
mcp-analytics-admin migrate
mcp-analytics-admin configure --project my-product --server docs-mcp --environment production \
  --value-tool create_report            # or --application; [--existing-user-days 14]
mcp-analytics-admin retention --days 30
mcp-analytics-admin forget-subject --project my-product --subject-hash <64 hex> >> deletions.jsonl
mcp-analytics-admin reapply-deletions deletions.jsonl   # after restoring a backup
```

- `migrate` applies the packaged schema and roles in one transaction, reports
  the schema version (for example `version 2 (was 1)`), and refuses a newer
  schema. Roles are created NOLOGIN; enable login and set passwords yourself.
- `configure` creates a dataset's value definition. A definition cannot change;
  rerunning with the same one is harmless, and only `--existing-user-days` (0-365,
  default 14) can be updated. It warns when that window plus the 7-day activation
  window reaches `--retention-days` (default 30), because no first-observed cohort
  could then complete activation before its events are purged.
- `retention` deletes events older than `--days` (default 30). It is not
  scheduled; run it from your own scheduler.
- `forget-subject` deletes one user's events in a project, optionally only for
  `--key-version`. With `--issuer I --id ID [--tenant T] [--type user|account|service]`
  instead of `--subject-hash`, it hashes the identity with
  `ANALYTICS_IDENTITY_SECRET`, exactly as the SDK does. It writes one JSON
  deletion record to stdout, containing only the project, the hash, the key
  version, and the time, and its summary to stderr. Keep the records with your
  backups.
- `reapply-deletions` replays saved records after a restore. It checks every line
  before deleting anything.

Stop collection and let outstanding SDK batches settle before deleting a
subject, or a late retry can reinsert an event. The same commands are available
in-process as `runAdmin(argv, { query })` from `@kometolabs/mcp-analytics-receiver/admin`;
`pnpm demo:migrate` and `pnpm demo:retention` use it.

## Verification

`pnpm test:packages` packs this package, installs it offline in a clean project
with its dependencies, and runs both commands. `pnpm test:deployment` builds and
starts a separate Compose project with random localhost ports and disposable
volumes. It exercises the real Collector, PostgreSQL, service restarts, SDK
shutdown, every admin command (including deletion reapplication on a restored
backup), and Grafana provisioning, then removes its own resources.
