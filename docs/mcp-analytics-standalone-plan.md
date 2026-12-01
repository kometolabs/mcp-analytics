# MCP analytics SDK and Grafana integration plan

Updated: 2026-11-30. Direction: lightweight SDK with OTLP collection and one Grafana analytics page. The standalone demo, OTLP delivery/ingestion, clean package-installation checks, and dashboard reconciliation are complete. Performance measurements are complete for a bounded reference profile; after the review-fix cohort query change, all seven budgets pass, including the 100,000-event full refresh. Apache-2.0 license metadata is in place; publication remains a separate decision. All seven review-fix phases are complete on local branch `review-fixes`: cohort correctness, removal of demo values from shipped assets, delivery diagnostics, SDK usability, and dashboard performance are implemented and pass 155 tests; the operator path (schema versioning, `mcp-analytics-admin`, a publishable receiver, a second example) and Apache-2.0 metadata are implemented and pass 164 tests; the documentation and final verification are done. PreVibe integration and commercial validation remain later stages.

This revision uses OpenTelemetry's OTLP protocol for collection, a lightweight application SDK, and a self-hosted receiver backed by PostgreSQL and Grafana. It preserves the metadata-only collection contract and explicit adoption-metric definitions. Application developers configure an endpoint and write key; database connections and schema ownership belong to the analytics deployment.

Implementation status: the standalone SDK, authenticated OTLP receiver, PostgreSQL adapter, synthetic MCP demo, and one provisioned Grafana page are built. The SDK has no runtime dependencies; integrating applications configure an endpoint and write key. The default Compose setup uses Grafana's native dark theme, provisions a Viewer account, and provides a kiosk entry for the page. No additional Grafana plugin is required. The user verified the page's final appearance, including dark mode, Viewer/kiosk access, user labels, and the single-line header.

Verification on 2026-11-30: all 121 behavioral/SQL/presentation tests and TypeScript checks pass. Clean SDK/adapter tarball consumers pass runtime and TypeScript checks, including updated SQL/setup assets. An isolated Docker deployment verifies Collector 0.166.0 forwarding as Protobuf/gzip into PostgreSQL 18.7, all 44 smoke-query scenarios, actual service restarts, SDK process-exit/flush behavior, backup/restore with deletion reapplication, and Grafana provisioning. Docker and localhost checks run with elevated access.

Dashboard reconciliation is complete: 396 panel result sets across 36 fixture states (297 across 27 before the review fixes) match independent expected values in PGlite, PostgreSQL 18.7, and Grafana's datasource API. Chrome checks confirm rendered values, units, rounding, cohort denominators, and empty states in full and historical reports. Two historical-cutoff regressions were fixed; the local demo's schema and reader grants were upgraded without deleting events. See the [fixture ledger and reproduction commands](dashboard-reconciliation.md). Performance measurements are recorded in the [baseline](performance-baseline.md); the 100,000-event refresh target, missed in the first baseline, now passes. Apache-2.0 license metadata is in place; publication remains open. No PreVibe integration work is included.

### Progress as of 2026-11-30

| Stage or milestone | Status | Evidence or remaining work |
|---|---|---|
| Stage A: standalone implementation and demo | **Complete** | SDK, PostgreSQL adapter, synthetic MCP workload, one analytics page, native dark mode, Viewer/kiosk setup, and local runbook. Automated checks pass; the user confirmed the running demo and final UI. |
| Manual demo installation and MCP client test | **Complete — user verified** | The user ran the README setup commands and confirmed the demo MCP works. Root `.mcp.json` configures `mcp-analytics-demo` at `http://127.0.0.1:4318/mcp`. |
| Stage A2: OTLP collection | **Complete for the supported standalone profile** | Default SDK export, versioned profile, authenticated JSON/Protobuf/gzip receiver, internal persistence, default deployment, and real Collector forwarding verified. |
| Dashboard metric reconciliation | **Complete** | All 11 data panels match hand-calculated answers across 36 states; PostgreSQL, Grafana datasource, and Chrome checks pass. Historical cutoff bugs are fixed. |
| Performance validation | **Complete — bounded reference profile** | Re-recorded after review-fix phase 6: all seven fixed budgets pass. SDK added p95 0.02 ms; OTLP single-batch throughput at least 5,529 events/s across three trials. With 10,000 starting events, refreshes stay below 110 ms during a 500-events/s burst; at 100,000 events the full-refresh maximum is 1.56 s (first baseline 5.15 s) against the 2.5 s budget. The host was quieter than during the first baseline; the cohort query change was also measured in alternating runs (about 570 → 343 ms per call). See [measurements and limits](performance-baseline.md). |
| Alpha distribution and release checks | **Installation, reconciliation, performance, and license metadata done; publication pending** | SDK, adapter, and receiver tarballs work in clean consumers without workspace links; SQL/setup assets, both receiver bins, and `LICENSE`/`NOTICE` ship. All 164 tests and deployment/package checks pass. Publication remains open; the performance baseline explicitly limits the fast-dashboard envelope. |
| Review fixes | **All 7 phases complete** - committed on local branch `review-fixes` (`c198a72`, `da18e9d`, `c76f4c9`, follow-up `e1bc99c`) and fast-forwarded into local `main`, not pushed | Cohort entry uses the earliest event; tool-call entries in the first `existing_user_days` (default 14) of retained history are labeled existing users and excluded from adoption, covering installation, retention purges, and key rotation; a `Cohort` filter splits adoption by kind. The value action has no default and is shown on the page. Generic and demo dashboards are separate files; the receiver requires `ANALYTICS_PROJECT_ID` and logs rejected senders. The SDK reports delivery/configuration diagnostics, names invalid fields, offers an MCP adapter (`@kometolabs/mcp-analytics/mcp`), `MCP_ANALYTICS_*` configuration, client aliases, and async context, and no longer sends tiny batches under continuous load. Dashboard cohort panels call a filtered, reader-only `subject_cohorts_at` overload, and cohort entry no longer sorts every event (hash aggregate plus a tie-break lookup, identical results); the re-recorded benchmark passes all seven budgets (100k full refresh max 1.53 s). `pnpm typecheck`, 155 tests, `pnpm test:packages`, and the benchmark pass. The local demo was migrated without losing events and its page was checked in a browser. Docker deployment and browser checks pass (396 exact panel results across 36 states); the deployment script now waits for the Collector to answer before its first send, which removes an intermittent startup race. Counts show in full (`1,131`, not `1 K`), durations keep their decimals (`1.49 s`), and the header names the selection instead of reading `All · All`. READMEs and the reconciliation ledger are updated. Phase 6 adds `mcp_analytics.schema_info` (version 2) with a newer-schema guard, a generic roles file, the `mcp-analytics-admin` CLI (migrate, configure, retention, forget-subject with deletion records, reapply-deletions), a publishable receiver with both bins, `examples/minimal-server`, and Apache-2.0 `LICENSE`/`NOTICE` in every package; 164 tests, `pnpm test:packages` (three clean consumers), and `pnpm test:deployment` pass. Phase 7 updated the documentation and reran every check, including the browser deployment check and a re-recorded benchmark (all seven budgets pass). |
| Usability work (SDK ergonomics, packaging, docs, publishing) | **Complete; 0.1.0 published on 2026-12-01** | One connection string (`MCP_ANALYTICS_URL`), defaults for server and environment, built-in client families, `observe(server)` (one line, unchanged `registerTool` call sites, v1 and v2 context shapes), fail-open with one stderr line (`strict` to throw), flush on close and at process drain, plain-string user IDs, automatic verified OAuth identity when an identity secret is set, and `MCP_ANALYTICS_DEBUG`. `observeTools` and the `/mcp` subpath are removed. Phase B adds real MCP SDK v1 tests (`registerTool` and `tool()`), a v1 stdio example, a v2 HTTP example with per-request servers and bearer-token users, and real-process stdio exit tests for both SDK versions. Phase C folds the PostgreSQL package into the receiver (`/postgres`, `/schema.sql`, `/roles.sql`), renames every server-side variable to `MCP_ANALYTICS_*`, lets `mcp-analytics-admin migrate` set the writer and reader passwords, builds the receiver image from the packed tarballs, and adds `mcp-analytics-receiver init` (production `compose.yaml` with a one-shot `migrate`, Grafana provisioning, and a private `.env`) and a one-command demo (`docker compose --profile demo up -d`). 181 tests, `pnpm test:packages`, `test:deployment`, and the new `test:init` and `test:demo` pass. Phase D adds `npx @kometolabs/mcp-analytics doctor` (configuration, receiver health, write key, and project via an empty batch and the receiver's new optional `MCP-Analytics-Project` header), rewrites the README around the one-line integration and two-command backend, and adds an agent skill (`skills/mcp-analytics/SKILL.md`), a troubleshooting guide, and development and metrics docs. 185 tests pass and the benchmark still meets all seven budgets. Phase E adds CI and tag-driven release workflows (npm trusted publishing with provenance, a multi-arch GHCR image with SBOM), publish metadata, a 0.1.0 changelog, and [release steps](releasing.md); a dry-run publish passes. Release 0.1.0 went out on 2026-12-01 from a manually started, approval-gated workflow run. |
| PreVibe integration | **Not started — deferred** | Requires an explicitly started integration stage. |
| Stage B: independently operated installation | **Not started** | A clean local package test is preparation, not this external installation. |
| Stage C: paid installation and maintenance validation | **Not started** | External installations, payments, and renewal evidence remain untested. |
| Public open-source release | **Released** | The repository is public. 0.1.0 (2026-12-01) published both npm packages with provenance and the multi-arch GHCR image; later releases publish through npm trusted publishing ([releasing](releasing.md)). |

## 1. Product decision and selected first user

Build an **open-source MCP analytics integration kit**: a lightweight TypeScript SDK, a self-hosted OTLP receiver with an internal PostgreSQL adapter, and **one provisioned Grafana analytics page**, with supporting queries. The page should have a simple Plausible-like hierarchy. Customers use their existing infrastructure and familiar tools.

**The SDK exists from day one. This stage is entirely standalone:** SDK, generic PostgreSQL adapter, Grafana assets, and an isolated demo application with synthetic data, all in the MCP analytics workspace. Do not access or change the PreVibe codebase, connect to its production services, or use its credentials or data during this stage.

PreVibe remains the intended first real user after the standalone kit is ready and integration work is explicitly started. It will use the public SDK API. The demo must prove that the kit works without application-specific dependencies.

**Positioning to test:** “MCP adoption analytics in your Grafana, with a small SDK and metadata-only collection.”

The initial value is reduced installation and maintenance work: consistent events, useful adoption queries, privacy controls, and a tested integration. Basic observability, configurable payload suppression, and generic funnels already have strong substitutes. The commercial hypothesis is paid setup and maintenance; recurring revenue is not established.

The reusable package has a documented event profile, versioning, synthetic fixtures, and compatibility tests. OTLP supplies the public wire format and transport; the profile defines the meaning of our analytics events. Identity mapping stays in the application's execution hook. PostgreSQL persistence is internal to the receiver, with direct sink callbacks retained as an advanced option. The plan contains no application code paths or dependencies on another product's private tables or internal queries.

The first alpha uses a self-hosted OTLP receiver, PostgreSQL, and Grafana. A vendor-hosted ingest service or dashboard, ClickHouse deployment, customer account system, and subscription billing service are outside this build.

## 2. Additional research and its implications

The findings below were checked against primary public documentation on 2026-11-29. Vendor documentation establishes advertised capabilities and prices; it does not establish adoption, revenue, or customer satisfaction.

| Alternative | Verified finding | Implication |
|---|---|---|
| PostHog MCP Analytics | Captures tool activity and supports analysis through its existing Product Analytics and SQL surfaces. The web product remains labeled Beta. [Product documentation](https://posthog.com/docs/mcp-analytics) | Standard charts are already available inside an established analytics platform. Avoid assuming a particular general-availability date. |
| PostHog privacy controls | Arguments and results are captured after redaction by default, but `beforeSend` can remove them. Other potentially sensitive fields require separate treatment. [Privacy documentation](https://posthog.com/docs/mcp-analytics/privacy) | Payload-free configuration already exists. Differentiate through an enforced collection contract and less configuration, and prove buyers value that distinction. |
| PostHog funnels | Already supports conversion windows, breakdowns, and drop-off analysis. [Funnels documentation](https://posthog.com/docs/product-analytics/funnels) | Sell a ready-made MCP adoption workflow and reliable identity joins, rather than claiming funnels are unique. |
| AgentCat | Free tier includes 500 sessions/month; Growth is $160/month for 2,000 sessions, then $40 per additional 1,000. Sessions are grouped by user/client with a 30-minute inactivity boundary. [Pricing](https://agentcat.com/pricing/) | A session is a vendor-defined analytical unit. Event-based prices cannot be compared directly without a representative workload. |
| TrackMCP | Supports a metadata-only payload mode, explicit workflow outcomes, and separately labeled session heuristics. [Configuration reference](https://www.trackmcp.com/docs/reference) | Both content suppression and outcome analytics have direct competition. A broad “growth analytics for MCP” claim needs a narrower customer problem. |
| TrackMCP pricing | Lists 100,000 free events and a $129/month, 1-million-event tier, explicitly described as proposed launch packaging with billing to be enabled later. [Pricing](https://www.trackmcp.com/pricing) | Treat the published paid tier as a proposal, not evidence of willingness to pay. |

### Grafana is the baseline competitor and the delivery platform

Grafana Cloud already advertises MCP tool usage, latency, success/error, and transport monitoring, with a documented Python/OpenLIT installation. A new kit must reduce work beyond those existing options. The guide does not establish universal SDK or protocol compatibility. [MCP Observability](https://grafana.com/docs/grafana-cloud/observe-and-act/monitor-applications/ai-observability/mcp-observability/), [setup](https://grafana.com/docs/grafana-cloud/observe-and-act/monitor-applications/ai-observability/mcp-observability/setup/).

Grafana supports version-controlled dashboards and data-source provisioning. Its built-in PostgreSQL data source can query application analytics tables and views, so the first installation can reuse existing infrastructure. Grafana plus AI-assisted internal development is a primary alternative to paying for this kit. [Provisioning](https://grafana.com/docs/grafana/latest/administration/provisioning/), [PostgreSQL configuration](https://grafana.com/docs/grafana/latest/datasources/postgres/configure/).

Supplemental idea validation returned **PIVOT, 51/100**: a cheaper integration kit is easier to ship, while paid demand for the package remains unproven. Treat the score, proposed prices, and suggested customer niches as hypotheses rather than measured demand. [Research report](https://previbe.io/research/9b8aa3d1-fb0c-41bc-a0ed-d6904bab54f1).

### Paid Grafana plugins have precedent

- Grafana Labs described premium plugins for Splunk, Datadog, Oracle, and other systems in its paid Enterprise bundle in 2019. This is an established first-party subscription model. [Historical explanation](https://grafana.com/blog/how-we-differentiate-grafana-enterprise-from-open-source-grafana/).
- The independent Marketplace entered pilot in April 2026 and became generally available on **October 20, 2026**. Grafana handles billing; partners provide support and ongoing compatibility. This is a real but recently opened sales channel. [Pilot](https://grafana.com/blog/grafana-marketplace-pilot/), [general availability](https://grafana.com/press/2026/10/20/marketplace-ga/).
- Named commercial examples include Kenso Software's SPC Bullet, Phenisys Microsoft Teams Observability, and Integration Plumbers' Kubecost and Nutanix integrations. Listings establish availability for sale, not sales volume or profitability. No independent seller revenue or reliable public prices were verified. [SPC Bullet listing](https://grafana.com/grafana/plugins/kensobi-spcbullet-panel/), [Marketplace examples](https://grafana.com/blog/grafana-marketplace/).

A dashboard/configuration repository is not automatically a paid Marketplace plugin. Evaluate an app or data-source plugin only after dogfooding and paid demand justify it. A Marketplace release adds partner agreement, review/signing, and support obligations; external approval time is separate from implementation effort. [Marketplace requirements](https://grafana.com/docs/learning-hub/plugin-development/04-marketplace/02-is-the-marketplace-for-you/).

### Protocol changes materially affect the design

The current MCP revision is **2026-07-28**. It removes the initialization handshake and protocol-level sessions, introduces `server/discover`, and carries protocol metadata on each request. Older revisions still need separate handling. [Versioning](https://modelcontextprotocol.io/specification/versioning), [revision changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog).

Consequences for the plan:

- Do not use `initialize`, `server/discover`, or a transport connection as the definition of a customer connecting. Discovery is not an authorization grant or proof of human use.
- Do not require `Mcp-Session-Id` for funnels. On older implementations it may be available; it is absent from the current protocol. Preserve it only as optional legacy correlation.
- Do not require dynamic client registration as the first funnel stage. Current authorization supports other registration mechanisms and deprecates dynamic registration. [Authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
- Preserve unknown client identities. Current `clientInfo` is optional, self-reported, and unverified. A connection may carry unrelated conversations. [Base protocol](https://modelcontextprotocol.io/specification/2026-07-28/basic).

**Research conclusion, as an inference:** the commercial experiment is whether server operators will pay for installation and maintained authorization-to-value analytics in their existing stack. Public evidence reviewed here does not establish the size of that paying market. Directory listing totals and social launch scores are insufficient proxies.

## 3. First installation and likely external buyer

The current test case is an isolated synthetic MCP demo. It exercises the public SDK, a generic PostgreSQL sink, and Grafana provisioning without access to another application. Fixtures should include successful and failed calls, multiple client labels, identity gaps, and complete/incomplete activation cohorts. Label demo data as synthetic throughout.

PreVibe is the intended first production test case in a later stage. Its documented telemetry suggests a central dispatch hook and metadata history may help integration, but that assumption will be checked only when that stage starts.

Use the first installation to answer:

1. Which tools are called, how often do they fail, and how long do they take?
2. Which observed client applications bring active and returning users?
3. How many newly authorized or first-observed users reach a successful value action?
4. Which users return after activation, and which cohorts have enough follow-up to assess?

Choose the initial value action explicitly. A successful research-creation tool response can measure tool activation; if the question is completed research, emit an application completion milestone instead. Keep that distinction visible.

The strongest external buyer hypothesis is a commercial MCP operator or platform team maintaining several MCP integrations. They may pay to avoid repeated setup, inconsistent metrics, and compatibility work. Teams with one server and time to maintain their own dashboards are useful open-source users but weaker paid prospects.

Unauthenticated servers can receive aggregate tool statistics. Reliable user activation and retention require an explicit stable identity integration. Self-use demonstrates usefulness and correctness; it does not establish external willingness to pay.

## 4. Dogfooding and commercial validation

### Stage A: standalone alpha, 5–8 engineering days

**Status: implementation, demo, package-installation checks, dashboard reconciliation, and performance measurements complete; Apache-2.0 license metadata is in place and publication remains open.** The day range is the original planning estimate, not measured time spent.

- [x] Build the lightweight SDK and use its public API in a small synthetic demo application through workspace packages.
- [x] Add a generic application-owned sink and an isolated PostgreSQL demo database, with a dedicated analytics table/schema and restricted Grafana views.
- [x] Deliver one analytics page combining usage, tool/client breakdowns, and compact activation/retention measures, with visible coverage and incomplete cohorts.
- [x] Supply deterministic synthetic history and a live demo workload so the page and event pipeline can be verified without production data.
- [x] Implement and test retention, deletion, access controls, and privacy checks in the demo. Document backup expiry and operator responsibilities, with a 30-day raw-event window.
- [x] Verify the final native-dark page, Viewer/kiosk entry, user labels, and single-line header in the running demo (user verification).
- [x] Add the root `.mcp.json` demo configuration, run the README installation commands, and verify the demo MCP from a client (user confirmed successful testing on 2026-11-30).
- [x] Package both SDK and PostgreSQL adapter for installation outside the workspace, including schema/setup assets and documentation.
- [x] Verify packed dependency metadata and a clean consumer's TypeScript imports and runtime use without workspace links (`pnpm test:packages`).
- [x] Reconcile all 11 dashboard data panels against independent fixtures: 396 result sets across 36 states in PGlite, PostgreSQL, and Grafana, plus browser display checks. See [fixture ledger](dashboard-reconciliation.md).
- [x] Record reproducible SDK overhead, blocked-queue memory, committed ingestion, dashboard query cost, and concurrent-write measurements. The first baseline missed the 100k-event refresh target; after the review-fix cohort query change the re-recorded baseline passes it. See [performance baseline](performance-baseline.md).
- [x] Fix false sink-timeout diagnostics caused by shorter flush deadlines; verify original sink deadlines, bounded waits, nonoverlapping writes, and late acknowledgments. All 121 tests and package/deployment checks pass.

PreVibe integration, historical imports, production deployment, and production access are outside Stage A.

Alpha gate: live demo calls produce SDK events visible in Grafana; counts match deterministic fixtures; delivery retries do not inflate metrics; planted sensitive values do not appear in analytics egress/logs; telemetry failures preserve tool behavior. The live demo, implementation, distribution, and dashboard-versus-fixture reconciliation checks are complete. Remaining release acceptance is listed in section 10. Synthetic history verifies cohort queries without implying measured production adoption.

### Stage A2: OTLP collection

**Status: complete for the supported standalone profile, verified 2026-11-30.** This milestone preserves the existing single-page Grafana experience. Reproduce behavioral checks with `pnpm test`, packed installations with `pnpm test:packages`, and the isolated real-service path with `pnpm test:deployment`. The deployment verifier creates fresh volumes and random localhost ports and removes only its own test resources. It does not access the existing demo or another application.

- [x] Make OTLP/HTTP export the normal SDK integration: endpoint, write key, and one tool-execution hook. Preserve identity hashing and the current bounded queue/retry/flush behavior. Keep the custom sink option for advanced integrations and tests.
- [x] Define a versioned, metadata-only event profile using standard OpenTelemetry LogRecords and event names for tool calls, authorization, and value completion. Reuse applicable standard MCP attributes; document custom analytics attributes. Keep analytics events independent of trace sampling and preserve event UUIDs across delivery retries. See the shipped [v1 profile](../packages/sdk/OTLP.md).
- [x] Implement an authenticated `/v1/logs` receiver for OTLP/HTTP JSON and binary Protobuf, including bounded gzip handling. Authorize the configured project, validate the full batch before persistence, enforce request/event/concurrency limits, and avoid logging bodies, secrets, or raw errors.
- [x] Persist accepted batches through the existing internal PostgreSQL adapter. Acknowledge only after commit; preserve `(project_id, event_id)` deduplication. Integrating applications do not need database credentials or a database driver.
- [x] Supply default deployment/configuration and optional forwarding from an existing OpenTelemetry Collector. Add a dedicated receiver port without colliding with the current demo MCP endpoint. Keep native dark mode, Viewer/kiosk access, and the one-line header. Receiver uses localhost 4319; the optional Collector uses 4320. See [Collector setup](../otel/README.md).
- [x] Exercise the public SDK through the OTLP receiver into PostgreSQL and all dashboard queries. Test JSON/Protobuf interoperability, authentication/project isolation, payload and decompression limits, retries/duplicates, partial-success handling, and metadata-only export. Real Collector/Protobuf/gzip forwarding and all 44 query scenarios pass; local HTTP tests pass without skips when elevated.
- [x] Package and install the SDK in a clean consumer outside the workspace; verify runtime and TypeScript use without workspace links. Ship SQL/setup assets with the server-side persistence package.

The first implementation supports OTLP/HTTP logs for this documented analytics profile. It does not claim to ingest arbitrary logs, derive complete product analytics from arbitrary MCP spans, or implement OTLP/gRPC, traces, and metrics endpoints. Existing collectors can forward this event stream over OTLP/HTTP. The receiver translates it into the existing analytics tables; OpenTelemetry itself is not the storage backend.

Sources: [OTLP protocol](https://opentelemetry.io/docs/specs/otlp/), [LogRecord/event model](https://opentelemetry.io/docs/specs/otel/logs/data-model/), [MCP conventions, currently Development](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md), [Collector HTTP exporter](https://github.com/open-telemetry/opentelemetry-collector/blob/main/exporter/otlphttpexporter/README.md).

### Later stage: PreVibe integration

**Status: not started; deferred.**

When explicitly started, inspect the application's actual runtime and MCP versions, integrate the released SDK through its public API, map identity/auth milestones, and configure a restricted production sink. Re-estimate this work then; it is not part of the standalone alpha estimate. Import historical metadata only through a safe explicit mapping and preserve missing measurements as unknown. Retention observations require real elapsed follow-up time.

### Stage B: independent installation, about one additional engineering week

**Status: not started.**

Install the same released package on one independently operated server using the supported runtime/database profile. Provide synthetic examples so the second application does not need access to PreVibe data or implementation details.

Measure setup time, manual steps, identity coverage, missing outcomes, overhead, and support time. Target under 30 minutes for the documented integration once the required Grafana/PostgreSQL access exists; measure infrastructure provisioning separately. This is a target, not an advertised installation-time claim.

Do not expand into several databases, runtimes, or auth providers to satisfy the first outside request. Fix the reusable integration and documentation within the chosen profile.

### Stage C: test payment before broader investment

**Status: not started.**

- Contact 20 qualified commercial operators or platform teams that already use Grafana and can name a recurring MCP adoption question.
- Aim for three external installations in total, including Stage B's independent installation.
- Offer a fixed-scope paid installation with an explicit quote and acceptance criteria. Test a separate maintenance agreement covering named supported versions, updates, and bounded support.
- Seek at least two paid installations and one maintenance commitment before investing in a Marketplace app, hosted service, or a broad integration matrix.
- Require actual renewal after a full maintenance term and evidence of useful product decisions before treating the recurring model as validated.

If users adopt the free kit but consistently decline paid installation and maintenance, retain it as an open-source project and reassess the business. Review outreach quality once before a bounded retest. Competitor releases prompt another comparison, not an automatic shutdown.

## 5. Lightweight SDK and alpha scope

| Component | First-version behavior |
|---|---|
| TypeScript SDK core | A small package with a public handler/dispatcher wrapper and a typed event contract. No required database driver, collector, OpenTelemetry runtime, or Grafana dependency in the core. |
| Outcome observation | Preserve handler results and thrown errors; record coarse success, tool-error, and exception outcomes. Treat supported intermediate results separately. |
| Context | Accept configured tool aliases, safe client/source labels, environment/server identifiers, and a customer-owned subject resolver. Hash identities locally. |
| Delivery | Bounded batching, stable event IDs, a configurable asynchronous sink, bounded retries, explicit flush/shutdown, and dropped-event diagnostics. |
| Collection | Export the fixed metadata profile as OTLP/HTTP events to the bundled receiver or through an existing Collector. Application configuration uses an endpoint and write key. |
| Persistence adapter | Receiver-owned PostgreSQL access writes canonical events; direct application-owned sinks remain an advanced option. Keep database credentials outside the default SDK integration. |
| Milestone hook | A small provider-neutral API for authorization and application completion events, exercised by synthetic demo milestones. Production-provider wiring is deferred. |
| Grafana assets | One version-controlled dashboard definition, data-source configuration, SQL views/queries, and synthetic data for installation verification. |
| Documentation | Supported runtime/MCP versions, event fields, collection guarantees, deployment steps, known gaps, retention/deletion runbook, and a second-app example. |

### One-page analytics layout

Use one Grafana dashboard with a single page and shared date-range, server/environment, and client filters. Keep the hierarchy compact:

1. **Header:** server/project name, filters, and an explicit synthetic-data label in the demo.
2. **Summary:** active users, tool calls, success rate, and p95 server duration.
3. **Main trend:** calls and active users over time.
4. **Breakdowns:** compact tool and client tables with usage, success rate, and duration. Preserve unknown client and identity coverage.
5. **Adoption:** a small authorization/first-observed-use → value-action funnel and week-two return measure, with denominators and pending-cohort labels.

These are sections of the same page. The alpha has no separate operations, tools, or cohort dashboards, no navigation tabs, and no custom dashboard-building UI. Keep cohort-entry client attribution consistent with section 6 when applying filters.

The default presentation uses Grafana's native dark theme and built-in panels, with no additional plugin. A managed Viewer account opens the single page through a `?kiosk=1` link, hiding Grafana navigation and dashboard search while retaining analytics filters. The page is the Viewer's home; kiosk remains a bookmark/URL setting and can be exited. This does not require developing a custom plugin or forking Grafana. Check the page visually after Grafana upgrades.

Select and pin one supported long-lived Node/TypeScript MCP configuration for the demo. The standalone build does not depend on inspecting PreVibe's configuration. A documented execution wrapper is sufficient; universal transport interception is not required for the initial SDK.

Defer general protocol discovery/resource/prompt instrumentation, detailed cancellation/timeout adapters, Python, serverless runtimes, OTLP/gRPC and additional signals, broad auth adapters, session replay, intent inference, schema mutation, Sankey diagrams, uptime/schema probes, public badges, billing meters, digests, and custom Grafana plugins. Basic SDK/database performance measurements are complete for the documented reference profile; the 100,000-event full-refresh stress case meets its target after the cohort query change. A public comparative benchmark product is deferred.

Add alerts only when an actionable threshold is clear; ordinary Grafana alerting can supply the delivery mechanism. A quiet server is not necessarily down. Show invalid-input and repeat-call indicators only when the available evidence supports them; polling is not proof of agent confusion. Response bytes are not actual model token use.

## 6. Metric definitions and evidence limits

### Identity and cohort rules

- **Subject:** a customer-defined authenticated user or account. Keep subject type explicit. Service accounts and shared accounts are not individual people.
- **Users (report label):** the configured user or account identities represented by SDK subjects. A shared or service account counts as one user; the label does not establish a count of individual people.
- **Subject key:** locally computed HMAC over a canonical issuer/tenant/subject tuple, using a customer-held project secret. Include a key version; never transmit the tuple or secret. Preserve the same mapping across auth and request instrumentation.
- **Authorization cohort:** distinct identified users whose earliest retained event is a successful authorization grant (an authorization wins a tie with a tool call at the same timestamp). Token refreshes and OAuth application registrations are not new customers. A grant made before installation produces no event, so those users enter through tool use and fall into the existing population below. A re-grant after its earlier history has expired still counts as a new authorization.
- **Observed-use cohort:** distinct identified users first seen in the available analytics history. Cohort entry is the earliest retained authorization or tool call; a later grant never re-dates it. The alpha computes this from retained events, so expired entry history is unknown; do not label this as first-ever use or new customers. A persistent cohort ledger for longer longitudinal claims is deferred.
- **Existing users:** tool-call entries within `existing_user_days` (default 14, configurable 0-365) of the start of retained identified history, per project, server, environment, and identity key version. They are excluded from activation, week-two return, and pending counts, and shown as a coverage count. The window prevents installation on a live product, retention purges, and key rotation from presenting long-term users as new cohorts. Keep `existing_user_days + 7` below the raw-event retention period, or no first-observed cohort can mature.
- **Unidentified traffic:** included in aggregate activity, excluded from user funnels. Do not infer identities from IP addresses, User-Agent strings, unverified token contents, or transport connections. A resolver may use verified issuer/tenant/subject claims locally; never hash a credential to create an identity.

### Default report definitions

| Metric | Definition |
|---|---|
| Tool attempts | Distinct observed `tools/call` requests. Analytics delivery retries are deduplicated; real MCP retries remain separate attempts. |
| Active users | Distinct identified users attempting a tool in the selected interval. Show successful active users separately. |
| Seven-day activation | Eligible users achieving the configured successful value action in `[cohort_start, cohort_start + 7 days)`, divided by eligible cohort users. |
| Value action | A terminal response from a selected tool with neither a protocol error nor a tool-error indicator such as `isError: true`, or an explicit application completion event when the tool only starts asynchronous work. State which definition is in use. There is no default: the page shows the configured definition, and value metrics are unavailable for an unconfigured dataset. |
| Week-two retention | Activated users performing another successful value action in `[activation_time + 7 days, activation_time + 14 days)`, divided by activated users with complete follow-up. |
| Tool error rate | Terminal failed tool attempts divided by successful plus failed terminal tool attempts. Show cancellations, pending outcomes, and auth failures separately. |
| Latency | p50/p95 of observed server execution duration, with sample count. HTTP request lifetime is a separate measurement; neither proves client-perceived latency. |
| Client/source coverage | Eligible activity or users with a usable client/source label divided by the corresponding eligible total. Always show unknowns. |

The alpha must reliably classify successes, tool errors such as `isError: true`, and thrown failures. Fine-grained invalid-input classification requires an explicit supported adapter signal; do not infer it from raw error messages.

The lightweight wrapper emits request summaries only after execution settles. An in-flight crash or failures outside the wrapped execution boundary can leave no summary; the page does not claim complete pending/timeout/attempt accounting.

Use UTC timestamps and half-open time windows. Mark cohorts pending until their full observation window has elapsed; never count incomplete follow-up as a failure. In the alpha, keep the value-action definition immutable per project/server/environment dataset; changing the definition requires a new dataset. Effective-dated definitions are deferred. Keep test/probe exclusions and sampling rules explicit. Do not independently sample events used for user funnels.

Freeze each user's cohort client/source labels using evidence available at cohort entry. Preserve unknowns rather than filling them from later successful calls. A user belongs to one entry-client bucket in this report; show the client used for the value action as a separate dimension. Any later per-client participation report must explicitly state that its user counts can overlap.

For the current protocol, `input_required` is an intermediate result, not terminal success or failure. Multi-round-trip operations and asynchronous jobs need an explicit opaque application operation identifier if the customer wants logical-operation counts. Do not reconstruct that identifier from arguments. Without it, report request attempts only. [Message patterns and result types](https://modelcontextprotocol.io/specification/2026-07-28/basic).

### Client identity and attribution

Label the dimension **observed client application**. A declared client name, an OAuth client application, and the end-user host can differ, especially through proxies. Record the evidence source and mapping version. Normalize known names locally; map unrecognized or conflicting values to an explicit unknown/conflict category. Never use a normalized name as a security decision.

Start source measurement with a configured campaign/directory label supplied by the customer's integration. Preserve the cohort-entry source for comparisons and show unattributed traffic. A copied tagged URL can be used elsewhere; a source tag does not prove the directory caused discovery or incremental growth.

Only add endpoint aliases after testing each target client's URL behavior, protected-resource discovery, OAuth resource identifier, audience validation, and redirects. Keep authorization semantics correct; never weaken audience validation to make attribution work. [Canonical resource requirements](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).

### Cancellation and timeout reporting

Cancellation semantics depend on protocol revision and transport. In 2026-07-28 Streamable HTTP, closing an in-flight SSE response stream signals cancellation; on stdio the client sends a cancellation notification. Earlier Streamable HTTP revisions do not give disconnects the same meaning. [Current HTTP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [2025-11-25 transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

Detailed transport cancellation support is deferred beyond the first alpha. A tool wrapper alone cannot observe every disconnect or timeout. When an adapter adds this support, record a cancellation signal, observed stream closure, server deadline, and handler completion as separate facts. A server may observe cancellation and later finish its handler. This does not prove the user saw a timeout or identify why the stream closed. Claims about client-side failure require an explicit client or application signal. Exclude free-text cancellation reasons from telemetry.

## 7. Privacy contract

The SDK and sink adapter accept a fixed, documented event schema. They do not accept arbitrary properties or a payload-capture mode.

**Never transmit or store:** tool arguments, tool results, prompts, conversation text, resource contents, raw errors or stack traces, authorization headers, credentials, raw subject identifiers, complete resource URLs, query strings, free-text intent, or arbitrary OpenTelemetry baggage.

**Allowed:** configured tool/resource aliases, enumerated outcomes, numeric timing/size measurements, normalized known client names, supported protocol/version identifiers, configured source labels, and locally hashed subject/correlation identifiers. Validate string lengths and cardinality. A dynamic tool name or custom label can itself contain sensitive data; require configured aliases and reject unrecognized dynamic values. Unknown-tool attempts use a fixed sentinel rather than the submitted name.

The integration may inspect a handler's terminal status or count bytes locally, but must construct the outbound metadata object field by field. Never serialize the original request, response, or exception into the telemetry pipeline. Avoid schema mutation and additional agent-facing tools or parameters.

Additional requirements:

- Distinguish sink credentials from customer-held HMAC secrets and dashboard credentials.
- Test network payloads, retries, logs, and exporter failures using planted sensitive values. SDK diagnostics and sink rejection logs must not echo submitted bodies.
- Treat stable hashes as pseudonymous data. Hashing alone does not establish anonymity or remove the need for deletion workflows. [EDPB explanation](https://www.edpb.europa.eu/topics/ai-and-technology/anonymisation-pseudonymisation_en).
- The installation operator owns retention, deletion by project/subject hash, backups, and restore procedures. Ship working SQL/runbook support covering derived views, operator-held exports, pending queues, and any rollups. Define deletion completion and backup expiry targets before production ingestion; reapply deletion records after a restore.
- Document how key rotation breaks identity continuity and how customers calculate historical hashes for deletion. Do not silently merge identities across key versions or projects.
- Keep telemetry in the customer-operated stack by default. Document where the sink, Grafana instance, operational logs, and backups run. Using Grafana Cloud is an explicit deployment choice; do not describe that option as keeping all data on premises.
- Disable end-user IP/User-Agent capture in the analytics event store. Minimize separate infrastructure access logs and document their contents and expiry.

Do not promise explanations of user intent from metadata alone. Optional business context should be a small, customer-defined enumeration subject to the same collection contract.

This contract governs the analytics events and exported views. The host product continues to handle its own authentication and application data; the kit must not expose private application tables merely because Grafana shares the same database instance.

## 8. Technical architecture for the first installation

```text
Existing MCP app / synthetic demo (production integration later)
  one dispatcher wrapper + explicit application/auth milestones
                         |
       lightweight SDK: allowlist + HMAC + bounded queue
                         |
                  OTLP/HTTP log events
          (optional existing OpenTelemetry Collector)
                         |
        authenticated analytics receiver + event validation
                         |
          internal PostgreSQL adapter + canonical tables
                         |
             restricted, sanitized analytics views
                         |
             one provisioned Grafana analytics page
```

The SDK owns collection semantics and standard OTLP delivery. The self-hosted receiver owns persistence and project-scoped write authentication. Grafana owns visualization. The kit is installable without the product vendor operating a telemetry service, and integrating applications do not manage the receiver's database connection.

### SDK integration and delivery

The default SDK accepts an OTLP logs endpoint and write key instead of a database callback. A supplied sink remains available for tests and advanced direct integrations. Use standard OTLP/HTTP request/response encoding and retry semantics, handle partial-success responses without resending accepted records, and expose permanent rejection through bounded delivery diagnostics. Never forward write keys on HTTP redirects. Avoid introducing a global OpenTelemetry provider or mandatory auto-instrumentation runtime into the host app.

The verified demo uses Node 26.13.0 on the host and 26.13.1 in the receiver image, TypeScript 6.0.3, MCP server 2.4.0, PostgreSQL 18.7, Grafana 13.3.2, and optional Collector 0.166.0. Demo requests use HTTP directly and need no MCP client package. Package engine declarations allow Node 22+, with 22.18+ required by the workspace/receiver; no broader runtime/version matrix has been verified. Do not assume one transport hook covers every MCP generation. Prefer a public execution wrapper and explicit metadata resolvers; avoid private monkey patches. The official TypeScript SDK has separate v2 server/client packages and a v1 maintenance line. [Official SDK](https://github.com/modelcontextprotocol/typescript-sdk).

Construct the metadata object before enqueueing it. Never queue the original request, result, exception, or authentication context. The observer must not change returned values, thrown errors, or tool schemas. Failures of context resolution, hashing, or telemetry delivery affect only telemetry.

Use finite event/byte queues, a maximum retry horizon, bounded flush deadlines, and shutdown integration. Run asynchronous database writes outside the tool's execution path. A process crash can lose unflushed memory-buffered events; document this best-effort boundary and expose diagnostics. A durable spool or billing-grade delivery is outside the alpha.

### PostgreSQL persistence and Grafana access

- Generate an `event_id` once per observation; reuse it for delivery retries. Do not use a JSON-RPC request ID as a global event identifier.
- Validate event schema, safe labels, sizes, and timestamps in the sink adapter. Obtain project/server configuration from trusted application configuration.
- Enforce uniqueness on `(project_id, event_id)` and acknowledge a batch only after its database transaction commits. Retrying a partially acknowledged batch must not inflate counts.
- Keep cancellation/application milestones separate from request summaries. Canonical queries count distinct request observations, not every emitted record.
- Start with ordinary PostgreSQL tables and indexes selected for time-range, tool, and subject/cohort queries. Measure query cost before adding rollups or another database.
- Give Grafana a dedicated read-only database role limited to sanitized analytics views and the approved cutoff-aware cohort function. The role must not expose private auth/application tables or broadly privileged credentials. The function returns only approved cohort columns, fixes its search path, and restricts execution grants. Dashboard variables are filters, not access-control boundaries. [PostgreSQL data-source permissions](https://grafana.com/docs/grafana/latest/datasources/postgres/configure/).
- Provision stable data-source/dashboard identifiers and version-controlled configuration. Document how local dashboard edits interact with updates. [Grafana provisioning](https://grafana.com/docs/grafana/latest/administration/provisioning/).
- Keep database writes and query load within a measured budget. Use bounded dashboard time ranges and refresh intervals; add a replica or separate event store only when observed load justifies it.
- The operator configures retention, deletion, backups, and restore checks. The kit supplies a tested default and runbook. Keep at least 30 days of new analytics events for the default report windows unless an operator explicitly chooses otherwise.

Import historical metadata only through an explicit mapping. Mark missing durations, identity evidence, and authorization history as unknown. Latency starts when instrumentation starts; later retention cohorts require real elapsed follow-up time.

OTLP export and ingestion are the default collection path in Stage A2. Keep the canonical storage schema independent of wire encoding and enforce the metadata allowlist before export and persistence. Product activation/retention still need stable application identities and explicit milestones. Current MCP semantic conventions are Development and retain legacy examples; pin the profile and test mappings rather than promising universal instrumentation compatibility. [OTel MCP conventions](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md).

### Initial event contract

| Field group | Proposed fields and constraints |
|---|---|
| Envelope | `schema_version`, stable random `event_id`, `occurred_at`, sink-assigned `received_at`, configured `project_id`, `server_id`, and `environment`. |
| Observation | `event_kind`: request summary, auth milestone, application completion, or SDK health; explicit observation source and supported method. |
| Operation | Configured `operation_name`, random `request_observation_id`; optional locally hashed application `operation_hash`. |
| Result | Enumerated outcome, terminal/intermediate state, `duration_ms`; optional numeric protocol error code or response size only when observed safely. |
| Identity | Optional `subject_hash`, `subject_type`, and `identity_key_version`; locally verified claims are permitted, credentials and token hashes are prohibited. |
| Dimensions | Safe client application and identity provenance, mapping version, configured source tag, runtime/SDK/server version; protocol/transport fields only when reliably available. |

This is a small versioned contract, not a requirement to observe every field in the first wrapper. Missing dimensions stay explicit. Application milestones use stable event IDs for delivery retries and locally hashed correlation identifiers.

## 9. Open-source distribution and paid-offer hypotheses

Release the useful SDK, standard persistence adapter, event schema, single dashboard definition, provisioning assets, synthetic examples, and installation runbook as an open-source kit. Choose a permissive license for the original package before public release and retain third-party notices. There is no separate hosted product or usage billing in the alpha.

Define the commercial offer before broad promotion:

| Offer to test | Paid promise | Main limitation |
|---|---|---|
| Fixed-scope installation | Configure the supported SDK, sink, identity/auth hooks, Grafana assets, and report checks in the customer's stack. | Services revenue; quote custom work separately and cap scope. |
| Maintenance agreement | Tested compatibility updates for named supported releases, upgrade guidance, and bounded troubleshooting with stated response expectations. | Repeat payment requires ongoing dependence and useful service, not just access to a repository. |
| Later fleet tooling | Configuration rollout and instrumentation/compatibility health across several MCP servers. | Additional product work; requires repeated demand across paying teams. |
| Optional Marketplace app | A packaged Grafana experience with distribution and billing through an approved Marketplace offering. | A separate plugin, partner approval, and maintenance commitment; ordinary dashboard files are not automatically a paid listing. |

Set installation quotes after measuring standalone setup and, when available, production integration effort; state them before each paid engagement. Test maintenance as a separate line item; do not treat installation fees as recurring revenue. The former $49/month cloud pilot and event-volume tiers are superseded by these offers.

Measure engineering hours per installation, recurring support hours, compatibility work per supported release, effective service margin, paid conversion, and maintenance renewal. Include expected Marketplace fees only after commercial terms are known. Do not count customer-owned infrastructure spending as vendor-hosted revenue or assume open-source downloads convert to contracts.

## 10. Effort estimate, sequence, and acceptance criteria

The planning estimate is **5–8 engineering days for the standalone alpha, including the SDK from day one and the synthetic demo**. PreVibe integration is deferred and will be estimated separately when that stage starts. Allow about **five additional engineering days** for an independent installation and packaging once a production-ready integration profile exists. These are approximate estimates for one experienced builder.

| Workstream | Estimated effort | Status | Concrete result |
|---|---|---|---|
| SDK core, contract, and meaningful tests | 1–2 days | **Implementation and package verification complete** | Public workspace and packed APIs, metadata-only wrapper, hashing, bounded OTLP delivery, explicit flush. Clean runtime and TypeScript consumers pass. |
| Generic adapter, persistence, and demo | 1–2 days | **Implementation complete** | Demo uses the public SDK; committed/idempotent writes and synthetic identity/milestone mapping. |
| Grafana page and report queries | 1–2 days | **Implementation, UI, and reconciliation complete** | One analytics page with restricted access; 396 exact panel results across 36 states match independent answers in PostgreSQL and Grafana. Browser display checks pass. |
| Deployment, checks, documentation, and contingency | About 2 days | **Deployment, performance, and license metadata done; publication pending** | User-verified UI plus isolated Docker/Collector, restart, restore, Grafana provisioning, package, SQL, and reproducible performance checks; all seven performance budgets pass, including the 100,000-event full refresh. |
| Planning allowance for the above work | **5–8 days total** | **Standalone demo and Stage A2 complete** | The remaining release acceptance items below are open. No PreVibe work. |
| Second independent application | **About 5 additional days** | **Not started** | Same SDK and event contract installed without private application dependencies. |

The estimate assumes a local/container development environment, a long-lived Node runtime, and synthetic identity/auth hooks. Confirm local prerequisites on day one. No PreVibe repository access, production credentials, or production infrastructure is required. Deep transport observation, several SDK versions, or production deployment requirements require separate estimation.

Grafana Marketplace development and external review are excluded. A custom plugin is not needed to use the first SDK and analytics page. Retention observation time is also separate from engineering time: a seven-day activation window and subsequent week-two retention can take nearly three weeks to mature.

Release acceptance status:

- [x] Stage A2: authenticated OTLP export/ingestion, Collector interoperability, default deployment, and SDK-to-Grafana-query verification are complete.
- [x] The demo uses the SDK's public workspace interface without private application internals or production data.
- [x] The user completed the documented demo setup and confirmed the demo MCP client test succeeds; the root `.mcp.json` points to the local synthetic MCP endpoint.
- [x] The demo or a clean consumer imports the distributed SDK/adapter artifacts successfully, including the SQL/setup assets (`pnpm test:packages`).
- [x] Handler return values and thrown errors remain unchanged; tool-error results are classified correctly; telemetry outages do not fail tool requests.
- [x] Metadata validation and planted sensitive-value checks cover SDK export, retries, and sink errors without exposing original payloads.
- [x] In-process retry checks verify stable IDs, duplicate suppression, bounded memory, bounded flush behavior, and best-effort loss diagnostics.
- [x] Verify behavior across actual process restarts: committed PostgreSQL data and duplicate suppression survive receiver/database/Collector restarts; an abruptly terminated SDK loses unflushed memory, while graceful shutdown commits its event (`pnpm test:deployment`).
- [x] All 44 dashboard-query scenarios execute; SQL tests verify cohort boundaries, identity gaps, duplicate suppression, and intermediate-result handling.
- [x] Reconcile every displayed dashboard count and cohort denominator against hand-calculated fixtures, including late events and incomplete windows: 33 focused tests, 396 exact panel results across 36 states in PGlite/PostgreSQL/Grafana, and Chrome checks for full/historical/empty displays. See [fixture ledger](dashboard-reconciliation.md).
- [x] The Grafana database role can query approved views and the restricted historical-cohort function but cannot read private tables or write data. Function grants/search-path isolation, retention, and deletion behavior are tested.
- [x] Rehearse PostgreSQL 18.7 backup/restore and reapplication of subject deletions; restored base rows and both analytics views match the deletion state (`pnpm test:deployment`). Operator backup expiry and deletion records remain operational responsibilities.
- [x] Measure SDK overhead and database/query load against a baseline: seven paired SDK rounds, blocked-exporter memory checks, paced OTLP delivery, three ingestion trials, 1k/10k/100k dashboard datasets, and concurrent writes. The first baseline passed six of seven fixed budgets (the 100k full refresh took 5.15 s). After the review-fix cohort query change all seven pass (100k full refresh max 1.56 s in the latest recording), so the measured fast-dashboard envelope is 100k retained events on this resource profile. See [baseline and reproduction](performance-baseline.md). No setup-time claim was measured.
- [x] Choose the original package's license and complete release metadata before public open-source publication. Apache-2.0 (`LICENSE`, `NOTICE`, and `"license"` in every package); `repository` metadata waits for a public repository URL.

## 11. Acquisition and learning from usage

- Once its integration stage starts, use PreVibe privately to verify whether the analytics page changes a real adoption or reliability decision. Record the question, evidence, action, and follow-up.
- Publish synthetic examples and a short installation demonstration first. Customer or product aggregates require permission and appropriate small-cohort suppression.
- Lead external interviews with the recurring work: “What do you maintain today to understand MCP adoption in Grafana, and would you pay to avoid that maintenance?”
- Compare against Grafana/OpenLIT, general analytics platforms, existing OTel libraries, and an engineer using a coding assistant. Measure saved work rather than claiming a unique ability to draw charts.
- Keep the supported installation profile narrow until the second independent application works. Use paid requests to prioritize further adapters.
- Revisit Marketplace packaging only after useful ongoing analytics and actual payment are demonstrated. Keep public usage, paid setup, and maintenance renewal as separate measures.

The execution order is **standalone SDK + PostgreSQL/Grafana synthetic demo (complete) → OTLP collection and clean SDK installation (complete) → dashboard reconciliation and performance measurements (complete; the 100k-event refresh target passes after the cohort query change) → license metadata (complete) → later PreVibe integration (deferred) → independent installation → paid setup/maintenance validation → optional Marketplace or fleet product**. The current work stays within the standalone project. The open-source kit remains useful even if the commercial experiment does not produce a recurring business.
