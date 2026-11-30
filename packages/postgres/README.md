# PostgreSQL adapter

`createPostgresSink` provides server-side persistence for the OTLP receiver and
advanced direct integrations. It accepts an operator-owned query function and
does not open a connection, keep credentials, or require the `pg` package.
Ordinary applications configure the SDK's OTLP endpoint and write key.

```ts
import { createPostgresSink } from '@kometolabs/mcp-analytics-postgres';

const sink = createPostgresSink((text, values) => pool.query(text, values));
// Pass sink to createAnalytics from @kometolabs/mcp-analytics.
```

Apply the schema and roles as the database owner, most simply with
`mcp-analytics-admin migrate` from `@kometolabs/mcp-analytics-receiver` (or
`migrateSchema` below). A batch uses one parameterized
INSERT and resolves after its transaction commits when the supplied connection is
in autocommit mode. If the application supplies a connection already inside a
transaction, it owns that transaction's commit and must not treat the sink's
resolution as a durable commit. Prefer a pool-level autocommit query callback.

Packed installations include the same SQL assets under the public
`@kometolabs/mcp-analytics-postgres/schema.sql` and
`@kometolabs/mcp-analytics-postgres/roles.sql` exports. Operators can locate and read
them without knowing the package's directory layout:

```ts
import { readFile } from 'node:fs/promises';
const schema = await readFile(new URL(import.meta.resolve('@kometolabs/mcp-analytics-postgres/schema.sql')), 'utf8');
await operatorPool.query(schema);
```

Build and pack the SDK and adapter, then install both `.tgz` files together.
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
permissions. The deployment enables login and supplies credentials. The reader can query the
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

## Owner operations

These take a query function on one owner session (`client.query`, not a pool),
because `migrateSchema` runs a transaction. They still need no `pg` dependency.

```ts
import { configureDataset, migrateSchema, readSchemaVersion } from '@kometolabs/mcp-analytics-postgres';

const query = (text, values) => client.query(text, values);
await migrateSchema(query);            // { from: 1, to: 2 }; null for a new database
await configureDataset(query, { projectId: 'my-product', serverId: 'docs-mcp',
  environment: 'production', mode: 'tool', valueTool: 'create_report' });
await readSchemaVersion(query);        // 2
```

`configureDataset` resolves to `created`, `unchanged`, or `updated` (only the
existing-user window changed) and throws `DefinitionChangeError` for a different
value definition. `SCHEMA_VERSION` is the version the packaged schema file
installs.
