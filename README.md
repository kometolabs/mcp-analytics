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

The verifier runs the real MCP handler and public analytics SDK against PGlite, an embedded PostgreSQL engine. It seeds deterministic fixtures, retries a batch, exercises successful/failed MCP tools, checks a sensitive canary stays out of analytics, and executes every page query with default, client, historical, and empty selections. It also verifies the restricted database reader. This checks the data path and SQL; it does not start or visually verify Grafana.

```sh
pnpm typecheck
pnpm test
```

The tests cover metadata validation, handler behavior, queue/retry limits, SQL permissions, deletion, retention boundaries, Viewer account setup, and the synthetic end-to-end path.

## Open the Grafana demo

Requires Docker Engine with Compose and access to pull the pinned images. PostgreSQL and Grafana bind only to localhost. Run from this directory:

```sh
cp .env.example .env
pnpm install
pnpm build
docker compose up -d --wait postgres grafana
docker compose run --rm grafana-setup
pnpm demo:migrate
pnpm demo:seed
```

Open [MCP analytics in kiosk mode](http://localhost:3100/d/mcp-analytics-overview/mcp-analytics?kiosk=1). Sign in as `viewer` with `GRAFANA_VIEWER_PASSWORD` from `.env` (default `local-demo-viewer`). The page uses Grafana's native dark theme and built-in panels; no additional plugin is required. The Viewer account has this page as its home; the kiosk link hides Grafana navigation while retaining filters and the date picker. Kiosk is a URL setting and can be exited with Esc.

The setup command creates or updates the Viewer account, role, password, and preferences on an existing Grafana volume too. Existing `.env` files can omit the two new Viewer settings to use the defaults. A plain `docker compose up -d` also runs the setup service automatically; the commands above run it in the foreground so setup errors are visible. The admin account remains available for configuration using `GRAFANA_ADMIN_PASSWORD` (the example uses `local-demo-grafana`). The demo defaults are deliberately public local credentials; choose separate credentials and an identity secret for any other installation. PostgreSQL uses localhost port 5439; Grafana uses 3100. Both are configurable in `.env`.

To apply these defaults to an already running demo, run the two Docker commands above and reopen the kiosk link in a signed-out browser session. This preserves the existing database and Grafana volumes. If the admin password was changed in Grafana, put its current value in `.env` before running setup.

Start the synthetic server in a second terminal:

```sh
pnpm demo:serve
```

Then produce three real MCP calls through its localhost endpoint:

```sh
pnpm demo:exercise
```

The page refreshes every 30 seconds. The server supports Streamable HTTP on `http://127.0.0.1:4318/mcp`, including modern `2026-07-28` requests. Its fictional identity headers are a demo convenience, not authentication. It must remain localhost-only. Header and tool input contents are not exported into analytics.

Seeding twice on the same UTC day is idempotent. Seeding on another day adds another explicitly fictional cohort dataset; use a fresh demo volume for a fresh history if needed. Stop services without deleting their data with:

```sh
docker compose down
```

If Grafana is already installed, use the [Grafana setup guide](grafana/README.md) to provision the same page and a restricted PostgreSQL connection.

## Use the SDK

The core package has **no runtime dependencies**. It observes an existing execution boundary; it does not require tool-schema changes or replacement transports. Build the workspace packages before importing them. The packages are local alpha packages, not published npm artifacts.

```ts
import { createAnalytics } from '@mcp-analytics/sdk';
import { createPostgresSink } from '@mcp-analytics/postgres';

const analytics = createAnalytics({
  projectId: 'my-product',
  serverId: 'public-mcp',
  environment: 'production',
  identitySecret: process.env.ANALYTICS_IDENTITY_SECRET!, // customer-held, >=32 bytes
  identityKeyVersion: 'v1',
  tools: ['search_documents', 'create_report'],
  clients: ['claude', 'chatgpt', 'cursor'],
  sink: createPostgresSink((sql, values) => applicationPool.query(sql, values)),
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

`applicationPool`, `existingHandler`, and verified identity resolution belong to your application. The PostgreSQL adapter takes a query callback and has no required database-driver dependency. See the [SDK contract and defaults](packages/sdk/README.md), [adapter](packages/postgres/src/index.ts), and [synthetic server](examples/demo/src/server.ts).

Use a separate analytics schema and writer role. Grafana receives a read-only role limited to approved views. Apply the SQL as a database operator, not through the ordinary writer. Configure the value action in `mcp_analytics.project_settings`; the demo chooses successful `create_report` calls. An asynchronous product can choose application mode and explicitly emit `value_completed`. Definitions are immutable per dataset in this alpha: use a new project/server/environment identity for a changed definition.

## Collection and metric boundaries

- Exported events contain only a fixed metadata schema. Arguments, results, raw errors, credentials, raw subject IDs, resource contents, free-text intent, and arbitrary properties are excluded. User and operation identifiers are HMAC-hashed locally. Unknown tool/client values become fixed labels; unrecognized source tags are omitted.
- The execution wrapper emits a summary only after the handler settles, timestamped at its start. Counts therefore describe **observed tool-call summaries**. A crash during execution can leave no event. Auth, validation, and dispatch failures outside the wrapper need explicit hooks. There is no complete pending/timeout/cancellation accounting in this alpha.
- Successful terminal outcomes enter the success-rate denominator with tool errors and exceptions. Intermediate `input_required` results remain separate attempts. Server duration is not client-perceived latency.
- The report's **Users** are configured application user or account identities, hashed locally by the SDK's `subject` integration. A shared or service account counts as one user, so this is not necessarily a count of individual people. Unidentified calls remain in usage totals and stay out of user funnels. Declared client identity is not verified host identity.
- Cohorts freeze their entry client/source. Activation needs seven complete days; week-two return needs 14 complete days after activation. Pending windows are visible. Client filters on activity use the call's client, while adoption uses the cohort-entry client.
- Cohorts are computed from retained events, not a permanent identity ledger. After entry events expire, first-observed history may be incomplete. Treat first-observed cohorts as bounded by retained history, not first-ever customers. The default 30-day window covers the displayed activation/follow-up windows; longer longitudinal claims require retained cohort history in a later version.
- Batching is best effort before a committed sink acknowledgment. Queues/retries/flushes are bounded; `getStats()` exposes dropped events and sink errors. Expired/unconfirmed events can still commit if an already-started sink resolves late. Process termination can lose unflushed events. This is not a billing meter.

## Operations

`pnpm demo:retention` applies a 30-day cutoff using the operator connection. It is an explicit command, not an automatic background job. Schedule retention in your own environment. The adapter also exports `deleteSubjectEvents` for operator-authorized deletion by project/subject hash; the normal writer cannot delete records. Stop collection and settle outstanding writes before deletion so a late delivery cannot reinsert a deleted event.

The operator owns backups, restore access, expiry, and deletion records. Deletion updates ordinary query views immediately. After restoring a backup, reapply deletions before serving analytics. Keep identity secrets and historical key versions available to resolve deletion requests, and never reuse secrets across projects.

## Current verification status

- TypeScript packages build; behavioral tests and real-engine SQL tests run locally.
- The standalone verifier exercises real MCP requests, SDK export, and all dashboard SQL scenarios.
- Compose configuration and one-page provisioning assets are structurally checked.
- Actual Grafana rendering, Docker container startup, and networked service startup have **not** been verified in this environment: the Docker socket is inaccessible and localhost TCP listeners are blocked. The HTTP transport test reports an explicit skip only for these permission errors. Run the Compose demo to verify those deployment-specific pieces.

The [implementation plan](docs/mcp-analytics-standalone-plan.md) records scope, subsequent validation, and the deferred production integration. A public release, license choice, broader SDK/runtime support, and Marketplace packaging remain separate work.
