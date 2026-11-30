# Metrics and operations

What the analytics page measures, where its numbers stop, and what the
operator is responsible for.

## The page

Active users, observed tool calls, success rate, p95 server duration, activity
over time, tool and client breakdowns, seven-day activation, week-two return,
and a coverage table that shows how much of the data the other panels rest on
(identified calls, known-client calls, existing users, eligible and pending
cohorts, and the value action). Filters: project, server, environment, client,
and cohort.

## Collection boundaries

- Events contain only a fixed metadata schema. Arguments, results, raw errors,
  credentials, raw subject IDs, resource contents, free-text intent, and
  arbitrary properties are excluded. User and operation identifiers are
  HMAC-hashed in the application. Unknown tool and client values become fixed
  labels; unrecognized source tags are omitted.
- `observe()` records a summary after the handler settles, timestamped at its
  start. Counts therefore describe **observed tool-call summaries**. A crash
  during execution can leave no event. Calls the MCP SDK rejects before the
  handler (invalid arguments, unknown tools, failed authentication) are not
  tool calls. There is no complete pending, timeout, or cancellation
  accounting in this alpha.
- Successful outcomes enter the success-rate denominator together with tool
  errors and exceptions. Intermediate `input_required` results are separate
  attempts. Server duration is not client-perceived latency.
- **Users** are the configured application user or account identities, hashed
  locally. A shared or service account counts as one user, so this is not
  necessarily a count of people. Unidentified calls count in usage totals and
  stay out of user funnels. The client label is self-reported by the MCP
  client and not verified.
- Delivery is best effort before the receiver acknowledges a batch. Queues,
  retries, and flushes are bounded; `getStats()` reports dropped events and
  sink errors. An expired or unconfirmed batch can still commit if a write that
  already started finishes late. Killing the process loses unflushed events.
  This is not a billing meter.

## Cohorts, activation, and return

A cohort starts at the subject's earliest retained authorization or tool call
and keeps the client and source of that entry. Tool-call entries in the first
`existing_user_days` (default 14) of retained history are existing users, not
new cohorts, so installing on a live product, retention purges, and key
rotation do not inflate adoption. Activation needs seven complete days;
week-two return needs 14 complete days after activation. Pending windows are
shown. Client filters on activity use each call's client, while adoption uses
the cohort-entry client; the `Cohort` filter splits adoption into authorization
and first-observed cohorts.

Cohorts are computed from retained events, not a permanent identity ledger.
After entry events expire, first-observed history may be incomplete, so treat
first-observed cohorts as bounded by retained history, not first-ever
customers. The default 30-day retention covers the displayed windows; keep
`existing_user_days + 7` below the retention period, or no first-observed
cohort can mature.

## The value action

"Successful value action" needs a definition per project, server, and
environment: either successful calls of one tool, or explicit
`value_completed` milestones from the application (`recordMilestone`). There is
no default. Until it is set, the page shows it as "Not configured" instead of
zero. Definitions cannot change within a dataset; use a new server or
environment for a different one.

```sh
mcp-analytics-admin configure --project my-product --server default \
  --environment production --value-tool create_report     # or --application
```

In a deployment made by `init`, prefix it with
`docker compose run --rm migrate`.

## Operations

`mcp-analytics-admin` runs the owner tasks: `migrate`, `configure`,
`retention --days 30`, `forget-subject` (by subject hash, or by identity hashed
with `MCP_ANALYTICS_IDENTITY_SECRET`, printing a deletion record), and
`reapply-deletions` after a restore. See the
[backend guide](../packages/receiver/README.md#admin-cli).

- **Retention is not automatic.** Run `retention` from your own scheduler. The
  normal writer role cannot delete records.
- **Deletion:** stop collection and let outstanding batches settle before
  deleting a subject, so a late retry cannot reinsert an event. Views have no
  stored rollups and reflect a deletion immediately.
- **Backups** belong to the operator: access, expiry, and keeping the deletion
  records. After restoring a backup, reapply the deletions before serving
  analytics.
- **Identity secrets:** keep the secret, and earlier key versions, available to
  resolve deletion requests by identity. Never reuse a secret across projects.
  Rotating it breaks user continuity.
- Use a separate analytics schema and writer role. Grafana gets a read-only
  role limited to the approved views and the cohort functions. Apply the SQL as
  the database owner, never through the writer.
