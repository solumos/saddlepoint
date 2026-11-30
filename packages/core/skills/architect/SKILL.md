---
name: architect
description: Compare types, interfaces, state ownership, and module boundaries before implementing a substantial cross-boundary change. Use for architecture requests or when competing designs would materially change callers and persistence.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/architect/SKILL.md
---

# Architect

Read the repository's architecture guidance and trace the affected callers, data owners, and external contracts. Identify the decision that would be expensive to reverse. For a routine local change, keep this to a short explanation and proceed.

For a consequential choice, sketch two plausible shapes using concrete types, signatures, and module boundaries. Compare them against the requested behavior, migration needs, failure recovery, and existing conventions. Prefer one owner for each piece of state, fewer concepts for callers, and reuse of established paths. A second cache or representation needs an explicit consistency story; repeated workarounds may indicate the boundary itself needs changing.

Recommend a shape with its main tradeoff and the evidence that would change the recommendation. Follow the user's scope: deliver a design when asked for a design, or carry it through implementation when that is authorized. Revisit the sketch when implementation reveals a false assumption. This skill does not require a separate planning phase, review agents, or another orchestration skill.
