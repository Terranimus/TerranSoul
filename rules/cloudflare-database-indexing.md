# Cloudflare databases: proper indexes, triple-checked (owner, 11 Dec 2026)

Owner, verbatim: "write a rule that everything must have proper index for the performance, latency and cost saving in cloudflare. when dealing with database, must be triple careful with these".

Why: D1 bills every row a query scans (rows read) and every row and index entry a write touches (rows written). In December 2026 a missing index on `spans(start_ms)` made one rollup scan the whole table every run (about 8 billion rows read a day at the peak), and 1M-row drill seeds wrote 306M rows in a week. Both are index and write-shape mistakes that looked fine at small scale. See Observability `docs/ops/cloudflare-overspend-postmortem.md` and `rules/cloudflare-cost-guard.md`.

## The rule

Every query that runs more than once, on a request path, in a cron, a dashboard, a report or an evidence builder, must be served by an index. Latency, cost and availability all depend on it. For any code that reads or writes D1, Durable Object SQLite, Hyperdrive/Postgres or any database behind a Worker, you are triple careful: check three times, in three different ways, before it ships.

## The three checks (all three, every time, written in the PR)

1. **Query plan.** Run `EXPLAIN QUERY PLAN` (D1/SQLite) or `EXPLAIN` (Postgres/MariaDB) on every new or changed statement against a database with production-sized data (a scratch copy or the test side seeded to realistic size, never a 10-row fixture). The plan must say `SEARCH ... USING INDEX` or a primary-key lookup. `SCAN` of a table over 1,000 rows, a temp B-tree for ORDER BY or GROUP BY on a large table, a leading-wildcard `LIKE '%x'`, a function on an indexed column (`json_extract`, `lower()`, `date()`) and an `OR` across different columns each count as a failure unless the PR names the reason and the row bound.
2. **Rows read and rows written, measured.** Run the statement once on the test side and read `meta.rows_read`, `meta.rows_written` and `meta.duration` from the D1 response (or the DO SQL cursor counters). Write the numbers in the PR: rows read per call, calls per day, rows written per call including index entries (each index on the table adds a written row per insert), and the daily total at expected load. Cost per day = rows x calls x price. A statement that reads more than 100 rows per call on a hot path, or writes more than about 5 rows per call, needs a written justification.
3. **Growth and load.** State how the table grows (rows per day), how long it is kept, and what the same statement reads in 90 days. Add retention or rollups before the table is large, never after. Confirm the write side: batch inserts, no per-request counter rows, no insert-then-update of the same row, no index that no query uses (every index costs a written row per insert: remove unused ones).

## Must-do list

- Every foreign key, every column in a WHERE, JOIN, ORDER BY or GROUP BY on a hot path has an index, composite in query order (equality columns first, then range, then sort). Covering indexes for hot list queries. Partial indexes for "latest" and "open" rows.
- Migrations that add an index ship in the same PR as the query that needs it; they run on the test side first and the plan is re-checked after. Build indexes on big tables as a planned, budgeted job (each entry is a row written).
- No `SELECT *` on a hot path, no unbounded query (always `LIMIT` and a keyset cursor, not `OFFSET` on a large table), no N+1 (batch with `db.batch` or one `IN (...)`), no query inside a loop over rows.
- Pagination, dashboards and SLA/evidence builders read pre-aggregated rollups or a bounded window, never scan raw tables. Window queries filter on an indexed time column together with the tenant column, in that index order.
- Caches (KV, Cache API, DO memory) in front of repeated identical reads; write coalescing for counters (batch per minute, not per request).
- Same discipline for KV (key design, no list-and-filter), R2 (batch Class A operations, no per-request puts), Durable Objects (hibernate, no per-request SQL writes), Queues and Analytics Engine.
- Test twins and drill databases follow the same rules and the write budget; a drill never seeds more than the cap in `rules/cloudflare-cost-guard.md`.

## Gate and review

- A PR that touches SQL, a migration, a D1 binding or a Worker query ships the three checks in its description (plan text, measured rows, growth line). The independent reviewer rejects a PR without them.
- A test (or script) in the repo runs `EXPLAIN QUERY PLAN` for the hot statements and fails on `SCAN` of a large table (Observability `scripts/sla/lib` has the pattern to copy); it must fail on the old tree.
- Observability tracks rows read and written per database and per Worker daily and raises an incident when a database passes 3x its 14-day median or the account passes its budget (see the Cloudflare page and `rules/cloudflare-cost-guard.md`).
- Applies to every Terranimus and TerranSoul repo and Worker. Mirror in AI.Template `rules/` and each app's agent instructions (kept in sync per `rules/coding-standards.md`).