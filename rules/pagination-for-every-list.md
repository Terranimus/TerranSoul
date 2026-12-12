# Pagination for every list (owner, 12 Dec 2026)

Owner, verbatim: "using pagination for everything to help with the billing if you can" (Memo 1800066713).

Why: Cloudflare D1 bills every row a query reads, and Durable Object SQL counts rows the same way. A list route that returns the whole table, a dashboard that loads every row to show 20, or a deep `OFFSET` (which reads and throws away every skipped row) costs more each day the table grows. A keyset page reads about `limit + 1` rows wherever it is in the list. This rule sits next to `rules/cloudflare-database-indexing.md` (the index that makes the page cheap) and `rules/cloudflare-cost-guard.md`.

## The rule

Every list that can grow is paged, in every Terranimus and TerranSoul repo: API routes, MCP and CLI list tools, admin and dashboard screens, exports, and internal batch jobs.

1. **Keyset, never OFFSET for deep pages.** Sort on an indexed key ending in a unique column: `WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT n + 1`. The index matches the filter and the sort, in that order (`(company_id, created_at, id)`). Sort keys are `NOT NULL`.
2. **Opaque cursor.** The client gets a base64url `next_cursor` and sends it back as `?cursor=`. It never builds or reads one. A cursor from another list or an edited one is a 400, not a full read.
3. **Bounded size.** Default page size 50, hard max 200 (`?limit=` is clamped, never trusted).
4. **Response shape** `{ items, next_cursor }` (`next_cursor: null` on the last page; `prev_cursor` where the screen pages back).
5. **Existing clients keep working.** No cursor means the first page; old response fields stay next to `items` (`withLegacy(page, 'rows')`) until every caller reads `items`. A caller that needed everything walks the cursor.
6. **Counts only where shown,** and then cached, rolled up or approximate ("50+"). No `COUNT(*)` per page.
7. **UI lists** load the first page, then "Load more" or infinite scroll (the Shared `useLoadMore` composable).
8. **Batch jobs, crons, exports and backfills** walk the table by cursor (`eachRow`), never `SELECT *` into memory, never `OFFSET` loops.

A query that is bounded another way (a lookup by primary key, an `IN` list of known size, a settings table with one row per company) is not a list. Say so in the code with `pagination-ok: <reason>` in the SQL or in a comment on the lines above it.

## Use the shared helper, do not write another

Terranimus/Shared `pagination/` (**@terranimus/pagination**): `d1Page(env.DB, opts)`, `doSqlPage(ctx.storage.sql, opts)`, `buildKeyset` for other drivers (`placeholder: 'pg'`), `eachRow` for batch jobs, `withLegacy`, `pageParams`, and `vue/useLoadMore.mjs`. Apps vendor a copy and check it:

```sh
node ../Shared/scripts/sync-shared-pagination.mjs --target src/shared          # copy into src/shared/pagination
node ../Shared/scripts/sync-shared-pagination.mjs --target src/shared --check  # in the test run
```

Then `import { d1Page } from './shared/pagination/keyset.mjs'` (types in `keyset.d.mts`). Examples: Shared `pagination/README.md`.

## Checks

- **Lint:** `node scripts/check-pagination.mjs` flags SQL literals that page with `OFFSET` (or `LIMIT a, b`) and `SELECT`s with no `LIMIT` whose rows are all fetched (`.all()`, `.raw()`, `.toArray()`, `for...of sql.exec(...)`). Run it in the repo's test command. A repo with old findings records them once with `--write-baseline` (`.pagination-baseline.json`, committed) and pages them over time; new code cannot add more. SQL built from pieces, or prepared in one statement and run in another, is beyond what it sees: reviewers check those.
- **Test per endpoint** that moves to pages, failing on the old code: rows read per call are bounded by the page size (D1 `meta.rows_read`, DO cursor `rowsRead`, or a counted test table), `EXPLAIN QUERY PLAN` searches the index with no `SCAN` of a large table and no temp B-tree, and the pages concatenated equal the old full list.
- **PR:** the three checks of `rules/cloudflare-database-indexing.md` (plan, measured rows, growth) for every paged statement. The independent reviewer rejects a list route without a bound.

Applies to every Terranimus and TerranSoul repo. Mirror in AI.Template `rules/` and each app's agent instructions (synced by `scripts/sync-to-repos.mjs --set pagination`).
