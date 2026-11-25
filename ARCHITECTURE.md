# Architecture

Saddlepoint has one durable control plane and two clients.

```text
Electron ─┐
          ├─ authenticated HTTP/WebSocket RPC ─ daemon ─ HarnessEngine
Ink TUI ──┘                                      ├─ SQLite StateStore + events
                                                 ├─ provider runtimes/routes
                                                 ├─ guarded built-ins + MCP v2
                                                 ├─ skills and workflows
                                                 ├─ artifacts and git worktrees
                                                 └─ evaluation runner
```

`packages/protocol` defines persisted and RPC-safe domain shapes. `packages/core` owns routing, execution, recovery, permissions, tools, context, workflows, and evals. `apps/daemon` is the authenticated process boundary. `packages/client` is the typed remote client. Electron and the TUI are views over the same Sessions; neither owns orchestration state.

A Session is the durable user primitive. It contains a task contract, working directory, permission envelope, routing profile, orchestration policy, budget, Root agent, and event trace. Agents form a tree inside the Session. Model calls and tool calls are subordinate spans. Artifacts contain large or binary results without inflating model context.

The execution path is:

1. Validate a Session request and resolve its workspace, route, skills, permissions, contract, and limits.
2. Persist the Session and Root before calling a provider.
3. Assemble bounded tools and provider-neutral durable context.
4. Persist model, tool, approval, usage, and checkpoint events as execution proceeds.
5. Verify budgets and side-effect semantics before fallback or replay.
6. Complete only when the Root and all required child/workflow work are terminal.

The stable dependency direction is `apps → client/protocol` and `daemon → core → protocol`. Core must not depend on either UI.

Provider integrations are optional adapters under `packages/core/src/providers`; vendor wire contracts live under `packages/protocol/src/providers`, separate from Saddlepoint domain types. ChatGPT subscription access uses OpenAI’s app-server through the installed CLI. The `codex` route/checkpoint identifier remains for compatibility; no vendor-specific workspace package or orchestration authority is required.
