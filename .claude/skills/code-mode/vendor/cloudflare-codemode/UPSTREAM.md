# Upstream

- Source: https://github.com/cloudflare/agents/tree/010234f9d527ce2279eb1fa4c23e74ab7c7be839/packages/codemode
- Commit: 010234f9d527ce2279eb1fa4c23e74ab7c7be839 (vendored 2026-12-05)
- Licence: MIT (LICENSE, the cloudflare/agents repository licence, unchanged).
- Copied: `src/` (without `src/tests` and `src/runtime-tests`), `README.md`, `package.json`. Files are unchanged.
- Why this project: Cloudflare originated Code Mode; the package is maintained (repo pushed 2026-12-04, about 6.2k stars),
  MIT, and runs on Workers, our default platform (rules/cloudflare-by-default.md). No other maintained implementation of
  comparable reach was found.
