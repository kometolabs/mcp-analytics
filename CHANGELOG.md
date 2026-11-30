# Changelog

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
