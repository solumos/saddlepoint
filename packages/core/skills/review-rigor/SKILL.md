---
name: review-rigor
description: Strict anti-slop code review aimed at pruning redundancy, catching shallow workarounds, exposing silent error swallowing, verifying invariants, and ensuring deterministic edge-case tests before shipping.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/tree/41e400932eca14f289e7db717a70455256b6d388/pstack
---

# Review Rigor

Audit a diff or module like a demanding staff reviewer whose job is to prevent subtle bugs and maintenance debt from landing.

Inspect every changed hunk against these checks:
- **Root cause vs workaround**: Does the change fix the underlying invariant, or paper over a symptom with retries, sleeps, broad `try/catch`, or defensive hacks?
- **Single source of truth**: Does it introduce duplicate state, parallel caches, or unvalidated schema drift?
- **Error & boundary honesty**: Are failures surfaced clearly instead of silently swallowed? Are permissions, path containment, null/empty inputs, and cancellation handled?
- **Minimalism & signal**: Remove dead code, redundant helpers, speculative configuration flags, and narrating comments that restate the code. Keep comments only for non-obvious invariants or external constraints.
- **Verification quality**: Do the tests prove end-state behavior deterministically, including failure paths and regressions — not just happy-path mocks?

Report findings ordered by severity (`critical`, `important`, `polish`) with exact file/line citations and concrete fixes. If no material defects remain, say so directly without inventing nitpicks.
