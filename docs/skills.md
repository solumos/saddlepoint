# Built-in skills

`packages/core/skills` ships with `@saddlepoint/core`. The registry resolves it relative to its module, so discovery works from source, compiled output, and a relocated packaged installation without depending on the user's working directory. Built-ins use source `builtin`, global scope, read-only access, and precedence 6, after all workspace and personal roots. The normal catalog, permission checks, lazy reads, digests, and `skill.read` events apply. Users can duplicate them into managed workspace skills.

Eight skills adapt Lauren Tan's MIT-licensed [Pstack](https://github.com/cursor/plugins/tree/41e400932eca14f289e7db717a70455256b6d388/pstack), reviewed on 2026-11-25:

| Skill | Adaptation |
| --- | --- |
| `blast-radius` | Preserve executable evidence and indirect-consumer analysis; remove mandatory Cursor review agents and sibling skills. |
| `benchmark-checklist` | Preserve comparable work, correctness, variability, and bottleneck checks; use platform-appropriate tooling and existing evaluation records. |
| `why` | Trace recorded rationale with source control and discovered connectors; label inference and missing history. |
| `create-verification-skill` | Generate skills in Saddlepoint's workspace roots; exercise an isolated journey and preserve evidence without requiring Cursor tools. |
| `create-formal-verification-skill` | Generate a scoped invariant-checking workflow with source correspondence, bounds, negative controls, and real-code validation. No checker is bundled. |
| `statechart` | Run an available checker and explain checked transitions and counterexamples in Mermaid; preserve partial-result and abstraction limits. No automatic toolchain installation or upstream chart generator. |
| `maintain-verification-skill` | Compare the feature map with source and live behavior; repair demonstrated drift without mandatory agents, PR publication, or normalizing regressions. |
| `architect` | Compare concrete types, interfaces, state ownership, and module boundaries when the design warrants it; no required arena workflow. |

The ninth skill, `ponytail`, adapts [DietrichGebert's Ponytail](https://github.com/DietrichGebert/ponytail/tree/ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10), reviewed on 2026-11-25. It favors the smallest complete coding solution, reuse, and root-cause fixes while preserving required checks and requested behavior. Its scope is the current coding task; it adds no persistent session mode or personal release settings.

The tenth skill, `socratic-tutor`, adapts [Jane Street's Socratic Tutor](https://github.com/janestreet/agent_skills/tree/469868f4489cbdbe178c775a0af05bb6bef63689/socratic-tutor), reviewed on 2026-11-26. It preserves diagnostic placement, levels 0–5, one question at a time, evidence-based progression, spaced review, and final assessment. It applies to requests for ongoing tutoring, quizzes, or practice, while ordinary questions receive ordinary answers. The adaptation makes stopping explicit and uses conversation or existing session context for continuity; it adds no learner database or runtime dependency. Try “Use socratic-tutor to teach me how Saddlepoint recovery works.”

Each skill records its exact upstream source in frontmatter. `packages/core/skills/LICENSE` retains Pstack's license; `packages/core/skills/ponytail/LICENSE` retains Ponytail's license; `packages/core/skills/socratic-tutor/LICENSE` retains Jane Street's license. These are maintained adaptations, not automatic mirrors: no runtime network fetch or home-directory installation occurs. No routing, tool, or delegation metadata is imposed by the collection.

To update, compare each pinned upstream file with its current version, review which behavioral changes fit Saddlepoint, edit the adapted file, and advance its upstream reference. Preserve the license and update this review record. Run `pnpm typecheck`, `pnpm test`, and `pnpm build`; registry and harness tests cover discovery, schema compatibility, precedence, duplication, permission boundaries, and audited lazy reads. For distribution changes, check a relocated package or app as well. Exercise any changed executable verification recipe before claiming it works; parser validation alone does not establish workflow quality.

The formal verification pair provides reusable instructions, not a proof of Saddlepoint's lifecycle or a bundled verifier. At use time, select and record a suitable checker and version, then exercise the generated project workflow and its negative control. Statechart uses available checker output and Mermaid; it does not include Pstack's Java/mise bootstrap, automatic graph extraction, or Pele renderer. A diagram without a completed checker run must be labeled an unchecked sketch.

The provider-neutral harness prompt advertises up to twenty task-ranked skill summaries, using the latest input on follow-ups. It instructs the agent to read a named or relevant skill before applying its workflow. `list_skills` searches and pages the full permitted catalog; the prompt limit does not make other skills inaccessible. Custom capability mode still exposes only the explicitly selected skills. Full bodies remain lazy until selected or read.

`read_skill` persists the loaded name on the Agent and records a `skill.read` event with its digest and source. Existing retry, recovery, and child inheritance paths retain loaded skills. Children can receive an explicit scoped skill list. This uses the same durable Agent state and tool permissions as workspace skills, without a second activation system or automatic delegation.

Registry and deterministic harness tests establish discovery, bounded prompt summaries, full-catalog search, permission boundaries, audited reads, and retention. They do not establish how reliably a live model chooses or follows a workflow; that needs task-level evaluation on the relevant route.

The complete Pstack mode, arena, and swarm are not bundled: they introduce Cursor-specific orchestration instead of using Saddlepoint's durable Agent control plane.
