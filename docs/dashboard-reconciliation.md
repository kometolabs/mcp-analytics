# Dashboard reconciliation

The reconciliation fixtures have hand-calculated answers for every data panel.
Expected results live in `test/fixtures/dashboard.mjs`; they are not generated
from the dashboard SQL or cohort implementation. All data is synthetic and
separate from the running demo. The baseline interval is
`[2020-01-01T00:00:00Z, 2020-02-01T00:00:00Z)`, in UTC. The baseline dataset is
configured with value action `create_report` and `existing_user_days = 0`, so
its ledger has no existing users; the cases that exercise that window configure
it explicitly.

## Baseline event ledger

All dates below are in January 2020 at 00:00 UTC. `search` means
`search_documents`; `value` means `create_report`. Each tool entry lists
day / duration in milliseconds / outcome. A missing client is stored as unknown.

| Subject | Cohort entry / client | Tool observations |
|---|---|---|
| A | Authorization Jan 1 / Claude | Search 1/10/ok; value 2/20/ok; value 9/30/ok. All Claude. |
| B | Authorization Jan 3 / ChatGPT | Search 3/40/tool_error; value 5/50/ok; value 19/60/ok. All ChatGPT. |
| C | Authorization Jan 10 / Claude | None. |
| D | First observed Jan 20 / unknown | Search 20/70/input_required/unknown; value 21/80/tool_error/Cursor; value 27/90/ok/Cursor. |
| E | Authorization Jan 27 / Claude | Search 27/100/ok; value 28/110/ok. Both Claude. |
| F | Authorization Jan 15 / ChatGPT | Search 15/120/exception/ChatGPT; value 17/130/ok/ChatGPT; value 24/140/ok/Cursor. |
| G | First observed Jan 1 / unknown | Search 1/150/ok/missing client; value 2/160/ok/Claude; value 9/170/ok/ChatGPT. |
| H | Authorization Jan 18 / Cursor | Value 19/180/input_required; value 22/190/tool_error; value 24/200/exception. All Cursor. |
| Unidentified | No cohort | Search 4/210/ok/Claude; value 4/220/exception/unknown. |

There are **28 events: 6 authorizations and 22 tool attempts**. Eight subjects
have cohorts; seven attempted a tool. Twenty calls have identities, nineteen
have known clients, and two attempts are intermediate `input_required` results.

## Usage answers

| Panel or field | Expected value | Calculation |
|---|---:|---|
| Active users | 7 | A, B, D, E, F, G, H; C has no tool attempt. |
| Tool calls | 22 | Every tool observation, including the two intermediate results. |
| Success rate | 70% | 14 successes / 20 terminal outcomes; six terminal failures. |
| p95 server duration | 210.5 ms | Continuous percentile over 20 terminal samples; position 18.05 counting from zero, between 210 and 220. |
| Identified calls | 90.909090…% | 20 / 22. |
| Known-client calls | 86.363636…% | 19 / 22. |

The terminal duration samples, sorted, are
`10,20,30,40,50,60,80,90,100,110,120,130,140,150,160,170,190,200,210,220`.
The 70 ms and 180 ms intermediate results do not enter the percentile.

| Tool | Calls | Successful / terminal | Success | p95 |
|---|---:|---:|---:|---:|
| create_report | 15 | 10 / 14 | 71.428571…% | 207 ms |
| search_documents | 7 | 4 / 6 | 66.666666…% | 195 ms |

| Client | Calls | Distinct active users | Successful / terminal | Success |
|---|---:|---:|---:|---:|
| Claude | 7 | 3: A, E, G | 7 / 7 | 100% |
| ChatGPT | 6 | 3: B, F, G | 4 / 6 | 66.666666…% |
| Cursor | 6 | 3: D, F, H | 2 / 5 | 40% |
| Unknown | 3 | 2: D, G | 1 / 2 | 50% |

Client user counts overlap. Selecting Claude and ChatGPT together gives five
users, not six, because G used both. The combined selection has 13 calls,
11 terminal successes, and p95 186 ms. The activity series is asserted day by day
in the fixture, including Jan 4's two anonymous calls and zero identified users.

## Adoption answers

| Subject | Activates within seven days? | Week-two return? | Status at Feb 1 |
|---|---|---|---|
| A | Jan 2 | Jan 9, exactly activation + 7 days | Mature, returned. |
| B | Jan 5 | Jan 19 is exactly activation + 14 days and excluded | Mature, did not return. |
| C | No | Not eligible | Activation eligible; no first attempt. |
| D | No: Jan 27 is exactly cohort start + 7 days and excluded | Not eligible | Activation eligible; first attempt was intermediate. |
| E | Jan 28 observed, but seven-day activation window remains open | Follow-up incomplete | Activation pending and retention pending. |
| F | Jan 17 | Jan 24, exactly activation + 7 days | Follow-up matured Jan 31; returned. |
| G | Jan 2 | Jan 9 | Mature, returned; cohort client stays unknown. |
| H | No successful value action | Not eligible | Activation eligible; observed failed/intermediate attempts. |

The activation bars must be **7 eligible users → 6 first attempts → 4 successful
value actions**. E is the one pending activation. A, B, F, and G have mature
retention windows; A, F, and G returned: **3 / 4 = 75%**. E is the one pending
retention observation. The coverage table therefore shows denominators
`activation eligible=7, activation pending=1, retention eligible=4, retention pending=1`,
existing users 0, and value action `create_report (tool)`.

Filtering cohorts uses entry client; filtering activity uses each call's client:

| Entry client | Activation bars: eligible / attempted / value | Retention: returned / eligible | Activation pending |
|---|---|---|---:|
| Claude | 2 / 1 / 1 | 1 / 1 = 100% | 1 |
| ChatGPT | 2 / 2 / 2 | 1 / 2 = 50% | 0 |
| Cursor | 1 / 1 / 0 | No eligible denominator; unavailable | 0 |
| Unknown | 2 / 2 / 1 | 1 / 1 = 100% | 0 |

## Historical, late, and boundary cases

- With exclusive end Jan 15, usage is 10 calls, 3 users, 80% success, and p95
  215.5 ms. Adoption bars are 3/3/3, with one activation pending. All three
  activated users still lack complete retention follow-up, so retention is
  unavailable. Identified and known-client coverage are both 80%.
- At Jan 31, F has exactly 14 complete follow-up days. One millisecond earlier,
  F is pending: retention is 2/3, not 3/4. At Feb 3, E has exactly seven complete
  activation days: the bars become 8/7/5 and activation pending becomes zero.
- A Jan 5 value event is absent from a report ending exactly Jan 5, including
  the retention-pending count. Activity and cohort observations use the same
  exclusive cutoff.
- A Jan 20 authorization cannot change a Jan 15 report's Jan 1 first-observed
  cohort. A future end time is capped at the actual observation time.
- Delivering C's Jan 11 successful value event late adds one call once. Expected
  usage becomes 23 calls, 8 users, 15/21 terminal successes, and p95 220 ms.
  Activation becomes 7/7/5 and retention becomes 3/5 = 60%. Replaying that event
  changes no value.
- A subsequently received Jan 19 authorization for D moves its cohort entry
  to Claude at that event time. The existing tool calls keep their original
  client labels. Claude's cohort bars become 3/3/2 after C's late completion.
- Separate fixtures cover project/server/environment selections, identity key
  versions, duplicate UUIDs in different projects, millisecond range boundaries,
  authorization-only and intermediate-only traffic, application-completion mode,
  and empty clients/projects/ranges.

## Cohort kinds, existing users, and value definitions

- **Cohort filter.** Authorization cohorts are A, B, C, E, F, H; first-observed
  cohorts are D and G. Authorization only: bars 5/4/3 (E pending; C has no
  attempt), retention 2/3 (A and F returned, B did not), denominators 5/1/3/1.
  First observed only: bars 2/2/1, retention 1/1 = 100% (G), nothing pending.
  Usage panels are unchanged in both.
- **Later authorization over the full range.** A searches on Jan 1 (unknown
  client), authorizes on Jan 20 (Claude), and creates a report on Jan 21. The
  cohort stays first observed on Jan 1 with client unknown: bars 1/1/0, because
  Jan 21 is outside the seven-day window.
- **Installation window** (14 days). History starts with A's Jan 1 search, so A
  and B (Jan 14 23:59:59.999) are existing users. C (Jan 15) is first observed;
  D's Jan 3 grant is an authorization cohort. Bars 2/2/2; D returned on Jan 12
  and C did not, so retention is 1/2 = 50%; existing users 2.
- **Key rotation** (14 days). A (v1, Jan 1) is existing. Version v2 history
  starts at A's Jan 20 call, so A (v2) and B (v2, Jan 22) are existing too. C
  (v1, Jan 18) is first observed: bars 1/1/0; existing users 3.
- **Retention purge** (14 days, purge before Jan 10). Before: A (Jan 1) and B
  (Jan 11) are existing, D (Jan 20) is first observed and eligible (1/1/0), C
  (Jan 26) is pending. After the purge A's entry moves to Jan 12 and history
  starts at B's Jan 11: A, B, and D are existing (3), nothing is eligible, and
  C stays pending.
- **No settings row.** The existing-user window falls back to 14 days, so G (Jan
  1) becomes existing. Bars 6/5 with the value bar unavailable, week-two return
  unavailable, retention denominators 0, value action `Not configured`.
- **Mixed definitions.** Two servers, one with `create_report` and one with
  application completion, both activate (bars 2/2/2); the value action reads
  `Mixed`.

## Reproduce and interpret the checks

```sh
pnpm test:dashboard
pnpm test:deployment
# Optional: requires agent-browser and its Chrome runtime.
pnpm test:dashboard:browser
```

`test:dashboard` runs 33 reconciliation/presentation tests in PGlite. The shared
verifier checks 396 complete panel result sets across 36 states against real
PostgreSQL 18.7 in the isolated deployment. Grafana's datasource API additionally
checks the same 396 results using its own SQL macros and returned data frames.
The optional browser check logs in as Viewer and verifies full,
historical, and empty displays, with screenshots under ignored `artifacts/`.

Native Grafana display uses one decimal for percentages, zero for counts and
millisecond duration, and an em dash for unavailable scalar values. The baseline
therefore displays `70.0%`, `211 ms`, `75.0%`, `90.9%`, and `86.4%`. Empty tool/client
tables also display an em dash; empty rates and duration remain unavailable, not zero.

## Existing installations

Reapply both schema and reader grants before loading the updated dashboard:
`pnpm demo:migrate` for the standalone demo. Existing events are preserved.
The dashboard calls `mcp_analytics.subject_cohorts_at(cutoff, projects, servers,
environments, started_from)` with the selected datasets and range start; the
one-argument function and the `subject_cohorts` view still supply every dataset.
The functions return the same approved cohort columns, use a fixed search path,
and grant execution only to the reader role. Base-table access stays restricted.

Regressions caught by this reconciliation are fixed: an activation exactly at
the range end previously entered retention-pending counts; a later
authorization previously replaced first-observed entry in earlier reports; and
it previously re-dated the cohort over the full range as well (entry now uses
the earliest event).
