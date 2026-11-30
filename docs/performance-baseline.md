# Standalone performance baseline

Measured 2026-11-30 with synthetic data. The [recorded results](performance-baseline.json)
contain source hashes, environment settings, round/panel samples, CPU/memory/WAL
measurements, and every budget result. This is a local reference measurement,
not a production SLA or a maximum-capacity claim.

Run started `2026-11-30T08:00:57.047Z` against commit `3148baf` plus the working-tree changes fingerprinted in JSON. **Six of seven fixed budgets passed.** The 100,000-event full-refresh stress case exceeded the 2.5-second target; the measured starting envelope is 10,000 retained events, including a concurrent 500-events/s burst. No query rewrite is shipped.

Host: AMD Ryzen 7 7730U with Radeon Graphics, 16 available logical CPUs, 38.6 GiB RAM. Host Node v26.13.0; receiver Node v26.13.1; PostgreSQL 18.7. PostgreSQL used `shared_buffers=128MB`, `work_mem=4MB`, and `fsync`, `synchronous_commit`, and JIT enabled. The container quotas below do not reserve dedicated host cores.

| Fixed budget | Measured | Target | Result |
|---|---:|---:|---|
| Added SDK p95, ms | 0.10 | ≤ 1.00 | Pass |
| Blocked-exporter call p95, ms | 0.17 | ≤ 1.00 | Pass |
| Retained overflow queue heap, MiB | 0.56 | ≤ 8.00 | Pass |
| Single-batch OTLP events/s, worst trial | 2,672.35 | ≥ 500.00 | Pass |
| OTLP batch p95, worst trial, ms | 152.79 | ≤ 250.00 | Pass |
| Warm SQL panel p95, worst dataset, ms | 843.01 | ≤ 1,000.00 | Pass |
| Full SQL refresh, worst static/mixed sample, ms | 5,149.98 | ≤ 2,500.00 | **Exceeded** |

Budgets were set before measuring and were not relaxed after the stress failure. All normal delivery workloads assert committed counts and zero SDK drops. The blocked-exporter scenario deliberately exercises drop limits.

### SDK with real OTLP delivery

| Rate | Mode | Handler p95, ms | Process CPU, % of one core | RSS after GC, MiB | Peak queued events |
|---:|---|---:|---:|---:|---:|
| 100/s | Baseline | 0.03 | 2.32 | 57.52 | — |
| 100/s | SDK | 0.45 | 14.59 | 89.41 | 128 |
| 500/s | Baseline | 0.01 | 5.11 | 60.82 | — |
| 500/s | SDK | 0.30 | 42.84 | 132.77 | 622 |

The SDK rows include the process cost of JSON OTLP export, HTTP, and timers. CPU percentages describe average consumed CPU over each short run. RSS includes the Node runtime and native/cached allocations; it is not the retained queue size. Both paced SDK runs ended with zero queued events, drops, retries, and sink errors.

### Committed ingestion

| Method | Events/s range, 3 trials | Worst batch p95, ms | Median receiver CPU, ms / 10k | Median PostgreSQL CPU, ms / 10k | WAL range, MiB / 10k |
|---|---:|---:|---:|---:|---:|
| direct-postgres | 4,465–6,569 | 29.08 | 541 | 1,721 | 8.3–8.3 |
| otlp-json-1 | 2,672–4,437 | 53.75 | 1,472 | 1,619 | 8.3–8.3 |
| otlp-json-4 | 5,212–11,780 | 152.79 | 1,095 | 1,362 | 8.3–8.3 |

Cgroup CPU includes service health checks and measurement commands; receiver CPU in the direct-adapter baseline is background activity.

### Dashboard SQL

| Retained events / subjects | Slowest panel p95, ms | Full refresh p95, ms | Full refresh max, ms | Table + indexes, MiB |
|---:|---:|---:|---:|---:|
| 1,000 / 100 | 19.34 | 61.66 | 64.75 | 0.59 |
| 10,000 / 1,000 | 128.81 | 267.69 | 268.96 | 4.73 |
| 100,000 / 10,000 | 843.01 | 5,142.48 | 5,149.98 | 46.91 |

| Starting → final events during writes | Production | Refresh p95 / max, ms | Refreshes fully during production | SDK drops / retries / sink errors |
|---:|---|---:|---:|---:|
| 10,000 → 15,000 | 500/s × 10 s | 479.30 / 479.85 | 3/3 | 0 / 0 / 0 |
| 100,000 → 115,000 | 500/s × 30 s | 4,932.70 / 4,951.92 | 3/3 | 0 / 0 / 0 |

At 100,000 events the repeated cohort panels dominate refresh cost. Their isolated p95s ranged from 790 to 843 ms; five concurrent readers compete for the database's two-CPU quota. The plans also recorded temporary-file traffic with the default 4 MiB `work_mem`. The full refresh remains the failing budget even though every isolated panel passed. Per-panel plan timings/buffers and cgroup resource readings are included in JSON.

## Method

The benchmark creates a separate Compose project with fresh volumes and random
localhost ports. It loads only `.env.example` credentials and synthetic data,
then removes its own deployment. The receiver is limited to **1 CPU / 256 MiB**;
PostgreSQL to **2 CPUs / 1 GiB**. Docker limits are checked before measurement.
This is a shared Linux host without dedicated CPU affinity or cache eviction.

- **SDK overhead:** seven alternating baseline/SDK rounds of 5,000 awaited calls,
  after 1,000 warm-up calls each. The same constant handler runs with and without
  subject and operation HMACs, validation, and enqueueing. A committed in-memory
  sink is flushed every 100 events outside the call-latency window. The reported
  addition is the median of seven differences between round p95s, not a p95 of
  paired per-call differences. Round CPU includes the explicit flushes.
- **Blocked exporter:** default 1,000-event / 1 MiB queue, one never-settling sink,
  then 9,000 overflow observations. Retained heap is measured after explicit GC;
  queued metadata bytes and process RSS are separate measures. Overflow telemetry
  is intentionally dropped, handler results remain unchanged, and close is bounded.
- **Paced delivery:** separate worker processes at 100 and 500 events/s for ten
  seconds, with and without the SDK. SDK runs use its default queue, timer, batch,
  and OTLP settings against the real receiver. Exact committed counts and zero
  drops are asserted. Handler latency, scheduling lag, queue peaks, CPU, memory,
  and event-loop delay are recorded. The loop monitor's 10 ms sampling resolution
  contributes to its readings; they are not pure application stall times.
- **Ingestion:** three rotated trials of the restricted direct PostgreSQL adapter,
  OTLP JSON at one concurrent batch, and OTLP JSON at four concurrent batches.
  Each trial warms 1,000 rows and measures another 10,000 in batches of 100.
  All 11,000 committed rows are checked. Client latency includes encoding,
  transport, validation, and commit. Throughput is a short batch workload.
- **Queries:** datasets of 1,000 / 10,000 / 100,000 events, with ten events per
  subject across 28 days, using the dashboard's 30-day range. Each dataset is
  analyzed after loading. The first execution follows loading and is not a
  cold-cache measurement. Five rotated warm runs and an `EXPLAIN (ANALYZE,
  BUFFERS, FORMAT JSON)` are recorded for each of the 11 SQL panels. Five full
  refreshes use at most five reader connections, matching the provisioned pool.
  This measures SQL execution and local database transport, excluding Grafana
  rendering, browser work, dashboard variables, and remote network latency.
- **Concurrent writes:** three sequential full refreshes start after a two-second
  producer warm-up. The 10,000-row case produces 500 events/s for ten seconds;
  the 100,000-row stress case runs for 30 seconds. Per-refresh timestamps record
  actual overlap with production. Final row counts and SDK delivery are checked.

Percentiles use continuous linear interpolation. Five refresh/panel samples and
three ingestion trials describe these runs; they do not establish tail-latency
confidence or an endurance limit. Database cgroup memory includes caches, and
CPU values are consumed CPU time, not wall time or a reserved core count.

## Operating guidance

Start with **at most 10,000 total retained events** for the fast-dashboard target
on this resource profile, using the default 30-second refresh interval. This is
a measured starting point; measure the installation's own dimensions and load.
The 100,000-event case exceeds the full-refresh target and needs a larger latency
allowance or further cohort-query work before claiming that target at that size.

A 500-events/s test lasting seconds does not support that rate over a 30-day
retention window. Sustained ingestion, larger identity counts, several operators,
multiple projects, different hardware, cold starts, disk pressure, and Grafana's
complete rendering path need separate measurements. Watch SDK `queued`,
`queuedBytes`, `dropped`, `retries`, and `sinkErrors`, receiver rejections, database
CPU/memory, and query time when changing the workload. Retention is an operator
command; the demo does not schedule it automatically.

The workload exposed a false `sinkErrors` count when a healthy delivery reached
the caller's shorter flush deadline. The SDK now distinguishes that deadline
from the write attempt's original sink deadline. A timed-out write can still
acknowledge during a later bounded flush; writes never overlap. A regression
test covers short and repeated flushes, actual timeout accounting, and late
acknowledgment. All 121 tests, TypeScript checks, clean package consumers, and
the isolated PostgreSQL/Grafana deployment checks pass. The canonical cohort SQL
and dashboard metrics remain unchanged.

## Reproduce

```sh
pnpm bench:performance
# Record a complete run, including any exceeded budgets:
pnpm bench:performance --record
# After building, profile only the 100,000-event query/mixed stress case:
node scripts/benchmark.mjs --queries-only
```

Docker access and the pinned images/dependencies are required. Avoid concurrent
test/build/benchmark workloads when comparing results. Raw checkpoints and dated
runs are written under ignored `artifacts/performance/`. `--record` additionally
writes the complete machine-readable baseline in `docs/`; update this narrative
when recording a new baseline. Interrupted runs do not replace that baseline.
The command exits nonzero if any fixed budget is exceeded, including the known
100,000-event refresh limit; inspect `completed`, `outcome`, and `gates` in JSON
to distinguish that outcome from an incomplete measurement.

References: [Node performance hooks](https://nodejs.org/api/perf_hooks.html),
[Node process measurements](https://nodejs.org/api/process.html),
[PostgreSQL EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html), and
[PostgreSQL memory settings](https://www.postgresql.org/docs/18/runtime-config-resource.html).
