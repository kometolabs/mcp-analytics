# MCP Analytics Grafana page

There is one dashboard in two variants, both generated from
`build-dashboard.mjs` (`node grafana/build-dashboard.mjs`):

- `dashboards/overview.json`: the generic page for existing Grafana
  installations, headed `MCP Analytics · <project> · <server>`.
- `demo/overview.json`: the same UID, panels, and SQL with a "Synthetic demo"
  label, description, and tag. The Compose demo mounts this variant.

A test asserts that the two differ only in that label.
It uses native Grafana analytics panels, Grafana's native dark theme, and the
built-in PostgreSQL data source. No additional plugin or hosted analytics service
is required.

The demo is pinned to Grafana 13.3.2 and PostgreSQL 18.7. The Compose services bind
only to localhost. The Grafana data source logs in as `mcp_reader`, which receives
only the sanitized analytics views. The SQL data source can run arbitrary SQL
under that role: the database grants, not dashboard variables, enforce access.
The role's `statement_timeout` of 30 seconds stops a runaway query; a query
that sets its own value can lift it.

## Viewer and kiosk entry

Compose includes a one-shot `grafana-setup` service that waits for Grafana and the
provisioned page, then creates the configured Viewer account in organization 1.
The defaults are `viewer` / `local-demo-viewer`; override them with
`GRAFANA_VIEWER_USER` and `GRAFANA_VIEWER_PASSWORD`. It sets a dark theme, UTC,
and the analytics page as the account's home. Reruns reconcile the managed
account's password and organization role, and refuse to modify a server admin.

For a fresh installation or an existing demo volume:

```sh
docker compose up -d --wait postgres grafana
docker compose run --rm grafana-setup
```

Open [the kiosk entry](http://localhost:3100/d/mcp-analytics-overview/mcp-analytics?kiosk=1)
and log in as the Viewer. Use a signed-out browser session if currently logged in
as admin. A normal `docker compose up -d` also starts setup automatically, after the
`migrate` service has created the reader login; the explicit command above
returns setup failures directly. Deployments made by `mcp-analytics-receiver init`
contain the same setup service and provisioning files. For diagnostics, use
`docker compose logs grafana grafana-setup`. On an existing volume, `.env` must
contain the current Grafana admin password, not a replacement initial password.

Kiosk hides the Grafana shell, including dashboard search and navigation. It is
a URL setting rather than an account preference, so bookmark the kiosk entry;
opening the home page directly does not force kiosk. Esc exits it. The Viewer
role supplies the read-only permissions. Verify the page's appearance in the
running demo after Grafana upgrades.

![The analytics page in kiosk mode: filters and date picker, active users, tool calls, success rate, p95 duration, activity, tools, clients, seven-day activation, and week-two return](../docs/dashboard.png)

*The kiosk entry as the Viewer, with the synthetic demo data.*

## Layout

- A one-line header naming the selected projects and servers. A hidden
  `heading` query variable leaves a part out when every one of two or more
  values is selected, so it never reads `All · All`; a single dataset is
  always named.
- Shared project, server, environment, client, cohort, and date filters.
- Four summary cards: active users, calls, success rate, and p95 duration.
- One activity trend, compact tool/client breakdowns, a three-step activation
  view, week-two return, pending cohorts, and a coverage table: identified and
  known-client call shares, existing users, the four adoption denominators,
  and the value action in use.
- In the demo variant, a clear synthetic-data label. It is one page with no
  separate detail dashboards.

The project, server, environment, and client dropdowns are query-backed. `All`
expands the available values using Grafana's `sqlstring` formatter; there is no
raw SQL interpolation or custom all-value. Dependent filters are restricted by
their parent project/server/environment. `Cohort` is a fixed list
(Authorization, First observed).

Counts use Grafana's `locale` unit, so 1,131 is shown in full rather than
scaled to `1 K`. Durations let Grafana choose the decimals: `211 ms`, `1.49 s`.

## Measurement rules

The report's **Users** are configured application user or account identities
provided through the SDK's `subject` integration. A shared or service account
counts as one user; the report does not claim a count of individual people.

Request charts filter on the client observed on each call. User cohorts filter
on the client at cohort entry; later successful calls cannot move the denominator.
`Cohort` filters the four adoption panels and the adoption denominators in the
coverage table; usage panels and the existing-user count ignore it. Existing
users (tool-call entries in the first `existing_user_days` of retained history)
are never part of adoption.
Activation includes only cohorts with seven complete days of observation. The
range end, capped at now, determines the observation cutoff. Week-two return
requires fourteen complete days after activation and an actual repeat action in
days 7-14. Open windows are pending, not failed. Unknown identity/client data stays
visible in coverage. Empty denominators display as unavailable rather than zero.

The value action comes from `project_settings`. "Value action" shows
`<tool> (tool)` or `Application completion`; `Not configured` when a selected
dataset has no settings row, in which case "Successful value action" and
week-two return are unavailable; and `Mixed` when the selection combines
different definitions.

Adoption queries call `mcp_analytics.subject_cohorts_at(range_end, projects,
servers, environments, range_start)` after capping the end at now, so other
datasets and earlier cohorts are not computed. Entry evidence and milestones use
only events strictly before that time. Reapply the schema and reader grants with
`pnpm demo:migrate` before refreshing an upgraded demo dashboard; existing data
is preserved.

Success and duration calculations include known terminal tool results. An
`input_required` result remains an attempt but is not a terminal success/failure.
Duration is server execution time. No chart claims client-perceived latency or
human-level identity from a transport session.

## Dashboard reconciliation

The [fixture ledger](../docs/dashboard-reconciliation.md) lists hand-calculated
answers for all 11 data panels. `pnpm test:dashboard` runs 33 focused tests in
PGlite, and `pnpm test:deployment` compares 396 panel results across 36 states
in PostgreSQL 18.7 and through Grafana's own SQL macro expansion and datasource
response frames. Cases include filters, late events/replays, historical cutoffs,
identity gaps, and exact observation-window boundaries.

`pnpm test:dashboard:browser` additionally uses `agent-browser` and Chrome to
check displayed counts, percentages, duration units/rounding, and unavailable
values in full, historical, and empty states. Screenshots are saved under ignored
`artifacts/dashboard-reconciliation/`.

## Existing Grafana installations

Apply the SQL schema and restricted grants first (`mcp-analytics-admin migrate`
with `MCP_ANALYTICS_READER_PASSWORD` set enables the reader login), then create a PostgreSQL data
source with UID `mcp-analytics-postgres` and import the generic
`dashboards/overview.json`. Alternatively, adapt the two provisioning files and
mount `dashboards/` instead of `demo/`. Configure a value action for each dataset
(see the [backend guide](../packages/receiver/README.md#postgresql-storage)); until then value metrics show as unavailable. Provide `PG_HOST` (`host:port`), `PG_DATABASE`,
`PG_USER`, `PG_PASSWORD`, and `PG_SSLMODE`. The local Compose network uses
`sslmode=disable`; configure TLS explicitly when using a remote database.

Set the Viewer account's theme preference to dark for the same presentation.
The page requires no additional plugin.

The provisioned dashboard is read-only. To customize it, keep a separately named
copy or edit the source and regenerate it. File provisioning overwrites its managed
definition on updates. MCP Analytics does not require Grafana Cloud or a paid Marketplace subscription.

## References

- [PostgreSQL configuration](https://grafana.com/docs/grafana/latest/datasources/postgres/configure/)
- [Grafana provisioning](https://grafana.com/docs/grafana/latest/administration/provisioning/)
- [Grafana organization API](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/api-legacy/org/)
- [SQL variable escaping](https://grafana.com/docs/grafana/latest/dashboards/variables/variable-syntax/#sqlstring)
- [Grafana 13.3.2 release](https://github.com/grafana/grafana/releases/tag/v13.3.2)
- [PostgreSQL Docker volume layout](https://hub.docker.com/_/postgres)
