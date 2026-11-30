# MCP SDK v1 example

The notes server from [`minimal-server`](../minimal-server/README.md), built on
the MCP TypeScript SDK v1 (`@modelcontextprotocol/sdk`), which most existing
servers still use. `observe()` is the same single call; it records tools
registered with `registerTool` and with the older `tool()` shorthand
([src/server.ts](src/server.ts)).

```sh
MCP_ANALYTICS_URL=http://<write-key>@127.0.0.1:4319/my-product \
MCP_ANALYTICS_IDENTITY_SECRET=<at least 32 bytes> NOTES_USER_ID=<stable account ID> \
node examples/v1-server/dist/main.js
```

In SDK v1 the tool callback's last argument is `extra`, so a `user` resolver
reads `extra.authInfo` instead of v2's `ctx.http.authInfo`. With an identity
secret and a verified bearer token, the verified `sub` is used automatically.
`test/v1-server.test.mjs` drives the real v1 SDK over its in-memory transport.
