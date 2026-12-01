---
name: arena
description: Explore 2–3 genuinely distinct architectural or implementation approaches in parallel using Saddlepoint's durable spawn_agent worktrees, evaluate them against concrete criteria, and graft the strongest solution cleanly into the parent workspace.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/tree/41e400932eca14f289e7db717a70455256b6d388/pstack
---

# Arena

Use Arena when a consequential problem has genuinely competing solutions whose tradeoffs are clearer in real code than in prose. Skip Arena for routine tasks where one clean design is already obvious.

1. **Define evaluation criteria first**: Before spawning any candidate, record 3–5 concrete criteria in `record_context` (for example: single source of truth, minimal surface area, failure recovery, testability, performance, migration safety).
2. **Specify distinct hypotheses**: Formulate 2–3 meaningfully different approaches — not minor naming tweaks. Each candidate must target the same contract and verification checks.
3. **Run isolated candidates via `spawn_agent`**: Spawn one child agent per candidate with a clear scoped task, explicit non-goals, and the exact verification command it must run inside its isolated git worktree.
4. **Judge with evidence**: Compare each candidate's diff, test output, complexity, and edge-case handling against your pre-declared criteria. Reject solutions that pass by weakening tests or adding hidden state.
5. **Graft cleanly**: Either merge the winning candidate's worktree or synthesize the best parts into one minimal, cohesive implementation on the parent workspace, clean up unused worktrees, and re-run the full verification suite.
