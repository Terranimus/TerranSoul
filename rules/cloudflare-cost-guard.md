# Cloudflare cost guard (owner, 11 Dec 2026)

Owner, verbatim: "also debug why we spent too much and fix the root cause". Expectation: about 20 USD a month per Cloudflare account. December month to date reached about 574 USD on the main account, mostly from synthetic drills (see Observability `docs/ops/cloudflare-overspend-postmortem.md`).

## Rules

1. **No drill, soak, seed, backfill, load or SLA evidence run on a Cloudflare resource without an estimate and an owner-approved token.** State the estimated rows written, rows read and Durable Object GB-s first. The run needs `OBS_ALLOW_SYNTHETIC=owner-approved:<id>` (Observability scripts) or `TS_ALLOW_SYNTHETIC=owner-approved` plus `SOAK_ENABLED=1` (TerranSoul soak). Without it the script exits 78. Agents never set these on their own.
2. **Row cap.** Any run that would write more than 1,000,000 rows needs a written cap and a scratch database that is dropped afterwards. Never seed 1M rows into each app's own test D1.
3. **Test twins carry no crons and no probes by default.** A `*-test` or `*-drill` Worker that ticks needs a recorded reason.
4. **Budget.** Each Cloudflare account has a budget of about 20 USD a month. Spend alarms fire at 50, 75 and 100 percent (dollar projection from GraphQL usage times unit prices, both accounts, to admin@terranimus.com). The alarm panel belongs to Observability's Usage alarms tab.
5. **Billed-lag rule.** Cloudflare billing trails by hours to a day. Judge spend by the live GraphQL rate per database, Worker and DO namespace against its 7-day median (3x opens an incident), never by the invoice.
6. **Queries.** A new query on a large D1 table needs an EXPLAIN QUERY PLAN with no SCAN. Rows read are billed per row scanned.
7. **New SLA or evidence requirements state their cost before merge** and use live traffic first (the 4 Dec zero_downtime_migration gate forced 1M-row seeds and cost about 358 USD).
8. Durable Objects that hold sockets or alarms need a minimum alarm interval (60 s) and a max-run-time. Deploys stay Cloudflare-only (`rules/cloudflare-only-deploys.md`).

Mirror this file into `.github/copilot-instructions.md` pointers, AI.Template `rules/` and each app's CLAUDE.md as those repos are next touched.