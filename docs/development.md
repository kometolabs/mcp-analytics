# Development and verification

How to build, test, and verify this repository. Everything here uses
synthetic data; nothing reads another application's code, credentials,
services, or data.

## Build and test

Requires Node.js 22.18+ and pnpm 12.23.0.

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

`pnpm test` covers metadata validation, `observe()` against fake servers and
the real MCP SDK v1 and v2 (stdio, in-memory, and per-request HTTP servers with
bearer auth), real stdio processes exiting with queued events, `doctor`,
diagnostics and configuration errors, queue and retry limits, OTLP
JSON/Protobuf/gzip, receiver authentication and limits, rejection logging,
`init`, SQL permissions, schema versioning, cohort classification, deletion,
retention boundaries, every admin command, Viewer account setup, and the
synthetic end-to-end path.

`pnpm demo:verify` runs the real MCP handler and the SDK through an in-process
OTLP receiver into PGlite (embedded PostgreSQL). It seeds deterministic
fixtures, retries JSON/Protobuf batches, exercises successful and failed tools,
checks that a sensitive canary stays out of analytics, runs every page query
with default, client, historical, and empty selections, and checks the
restricted reader. It does not start Grafana.

## Package and deployment checks

| Command | What it proves | Needs |
|---|---|---|
| `pnpm test:packages` | The SDK and receiver tarballs install offline in clean consumers outside the workspace; runtime and TypeScript imports (including the documented `observe` one-liners), both receiver bins, `init` from the installed package, the shipped SQL, and `LICENSE`/`NOTICE`. | npm |
| `pnpm test:init` | The operator path: builds the receiver image, runs `init` and `docker compose up` in a temporary directory, sends events with the printed connection string, reads them back through Grafana as the Viewer, runs `doctor` (pass, wrong key, wrong project), and reruns both commands without losing `.env` or data. | Docker |
| `pnpm test:demo` | `docker compose --profile demo up -d` with no `.env`: synthetic history seeded, value action configured, three live calls through the containerized demo server. | Docker |
| `pnpm test:deployment` | The repository Compose stack with the Collector profile: Protobuf/gzip forwarding into PostgreSQL 18.7, 44 dashboard-query scenarios, 396 exact panel results across 36 reconciliation states in PostgreSQL and in Grafana's datasource API, service restarts, SDK exit and flush, every admin command including deletion reapplication on a restored backup, and Viewer provisioning. | Docker |
| `pnpm test:dashboard:browser` | The deployment check plus Chrome checks of rendered values, rounding, units, and empty states; screenshots go to the ignored `artifacts/`. | Docker, `agent-browser` |
| `pnpm bench:performance` | SDK overhead and blocked-queue memory, OTLP throughput, dashboard query cost, and concurrent writes against fixed budgets. `--record` saves a [baseline](performance-baseline.md). | Docker |

The Docker checks use their own Compose project names, random localhost ports,
and disposable volumes, so they never touch a running demo, and they remove
only what they created.

`pnpm test:dashboard` runs the focused dashboard reconciliation checks (also
part of `pnpm test`). The [fixture ledger](dashboard-reconciliation.md) records
independently calculated answers for all 11 data panels, including filtered and
historical reports, incomplete windows, missing identities, duplicate delivery,
and late events.

## The demo from source

`docker compose --profile demo up -d` builds the receiver and demo images and
starts PostgreSQL, the migration, the receiver, Grafana with the Viewer setup,
the synthetic history (`demo-seed`), and the demo MCP server (`demo-server`).
Without the profile it starts the same stack without the synthetic parts. Every
port binds to localhost: PostgreSQL 5439, Grafana 3100, the receiver 4319, and
the demo MCP server 4318 (all configurable, see `.env.example`). The defaults
are deliberately public demo credentials.

Open [the page in kiosk mode](http://localhost:3100/d/mcp-analytics-overview/mcp-analytics?kiosk=1)
and sign in as `viewer` / `local-demo-viewer`. The Viewer account has the page
as its home; kiosk hides Grafana navigation but keeps the filters and date
picker (Esc exits). The admin account is `admin` / `local-demo-grafana`.

The demo MCP server speaks Streamable HTTP on `http://127.0.0.1:4318/mcp`,
including modern `2026-07-28` requests. Its fictional identity headers are a
demo convenience, not authentication, and it must stay localhost-only. Header
and tool input contents are never exported. Seeding again on the same UTC day
is idempotent; on another day it adds another fictional cohort set.

Host-side scripts, for working on the demo itself (`cp .env.example .env` first):

```sh
pnpm demo:migrate     # migrate and configure the demo value action (create_report)
pnpm demo:seed        # send the synthetic history through OTLP
pnpm demo:serve       # the demo MCP server on 127.0.0.1:4318
pnpm demo:exercise    # three real MCP calls against it
pnpm demo:retention   # delete events older than 30 days
```

They read `MCP_ANALYTICS_URL` and `MCP_ANALYTICS_ADMIN_DATABASE_URL` from
`.env`, and refuse anything other than local services.

## Optional OpenTelemetry Collector

The SDK sends directly to the receiver; no Collector is needed. To test an
existing-Collector topology with the supplied dedicated pipeline:

```sh
docker compose --profile collector up -d collector
MCP_ANALYTICS_URL=http://local-demo-write-key-change-before-real-use@127.0.0.1:4320/demo pnpm demo:seed
```

The pinned Collector forwards Protobuf/gzip to the authenticated receiver. Its
incoming port binds to localhost and has no authentication; secure it before
exposing it. See [Collector setup](../otel/README.md).

## Verification status

- All tests and TypeScript checks pass; `pnpm test:packages`, `test:init`,
  `test:demo`, and `test:deployment` pass.
- Dashboard reconciliation: all 11 data panels match hand-calculated answers
  (396 results across 36 states) in PGlite, PostgreSQL 18.7, and Grafana's
  datasource API. The browser check covers full, historical, and empty displays.
- Performance: all seven budgets pass on the reference profile, including a
  100,000-event full refresh (see the [baseline](performance-baseline.md)).
- The page's appearance was checked in a browser against the demo.
- The HTTP tests skip explicitly where localhost listeners are not allowed.

The [implementation plan](mcp-analytics-standalone-plan.md) records the scope,
validation history, and the deferred production integration.

## Releasing

See [releasing](releasing.md): CI runs on every push and pull request, and a
`v*` tag publishes both npm packages with provenance and the multi-arch image.

## Local package tarballs

To try unpublished changes in another project, build and pack the packages,
then install the tarballs:

```sh
pnpm build
pnpm --filter @kometolabs/mcp-analytics --filter @kometolabs/mcp-analytics-receiver pack --pack-destination ./artifacts
```

Build the receiver image with
`docker build -f packages/receiver/Dockerfile -t mcp-analytics-receiver .` and
pass `--image mcp-analytics-receiver` to `init`.
