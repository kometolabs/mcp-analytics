# MCP Analytics

MCP server analytics on PostgreSQL and Grafana you run: bring your own, or
start both with one command. One line of code in your server, no third-party
cloud, and no tool arguments, results, or raw identities ever leave your server.

By [Kometo Labs](https://kometo.co).

![The analytics page in kiosk mode: active users, tool calls, success rate, p95 duration, activity, tools, clients, seven-day activation, and week-two return](docs/dashboard.png)

*The page in kiosk mode with the synthetic demo data.*

## Add to your server

### With a coding agent (recommended)

```sh
npx skills add kometolabs/mcp-analytics
```

Then ask your agent to add analytics to your MCP server. The
[skill](skills/mcp-analytics/SKILL.md) detects your SDK version, adds
`observe()`, sets up user metrics, asks you for `MCP_ANALYTICS_URL`, and runs
`doctor`. On a server that already has analytics, it upgrades the SDK instead.
Keep the skill current with `npx skills update mcp-analytics`.

### By hand

```sh
npm install @kometolabs/mcp-analytics
```

```ts
import { observe } from '@kometolabs/mcp-analytics';

const server = observe(new McpServer({ name: 'notes', version: '1.0.0' }));
server.registerTool('add_note', config, handler);   // your existing code, unchanged
```

```sh
MCP_ANALYTICS_URL=https://<write-key>@analytics.example.com/my-product
MCP_ANALYTICS_IDENTITY_SECRET=<generated>   # optional: turns on user metrics
```

That's it. Every tool call now records its tool, outcome, duration, client, and
a locally hashed user. It works with the MCP TypeScript SDK v2
(`@modelcontextprotocol/server`) and v1 (`@modelcontextprotocol/sdk`), with
stdio servers and with per-request HTTP servers.

- **Users:** with an identity secret and OAuth, the verified token subject is
  used automatically. Otherwise pass `user: (ctx) => verifiedUserId` to
  `observe()`; a plain ID is enough.
- **Never breaks your server:** without `MCP_ANALYTICS_URL`, or with an invalid
  value, analytics is off and one stderr line names the problem. Nothing throws.
- **See it working:** `npx @kometolabs/mcp-analytics doctor` checks the
  configuration, the receiver, the write key, and the project without writing
  data. `MCP_ANALYTICS_DEBUG=1` prints one stderr line per recorded call.

More: the [SDK reference](packages/sdk/README.md) and examples for a
[v2 stdio server](examples/minimal-server/README.md), a
[v1 stdio server](examples/v1-server/README.md), and a
[v2 HTTP server with per-request servers and OAuth users](examples/http-server/README.md).

## Run the backend

```sh
npx @kometolabs/mcp-analytics-receiver init my-analytics
cd my-analytics && docker compose up -d
```

`init` writes a Compose file (PostgreSQL, a schema migration, the receiver, and
Grafana with the page), and a private `.env` with fresh passwords and keys. It
then prints the two lines your MCP server needs and the Grafana login. Rerunning
either command is safe. Put an HTTPS reverse proxy in front before other hosts
send events. See the [backend guide](packages/receiver/README.md).

The receiver and PostgreSQL need about 256 MB of free RAM together (they idle
near 50 MB); the bundled Grafana adds about 300 MB. Each event takes about
0.5 KB of disk. See [resources](packages/receiver/README.md#resources).

Already run PostgreSQL and Grafana? Skip `init`: apply the schema with
`mcp-analytics-admin migrate`, point the receiver at your database with
`MCP_ANALYTICS_DATABASE_URL`, and import the page into your Grafana. See the
[admin CLI](packages/receiver/README.md#admin-cli),
[receiver configuration](packages/receiver/README.md#receiver-configuration),
and [existing Grafana installations](grafana/README.md#existing-grafana-installations).

To look around first, the repository runs the whole stack with synthetic data
and a demo MCP server in one command, without a `.env` or a local build:

```sh
docker compose --profile demo up -d
```

Then open [the page](http://localhost:3100/d/mcp-analytics-overview/mcp-analytics?kiosk=1)
as `viewer` / `local-demo-viewer`, and point an MCP client at
`http://127.0.0.1:4318/mcp`.

## What is and isn't collected

Each event has a fixed set of fields: the project, server, environment, tool
name, outcome (`ok`, `tool_error`, `exception`, `input_required`), duration,
client label, time, and an HMAC hash of the user ID computed in your process.
Tool names and client labels pass through allowlists, so arbitrary strings
cannot enter.

Unlike hosted MCP analytics services, this project:

- **adds nothing to your tools:** no injected `telemetry` field in tool
  schemas, no feedback tool, no extra tool registered;
- **sends no content:** no arguments, results, error messages, error stacks,
  parameter shapes, or prompts;
- **hashes identities locally:** raw user IDs, tokens, and `identify()`-style
  traits never leave the server, and the identity secret stays with you;
- **records client families, not raw names:** `claude-ai` becomes `claude`;
  unknown names become `unknown`;
- **runs on your infrastructure:** PostgreSQL and Grafana you operate, with no
  third-party service in the path;
- **adds no separate analytics app:** the page is a Grafana dashboard, so it
  can live in the Grafana you already use.

What the numbers mean, and where they stop, is spelled out in
[metrics and operations](docs/metrics.md).

## More

- [SDK reference](packages/sdk/README.md) and [OTLP event profile](packages/sdk/OTLP.md)
- [Backend guide](packages/receiver/README.md): `init`, the receiver, PostgreSQL storage, `mcp-analytics-admin`
- [Troubleshooting](docs/troubleshooting.md): every `doctor`, diagnostic, and startup message
- [Metrics and operations](docs/metrics.md): metric definitions, retention, deletion, backups
- [Grafana setup](grafana/README.md) for an existing Grafana, and the [optional Collector](otel/README.md)
- [Development and verification](docs/development.md): tests, deployment checks, dashboard reconciliation, performance

## License

Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Every package ships both files. The SDK has no runtime dependencies. The receiver depends on `pg` (MIT), and the examples use `@modelcontextprotocol/server` (Apache-2.0), `@modelcontextprotocol/sdk` (MIT), and `zod` (MIT); none of them is bundled. The Compose images are pulled from their publishers, not redistributed. Grafana (AGPL-3.0) runs unmodified; the dashboard and provisioning files are original work under this repository's license.
