# Changelog

## Unreleased

**`@kometolabs/mcp-analytics-receiver`**

- `init` also prints the command that installs the coding-agent skill, next
  to the two settings the MCP server needs.

**`@kometolabs/mcp-analytics`**

- Events are no longer lost when the receiver restarts or PostgreSQL is
  briefly down. Delivery used to stop after three fast retries, about 2
  seconds for an unreachable receiver and 4 for a database outage, well short
  of the documented 30-second queue lifetime. Retries now continue until that
  lifetime (`maxRetryAgeMs`) ends, with delays that double up to 5 seconds.
  `maxRetries` no longer has a default; set it to cap the attempts as before.
- Debug output (`MCP_ANALYTICS_DEBUG=1`) prints each retried attempt, such as
  `retrying 1 event (HTTP 503)`, so a failing receiver is visible right away
  instead of after the retries run out.

**Agent skill**

- On a server that already has analytics, the skill upgrades the SDK, reads
  the changelog for changes that need action, and runs `doctor`, instead of
  repeating the setup.

## 0.1.5

**`@kometolabs/mcp-analytics-receiver`**

- No changes. Released with the SDK to keep the versions together.

**`@kometolabs/mcp-analytics`**

- ChatGPT is recorded as `chatgpt` again instead of `unknown`. The updated
  ChatGPT desktop app, and Codex CLI using ChatGPT's connector, now report
  themselves as `openai-mcp (Codex)`. A client name with no exact match in the
  allowlist is now tried again without a trailing parenthesized variant, so
  `openai-mcp (Codex)` matches `openai-mcp`. An exact name or `clientAliases`
  entry still wins, so `openai-mcp (Codex)` can be mapped to `codex` instead.

## 0.1.4

**`@kometolabs/mcp-analytics-receiver`**

- No changes. Released with the SDK to keep the versions together.

**`@kometolabs/mcp-analytics`**

- Stateless servers, such as those built with Vercel's `mcp-handler`, now
  record ChatGPT and Cursor instead of `unknown`. These clients name
  themselves only in the initialize handshake, which a server built for each
  request no longer has when a tool is called, so the client label falls back
  to the first product name in the HTTP `User-Agent` (`openai-mcp/1.0.0` gives
  `openai-mcp`). It passes through the client allowlist like any other label.

## 0.1.3

**`@kometolabs/mcp-analytics-receiver`**

- The generated `compose.yaml` health checks no longer load an idle host. The
  receiver's check uses the image's BusyBox `wget` instead of starting a Node
  process, and checks run every 2 seconds only while a service starts
  (`start_interval`, Docker Engine 25+), then every 30 seconds. Existing
  deployments get the change by refreshing the templates, as described in
  [Upgrade an existing deployment](packages/receiver/README.md#upgrade-an-existing-deployment).
- The README documents upgrading a deployment and a 512 MiB memory floor for
  Grafana.

**`@kometolabs/mcp-analytics`**

- No changes. Released with the receiver to keep the versions together.

## 0.1.2

**`@kometolabs/mcp-analytics-receiver`**

- The `mcp_reader` role that Grafana queries with gets a 30-second
  `statement_timeout`, so a runaway query stops. `migrate` applies it on the
  next start of an existing deployment.
- The container image no longer contains npm. Nothing ran it, and its bundled
  dependencies carried advisories into the image.

**`@kometolabs/mcp-analytics`**

- No changes. Released with the receiver to keep the versions together.

## 0.1.1

**`@kometolabs/mcp-analytics`**

- `doctor`: a rejected project reads "the receiver does not accept project
  `<id>`", and a failed run ends with the failing codes and the full URL of the
  troubleshooting guide instead of a repository path.

**`@kometolabs/mcp-analytics-receiver`**

- No changes. Released with the SDK because `init` uses the receiver version as
  the image tag.

The first release published through npm trusted publishing.

## 0.1.0

First public release.

**`@kometolabs/mcp-analytics`** (SDK, no runtime dependencies)

- `observe(server)`: one call records every tool registered on an MCP server
  (TypeScript SDK v2 and v1, `registerTool` and v1 `tool()`), with unchanged
  call sites. It never throws: missing or invalid configuration disables
  analytics with one stderr line (`strict` to throw).
- One connection string, `MCP_ANALYTICS_URL=https://<write-key>@<host>/<project>`;
  server and environment default to `default` and `NODE_ENV`/`production`.
- Built-in client families (Claude, Claude Code, ChatGPT, Cursor, VS Code,
  Windsurf, Codex, Gemini, Zed, Cline, Goose) mapped from the names clients report.
- Users: a plain ID or a full subject from `user`, or automatically the
  verified OAuth `sub` when an identity secret is set. Hashed locally.
- Per-request servers share one queue; a single server flushes on close; every
  instance closes when the process drains; `closeAnalytics()` for signal exits.
- `MCP_ANALYTICS_DEBUG=1` prints one metadata line per event and delivery.
- `npx @kometolabs/mcp-analytics doctor` checks the configuration, the
  receiver, the write key, and the project without writing data.
- `createAnalytics`, `observeTool`, and `recordMilestone` for custom dispatchers.

**`@kometolabs/mcp-analytics-receiver`** (backend)

- `npx @kometolabs/mcp-analytics-receiver init <dir>` writes a production
  Compose deployment (PostgreSQL, a one-shot migration, the receiver, Grafana
  with the analytics page) and a private `.env` with fresh secrets.
- The authenticated OTLP/HTTP receiver (JSON, Protobuf, gzip), PostgreSQL
  storage (`/postgres`, `/schema.sql`, `/roles.sql`), and `mcp-analytics-admin`
  (`migrate` with role passwords, `configure`, `retention`, `forget-subject`,
  `reapply-deletions`).
- Container image `ghcr.io/kometolabs/mcp-analytics-receiver` (linux/amd64, linux/arm64).
