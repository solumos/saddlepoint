---
name: blast-radius
description: Assess what a proposed change could break beyond its direct callers, and test the assumptions that make it safe. Use for change-impact reviews, compatibility changes, or a small diff with uncertain downstream effects.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/blast-radius/SKILL.md
---

# Blast radius

Read the actual diff and affected consumers. Identify the one or two assumptions on which safety depends, then try to disprove them with the smallest runnable check against the real code.

Follow dependencies that symbol search misses: persisted records and their defaults, wire formats, other processes or languages, pinned library behavior, feature flags, caches, and lifecycle ordering. For event-driven systems, trace cancellation, retries, partial completion, restart, and replay only where the change touches those paths.

Separate confirmed breakage from plausible risks. For each material finding, name the trigger, affected consumer, consequence, and source location. Cite evidence for likelihood; do not invent numerical probabilities. A search with no matches is useful evidence, but not proof that a serialized contract has no consumers.

Run the cheapest relevant check permitted by the task: a deterministic end-state test, a small script calling the shipped implementation, or a reproduction in an isolated app. Preserve existing repository checks. For a read-only review, keep experiments in scratch space and report any product fix separately. If execution is unavailable, state the untested assumption instead of treating source inspection as runtime proof.

Report what changed, the safety assumptions and their evidence, remaining risks, and the next check needed for any unresolved risk. Link the proof artifacts or exact rerunnable commands. Use existing Saddlepoint context and artifacts for durable findings; this skill does not require delegation or a separate decision log.
