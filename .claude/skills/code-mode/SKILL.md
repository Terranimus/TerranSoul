---
name: code-mode
description: Build or use a Code Mode surface (Cloudflare's pattern) for an app's agent capabilities - a typed TypeScript API generated from the MCP tool schemas plus a sandboxed runner with no network, so the model writes one program instead of chaining tool calls. Use when adding any capability agents will call, when wrapping an existing MCP server, or when an agent is about to build or use an MCP-only surface (rules/code-mode-first.md requires Code Mode, CLI and MCP, Code Mode preferred).
license: MIT (vendored Cloudflare source, see vendor/cloudflare-codemode/LICENSE)
---

# Code Mode surface

Rule: `rules/code-mode-first.md`. Every capability ships on Code Mode, CLI and MCP from one implementation; agents use
Code Mode first.

## Source to copy

`vendor/cloudflare-codemode/` is Cloudflare's `@cloudflare/codemode` source, unchanged (MIT; upstream commit in
`vendor/cloudflare-codemode/UPSTREAM.md`). Read its README first. In an app, prefer the published package
(`npm i @cloudflare/codemode`) at the same version; copy files from here only when you must change them, and keep the
licence and an UPSTREAM note.

## Steps

1. **Start from the MCP tools you already have** (build them with the `mcp-builder` skill; follow its
   `reference/terranimus.md` for Identity sign-in, scopes and parity). Their JSON schemas are the source of truth.
2. **Generate the typed API**: `generateTypesFromJsonSchema(tools)`, or `McpConnector` over the app's own MCP server. Never
   hand-write the types.
3. **Run code in a sandbox**: on Cloudflare, `DynamicWorkerExecutor` with a `worker_loaders` binding and
   `globalOutbound: null`; in a browser, `IframeSandboxExecutor`. Set the timeout and cap calls and output (`truncate.ts`).
4. **Bind only the API**: each call goes back to the host, which checks the caller's own token and scopes and writes the
   audit row, exactly as the MCP tool does. The sandbox holds no secret.
5. **CLI**: a command per capability that calls the same function (`app <tool> --json '{...}'`).
6. **Expose Code Mode**: one MCP tool `code` (from `createCodeTool`) for MCP-only clients, plus a direct endpoint or SDK
   call for agents that run code themselves.
7. **Parity test**: the same input through Code Mode, CLI and MCP gives the same result and the same refusal. Add
   `codeMode` and `cli` entries to the parity map (`rules/mcp-parity.md`).
8. **Security tests that must fail closed**: `fetch('https://example.com')` inside the sandbox throws; an endless loop hits
   the timeout; a call outside the caller's scope is refused; every run leaves an audit row.

## Prefer it as a user too

When an app offers Code Mode, write one program for a multi-step job instead of many MCP calls; CLI next; MCP last.
