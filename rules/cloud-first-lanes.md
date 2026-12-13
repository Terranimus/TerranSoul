# Cloud-first lanes: code goes to cloud sessions, the PC keeps only local steps

> No SSH to Spaceship hosts: the PC deployer refuses those deploys (`rules/no-ssh-to-spaceship.md`).

## The owner's words

13 Dec 2026, verbatim: "why all the workflows take so long", then "can we offload to remote cloud agents to speed thing up?".
Earlier, same direction: 17 Nov 2026 "ALL agent work as Claude cloud routines incl. deploys + vault (owner approves)"; 20 Nov
2026 "finish backlogs with MANY parallel one-shot cloud lanes (~6 rows each), not a few hourly finishers"; 1 Dec 2026
"offload all implementations and deployments to all codex accounts".

## Symptom this prevents

On 12 Dec 2026 at 23:22Z twenty workflows ran on the owner's one PC (24 cores, 64 GB, CPU at 74%). All three cargo slots were
held with two tickets queued; over the last 40 cargo runs the wait for a slot was 1,333 s at the median and 10,927 s at worst,
against a median run of 273 s. Workflows also waited on each other (one gate behind another lane's PR), on TerranBrowser
being signed out and on deploy canaries. Most of that work was code-only and could have run in parallel in the cloud.

## The rule

1. **Every lane is classed CODE or LOCAL before it starts.** LOCAL means it needs something only this PC has: vault files or
   any credential, the deploy itself, TerranBrowser, the installed TerranSoul app or its local brain, a GPU or local model,
   the local MariaDB, a Windows installer or Tauri build, code signing, a phone or other device, or a game-guard sensitive
   GPU job. Everything else is CODE: writing code and tests, reviews, refactors, docs, PR fixes, rebases, merges.
2. **CODE lanes run as cloud sessions**, never as local workflows. Use the `RemoteTrigger` tool (Claude Code on the web,
   `CLAUDE_CODE_REMOTE=true`), many one-shot lanes in parallel with about six rows each:
   - read `describeTool('RemoteTrigger')` and the create body schema first; `list` first and reuse or disable earlier
     one-shot triggers of the same lane instead of piling up new ones; copy environment, model and tools from a sibling lane;
   - the prompt stands on its own and holds no secret. It says: merge the latest `origin/main` first; tests that fail on the
     old tree; one PR per row; a separate read-only reviewer that defaults to REJECT and posts a comment whose first line is
     `REVIEW <head sha>: APPROVE` (or `REJECT`); squash-merge only after APPROVE with green checks; never deploy; when merged,
     post a comment whose first line is `READY-TO-DEPLOY <merge sha>`; `ASK OWNER:` on the PR only for what only the owner
     can do; a Memo lesson when Memo is reachable; the Co-Authored-By trailer; a hard time limit and what to report at it
     (`rules/no-stalled-workflows.md`);
   - the milestones row that owns the work gets `cloud: <trigger id>` in its state cell; follow with `list_runs` and
     `get_run_log`, never with a local poll loop.
   The Codex pool (`~/.terranimus/bin/codex-pool/pool.mjs offload`) is the other cloud-side option and follows the same
   READY-TO-DEPLOY contract.
3. **The PC runs at most six local workflows at once**, all LOCAL class. A seventh waits, or its code part goes to the cloud
   and only its local step stays queued here. A LOCAL lane that is mostly code splits: code in the cloud, the local step here.
4. **Deploys of cloud work:** an app on cicd's agent allow list deploys through cicd with `DEPLOY: <app> test`
   (`rules/cloud-agent-deploys.md`). Every other app is deployed by the **PC deployer**, `scripts/pc-deployer.mjs`
   (installed to `~/.terranimus/bin` by setup-machine). A GitHub webhook cannot reach this PC (no tunnel or open port,
   `rules/no-pc-dependency.md`), so the scheduled task `\Terranimus\PC deployer` runs `pc-deployer.mjs run --apply` every
   10 minutes under `conhost --headless`. Each pass, one repository at a time:
   - finds `READY-TO-DEPLOY <sha>` comments on merged PRs of the organisation (last 3 days, each comment used once);
   - checks the gates: author is the owner, an org member or a listed bot; PR merged into the default branch; an approval of
     the PR head (`REVIEW <sha>: APPROVE`, `APPROVED: <sha>` or an approving review); no failed check run on the merge commit;
   - takes a private clone, a detached worktree at the head of `origin/main` (which contains the sha, so it never drops
     someone else's merged work), then `npm ci`, the repo's gate (`npm run ci` or `npm test`), its test-side deploy when
     it has one (`deploy:test`, `deploy:test-side` or `deploy:staging`), then `npm run deploy`. A repo can name other
     commands in `.terranimus/pc-deploy.json` (`{ "install", "gate", "test", "production" }`);
   - refuses any deploy command, or script it runs, that calls ssh, rsync, scp, sftp, uapi or a Spaceship host
     (`rules/no-spaceship-deploys.md`);
   - stops sensitive apps (Identity, vault, Billing, Authenticator, payments) after the test side unless the PC's config
     lists them in `standingAllow`, and says so with `ASK OWNER:`;
   - answers on the PR: `PC-DEPLOY <sha>: done | failed | refused` with step names and exit codes. Logs stay on the PC in
     `~/.terranimus/pc-deployer/logs`.
   Only the computer that holds `~/.terranimus/pc-deployer/config.json` registers the task (one deployer for the estate).
   The deployer is dev tooling: it deploys, serves nothing, and production never waits on it
   (`docs/pc-dependency-inventory.md`).

## How to check

- `node ~/.terranimus/bin/pc-deployer.mjs scan` lists what would deploy and why anything is refused; `status` shows the last
  runs.
- Before starting a local workflow, count the running ones (`ListAgents`); at six, send the code part to a cloud session.

Related: `rules/cloud-agent-deploys.md`, `rules/start-from-latest-main.md`, `rules/no-stalled-workflows.md`,
`rules/close-completed-workflows.md`, `rules/no-pc-dependency.md`.
