# Minimal MCP server example

A small stdio notes server with two tools, `add_note` and `find_notes`. Its only
analytics code is one `observe()` call around the server
([src/server.ts](src/server.ts)); the tool registrations are unchanged MCP SDK
code. [src/main.ts](src/main.ts) connects the stdio transport.

Build the workspace (`pnpm build`), then start it from an MCP client with the
connection string your analytics deployment printed:

```sh
MCP_ANALYTICS_URL=http://<write-key>@127.0.0.1:4319/my-product \
MCP_ANALYTICS_IDENTITY_SECRET=<at least 32 bytes> NOTES_USER_ID=<stable account ID> \
node examples/minimal-server/dist/main.js
```

Each tool call records its tool name, outcome, duration, client, and hashed user;
note titles, text, and queries never leave the server. A call to `find_notes`
that matches nothing returns an MCP tool error and is recorded as `tool_error`.
Without `NOTES_USER_ID`, calls are recorded without a user. Without
`MCP_ANALYTICS_URL`, the server runs normally and prints one line to stderr.
Set `MCP_ANALYTICS_DEBUG=1` to see one stderr line per recorded event. The
server writes nothing to stdout except MCP messages.

`test/minimal-server.test.mjs` drives it over an in-memory transport with an
in-memory sink.
