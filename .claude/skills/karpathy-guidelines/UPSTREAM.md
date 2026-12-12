# Upstream

- Source: https://github.com/multica-ai/andrej-karpathy-skills/tree/2c606141936f1eeef17fa3043a72095b4765b9c2/skills/karpathy-guidelines
  (the repository was published as `forrestchang/andrej-karpathy-skills`; GitHub now redirects that name here).
- Commit: `2c606141936f1eeef17fa3043a72095b4765b9c2` (2026-04-20), the latest on `main` when checked on 2026-12-13.
  First imported on 2026-07-04 (AI.Template `9081d54`); the 2026-12-13 check found no upstream change to `SKILL.md`.
- Licence: MIT. Upstream declares it in `README.md` ("## License: MIT"), in the `license: MIT` frontmatter of `SKILL.md`
  and in `.claude-plugin/plugin.json` (author: forrestchang), but ships no LICENSE file, so `LICENSE` here is the
  standard MIT text naming that author. Attribution in `NOTICE` and `CREDITS.md`.
- Folder name: `karpathy-guidelines`, the upstream skill name (the package is called andrej-karpathy-skills).
- Upstream text is unchanged, with one local change: the "Imported from" line under the title of `SKILL.md`.
  Left out: the plugin and marketplace manifests, the Cursor rule, `CLAUDE.md`, `CURSOR.md`, `EXAMPLES.md` and the
  README. Their guideline text is the same as `SKILL.md`.

Synced to every Terranimus repository with `node scripts/sync-to-repos.mjs --set karpathy-guidelines` (the owner,
12 Dec 2026: "please include andrej-karpathy-skills to all terranimus repos and AI.Template to improve accuracy",
Memo 1800069785).

## Refresh

Re-copy `skills/karpathy-guidelines/SKILL.md` from upstream at a new commit, read the diff, keep the "Imported from"
line, update the commit above and run `node scripts/check-skills.mjs`.
