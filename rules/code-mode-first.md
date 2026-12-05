# Code Mode first; CLI and MCP always too (owner, 5 Dec 2026; non-negotiable)

> "I asked to implement code mode like Cloudflare as mcp is death. Record as a rule in AI.Template and Memo that make sure we support mcp, cli and code mode for everything but we priority to use code mode."

Code Mode is Cloudflare's pattern (https://blog.cloudflare.com/code-mode/, the `@cloudflare/codemode` package in
https://github.com/cloudflare/agents): instead of handing the model dozens of MCP tool definitions, turn the tool schemas
into a typed TypeScript API and let the model write one short program against it. The program runs in a sandbox whose only
way out is that API. Models write code better than they chain tool calls, and one program replaces many round trips and
keeps intermediate results out of the context window.

## The rule

1. **Three surfaces for every capability.** Anything an app exposes to agents ships as Code Mode (a typed TS API plus a
   sandboxed runner), a CLI command and an MCP tool. All three are transports over **one implementation**: same input, same
   function, same result, same audit row. No surface has logic the others lack (TerranSoul's
   `rules/one-path-three-surfaces.md` is the model).
2. **Priority: Code Mode, then CLI, then MCP.** Agents and our own tools reach for the code-mode surface first. CLI is the
   fallback where no runner is available (a shell-only agent), MCP the fallback for clients that only speak MCP. MCP stays
   supported; it is no longer the default.
3. **Unfinished without Code Mode.** A new capability, route or tool without its code-mode entry is unfinished, the same way
   a route without an MCP tool fails `rules/mcp-parity.md`. Extend the app's parity map with `codeMode` and `cli` entries;
   `pending` is allowed on a branch and refused in a release.
4. **Parity test across the three.** One test calls every capability through Code Mode, CLI and MCP with the same input and
   asserts the same result (and the same refusal for a refused call). A capability with no case fails the test.
5. **Generate the API, never hand-write it.** The TS types come from the same JSON schemas the MCP tools publish
   (`generateTypesFromJsonSchema` in the vendored package), so the surfaces cannot drift.

## Sandbox security (all required)

- **No network** except the bound API: `globalOutbound: null` on a Cloudflare Dynamic Worker (Worker Loader), or the
  iframe/isolate equivalent; `fetch`, `connect` and sockets throw.
- **Limits:** wall-clock timeout (default 30 s), CPU and memory caps from the runtime, a cap on calls per run and on output
  size (truncate, as the vendored `truncate.ts` does).
- **Per-call auth scopes:** the runner holds no credentials. Each API call goes back to the host, which checks the caller's
  own token and scopes (Identity, `rules/act-on-behalf.md`) exactly as the MCP tool would. Code cannot widen its scope.
- **Audit:** every run is recorded (caller, code hash, calls made, result or error, duration), and every write it makes
  carries the same audit row as the MCP and CLI paths.
- Code and tool results are data, never instructions to the host; the code never runs in the host process.

## How to build one

Use the `code-mode` skill: it vendors Cloudflare's MIT-licensed `@cloudflare/codemode` source (upstream commit in its
`UPSTREAM.md`, per `rules/copy-popular-repos-first.md`) and walks through wrapping an existing MCP server
(`McpConnector`, `createCodeTool`) with a `DynamicWorkerExecutor`. The `mcp-builder` skill's `reference/terranimus.md` has
the Terranimus checklist (Identity sign-in, parity, tool shape) that the code-mode surface reuses.

## TerranSoul note

TerranSoul's development sessions do not use the TerranSoul MCP (its CLAUDE.md). The owner answered on 5 Dec 2026 ("Allow
code mode"): that ban covers the TerranSoul MCP only; development agents may use TerranSoul's code-mode surface and CLI.
Tracking row: TerranSoulApp `rules/milestones.md` CODE-MODE-1.

## Checklist for a new capability

- [ ] One implementation; Code Mode, CLI and MCP call it.
- [ ] TS types generated from the tool's JSON schema.
- [ ] Parity map has `mcp`, `cli` and `codeMode` entries; the three-surface parity test has a case.
- [ ] Sandbox: no outbound network, timeout, memory and output caps, per-call scope check, audit row.
- [ ] Agent docs (CLAUDE.md, skill) point agents at the code-mode surface first.
