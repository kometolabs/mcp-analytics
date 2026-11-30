# Streamable HTTP example with OAuth users

An HTTP MCP server on the MCP TypeScript SDK v2 that builds one `McpServer` per
request with `createMcpHandler` and requires a bearer token
([src/server.ts](src/server.ts)). `observe()` is still the only analytics code:

- the per-request servers share one process-wide analytics queue, so events are
  batched instead of sent once per request;
- with `MCP_ANALYTICS_IDENTITY_SECRET` set, the verified `authInfo.extra.sub`
  (namespaced by `iss`) becomes the hashed user with no `user` option.

`demoVerifier` accepts `demo-token-<user>` and stands in for your authorization
server; replace it with JWT or token-introspection verification.
[src/main.ts](src/main.ts) bridges Node's HTTP server to the fetch-style handler
and calls `closeAnalytics()` on SIGINT/SIGTERM, because a signal ends the
process before the event loop can drain.

```sh
MCP_ANALYTICS_URL=http://<write-key>@127.0.0.1:4319/my-product \
MCP_ANALYTICS_IDENTITY_SECRET=<at least 32 bytes> \
node examples/http-server/dist/main.js     # http://127.0.0.1:3000/mcp
```

`test/http-server.test.mjs` sends authenticated and unauthenticated tool calls
through the handler and checks that one batch with the hashed users arrives.
