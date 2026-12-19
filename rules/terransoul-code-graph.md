# Use TerranSoul's code graph before reading files

Owner, 19 Dec 2026, verbatim: "RemGraph – giải pháp giúp AI Coding Agent hiểu codebase nhanh hơn, AI viết code tốt hơn, tiêu tốn ít token. Make sure TerranSoul supporting same thing with graphify. Add to AI.Template and Memo that always install terransoul and use for this purpose when doing with any LLM agent." Then: "make sure AI native, friendly and code mode".

Applies to every LLM coding agent (Claude Code, Codex, Cursor, Copilot, Grok, FreeHand) on every Terranimus repository, TerranSoulApp included (the old "No TerranSoul MCP while developing TerranSoul" rule was removed, TerranSoulApp #4391).

## The rule

1. TerranSoul is installed and running on the machine the agent works on (https://terranimus.com/download/terransoul). A local agent that finds it missing installs it; a cloud agent (`CLAUDE_CODE_REMOTE=true` or `CI`) uses it when reachable and otherwise carries on with a one-line note.
2. The repository is indexed in TerranSoul's code graph (Graphify plus the symbol index: symbols, definitions and references, call and import edges, clusters, a PageRank repo map). The index re-runs on change.
3. Before reading files to understand code, the agent asks the graph. Code Mode first, then the CLI, then MCP, all three on one core:
   - Code Mode: `terransoul code run` with `terransoul.codeGraph.findSymbol | context | whoCalls | impact | repoMap | contextPack` (`terransoul code types` prints the API).
   - CLI: `terransoul code graph <fn> '<json>'`.
   - MCP: `code_query`, `code_context`, `code_impact`, `code_repo_map`, `code_graphify_map`.
4. `contextPack({ task, budgetTokens })` is the default first read for a task: the symbols matching it plus the ranked map, inside the token budget. Open whole files only for what the pack points at.
5. Before changing a public symbol, run `impact`; list the callers it names in the PR.
6. When the graph answers wrong or nothing (stale index, unsupported language), fix it in TerranSoul (root cause, a test) or record the gap in TerranSoulApp `rules/milestones.md`; do not quietly fall back to grep for good.

## Why

Tools of this kind (RemembrallMCP, codebase-memory-mcp, CodeGraph) report fewer tokens and tool calls when an agent asks a code graph instead of grepping and reading files. Their figures are self-reported; TerranSoul's own numbers are published in TerranSoulApp's PR for CODE-GRAPH-CODEMODE-1 and are to be extended on a Terranimus repo.

Memo: owner-rule lesson "use TerranSoul code graph" (19 Dec 2026).
