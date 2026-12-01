---
name: poteto-mode
description: Rigorous end-to-end engineering playbook for non-trivial features, refactors, and bug fixes. Triages the task, plans gated verifiable chunks with update_task_list, pulls in specialist skills (architect, blast-radius, how, review-rigor) only when earned, and ships only verified work.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/tree/41e400932eca14f289e7db717a70455256b6d388/pstack
---

# Poteto Mode

Treat every non-trivial engineering task as a disciplined sequence of small, verifiable steps rather than a speculative rewrite. Optimize for correctness, clarity, and low maintenance cost — never lines of code.

1. **Orient first**: Read repository instructions (`AGENTS.md`, `ARCHITECTURE.md`) and trace the actual files, callers, and tests touched by the request. Use `how` when execution flow is unclear and `why` when historical rationale matters.
2. **Choose the right depth**:
   - **Routine bug or local edit**: fix the root cause directly, add a regression test, and verify.
   - **Cross-boundary feature or refactor**: invoke `architect` to settle types, state ownership, and module boundaries before editing; use `blast-radius` when public contracts or persisted schemas change.
   - **High-uncertainty design**: invoke `arena` to compare 2–3 competing approaches in isolated Saddlepoint worktrees before committing to one.
3. **Gate the work**: Record an ordered checklist with `update_task_list`. Complete and verify each step before advancing. Persist non-obvious decisions and verified facts with `record_context`.
4. **Reject slop**: Avoid duplicate sources of truth, speculative abstractions, silent error swallowing, and workaround patches that mask root causes. Keep diffs tight and readable.
5. **Verify before handoff**: Run deterministic checks (typecheck, unit/integration tests, build) and observe real output. For risky or subjective changes, delegate an independent audit via `spawn_agent` using `review-rigor`. Never claim a check passed without running it.
