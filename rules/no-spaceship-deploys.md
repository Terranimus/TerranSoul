# No deploys to Spaceship: all work goes to Cloudflare (non-negotiable)

> **No SSH to Spaceship hosts (the owner, 7 Dec 2026: "why still ssh to server903? it is spaceship").** Agents do not SSH, retry or wait on server903, server905 or any Spaceship host; a move rebuilds on Cloudflare from copies already there ("no backup for spaceship, just move and delete"); the only Spaceship touch left is an emergency the owner reported, behind `TERRANIMUS_SPACESHIP_EMERGENCY`. Any SSH, rsync, scp, `uapi` or cPanel shell step below is history. Rule: `rules/no-ssh-to-spaceship.md`, which wins over this text.

## Symptom this prevents

Agents keep deploying to the Spaceship cPanel and Passenger origins. They spend hours on deploy queues, SSH keys, vault
pulls for host records, Passenger restarts and origin health gates for servers that are being retired, while the move
to Cloudflare, the work that actually matters, waits.

## The owner's words

The owner, 23 Nov 2026, verbatim: "Stop deploy to spaceship, migrate to scalability solution now so stop spaceship. Write
as a rule". Memo lesson 787483.

Earlier, on the cutover: "Nothing is live yet. Can remove old spaceship and start new Cloudflare."

## Exception: the feature window (owner, 28 Nov 2026, until 15 Dec 2026)

The owner, 28 Nov 2026, verbatim: "please allow spaceship deployment max 2.5 weeks from now. so we won't block new
features and scalability together". Memo 787483 (last update).

- **Allowed until `2026-12-15T13:00:00Z`** (the end of 15 Dec 2026 in Sydney, 00:00 on 16 Dec): Spaceship origin deploys of features and
  fixes. This is a HARD stop. Nobody extends it without a new owner word; `FEATURE_WINDOW_UNTIL` in the guard is the only
  place the date lives, and `TERRANIMUS_SPACESHIP_WINDOW_UNTIL` may only make it earlier, never later.
- **Conditions:** the Cloudflare move keeps its priority; every feature deployed to an origin must also work on Cloudflare;
  no origin deploy during an app's freeze or cutover window (the app's runbook says when); origins remain rollback targets.
- **The freeze and cutover condition is a process rule, not a guard check**: the guard cannot see an app's runbook. Read the
  app's runbook before an origin deploy; the guard logs every deploy so a breach is visible.
- **The guard stays and logs.** Inside the window a Spaceship target passes without an emergency reason; the guard prints
  `spaceship feature window open until <date>: deploy to <host> allowed (N days left; window closes <date>)` to stderr
  (louder in the last 3 days) and appends one JSON line to `~/.terranimus/spaceship-window.log` (app, host, reason, who,
  time). That notice is how an agent knows the window is open: when it is absent and the guard exits 9, the window is closed.
- **After the window** the rule below applies exactly as written (refusal, exit 9; the emergency path and the Memo
  cutover override are unchanged). The Memo cutover override, when its variable is set, is still judged on its own rules (unset a stale `MEMO_CUTOVER_OVERRIDE`).
  An emergency variable set inside the window still takes the emergency path with its Observability and Memo notes. The audit log is best-effort inside the window (a warning if it cannot be written).

## Exception: TerraStore storage on the Spaceship servers, to cut cost (owner, 17 Dec 2026)

The owner, 17 Dec 2026, verbatim: "update the rule for these exceptions to reduce costs", after "create db as a service
and object stroage as a service using all the servers in spaceship to reduce costs for non important apps but high
write/read like coop", "deep analysis cloudflare costs and try to reduce 1$ a day maximum, currently, it costs me 15$/a
day" and "also trying to lower the costs when million of people playing games or using our services." Memo 787483.

- **App code still deploys only to Cloudflare** (Workers, R2, D1) and the allowed fly.io parts. The rule below is
  unchanged for app code and sites.
- **New:** the Spaceship servers may run a storage backend, **TerraStore** (a database service and S3-style object
  storage), for non-critical apps with heavy reads and writes, such as Coop.
- **Never on TerraStore:** Identity, Accounting, payments, Mail, the vault, or real company data that needs the SLA.
- **Safety:** replicated on 2 servers, backed up to R2, a Cloudflare fallback, and a kill-switch that sends the app back
  to the Cloudflare option.
- **Only while cheaper:** each use is measured cheaper per GB and per operation than the Cloudflare option, numbers
  recorded; when it stops being cheaper, move back.
- **Within Spaceship's hosting terms.**
- **Deploys go through a script** with the same test-first and read-back checks as a Cloudflare deploy, and with the
  guard's audit log. No hand edits on a host. For TerraStore only, this wins over `rules/no-ssh-to-spaceship.md`.

### Cost rules (owner, 17 Dec 2026)

- Target: total Cloudflare spend at most **1 USD a day** across both accounts (it was about 15 USD a day).
- Every new feature states its cost per user at 1M users in `docs/cost-at-scale.md` before it merges.
- Cost drivers (requests, rows read and written, Durable Object GB-s, storage, egress) for both Cloudflare accounts are
  visible in Observability.

## No SSH to Spaceship hosts (owner, 7 Dec 2026)

The owner, 7 Dec 2026, verbatim: "why still ssh to server903? it is spaceship". Agents do not SSH, retry or wait on any
Spaceship host, the feature window above included; a move rebuilds on Cloudflare from copies already there and deletes
the origin ("no backup for spaceship, just move and delete"). Rule: `rules/no-ssh-to-spaceship.md`.

## The rule

1. **No deploys to Spaceship origins.** That means no `npm run deploy` (or any deploy script) to a cPanel host, no origin
   or Passenger restart, no host `.env` change, no release or feature switch flipped on an origin, no new cron line, and
   no new account, addon domain or HARouter profile.
2. **The one exception: an emergency fix for a live outage or for data loss.** Keep it to the smallest change that stops
   the harm, and report it to the owner through the Authenticator (`rules/notify-owner-via-authenticator.md`) with what
   broke, what was changed and the commit. Not an exception: a feature, a refactor, a security hardening that is not an
   active incident, a "the origin is behind main" catch-up, or a proof or test run.
3. **All new work targets Cloudflare**: Workers, Durable Objects, D1, R2, Queues and Cron Triggers in the Terranimus
   Cloudflare account (`rules/cloudflare-terranimus-account.md`, `rules/cloudflare-by-default.md`,
   `docs/design/cloudflare-reference-architecture.md`).
4. **Proofs and tests run on the Cloudflare deployment**, the test side first (the test company,
   `rules/test-and-production-are-separate-companies.md`), never on a Spaceship origin.
5. **Code merged but not deployed to the origins stays undeployed.** It reaches users through that app's Cloudflare
   cutover: one copy of the data (rebuilt from copies already on Cloudflare, no Spaceship backup: `rules/no-ssh-to-spaceship.md`), then the origins are retired in one change (origin,
   cron, DNS, router profile, deploy scripts and vault records, `rules/cloudflare-only-end-state.md` item 4). There is no
   catch-up deploy to the origins before the cutover.
6. **The move itself is the work.** When a task touches an app still on Spaceship, its Cloudflare move is what gets done
   (status: Memo `docs/design/cloudflare-move-status.md`, `rules/cloudflare-only-end-state.md` item 6).
7. **Opening move for any task:** find each "deploy to the origins" step in the plan, runbook, milestone or card and
   replace it with its Cloudflare equivalent (a Worker deploy with `wrangler versions upload` then `wrangler versions
   deploy`, a D1 migration, a Queue, a Cron Trigger), or drop it. Say which in the report.

## Enforced in code (owner, 24 Nov 2026)

The owner, 24 Nov 2026 (Memo 787483 update), verbatim: "yes all 16 apps which we are doing scalability with SLAs shuld
refuse spaceship deployment."

Every Spaceship deploy path in those apps (`npm run deploy`, `deploy.mjs`, `deploy-ssh`, `deploy-fast` to a cPanel or
Passenger origin, host `.env` flips, origin restarts, crontab installs) calls the shared guard
`scripts/lib/spaceship-guard.mjs` before it reads a credential or opens a connection:

```js
import { assertNotSpaceship } from './lib/spaceship-guard.mjs';
await assertNotSpaceship({ app: 'CRM', target: { host, user, path, record: 'CRM SSH' }, reason: 'deploy' });
```

or, from a shell or `package.json` script: `node scripts/lib/spaceship-guard.mjs --app CRM --target <host> --reason deploy`
(exit 9 = refused; inside the feature window above it exits 0 with the notice).

- A Spaceship target (a `server9xx` / `web-hosting.com` host, a `/home/<user>/...` app root or `public_html`, a vault
  record named like `<app> SSH` or cPanel, a `uapi` / `cloudlinux-selector` / `crontab` / Passenger restart command, or
  kind `cpanel`, `passenger`, `origin`, `host-env`, `crontab`, `origin-restart`) is refused with
  `SpaceshipDeployRefused` (code 9) and a message pointing at the app's Cloudflare deploy.
- Cloudflare targets (kind `wrangler`, `cloudflare`, `worker`, `d1`, `r2`, ... or a `workers.dev` host) pass; Worker
  deploy scripts do not need the guard.
- **The only bypass** is item 2's emergency: `TERRANIMUS_SPACESHIP_EMERGENCY="<what broke and why>"` (at least 12
  characters). The guard appends the reason to `~/.terranimus/spaceship-emergency.log`, posts an Observability incident
  note (`OBS_MCP_KEY`, with `OBS_INCIDENT_ID` or the app's open incident), writes a Memo note through memo-mcp's sign-in,
  and proceeds. When a note cannot be posted it says so; then report it through the Authenticator.
- **The Memo cutover override** (the owner's decisions Memo 787458, 787459; Memo sg-origin-1 only). It is not an emergency
  and never sets `TERRANIMUS_SPACESHIP_EMERGENCY`. `MEMO_CUTOVER_OVERRIDE="<reason>"` on the owner's Trusted PC
  (`CUTOVER_MACHINES`, DevStar) lets through only the step the caller describes, when it is one of these: a `host-env` push of
  `MEMO_DATA_TIER_CF_URL` and/or `MEMO_DATA_TIER_CF_KEY`; a `host-switch` set of `MEMO_WRITE_FREEZE=test` or `off`; a
  `deploy-ssh` run. Any other app, origin, key, switch, value, step or machine stays refused. **No owner approval card is
  pinned or needed, and there is no per-card deploy budget** (owner, 24 Nov 2026: "fix root cause, remove all old rules",
  Memo 787473). On the Trusted PC the vault already counts the owner's requests as the owner's own tap
  (`rules/trusted-pc-routine-approvals.md`), so a retry never needs a new card. Each use prints an audit line and appends to
  `~/.terranimus/memo-cutover.log`. deploy-ssh records its result there with `node scripts/lib/spaceship-guard.mjs
  record-result --log <output> --start <id>`, for audit only. A fake result line can be voided with
  `void-result --start <id> --reason "<why>" --health-url <origin /health/ready>`. No card is needed, and the commit checks
  still apply. The override is time-boxed (`CUTOVER_NOT_AFTER`, 25 Nov 2026 23:59 UTC) and is removed after Memo's real
  flip.

**Sync.** AI.Template holds the canonical copy. `node scripts/sync-spaceship-guard.mjs --list` prints the repositories that carry a copy as JSON (name, path, default branch, state, version);
`node scripts/sync-spaceship-guard.mjs` reports each deploying
repository's copy on `origin/main` (also a section of `scripts/estate-sync.mjs`'s report);
`node scripts/sync-spaceship-guard.mjs --apply <fresh clone>` copies the guard to `scripts/lib/spaceship-guard.mjs` and
its test to `scripts/test/spaceship-guard.test.mjs`. Never edit a copy: change AI.Template, then sync.

## What this does not stop

- Reading an origin: health checks, logs, Observability data, and taking the backup or data copy for the cutover.
- Backups: those already running on the hosts keep running until the cutover, and installing, repairing or rotating the
  off-site backup of an origin's data (skills `offsite-backup` and `cloudflare-backups`, including its cron line) is
  allowed, because it prevents data loss (`rules/backups.md`). It is not a deploy of the app.
- The `spaceship-*`, `harouter-cloudflare-lb`, `terranimus-new-app` and `fast-deploy` (Spaceship rows) skills stay in
  the repository as history and as the reference for a cutover; they are retired for new deploys.

## Relation to other rules

This rule wins over every rule, skill, design or milestone that still says to deploy to, scale, restart or add a
Spaceship origin, including the SG offload tier in `rules/placement.md` and `rules/regions-and-sla.md`, the
account-based capacity of `rules/scale-out.md` and `rules/scalability.md`, and the Spaceship deploy paths in `rules/build-and-deploy.md`, `rules/ssh-only-deploys.md` and
`rules/api-key-once-ssh-after.md`. Those stay valid only for the exception in item 2 and for backups (above), still SSH only and still vault-gated
(`rules/deploy-vault-gate.md`). It completes `rules/cloudflare-only-end-state.md`: the temporary fallback there may keep
serving, but it is not deployed to.
