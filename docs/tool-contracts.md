# Tool contracts

Built-ins favor small, distinct operations:

- `filesystem.read` reads a bounded line range; `filesystem.list` pages a directory.
- `repository.search` returns structured ripgrep matches.
- `filesystem.replace` applies an exact reviewable replacement; `filesystem.write` writes complete content.
- `shell.exec` runs a bounded, sandboxed command.
- `git.status`, `git.diff`, `web.search`, and `web.fetch` return bounded results.

The initial provider catalog contains harness controls plus at most twelve task-relevant tools. `list_tools` searches every enabled tool permitted to the Agent. `invoke_tool` calls an inactive result through the same permission, approval, idempotency, tracing, and artifact path as a directly advertised tool.

MCP uses `@modelcontextprotocol/client` v2 with automatic legacy/2026-07-28 era negotiation, bounded pagination, durable response caching, list-change invalidation, structured input rounds, cancellation, and reconnect. Stdio and Streamable HTTP are preferred; SSE remains a compatibility transport. Client-credential OAuth can pin `expectedIssuer`; insufficient-scope responses fail for an explicit host decision.

New tools must have a strict JSON schema, concise description, meaningful empty result, bounded output, and complete side-effect metadata.
