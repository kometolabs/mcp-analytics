# MCP analytics

A lightweight TypeScript SDK and **one Grafana analytics page**, backed by PostgreSQL you operate. The standalone alpha includes an isolated synthetic MCP demo. It does not access PreVibe or another application's code, credentials, services, or data.

The page shows active users, observed tool calls, success rate, p95 duration, activity over time, tool/client breakdowns, seven-day activation, and week-two return. Everything in the supplied demo is fictional.

## Verify without Docker

Requires Node.js 22.18+ and pnpm 12.23.0. Install packages and build:

```sh
pnpm install
pnpm build
pnpm demo:verify
```

The verifier runs the real MCP handler and public analytics SDK through an in-process OTLP receiver into PGlite, an embedded PostgreSQL engine. It seeds deterministic fixtures, retries JSON/Protobuf batches, exercises successful/failed MCP tools, checks a sensitive canary stays out of analytics, and executes every page query with default, client, historical, and empty selections. It also verifies the restricted database reader. This checks the data path and SQL; it does not start or visually verify Grafana.

```sh
pnpm typecheck
pnpm test
pnpm test:packages
```

The tests cover metadata validation, handler behavior, the MCP adapter against a real `McpServer` and in the second example server, diagnostics and configuration errors, queue/retry limits, OTLP JSON/Protobuf/gzip, authentication and ingestion limits, receiver rejection logging, SQL permissions, schema versioning, cohort classification, deletion, retention boundaries, every admin CLI command, Viewer account setup, and the synthetic end-to-end path. Package verification packs the SDK, adapter, and receiver, installs the tarballs offline in clean temporary consumers outside the workspace, and checks runtime/TypeScript imports, shipped SQL assets, both receiver commands, and the `LICENSE` and `NOTICE` files.

`pnpm test:dashboard` runs the focused dashboard reconciliation checks. The
[fixture ledger](docs/dashboard-reconciliation.md) records independently
calculated answers for all 11 data panels, including filtered and historical
reports, incomplete windows, missing identities, duplicate delivery, and late
events. These tests also run as part of `pnpm test`.

## Open the Grafana demo

Requires Docker Engine with Compose and access to pull the pinned images. PostgreSQL and Grafana bind only to localhost. Run from this directory:

```sh
cp .env.example .env
pnpm install
pnpm build
docker compose up -d --wait postgres grafana
docker compose run --rm grafana-setup
pnpm demo:migrate
docker compose up -d --build --wait receiver
pnpm demo:seed
```

Open [MCP analytics in kiosk mode](http://localhost:3100/d/mcp-analytics-overview/mcp-analytics?kiosk=1). Sign in as `viewer` with `GRAFANA_VIEWER_PASSWORD` from `.env` (default `local-demo-viewer`). The page uses Grafana's native dark theme and built-in panels; no additional plugin is required. The Viewer account has this page as its home; the kiosk link hides Grafana navigation while retaining filters and the date picker. Kiosk is a URL setting and can be exited with Esc.

The setup command creates or updates the Viewer account, role, password, and preferences on an existing Grafana volume too. Existing `.env` files can omit the two new Viewer settings to use the defaults. A plain `docker compose up -d` also runs the receiver and setup service automatically; the commands above run setup in the foreground so errors are visible. The admin account remains available for configuration using `GRAFANA_ADMIN_PASSWORD` (the example uses `local-demo-grafana`). The demo defaults are deliberately public local credentials; choose separate credentials and an identity secret for any other installation. PostgreSQL uses localhost port 5439, Grafana 3100, the analytics receiver 4319, and the synthetic MCP endpoint 4318. These ports are configurable in `.env`.

For an existing demo, add the analytics settings from `.env.example`, rerun migration, start the receiver, and rerun Grafana setup. Reopen the kiosk link in a signed-out browser session. This preserves the existing database and Grafana volumes. If the admin password was changed in Grafana, put its current value in `.env` before running setup.

Start the synthetic server in a second terminal:

```sh
pnpm demo:serve
```

Then produce three real MCP calls through its localhost endpoint:

```sh
pnpm demo:exercise
```

The page refreshes every 30 seconds. The server supports Streamable HTTP on `http://127.0.0.1:4318/mcp`, including modern `2026-07-28` requests. Its fictional identity headers are a demo convenience, not authentication. It must remain localhost-only. Header and tool input contents are not exported into analytics.

Seeding and live calls send OTLP/HTTP JSON to `ANALYTICS_OTLP_ENDPOINT` with `ANALYTICS_WRITE_KEY`. The receiver validates the project and writes using its internal database credentials. The demo's operator connection is used only by migration and retention, which run `mcp-analytics-admin` (see [Operations](#operations)).

Seeding twice on the same UTC day is idempotent. Seeding on another day adds another explicitly fictional cohort dataset; use a fresh demo volume for a fresh history if needed. Stop services without deleting their data with:

```sh
docker compose down
```

If Grafana is already installed, use the [Grafana setup guide](grafana/README.md) to provision the same page and a restricted PostgreSQL connection.

## Use the SDK

The core package has **no runtime dependencies**. It observes an existing execution boundary; it does not require tool-schema changes or replacement transports. Build the workspace packages before importing them. The packages are local alpha packages, not published npm artifacts.

For an MCP TypeScript SDK v2 server, wrap `registerTool` once:

```ts
import { createAnalytics } from '@kometolabs/mcp-analytics';
import { observeTools } from '@kometolabs/mcp-analytics/mcp';

// Reads MCP_ANALYTICS_PROJECT_ID, MCP_ANALYTICS_SERVER_ID, MCP_ANALYTICS_ENVIRONMENT,
// MCP_ANALYTICS_ENDPOINT (receiver base URL), MCP_ANALYTICS_WRITE_KEY, and
// MCP_ANALYTICS_IDENTITY_SECRET (customer-held, >=32 bytes).
const analytics = createAnalytics({ clients: ['claude', 'chatgpt', 'cursor'] });
const register = observeTools(server, analytics, {
  subject: (ctx) => verifiedSubjectFrom(ctx.http?.authInfo), // may be async
});
register('create_report', config, handler);
```

Other execution boundaries call the core API directly; options can also be passed explicitly:

```ts
const analytics = createAnalytics({
  projectId: 'my-product',
  serverId: 'public-mcp',
  environment: 'production',
  identitySecret: process.env.MCP_ANALYTICS_IDENTITY_SECRET, // customer-held, >=32 bytes
  identityKeyVersion: 'v1',
  tools: ['search_documents', 'create_report'],
  clients: ['claude', 'chatgpt', 'cursor'],
  endpoint: process.env.MCP_ANALYTICS_ENDPOINT, // base URL; /v1/logs is appended
  writeKey: process.env.MCP_ANALYTICS_WRITE_KEY,
});

const result = await analytics.observeTool('create_report', () => existingHandler(args), {
  subject: { issuer: 'your-auth-issuer', tenant: 'your-tenant', id: verifiedSubjectId },
  clientApplication: normalizedClientLabel,
});

// Emit this only when your application observes a new authorization grant.
analytics.recordMilestone('authorization', {
  subject: { issuer: 'your-auth-issuer', tenant: 'your-tenant', id: verifiedSubjectId },
  clientApplication: normalizedClientLabel,
});

// During graceful application shutdown:
await analytics.close({ timeoutMs: 2000 });
```

A complete small stdio server is in [examples/minimal-server](examples/minimal-server/README.md). `existingHandler`, `verifiedSubjectFrom`, and verified identity resolution belong to your application. The application needs no database driver or database credentials. Delivery and configuration problems (a rejected write key or project, unknown tools or clients, a missing identity secret) are reported through `onDiagnostic`, or once each as a process warning when no callback is supplied. Invalid configuration names the failing field, never its value. The demo and receiver keep their own `ANALYTICS_*` variables; the `MCP_ANALYTICS_*` prefix avoids collisions inside host applications. A custom `sink` callback remains available for advanced integrations and tests. See the [SDK contract and defaults](packages/sdk/README.md), [OTLP profile](packages/sdk/OTLP.md), [receiver](packages/receiver/README.md), and [synthetic server](examples/demo/src/server.ts).

For installation outside this workspace, build and pack the SDK, then install its `.tgz` in the application. The server-side adapter is packed separately and includes SQL/setup assets; see its [installation notes](packages/postgres/README.md). The receiver package installs the `mcp-analytics-receiver` and `mcp-analytics-admin` commands. These packages have not been published to npm.

## Optional OpenTelemetry Collector

The direct SDK-to-receiver path needs no Collector. To test an existing-Collector topology with the supplied dedicated pipeline:

```sh
docker compose --profile collector up -d collector
ANALYTICS_OTLP_ENDPOINT=http://127.0.0.1:4320/v1/logs pnpm demo:seed
ANALYTICS_OTLP_ENDPOINT=http://127.0.0.1:4320/v1/logs pnpm demo:serve
```

The pinned Collector forwards Protobuf/gzip to the authenticated receiver. Its incoming HTTP port binds only to localhost and has no authentication; secure it separately before exposing it elsewhere. The pipeline preserves metadata and IDs and disables asynchronous exporter queues. See [Collector setup](otel/README.md) for adapting an existing installation and its acknowledgment boundary.

`pnpm test:deployment` builds and starts a separate Compose project with fresh volumes and random localhost ports. It verifies actual Collector forwarding into PostgreSQL, all 44 smoke-query scenarios, 396 exact panel results across 36 reconciliation states in both PostgreSQL and Grafana's datasource, process restarts, SDK exit/flush behavior, backup/restore with deletion reapplication, and Viewer provisioning. It removes only its own temporary containers and volumes, preserving the existing demo. Docker access and image downloads are required.

`pnpm test:dashboard:browser` adds Chrome checks for rendered fixture values,
rounding, units, and empty states. It requires `agent-browser` with its Chrome
runtime and writes screenshots under ignored `artifacts/`. On an existing demo,
run `pnpm demo:migrate` before refreshing the updated dashboard to apply the
historical-cohort function and reader grants; existing events are preserved.

Use a separate analytics schema and writer role. Grafana receives a read-only role limited to approved views and the historical-cohort function. Apply the SQL as a database operator, not through the ordinary writer. Configure the value action in `mcp_analytics.project_settings`; the demo chooses successful `create_report` calls. There is no default: a dataset without settings shows value metrics as unavailable and the page labels it `Not configured`. An asynchronous product can choose application mode and explicitly emit `value_completed`. Definitions are immutable per dataset in this alpha: use a new project/server/environment identity for a changed definition.

## Performance measurements

Run `pnpm bench:performance` for an isolated synthetic SDK, receiver, and database
benchmark. `pnpm bench:performance --record` also saves a complete baseline in
`docs/`. See the [results, method, and operating limits](docs/performance-baseline.md).
All seven fixed budgets pass on the reference profile, including a
100,000-event full refresh (maximum 1.56 s against 2.5 s with concurrent
writes). The benchmark exits nonzero if any budget is exceeded.

## Collection and metric boundaries

- Exported events contain only a fixed metadata schema. Arguments, results, raw errors, credentials, raw subject IDs, resource contents, free-text intent, and arbitrary properties are excluded. User and operation identifiers are HMAC-hashed locally. Unknown tool/client values become fixed labels; unrecognized source tags are omitted.
- The execution wrapper emits a summary only after the handler settles, timestamped at its start. Counts therefore describe **observed tool-call summaries**. A crash during execution can leave no event. Auth, validation, and dispatch failures outside the wrapper need explicit hooks. There is no complete pending/timeout/cancellation accounting in this alpha.
- Successful terminal outcomes enter the success-rate denominator with tool errors and exceptions. Intermediate `input_required` results remain separate attempts. Server duration is not client-perceived latency.
- The report's **Users** are configured application user or account identities, hashed locally by the SDK's `subject` integration. A shared or service account counts as one user, so this is not necessarily a count of individual people. Unidentified calls remain in usage totals and stay out of user funnels. Declared client identity is not verified host identity.
- A cohort starts at the earliest retained authorization or tool call and freezes its entry client/source. Tool-call entries in the first `existing_user_days` (default 14) of retained history are existing users, not new cohorts, so installing on a live product, retention purges, and key rotation do not inflate adoption. Activation needs seven complete days; week-two return needs 14 complete days after activation. Pending windows are visible. Client filters on activity use the call's client, while adoption uses the cohort-entry client; the `Cohort` filter splits adoption into authorization and first-observed cohorts.
- Cohorts are computed from retained events, not a permanent identity ledger. After entry events expire, first-observed history may be incomplete. Treat first-observed cohorts as bounded by retained history, not first-ever customers. The default 30-day window covers the displayed activation/follow-up windows; longer longitudinal claims require retained cohort history in a later version.
- Batching is best effort before a committed sink acknowledgment. Queues/retries/flushes are bounded; `getStats()` exposes dropped events and sink errors. Expired/unconfirmed events can still commit if an already-started sink resolves late. Process termination can lose unflushed events. This is not a billing meter.

## Operations

The receiver package ships `mcp-analytics-admin` for the database owner (`ADMIN_DATABASE_URL` or the standard `PG*` variables): `migrate` applies the schema and roles in one transaction and records the schema version; `configure` creates a dataset's value definition, which cannot change later; `retention --days 30` deletes older events; `forget-subject` deletes one user's events by subject hash or by identity (hashed with `ANALYTICS_IDENTITY_SECRET`) and prints a deletion record; `reapply-deletions` replays saved records after a restore. Run `mcp-analytics-admin --help` for the options. `pnpm demo:migrate` and `pnpm demo:retention` call it for the local demo. Retention is an explicit command, not an automatic background job; schedule it in your own environment. The normal writer cannot delete records. Stop collection and settle outstanding writes before deletion so a late delivery cannot reinsert a deleted event.

The operator owns backups, restore access, expiry, and deletion records. Deletion updates ordinary query views immediately. After restoring a backup, reapply deletions before serving analytics. Keep identity secrets and historical key versions available to resolve deletion requests, and never reuse secrets across projects.

## Current verification status

- TypeScript packages build; behavioral tests and real-engine SQL tests run locally.
- The standalone verifier exercises real MCP requests, SDK export, and all dashboard SQL scenarios.
- Compose configuration and one-page provisioning assets are structurally checked.
- Clean SDK, adapter, and receiver tarball consumers pass runtime and TypeScript checks, with the SQL/setup assets, both receiver bins, and `LICENSE`/`NOTICE` included.
- An isolated Docker deployment verifies Collector 0.166.0 Protobuf/gzip forwarding into PostgreSQL 18.7, all 44 dashboard-query scenarios, service restarts, SDK exit/flush behavior, every admin CLI command including deletion reapplication on a restored backup, and Grafana Viewer/dark-theme provisioning.
- Dashboard reconciliation checks all 11 data panels against hand-calculated answers (396 results across 36 states) in PGlite, PostgreSQL 18.7, and Grafana's datasource API. The optional browser verifier checks full, historical, and empty displays.
- Performance measurements cover SDK overhead and blocked-queue memory, committed OTLP throughput, dashboard query cost, and concurrent writes. The [baseline](docs/performance-baseline.md) records all seven budgets passing.
- The standalone Grafana appearance was verified by the user before the review fixes; the updated page (header, coverage columns, `Cohort` filter, value-action label) was checked in a browser against the migrated demo. The HTTP tests skip explicitly if their environment disallows localhost listeners.

The [implementation plan](docs/mcp-analytics-standalone-plan.md) records scope, subsequent validation, and the deferred production integration. The [review-fix plan](plans/2026-11-30-review-fixes.md) records the completed review fixes. A public release, broader SDK/runtime support, and Marketplace packaging remain separate work.

## License

Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Every package ships both files. The SDK has no runtime dependencies. The receiver depends on `pg` (MIT), and the examples use `@modelcontextprotocol/server` (Apache-2.0) and `zod` (MIT); none of them is bundled. The Compose images are pulled from their publishers, not redistributed. Grafana (AGPL-3.0) runs unmodified; the dashboard and provisioning files are original work under this repository's license.
