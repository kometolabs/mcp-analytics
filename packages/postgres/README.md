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

The cohort view freezes client/source at the first authorization event, or the
first observed tool request when no authorization exists. It separates project,
server, environment, identity key version, and subject type. Activation uses
successful `create_report` calls by default; configure `project_settings` before
ingestion. Application mode uses explicit `value_completed` events instead. Keep
the definition immutable within a dataset; create a new server/environment key
for a changed definition. Seven-day activation and week-two retention are
half-open windows. Historical reports query
`mcp_analytics.subject_cohorts_at(cutoff)` with their exclusive range end, capped
at now. Entry and milestones are computed from events before that cutoff, so
later authorizations cannot rewrite an earlier report's first-observed cohort.
The existing `subject_cohorts` view uses the current time. Grafana separately
excludes incomplete activation and retention observation windows.

`sql/002-demo-roles.sql` creates two NOLOGIN demo roles and grants only the needed
permissions. The deployment supplies login credentials. The reader can query the
two approved views and execute the cutoff-aware cohort function, cannot query
base tables, and cannot write. The function returns only the approved cohort
columns, has a fixed search path, and revokes default PUBLIC execution. The writer can
insert events and read only conflict-key columns. It cannot alter settings or
delete events. Neither role should own the schema or be a superuser.

Reapply both SQL files when upgrading an existing installation. This adds the
cohort function and its reader grant without deleting events. The demo command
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
