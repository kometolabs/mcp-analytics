---
name: mcp-analytics
description: Add self-hosted, privacy-preserving usage analytics to an MCP server built on the MCP TypeScript SDK (v1 @modelcontextprotocol/sdk or v2 @modelcontextprotocol/server) with @kometolabs/mcp-analytics. Use when the user wants analytics, telemetry, usage or adoption metrics, or tool-call tracking for their MCP server, or asks to set up, upgrade, or verify mcp-analytics.
license: Apache-2.0
metadata:
  author: kometolabs
  source: https://github.com/kometolabs/mcp-analytics/tree/main/skills/mcp-analytics
  version: "0.1.6"
---

# Add MCP analytics to a server

`@kometolabs/mcp-analytics` records each tool call's tool name, outcome,
duration, client family, and a locally hashed user, and sends them to a
self-hosted receiver. It adds nothing to tool schemas, registers no tools, and
never sends arguments, results, errors, or raw identities. The integration is
one `observe()` call and one environment variable.

## 1. Detect the setup

- Read `package.json`. `@modelcontextprotocol/server` means MCP SDK **v2**;
  `@modelcontextprotocol/sdk` means **v1**. Both are supported the same way.
  Other languages or MCP frameworks are not supported: stop and say so.
- Find where the server is created: search for `new McpServer(`. Note whether
  it is created once (stdio or a long-lived HTTP server) or inside a factory
  per request (for example `createMcpHandler(() => ...)` in v2).
- Note whether the server verifies OAuth bearer tokens (v2 `requireBearerAuth`
  or `handler.fetch(request, { authInfo })`; v1 `requireBearerAuth` middleware
  or transports that pass `authInfo`).

## Already integrated? Upgrade instead

If `package.json` already lists `@kometolabs/mcp-analytics` and the server
calls `observe()`, do not repeat steps 2-6. Upgrade instead:

1. Note the installed version, then install the latest with the project's
   package manager: `npm install @kometolabs/mcp-analytics@latest` (or
   `pnpm add`).
2. Read the sections of
   https://github.com/kometolabs/mcp-analytics/blob/main/CHANGELOG.md between
   the old and the new version. Apply what they ask of applications, and tell
   the user about changed defaults.
3. Run step 7.

The analytics backend is upgraded separately by whoever runs it; see
https://github.com/kometolabs/mcp-analytics/blob/main/packages/receiver/README.md#upgrade-an-existing-deployment.

## 2. Install

Use the project's package manager (check the lockfile):

```sh
npm install @kometolabs/mcp-analytics      # or: pnpm add
```

The package has no runtime dependencies.

## 3. Wrap the server

Wrap the `McpServer` where it is created, **before any `registerTool` or
`tool()` call**. Change nothing else: existing tool registrations stay as they are.

```ts
import { observe } from '@kometolabs/mcp-analytics';

const server = observe(new McpServer({ name: 'notes', version: '1.0.0' }));
```

For per-request servers, wrap inside the factory; `observe()` shares one queue
across them:

```ts
const handler = createMcpHandler(() => {
  const server = observe(new McpServer({ name: 'reports', version: '1.0.0' }));
  server.registerTool(/* unchanged */);
  return server;
});
```

## 4. Users (optional)

User metrics need `MCP_ANALYTICS_IDENTITY_SECRET`. Then:

- **OAuth servers:** nothing more. The verified `authInfo.extra.sub`
  (namespaced by `iss`) is used automatically.
- **Other servers with a verified user:** pass a resolver returning a stable
  account ID (not an email, name, or token):

  ```ts
  observe(server, { user: (ctx) => ctx.http?.authInfo?.extra?.sub });  // v2: ctx.http.authInfo
  observe(server, { user: (extra) => extra.authInfo?.extra?.sub });    // v1: extra.authInfo
  observe(server, { user: () => process.env.MY_APP_USER_ID });         // single-user stdio server
  ```

Never derive the user from unverified input such as a client-supplied header.

## 5. Configure

The server needs `MCP_ANALYTICS_URL` (and optionally
`MCP_ANALYTICS_IDENTITY_SECRET`) from the analytics backend's operator: the
two lines `npx @kometolabs/mcp-analytics-receiver init` printed. Ask the user
for them. Never invent values, and never commit them to code.

- Add placeholders to `.env.example` (or the project's config docs):
  `MCP_ANALYTICS_URL=https://<write-key>@<analytics-host>/<project-id>` and
  `MCP_ANALYTICS_IDENTITY_SECRET=`.
- For stdio servers launched by an MCP client (Claude Desktop, Cursor, VS Code),
  the variables go in that client's server `env` block.
- If the user has no backend yet, it is two commands on a host with Docker:
  `npx @kometolabs/mcp-analytics-receiver init my-analytics`, then
  `cd my-analytics && docker compose up -d`.

Without `MCP_ANALYTICS_URL` the server keeps working and prints one stderr line;
`observe()` never throws.

## 6. Shutdown

- stdio servers: nothing to do. Events flush when the server closes or the
  process drains.
- Servers that exit on SIGINT/SIGTERM: call `await closeAnalytics()` (also
  exported by the package) before `process.exit()`.

## 7. Verify

```sh
npx @kometolabs/mcp-analytics doctor --env-file .env    # or with the variables exported
```

All checks should be `ok` (an `identity_missing` warning is fine without user
metrics). Then run the server with `MCP_ANALYTICS_DEBUG=1`, call a tool, and
expect a stderr line like
`mcp-analytics: tool_call add_note ok 3.2 ms client=claude user=4be1a8c09d2f`
followed by `mcp-analytics: sent 1 event`. A `retrying 1 event (...)` line
instead means the receiver has not accepted the batch yet: the SDK keeps
retrying for up to 30 seconds before it reports `delivery_failed`. For any
failing code, see
https://github.com/kometolabs/mcp-analytics/blob/main/docs/troubleshooting.md.

## Do not

- Do not call `observe()` after tools are registered (those tools are not recorded).
- Do not add analytics fields to tool schemas or log tool arguments for analytics.
- Do not write to stdout in stdio servers; analytics output goes to stderr.
- Do not pass tokens, emails, or request bodies to `user` or `context`.
