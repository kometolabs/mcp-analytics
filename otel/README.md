# Optional Collector forwarding

`collector.yaml` supplies a dedicated logs pipeline for the kit's
[v1 analytics profile](../packages/sdk/OTLP.md). The SDK can send directly to the
receiver; a Collector is optional. The Compose profile pins the core Collector
to 0.166.0, with Protobuf/gzip export to the same authenticated `/v1/logs` receiver.

After starting the repository's Compose stack (`docker compose up -d`):

```sh
docker compose --profile collector up -d collector
MCP_ANALYTICS_URL=http://local-demo-write-key-change-before-real-use@127.0.0.1:4320/demo pnpm demo:seed
MCP_ANALYTICS_URL=http://local-demo-write-key-change-before-real-use@127.0.0.1:4320/demo pnpm demo:serve
```

The Collector's incoming listener is localhost-only on port 4320
(`MCP_ANALYTICS_COLLECTOR_PORT` overrides it). It has no inbound authentication.
The configured receiver write key is supplied on outbound requests. A shared or
remote Collector needs its own authenticated input and network/TLS configuration;
forwarding a header does not authenticate the upstream SDK.

For an existing Collector, merge the uniquely named receiver, exporter, and logs
pipeline into its configuration, and set these process environment variables:

| Variable | Example / purpose |
|---|---|
| `MCP_ANALYTICS_COLLECTOR_HTTP_ENDPOINT` | `127.0.0.1:4320`, dedicated SDK input |
| `MCP_ANALYTICS_COLLECTOR_EXPORT_ENDPOINT` | `http://127.0.0.1:4319/v1/logs`, receiver logs URL |
| `MCP_ANALYTICS_WRITE_KEY` | Receiver's configured project write key |

Validate the merged configuration using your pinned Collector's `validate`
command before restarting it. This example uses `otlp_http`, the exporter name
in the supported release. Older Collector profiles may use `otlphttp` and need
separate compatibility verification.

Do not mix ordinary application logs into this pipeline. Preserve `eventName`,
timestamps, IDs, and all profile attributes; the receiver rejects unknown record
attributes or nonempty bodies. Resource/scope enrichment is discarded by the
receiver. No sampling or batch processor is configured. The exporter disables
its asynchronous queue so an input acknowledgment waits for the downstream
result, with bounded retries. Enabling an asynchronous queue or batch processor
changes that delivery boundary and can lose acknowledged data on termination.

Collector retries and SDK retries keep the original event IDs. A timeout can
still leave a committed event, so receiver deduplication remains necessary.
Identity hashes are calculated in the application; keep identity secrets out of
the Collector environment. Avoid debug/payload exporters and raw-body access logs.

`pnpm test:deployment` verifies the actual Collector image forwarding JSON SDK
events as Protobuf/gzip into the receiver and PostgreSQL, along with idempotency
and the dashboard queries. It uses an isolated project and disposable volumes.
To stop a demo that uses the optional Collector, use
`docker compose --profile collector down`.

References: [Collector 0.166.0](https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/v0.166.0),
[OTLP HTTP exporter](https://github.com/open-telemetry/opentelemetry-collector/blob/main/exporter/otlphttpexporter/README.md).
