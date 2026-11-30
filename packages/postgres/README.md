# PostgreSQL adapter

`createPostgresSink` provides server-side persistence for the OTLP receiver and
advanced direct integrations. It accepts an operator-owned query function and
does not open a connection, keep credentials, or require the `pg` package.
Ordinary applications configure the SDK's OTLP endpoint and write key.

```ts
import { createPostgresSink } from '@mcp-analytics/postgres';

const sink = createPostgresSink((text, values) => pool.query(text, values));
// Pass sink to createAnalytics from @mcp-analytics/sdk.
```

Apply `sql/001-schema.sql` as the database owner. A batch uses one parameterized
INSERT and resolves after its transaction commits when the supplied connection is
in autocommit mode. If the application supplies a connection already inside a
transaction, it owns that transaction's commit and must not treat the sink's
resolution as a durable commit. Prefer a pool-level autocommit query callback.

Packed installations include the same SQL assets under the public
`@mcp-analytics/postgres/schema.sql` and
`@mcp-analytics/postgres/demo-roles.sql` exports. Operators can locate and read
them without knowing the package's directory layout:

```ts
import { readFile } from 'node:fs/promises';
const schema = await readFile(new URL(import.meta.resolve('@mcp-analytics/postgres/schema.sql')), 'utf8');
await operatorPool.query(schema);
```

Build and pack the SDK and adapter, then install both `.tgz` files together.
`pnpm test:packages` verifies the packed dependency metadata, clean TypeScript
and runtime imports, and byte-for-byte inclusion of these SQL files.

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

There is no default value action. Insert a `project_settings` row per
project/server/environment with `value_tool` (successful calls of that tool) or
`value_mode = 'application'` (explicit `value_completed` events). Without a row,
value metrics are unavailable rather than zero. Keep the definition immutable
within a dataset; create a new server/environment key for a changed definition.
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

`sql/002-demo-roles.sql` creates two NOLOGIN demo roles and grants only the needed
permissions. The deployment supplies login credentials. The reader can query the
approved views (`grafana_events`, `grafana_settings`, `subject_cohorts`) and
execute both cohort functions, cannot query base tables, and cannot write. The
functions return only the approved cohort columns, have a fixed search path, and
revoke default PUBLIC execution. The writer can
insert events and read only conflict-key columns. It cannot alter settings or
delete events. Neither role should own the schema or be a superuser.

Reapply both SQL files when upgrading an existing installation. The schema file
converges an earlier alpha schema without deleting events: it removes the old
value-action default, adds `existing_user_days`, and recreates changed cohort
functions; the roles file restores the reader grants. The demo command
`pnpm demo:migrate` does this. Independent dashboard-value checks and the
hand-calculated fixture ledger are described in the repository's
`docs/dashboard-reconciliation.md`.

Operators use `purgeEventsBefore(query, cutoff)` for retention and
`deleteSubjectEvents(query, { projectId, subjectHash, identityKeyVersion? })` for
deletion. Both need an owner/operator connection. Stop new collection and drain
or discard outstanding SDK batches before deleting a subject, otherwise a late
retry can reinsert an old event. Views contain no stored rollups and reflect
deletion immediately. Backup expiry and restoring deletion records remain
operator responsibilities.
