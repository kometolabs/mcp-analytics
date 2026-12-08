# MCP Analytics backend

By [Kometo Labs](https://kometo.co). Part of [MCP Analytics](https://github.com/kometolabs/mcp-analytics#readme).

The self-hosted side of [`@kometolabs/mcp-analytics`](../sdk/README.md): an
OTLP/HTTP receiver, PostgreSQL storage and schema, the `mcp-analytics-admin`
CLI, and a deployment generator. Applications only need the SDK and one
connection string; database credentials stay here.

## Install a backend

```sh
npx @kometolabs/mcp-analytics-receiver init my-analytics
cd my-analytics && docker compose up -d
```

`init` writes three things into the directory and prints the two settings the
MCP server needs (`MCP_ANALYTICS_URL` and `MCP_ANALYTICS_IDENTITY_SECRET`), the
command that installs the coding-agent skill, and the Grafana login:

- `compose.yaml`: PostgreSQL 18, a one-shot `migrate` service
  (`mcp-analytics-admin migrate`: schema, roles, and the writer and reader
  passwords), the receiver, Grafana with the provisioned analytics page, and a
  one-shot `grafana-setup` that creates the Viewer account. The receiver and
  Grafana wait for `migrate`.
- `grafana/`: the datasource and dashboard provisioning and the Viewer setup script.
- `.env` (mode 600): the receiver image, the project, a fresh write key and
  identity secret, random passwords for PostgreSQL (owner, writer, reader) and
  Grafana (admin, viewer), and the host bindings.

Options: `--project P` (default: the directory name), `--public-url URL` (where
applications reach the receiver, used in the printed connection string; default
`http://localhost:4319`), `--image IMAGE` (default:
`ghcr.io/kometolabs/mcp-analytics-receiver:<this version>`).

Both commands are safe to rerun. `init` never overwrites `.env`, so the
database passwords stay valid, and leaves `compose.yaml` and `grafana/` alone
unless `--force` is given (see [Upgrade an existing deployment](#upgrade-an-existing-deployment)).
`docker compose up -d` reruns the idempotent migration. With Docker Engine 25
or later, the health checks that order startup run every 2 seconds while a
service starts and every 30 seconds after; older engines start about 30
seconds slower.

Every port is published on `127.0.0.1` by default. Before applications on other
hosts can send events, put an HTTPS reverse proxy in front of the receiver (and
Grafana), or set `MCP_ANALYTICS_BIND` / `GRAFANA_BIND` in `.env`, and set
`MCP_ANALYTICS_PUBLIC_URL` to the public address. The value action, which the
page shows as "Not configured" until it is set, is a later step:

```sh
docker compose run --rm migrate mcp-analytics-admin configure \
  --project my-analytics --server default --environment production --value-tool create_report
```

### Upgrade an existing deployment

`init` never changes `.env`, which pins the receiver image, so an upgrade
takes three steps in the deployment directory. Use the same version in both
of the first two:

1. Refresh the templates with
   `npx @kometolabs/mcp-analytics-receiver@<version> init . --force`. This
   rewrites `compose.yaml` and `grafana/` and keeps `.env`. Keep your own
   changes (memory limits, for example) in a `compose.override.yaml` next to
   `compose.yaml`: Compose merges it automatically and `init` never touches it.
2. Set `MCP_ANALYTICS_IMAGE=ghcr.io/kometolabs/mcp-analytics-receiver:<version>`
   in `.env`.
3. Run `docker compose pull && docker compose up -d`. Compose recreates the
   services whose configuration changed and reruns `migrate`, which upgrades
   the schema. Data stays in the volumes. A restarted receiver is unavailable
   for a few seconds; the SDK keeps retrying queued events for up to 30
   seconds.

### Resources

Measured with the demo and the [performance baseline](../../docs/performance-baseline.md)
(100,000 events, all query budgets met):

| Service | Idle RAM | Under load |
|---|---|---|
| Receiver | about 25 MiB | 61 MiB peak, run under a 256 MiB limit |
| PostgreSQL | about 30 MiB | 117-213 MiB while ingesting, up to 588 MiB while ingesting and querying together, run under a 1 GiB limit |
| Grafana (optional if you use your own) | about 280 MiB | not measured |

The PostgreSQL figures are container memory, which counts file cache that the
system reclaims under pressure: spare RAM makes dashboard queries faster but
is not required. Plan for about 256 MB of free RAM for the receiver and
PostgreSQL, and 512 MB to 1 GB with the bundled Grafana. Disk: about 47 MiB of table and indexes per 100,000 events (about
0.5 KB per event); `mcp-analytics-admin retention` deletes old events.

If you limit Grafana's memory (`mem_limit`), give it at least 512 MiB. Grafana
13 idles at around 320 MiB, and under a 384 MiB limit it kept re-reading its
files from disk.

### Container image

`ghcr.io/kometolabs/mcp-analytics-receiver` installs the packed SDK and receiver
with their production dependencies. Both bins are on `PATH`; the default command
is `mcp-analytics-receiver`, and `mcp-analytics-admin` runs the owner tasks.
Build it locally from the repository root with
`docker build -f packages/receiver/Dockerfile -t mcp-analytics-receiver .` and
pass `--image mcp-analytics-receiver` to `init`. The same Dockerfile has a
`demo` target for the repository's synthetic demo.

## In-process handler

The public handler is also usable in-process:

```ts
import { createOtlpHandler } from '@kometolabs/mcp-analytics-receiver';

const handler = createOtlpHandler({
  projectId: 'my-product',
  writeKey: process.env.MCP_ANALYTICS_WRITE_KEY!,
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

The receiver implements MCP Analytics' documented analytics profile, rather than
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

## Receiver configuration

The package installs two commands: `mcp-analytics-receiver` (this service, plus
`init`) and `mcp-analytics-admin` (owner tasks, below). In this repository,
build the workspace and run `node packages/receiver/dist/cli.js`. Configure the
receiver with:

- `MCP_ANALYTICS_WRITE_KEY`: required visible ASCII token of at least 16 characters.
  Use an alphanumeric/base64url token, as `init` generates: it travels in the
  user part of the SDK's connection string.
- `MCP_ANALYTICS_PROJECT_ID`: required authorized project (1-64 letters, digits,
  underscores, dots, or hyphens). Compose supplies `demo` for the synthetic demo.
- `MCP_ANALYTICS_DATABASE_URL`: optional PostgreSQL URL. `DATABASE_URL` is a fallback;
  otherwise standard `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, and `PGPASSWORD`
  configure the pool. Compose uses separate variables so special characters in
  passwords do not need URI encoding.
- `MCP_ANALYTICS_HOST`: default `127.0.0.1`; the supplied Docker image uses `0.0.0.0`
  inside its container.
- `MCP_ANALYTICS_PORT`: default 4318. Compose exposes localhost 4319 to avoid the demo
  MCP server's existing 4318 port.

Startup fails with a message naming each missing or invalid variable
(`MCP_ANALYTICS_PROJECT_ID`, `MCP_ANALYTICS_WRITE_KEY`, `MCP_ANALYTICS_PORT`, `MCP_ANALYTICS_HOST`,
the database URL, or `PGPORT`); values are never echoed.

The CLI logs the first rejected request of each HTTP status at once, then a
per-minute summary of later rejections, and a final summary on shutdown. Each
line has the status, a count, and a short hint (for example 401 "check the write
key", 403 "check MCP_ANALYTICS_PROJECT_ID and the sender projectId"). Request bodies,
keys, and event values are never logged.

The receiver uses a restricted writer role and assumes the owner has applied
the schema and grants with `mcp-analytics-admin migrate`. It never migrates with
writer credentials. Both Compose files run `migrate` as a one-shot service
before the receiver starts.

In this repository, `docker compose up -d receiver` builds and starts it (with
PostgreSQL and the migration). To run the CLI on the host alongside the MCP
demo, use `MCP_ANALYTICS_PORT=4319 pnpm receiver:serve`; the copied `.env`
supplies its database and write-key configuration. Both modes use the
restricted `mcp_writer` role.

An existing OpenTelemetry Collector can forward the analytics event stream to
`/v1/logs` with the matching write key and project. Both JSON and Protobuf are
supported, including the Collector's usual Protobuf/gzip output. Preserve event
attributes and event names. Never sample away user/milestone history needed by
the adoption queries.

The supplied [Collector setup](../../otel/README.md) and optional Compose profile
provide a pinned forwarding configuration. The complete event-name/attribute
mapping is documented in the SDK's [OTLP profile](../sdk/OTLP.md).

## PostgreSQL storage

The `./postgres` subpath, with `./schema.sql` and `./roles.sql`, is the storage layer the receiver uses.

`createPostgresSink` provides server-side persistence for the OTLP receiver and
advanced direct integrations. It accepts an operator-owned query function and
does not open a connection or keep credentials. Ordinary applications use the
SDK's connection string instead.

```ts
import { createPostgresSink } from '@kometolabs/mcp-analytics-receiver/postgres';

const sink = createPostgresSink((text, values) => pool.query(text, values));
// Pass sink to createAnalytics from @kometolabs/mcp-analytics.
```

Apply the schema and roles as the database owner, most simply with
`mcp-analytics-admin migrate` (or `migrateSchema` below). A batch uses one parameterized
INSERT and resolves after its transaction commits when the supplied connection is
in autocommit mode. If the application supplies a connection already inside a
transaction, it owns that transaction's commit and must not treat the sink's
resolution as a durable commit. Prefer a pool-level autocommit query callback.

Packed installations include the same SQL assets under the public
`@kometolabs/mcp-analytics-receiver/schema.sql` and
`@kometolabs/mcp-analytics-receiver/roles.sql` exports. Operators can locate and read
them without knowing the package's directory layout:

```ts
import { readFile } from 'node:fs/promises';
const schema = await readFile(new URL(import.meta.resolve('@kometolabs/mcp-analytics-receiver/schema.sql')), 'utf8');
await operatorPool.query(schema);
```

`pnpm test:packages` verifies the packed dependency metadata, clean TypeScript
and runtime imports, byte-for-byte inclusion of these SQL files, and the
`LICENSE` and `NOTICE` files.

`(project_id, event_id)` uniqueness makes repeated delivery idempotent. Tool
requests retried by an MCP client remain separate observations with separate IDs.
All events are validated before the statement executes, so a malformed event
rejects the entire batch without a partial insert. Driver errors are replaced
with generic messages to avoid accidentally forwarding sensitive parameters.

A cohort starts at the subject's earliest retained authorization or tool call,
which also freezes its client/source; an authorization wins only on an equal
timestamp, so a later grant never re-dates a cohort. Cohorts are separated by
project, server, environment, identity key version, and subject type.
Tool-call entries within `existing_user_days` (default 14, 0-365) of the start
of retained identified history in that scope are labelled `existing`: users
already active at installation, after a retention purge, or after key rotation.
They are excluded from adoption metrics. Keep `existing_user_days + 7` below
the raw-event retention period, or no first-observed cohort can mature.

There is no default value action. Each project/server/environment needs a
`project_settings` row with `value_tool` (successful calls of that tool) or
`value_mode = 'application'` (explicit `value_completed` events); create it with
`mcp-analytics-admin configure` or `configureDataset`. Without a row, value
metrics are unavailable rather than zero. The definition is immutable within a
dataset: both refuse to change it, and only `existing_user_days` can be updated.
Create a new server/environment key for a changed definition.
Seven-day activation and week-two retention are half-open windows.

Reports call `mcp_analytics.subject_cohorts_at(cutoff, projects, servers,
environments, started_from)` with their exclusive range end (capped at now),
the selected datasets as text arrays, and the range start. Entry and milestones
use only events before the cutoff, so later events cannot rewrite an earlier
report. Dataset filters never change how a cohort is classified;
`started_from` limits which cohorts get activation and return lookups, while
earlier entries still define the start of history. Every argument is required:
a NULL returns no rows. The one-argument `subject_cohorts_at(cutoff)` and the
`subject_cohorts` view (current time) return every dataset. Grafana separately
excludes incomplete activation and retention observation windows.

`sql/002-roles.sql` creates two NOLOGIN roles and grants only the needed
permissions. `mcp-analytics-admin migrate` enables login when given passwords. The reader can query the
approved views (`grafana_events`, `grafana_settings`, `subject_cohorts`) and
execute both cohort functions, cannot query base tables, and cannot write. The
functions return only the approved cohort columns, have a fixed search path, and
revoke default PUBLIC execution. The writer can
insert events and read only conflict-key columns. It cannot alter settings or
delete events. Neither role should own the schema or be a superuser.

Reapply both SQL files when upgrading an existing installation. The schema file
converges an earlier alpha schema without deleting events: it removes the old
value-action default, adds `existing_user_days`, and recreates changed cohort
functions; the roles file restores the reader grants. The schema file records
its version (currently 2; the first, unversioned alpha counts as 1) in the
one-row `mcp_analytics.schema_info` table, which neither role can read, and
refuses to run over a newer schema. `mcp-analytics-admin migrate` and the demo's
`pnpm demo:migrate` apply both files in one transaction. Independent dashboard-value checks and the
hand-calculated fixture ledger are described in the repository's
`docs/dashboard-reconciliation.md`.

Operators use `purgeEventsBefore(query, cutoff)` for retention and
`deleteSubjectEvents(query, { projectId, subjectHash, identityKeyVersion? })` for
deletion. Both need an owner/operator connection and resolve to the number of
deleted events when the driver reports it (`rowCount` in `pg`).
`mcp-analytics-admin` wraps them as `retention` and `forget-subject`. Stop new collection and drain
or discard outstanding SDK batches before deleting a subject, otherwise a late
retry can reinsert an old event. Views contain no stored rollups and reflect
deletion immediately. Backup expiry and restoring deletion records remain
operator responsibilities.

### Owner operations

These take a query function on one owner session (`client.query`, not a pool),
because `migrateSchema` runs a transaction.

```ts
import { configureDataset, migrateSchema, readSchemaVersion } from '@kometolabs/mcp-analytics-receiver/postgres';

const query = (text, values) => client.query(text, values);
await migrateSchema(query);            // { from: 1, to: 2 }; null for a new database
await migrateSchema(query, { writer: writerPassword, reader: readerPassword }); // also enables login
await configureDataset(query, { projectId: 'my-product', serverId: 'docs-mcp',
  environment: 'production', mode: 'tool', valueTool: 'create_report' });
await readSchemaVersion(query);        // 2
```

`configureDataset` resolves to `created`, `unchanged`, or `updated` (only the
existing-user window changed) and throws `DefinitionChangeError` for a different
value definition. `SCHEMA_VERSION` is the version the packaged schema file
installs.

## Admin CLI

`mcp-analytics-admin` connects as the database owner with `MCP_ANALYTICS_ADMIN_DATABASE_URL`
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
  schema. Roles are created NOLOGIN. With `MCP_ANALYTICS_WRITER_PASSWORD` or
  `MCP_ANALYTICS_READER_PASSWORD` set, it also enables login for `mcp_writer` or
  `mcp_reader` with that password, in the same transaction; PostgreSQL quotes
  the value server-side and it is never printed. Rerunning with a new value
  rotates the password.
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
  `MCP_ANALYTICS_IDENTITY_SECRET`, exactly as the SDK does. It writes one JSON
  deletion record to stdout, containing only the project, the hash, the key
  version, and the time, and its summary to stderr. Keep the records with your
  backups.
- `reapply-deletions` replays saved records after a restore. It checks every line
  before deleting anything.

Stop collection and let outstanding SDK batches settle before deleting a
subject, or a late retry can reinsert an event. The same commands are available
in-process as `runAdmin(argv, { query })` from `@kometolabs/mcp-analytics-receiver/admin`;
`pnpm demo:migrate` and `pnpm demo:retention` use it. In a deployment made by
`init`, run them in the image: `docker compose run --rm migrate mcp-analytics-admin <command>`.

## Verification

`pnpm test:packages` packs this package, installs it offline in a clean project
with its dependencies, and runs both commands, including `init`. `pnpm test:init`
builds the image, runs `init` and `docker compose up` in a temporary directory,
sends events with the printed connection string, reads them back through
Grafana as the Viewer, and checks that rerunning both commands keeps `.env` and
the data. `pnpm test:demo` runs `docker compose --profile demo up -d` without a
`.env`. `pnpm test:deployment` builds and
starts a separate Compose project with random localhost ports and disposable
volumes. It exercises the real Collector, PostgreSQL, service restarts, SDK
shutdown, every admin command (including deletion reapplication on a restored
backup), and Grafana provisioning, then removes its own resources.
