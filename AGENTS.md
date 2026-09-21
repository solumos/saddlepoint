# Saddlepoint agent guide

Start with [ARCHITECTURE.md](./ARCHITECTURE.md), then open only the focused document needed for the change:

- [Security](./docs/security.md): permissions, containment, secrets, approvals, side effects.
- [Reliability](./docs/reliability.md): persistence, recovery, idempotency, budgets.
- [Tool contracts](./docs/tool-contracts.md): built-ins, MCP, bounded results, lazy discovery.
- [Context](./docs/context.md): durable records, handoffs, provider context.
- [Evaluations](./docs/evaluations.md): suites, graders, harness fingerprints.
- [Execution plans](./docs/execution-plans.md): planning, delegation, review, limits.

Keep protocol types in `packages/protocol`, durable behavior in `packages/core`, network/RPC wiring in `apps/daemon`, and presentation in `apps/electron` or `apps/tui`. Do not add a second source of truth beside SQLite events and domain documents. Preserve persisted-schema defaults when adding fields.

When a user asks for delegated work that must be visible, recoverable, or auditable in Saddlepoint, use Saddlepoint's in-session `spawn_agent` tool. Do not represent outer-runner collaboration workers as Saddlepoint Agents: they do not create SQLite Agent rows or session events. If an outer worker is used for explicitly invisible implementation assistance, say so and keep it out of product-facing Agent counts.

Before handing off a change, run `pnpm typecheck` and `pnpm test`. Run `pnpm build` for packaging or cross-package changes. Add deterministic end-state tests for changed harness behavior.
