# Minimal MCP server example

A small stdio notes server with two tools, `add_note` and `find_notes`. Its only
analytics code is registering the tools through `observeTools`
([src/server.ts](src/server.ts)); [src/main.ts](src/main.ts) creates the analytics
instance and connects the stdio transport.

Build the workspace (`pnpm build`), then configure analytics with the SDK's
`MCP_ANALYTICS_*` variables and start it from an MCP client. The project must be
the receiver's `ANALYTICS_PROJECT_ID`:

```sh
MCP_ANALYTICS_PROJECT_ID=my-product MCP_ANALYTICS_SERVER_ID=notes MCP_ANALYTICS_ENVIRONMENT=local \
MCP_ANALYTICS_ENDPOINT=http://127.0.0.1:4319 MCP_ANALYTICS_WRITE_KEY=<receiver write key> \
MCP_ANALYTICS_IDENTITY_SECRET=<at least 32 bytes> NOTES_USER_ID=<stable account ID> \
node examples/minimal-server/dist/main.js
```

Each tool call records its tool name, outcome, duration, client, and hashed user;
note titles, text, and queries never leave the server. A call to `find_notes`
that matches nothing returns an MCP tool error and is recorded as `tool_error`.
Without `NOTES_USER_ID`, calls are recorded without a user. The server writes
nothing to stdout except MCP messages; analytics warnings go to stderr.

`test/minimal-server.test.mjs` drives it over an in-memory transport with an
in-memory sink.
