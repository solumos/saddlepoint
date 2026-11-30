---
name: create-formal-verification-skill
description: Build and exercise a reusable project skill for checking a concrete invariant with a model checker or code verifier. Use for requested proofs, concurrency and retry races, or critical state transitions that need more than example-based tests.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/create-formal-verification-skill/SKILL.md
---

# Create a formal verification skill

Start with the user's target and the code that implements it. State one property and the consequence of violating it in plain language. If no target was named, choose a consequential promise whose failures depend on difficult inputs or event orderings. Keep the first check small enough to rerun during ordinary changes.

## Choose and bound the check

Inspect existing verification tools before adding one. A bounded TLA+ model can explore concurrency, retries, cancellation, and recovery orderings; a verifier operating on source is usually a better fit for arithmetic, memory, or data-structure properties. Use a proof when the requested guarantee must hold beyond any finite bound. Generated-input tests against the real implementation can still help when no suitable verifier exists, but label them as testing.

Record the checker version, invocation, bounds, assumptions, and excluded behavior. Use repository-supported setup or a task-local installation within the existing permission envelope. This skill ships no checker runtime. If tooling cannot run, deliver a clearly marked draft with the missing prerequisite rather than claiming verification.

Map model variables and actions to specific files and functions. An atomic model action must match an atomic implementation operation; split it where a task can yield, a process can fail, or another writer can intervene. Include relevant persistent state and recovery transitions. Separate safety from liveness properties, and state any fairness assumptions. Smaller constants, symmetry, and constraints change the scope being explored and must be reported.

## Establish that the check is meaningful

Run the baseline and preserve the raw result. In an isolated scratch copy, introduce a plausible defect such as removing a guard or reordering a persisted write. Confirm the check detects the broken property, then remove the mutation and rerun the baseline. Never overwrite unrelated working changes.

A separately maintained model will not notice a source edit automatically. For such a model, test both the corresponding model mutation and a real-code reproduction or regression test; document the manual correspondence check. A model-only failure establishes sensitivity of the model, not protection against implementation drift. If real-code validation is unavailable, state that gap.

For each counterexample, translate the trace into implementation steps and attempt to reproduce it against real code. Investigate mismatches as possible modeling errors. Preserve genuine findings; do not weaken the property to obtain a pass. Product fixes follow the user's authorized scope. Timeouts, exhausted resources, and skipped properties are incomplete checks.

## Leave a repeatable workflow

Write `verify-<area>/SKILL.md` in the project's tracked `skills` directory or managed `.saddlepoint/skills` root. Include frontmatter describing when the check applies, then provide:

- The property, covered source files/functions, model correspondence, and last reviewed commit. Record relevant dirty changes too; a commit alone cannot identify them.
- Exact setup and rerun commands, expected outputs, evidence locations, resource limits, and cleanup of owned scratch artifacts.
- Bounds and assumptions, known findings, the negative control, and how to distinguish a product failure from stale modeling.
- A maintenance procedure: review source changes against the correspondence map, rerun affected checks and negative controls, and advance the review revision only after confirming correspondence.

Keep needed models and helpers with the workflow or link their actual repository locations. For state-machine results, discover and read the bundled `statechart` skill by name; do not assume a Cursor path or an upstream helper exists. Follow the generated workflow once before delivery. Report what ran, what it found, how to rerun it, and the limits of the guarantee. An unexecuted workflow remains a draft.
