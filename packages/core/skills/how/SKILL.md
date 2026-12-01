---
name: how
description: Trace how a behavior, request, or state transition actually works in source code from entry point to persistence and output, citing exact files, symbols, and invariants without guessing.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/tree/41e400932eca14f289e7db717a70455256b6d388/pstack
---

# How

Answer "how does X work?" strictly from live code, tests, and schema definitions rather than memory or plausible guesses.

1. **Find the entry point**: Use `filesystem.glob` and `repository.search` to locate the real caller, CLI/RPC boundary, or event producer.
2. **Trace the control and data flow**: Follow calls hop by hop across package boundaries, noting where state is validated, transformed, persisted, retried, or projected for display.
3. **Surface invariants and edge cases**: Call out guards, permission checks, failure paths, concurrency locks, and caching boundaries. Distinguish authoritative state from derived views.
4. **Cite everything**: Reference concrete file paths, line ranges, and symbol names for every step in the trace. If a branch depends on runtime config or external services that were not executed, say so explicitly.

Keep the trace read-only unless a change was requested. Pair with `why` when the user also needs the historical rationale behind a design.
