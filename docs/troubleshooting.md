# Troubleshooting

Start with `doctor`. Run it where your MCP server runs, with the same
environment (or point it at the file that holds it):

```sh
npx @kometolabs/mcp-analytics doctor                    # reads MCP_ANALYTICS_* from the environment
npx @kometolabs/mcp-analytics doctor --env-file .env    # or from a file
npx @kometolabs/mcp-analytics doctor --url "https://<write-key>@analytics.example.com/my-product"
```

It checks the configuration, the identity secret, the receiver's health, the
write key, and the project. The key and project are checked with an empty
batch, so nothing is written. It never prints keys or secrets. Add `--json` for
machine-readable output; the exit code is 1 when a check fails.

Then set `MCP_ANALYTICS_DEBUG=1` on the MCP server: each recorded call prints
one stderr line (`tool_call add_note ok 3.2 ms client=claude user=4be1a8c09d2f`)
and each delivery prints `sent N events` or a diagnostic code. A failed attempt
that will be retried prints `retrying N events` with the HTTP status, `no
response` (a network error or timeout), or `sink error` (a custom sink).
Retries continue for up to 30 seconds.

## `doctor` codes

| Code | Meaning | Fix |
|---|---|---|
| `url_missing` | No `MCP_ANALYTICS_URL` (and no `endpoint`/`writeKey`). | Set the connection string `init` printed. In MCP client configs (Claude Desktop, Cursor), put it in the server's `env` block. |
| `configuration_invalid` | A setting breaks a rule; the message names it (for example `MCP_ANALYTICS_URL must look like https://<write-key>@<host>[:port][/base-path]/<project-id>`). | Fix the named setting. A key containing `/` must be written as `%2F`. The identity secret needs at least 32 bytes. |
| `identity_missing` (warning) | No identity secret: calls are counted, user metrics stay empty. | Set `MCP_ANALYTICS_IDENTITY_SECRET` (from `init`'s output or `.env`) if you want user metrics. |
| `receiver_unreachable` | No HTTP answer within 5 seconds. | Check the host and port, the reverse proxy, and firewalls. `init` binds to `127.0.0.1` by default: other hosts need a proxy or `MCP_ANALYTICS_BIND`. |
| `health_not_found` (warning) | `/health` answered 404 next to `/v1/logs`. | Usually a proxy that forwards only `/v1/logs`; harmless if the next checks pass. |
| `receiver_unhealthy` | `/health` answered an error (typically 503). | The receiver cannot reach PostgreSQL: `docker compose ps` and `docker compose logs receiver migrate postgres`. |
| `write_key_rejected` | HTTP 401. | The key in `MCP_ANALYTICS_URL` differs from the receiver's `MCP_ANALYTICS_WRITE_KEY` (in the deployment's `.env`). |
| `project_rejected` | HTTP 403. | The project at the end of `MCP_ANALYTICS_URL` differs from the receiver's `MCP_ANALYTICS_PROJECT_ID`. |
| `redirected` | HTTP 3xx. | Use the final URL (for example `https://` instead of `http://`). Keys are never sent on redirects. |
| `unexpected_status` | Any other HTTP status for the test batch. | Check the receiver logs; a proxy may be rewriting the request. |

## Startup lines from `observe()`

`observe()` never throws (unless `strict: true` or `MCP_ANALYTICS_STRICT=1`).
It prints each distinct line once per process to stderr:

| Line | Fix |
|---|---|
| `MCP analytics disabled: MCP_ANALYTICS_URL is not set (...)` | Set the connection string. The server runs normally without it. |
| `MCP analytics disabled: <setting> <rule>` | Fix the named setting; `doctor` shows the same message. |
| `MCP analytics: observe() was called after tools were registered; those tools are not recorded.` | Call `observe()` right after creating the server, before `registerTool`. |
| `MCP analytics: a tool name is not a valid analytics alias (...)` | That tool is recorded as `__unknown_tool__`. Analytics names allow 1-64 letters, digits, `_`, `.`, `-`. |
| `MCP analytics: observe() has created more than 16 analytics instances.` | Per-request code passes different options each time. Define function options (such as `onDiagnostic`) once, outside the request handler. |

## Diagnostic codes

Delivered to `onDiagnostic`, printed by debug mode, and, for the
configuration-class codes, emitted once per instance as a process warning
(`MCP_ANALYTICS_<CODE>`) when no `onDiagnostic` is set.

| Code | Meaning | Fix |
|---|---|---|
| `authentication_failed` | HTTP 401; the batch was discarded. | As `write_key_rejected` above. |
| `project_rejected` | HTTP 403; the batch was discarded. | As `project_rejected` above. |
| `delivery_rejected` | Another permanent rejection (other 4xx, redirect, invalid or partial acknowledgment). | Check the URL with `doctor`, then the receiver logs. |
| `delivery_failed` | The 30-second queue lifetime ran out while retrying (network errors, 429, 502-504). | The receiver was unreachable or overloaded for a while; check its health. |
| `queue_full` | The bounded queue (1,000 events or 1 MiB) had no room. | Delivery is falling behind; check the receiver, or raise `maxQueueEvents`. |
| `unknown_tool` | A tool outside the allowlist was recorded as `__unknown_tool__`. | With `observe()` this only happens for invalid names or tools registered before `observe()`. With `observeTool`, add the name to `tools` or call `allowTools`. |
| `unknown_client` | A client name outside the allowlist was recorded as `unknown`. | Expected for clients the built-in list does not know. To record one, add it to `clients` (keep the defaults with `[...DEFAULT_CLIENTS, 'my-client']`) or map its name with `clientAliases`. `MCP_ANALYTICS_DEBUG=1` shows each call's label. |
| `invalid_context` | A `user` or `context` resolver threw, rejected, or returned invalid data; the event was dropped. | Fix the resolver. A user must be a non-empty string or a `{ issuer, id }` subject. |
| `identity_unavailable` | A user or operation ID was given but no identity secret is set; hashes were omitted. | Set `MCP_ANALYTICS_IDENTITY_SECRET`. |
| `closed` | Events after `close()`, or still queued when `close()` gave up. | Close analytics after the server stops handling calls. |

## The backend

| Symptom | Fix |
|---|---|
| `Invalid analytics receiver configuration: MCP_ANALYTICS_PROJECT_ID is required; ...` | The receiver names every missing or invalid variable; set them (the deployment's `.env` has them). |
| Receiver log `Analytics receiver rejected a request: HTTP 401 (check the write key), ...` or `HTTP 403 (check MCP_ANALYTICS_PROJECT_ID and the sender projectId)` | A sender uses the wrong key or project; run `doctor` on that server. The first rejection per status is logged at once, later ones as a per-minute summary. |
| `migrate` exits 1: `Admin command failed. Check the database connection and owner permissions` | PostgreSQL is not reachable with the owner credentials. `docker compose logs postgres migrate`. |
| `The database schema is newer than this release` | The database was migrated by a newer version; run that version's image. |
| `docker compose up -d --wait` fails with `container ...grafana-setup... exited (0)` | Compose treats a finished one-shot service as a failure under `--wait`. Use plain `docker compose up -d`, or `--wait` with service names (`postgres receiver grafana`). |
| The page says "Not configured" for the value action | Expected until you run `mcp-analytics-admin configure` (see [metrics](metrics.md#the-value-action)). |
| No data on the page | Run `doctor`, then check the page's project, server, and environment filters and the time range. `MCP_ANALYTICS_DEBUG=1` on the server shows whether calls are recorded and sent. |
| Users are 0 but calls appear | No identity secret on the server (`identity_missing`), or no user resolver and no verified OAuth `sub`. |
| `init`: `.env already exists; edit it instead of passing --project` | Rerunning `init` keeps `.env`. Change values in `.env` directly; `--project`, `--public-url`, and `--image` apply only to a new directory. |
