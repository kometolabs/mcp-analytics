# Standalone performance baseline

Measured 2026-11-30 with synthetic data. The [recorded results](performance-baseline.json)
contain source hashes, environment settings, round/panel samples, CPU/memory/WAL
measurements, and every budget result. This is a local reference measurement,
not a production SLA or a maximum-capacity claim.

Run started `2026-11-30T18:59:04.387Z` against commit `f2e0f28` (review-fix phases 1-6) with only documentation edits uncommitted; the JSON fingerprints the measured sources. **All seven fixed budgets passed.** The 100,000-event full refresh, which exceeded the 2.5-second target in the first baseline (5.15 s), peaks at 1.56 s, including a concurrent 500-events/s burst. The previous recording (`4bbff77` plus phase 5, 15:59 UTC the same day) peaked at 1.53 s; phase 6 did not change the measured SQL or delivery path.

Host: AMD Ryzen 7 7730U with Radeon Graphics, 16 available logical CPUs, 38.6 GiB RAM. Host Node v26.13.0; receiver Node v26.13.1; PostgreSQL 18.7. PostgreSQL used `shared_buffers=128MB`, `work_mem=4MB`, and `fsync`, `synchronous_commit`, and JIT enabled. The container quotas below do not reserve dedicated host cores.

| Fixed budget | Measured | Target | Result |
|---|---:|---:|---|
| Added SDK p95, ms | 0.02 | ≤ 1.00 | Pass |
| Blocked-exporter call p95, ms | 0.02 | ≤ 1.00 | Pass |
| Retained overflow queue heap, MiB | 0.57 | ≤ 8.00 | Pass |
| Single-batch OTLP events/s, worst trial | 5,528.63 | ≥ 500.00 | Pass |
| OTLP batch p95, worst trial, ms | 77.25 | ≤ 250.00 | Pass |
| Warm SQL panel p95, worst dataset, ms | 408.47 | ≤ 1,000.00 | Pass |
| Full SQL refresh, worst static/mixed sample, ms | 1,556.37 | ≤ 2,500.00 | Pass |

Budgets were set before the first measurement and have not been changed. All normal delivery workloads assert committed counts and zero SDK drops. The blocked-exporter scenario deliberately exercises drop limits.

**Host conditions differ between runs.** Against the first baseline, panels whose SQL did not change ran 11-45% faster at 100,000 events in the phase 5 recording, so part of every improvement below comes from a quieter host; the cohort query change was therefore measured separately in alternating runs in one session (see [Cohort query change](#cohort-query-change)). Against the phase 5 recording, this run's query timings are within about 5%, while OTLP ingestion is slower (worst single-batch trial 5,529 against 6,911 events/s, worst batch p95 77 against 45 ms) with an unchanged delivery path, which points to host load. Compare numbers across runs only with that in mind.

### SDK with real OTLP delivery

| Rate | Mode | Handler p95, ms | Process CPU, % of one core | RSS after GC, MiB | Peak queued events |
|---:|---|---:|---:|---:|---:|
| 100/s | Baseline | 0.02 | 1.94 | 58.09 | - |
| 100/s | SDK | 0.39 | 6.18 | 81.97 | 109 |
| 500/s | Baseline | 0.01 | 4.18 | 60.49 | - |
| 500/s | SDK | 0.27 | 14.21 | 107.28 | 536 |

The SDK rows include the process cost of JSON OTLP export, HTTP, and timers. CPU percentages describe average consumed CPU over each short run. RSS includes the Node runtime and native/cached allocations; it is not the retained queue size. Both paced SDK runs ended with zero queued events, drops, retries, and sink errors. SDK CPU at 500/s is 14.21%, down from 42.84% in the first baseline; most of that comes from full-batch flushing (phase 4.4: about 26 requests instead of about 700 for the same paced load), the rest from host conditions.

### Committed ingestion

| Method | Events/s range, 3 trials | Worst batch p95, ms | Median receiver CPU, ms / 10k | Median PostgreSQL CPU, ms / 10k | WAL range, MiB / 10k |
|---|---:|---:|---:|---:|---:|
| direct-postgres | 10,228-13,060 | 14.63 | 164 | 478 | 8.3-8.3 |
| otlp-json-1 | 5,529-7,130 | 19.96 | 647 | 546 | 8.3-8.3 |
| otlp-json-4 | 12,750-19,220 | 77.25 | 544 | 589 | 8.3-8.3 |

Cgroup CPU includes service health checks and measurement commands; receiver CPU in the direct-adapter baseline is background activity. The ingestion path did not change in a way that explains the roughly threefold difference from the first baseline; treat it as host variation.

### Dashboard SQL

| Retained events / subjects | Slowest panel p95, ms | Full refresh p95, ms | Full refresh max, ms | Table + indexes, MiB |
|---:|---:|---:|---:|---:|
| 1,000 / 100 | 3.92 | 14.17 | 15.30 | 0.59 |
| 10,000 / 1,000 | 38.17 | 107.49 | 107.62 | 4.76 |
| 100,000 / 10,000 | 408.47 | 1,488.29 | 1,491.78 | 46.87 |

| Starting → final events during writes | Production | Refresh p95 / max, ms | Refreshes fully during production | SDK drops / retries / sink errors |
|---:|---|---:|---:|---:|
| 10,000 → 15,000 | 500/s × 10 s | 102.30 / 106.01 | 3/3 | 0 / 0 / 0 |
| 100,000 → 115,000 | 500/s × 30 s | 1,553.75 / 1,556.37 | 3/3 | 0 / 0 / 0 |

At 100,000 events the four cohort panels still dominate refresh cost (isolated p95 354-408 ms, first baseline 790-843 ms); the next slowest are Active users, Activity, and Clients (229-254 ms). The cohort panels no longer write temporary files. The three distinct-user panels still do (1,005-1,115 temporary blocks each), because counting distinct identities sorts with the default 4 MiB `work_mem`. Per-panel plan timings/buffers and cgroup resource readings are included in JSON.

### Cohort query change

The dashboard's cohort panels now call `subject_cohorts_at(cutoff, projects, servers, environments, started_from)`. It skips unselected datasets and does activation/return lookups only for cohorts that start in the range. The benchmark dataset has one dataset and every cohort starts inside the 30-day range, so these filters do not speed it up. The measured gain comes from how each user's cohort entry is found.

Previously, `DISTINCT ON` sorted every identified event by six text keys. Under the database's `en_US.utf8` collation this sort spilled 16.7 MB at the default `work_mem` and took about 340 ms of a roughly 600 ms call at 100,000 events. The planner does not price these collation comparisons, so it did not choose reading the subject index in order. The function now finds each user's first timestamp with a hash aggregate and fetches the entry labels with one ordered `LIMIT 1` lookup. The tie-break rule is unchanged: authorization first, then the lowest event ID.

Measured in a scratch PostgreSQL 18.7 container with the same 2 CPU / 1 GiB limits and 100,000 events, as functions called in alternating rounds within one session:

| Variant | Median per call, ms |
|---|---:|
| Previous entry sort (with the new filters) | ~570 |
| History start via a window function instead of a join | ~573 |
| Previous entry sort with `SET enable_sort = off` on the function | ~440 |
| **Hash aggregate + tie-break lookup (shipped)** | **~343** |

Every variant returned exactly the same rows as the previous SQL (`EXCEPT ALL` in both directions). The following did not help and were not adopted:

- Raising `work_mem` to 16 MB made the sort slower (an in-memory quicksort with libc collation).
- Sorting with `COLLATE "C"` was slower.
- Joining the follow-up lookups as sets made the planner underestimate a multi-column join as one row and choose runaway nested loops.
- Lowering `random_page_cost` helped, but describes storage hardware that varies between installations.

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

On this resource profile and the default 30-second refresh interval, **100,000
total retained events** (10,000 identified users) stay within the fast-dashboard
target with nearly 40% headroom; 10,000 events refresh in about 0.1 s. The host
was quieter than during the first baseline, so expect slower numbers under load.
Measure the installation's own dimensions and load before relying on a larger
envelope. Cohort cost grows with identified events and users per selected dataset:
dataset filters bound the entry scan, and the range bounds the follow-up lookups.

A 500-events/s test lasting seconds does not support that rate over a 30-day
retention window. Sustained ingestion, larger identity counts, several operators,
multiple projects, different hardware, cold starts, disk pressure, and Grafana's
complete rendering path need separate measurements. Watch SDK `queued`,
`queuedBytes`, `dropped`, `retries`, and `sinkErrors`, receiver rejections, database
CPU/memory, and query time when changing the workload. Retention is an operator
command; the demo does not schedule it automatically. Do not raise `work_mem`
for the cohort panels: it made their sort slower on this host.

The first baseline exposed a false `sinkErrors` count when a healthy delivery
reached the caller's shorter flush deadline. The SDK distinguishes that deadline
from the write attempt's original sink deadline; a regression test covers it.
All 164 tests, the package check, and the isolated deployment and browser checks
passed against the same code as this run.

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
The command exits nonzero if any fixed budget is exceeded; inspect `completed`,
`outcome`, and `gates` in JSON to distinguish that outcome from an incomplete
measurement. `--queries-only` also records `cohortPlan`, the plan of the filtered
cohort function's SQL with the dashboard's arguments filled in.

References: [Node performance hooks](https://nodejs.org/api/perf_hooks.html),
[Node process measurements](https://nodejs.org/api/process.html),
[PostgreSQL EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html), and
[PostgreSQL memory settings](https://www.postgresql.org/docs/18/runtime-config-resource.html).
