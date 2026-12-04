# No dump files from agents

The owner, 24 Nov 2026, verbatim: "add a rule that no dump files from agents allowed" (Memo 787499).

An agent never leaves a dump file in a repo or a working folder: `bash.exe.stackdump`, `grep.exe.stackdump` or any
`*.stackdump`, a file named `nul`, `core.<number>`, `*.dmp`.

## What the agent does

- In Git Bash, redirect to `/dev/null`, never `> nul` or `2>nul`: there `nul` is an ordinary file name and the command
  creates a file called `nul` that Windows tools cannot open or delete by its plain path. (`nul` is the null device only in
  cmd.exe; in PowerShell use `$null` or `Out-Null`.)
- If a dump file appears, delete it before you end. A file named `nul` needs the long-path form:
  `cmd /c del /f "\\?\<full path>\nul"`.
- Never commit one. The template `.gitignore` ignores `*.stackdump`, `nul`, `*.dmp` and `core.[0-9]*`.
- Delete only dump files: never another uncommitted file, and never someone else's work.

## What enforces it

`scripts/dump-guard.mjs`, installed on every Claude config by `scripts/setup-machine.mjs` (rules/hooks-fail-open.md: it never
blocks and always exits 0):

- SessionStart: records the dump files already in the repo, so a session never deletes one it did not make.
- PreToolUse (Bash): warns when a command redirects to `nul`.
- Stop and SessionEnd: deletes the untracked dump files that appeared during the session in its own repo (never inside a nested
  checkout, never a file that was there at start; with no snapshot, or one cut short on a huge tree, it deletes nothing). Two
  sessions in one repo can still clear each other's new dump files; that is intended, as no dump file may stay.

Every Terranimus repo gets this rule and the `.gitignore` lines through `node scripts/sync-to-repos.mjs --set no-dump-files`.
