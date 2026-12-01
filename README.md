# Saddlepoint

A local, model-agnostic agent harness built in TypeScript. One durable SQLite-backed daemon coordinates multi-provider execution, sandboxed tools, git-worktree sub-agents, skills, workflows, and deterministic evaluations behind a streamlined terminal UI.

```text
Ink TUI / CLI ── HTTP/WS RPC ── Daemon (HarnessEngine)
                                  ├─ SQLite state, event trace & artifacts
                                  ├─ OpenAI, Anthropic, Gemini, OpenRouter, Claude & Codex runtimes
                                  ├─ Sandboxed built-in tools + MCP v2 client
                                  ├─ Git-worktree sub-agents & YAML workflows
                                  ├─ Model-agnostic skill library (14 built-in + local roots)
                                  └─ Deterministic evaluation runner
```

## Capabilities

- **Any model, one harness**: Call OpenAI, Anthropic, Google Gemini, and OpenRouter APIs alongside Claude and ChatGPT subscriptions. Optional pre-flight routing via TypeSafe Jev selects model and reasoning effort per turn or sub-agent.
- **Guarded tools & MCP v2**: Bounded file read/write/replace/glob, repository search, macOS Seatbelt-sandboxed shell execution, git status/diff, web fetch/search, and MCP (Stdio, Streamable HTTP, SSE, OAuth). Mutating tool calls record idempotency metadata before execution and fail closed if interrupted.
- **Durable sub-agents & worktrees**: Hierarchical delegation via `spawn_agent` with per-agent git worktrees, least-privilege permission narrowing, depth/budget limits, and explicit merge/cleanup.
- **Provider-neutral memory & skills**: Durable context records, ordered task lists, and structured handoffs in SQLite survive retries and model switches. Loads workspace instructions (`AGENTS.md`, `CLAUDE.md`) and model-agnostic `SKILL.md` libraries (including 14 built-in skills adapted from Pstack/Poteto, Ponytail, and Jane Street's Socratic Tutor).
- **Observability & deterministic evals**: Every session, agent, model call, tool call, and routing decision records `traceId`/`spanId`, latency (`durationMs`), token/cost usage, and redacted payloads. Versioned YAML eval suites ([`evals/`](./evals)) grade isolated end-state workspaces with full harness fingerprints.
- **Streamlined TUI & CLI**: Conversation-first Ink terminal UI with native scrollback, collapsible green/red action lists, live sub-agent status bar, searchable overlays, prompt history, `@file`/`@skill` mentions, `!cmd` shell passthrough, and headless `-p` print mode.

## Quick Start

Requires **Node.js 22+**, **pnpm 9+**, and **macOS** (for Keychain credential storage and Seatbelt shell sandboxing).

```bash
pnpm install
pnpm build

# Link the `saddlepoint` CLI globally (follows this checkout)
pnpm --dir apps/tui link --global

# Run from any project directory
cd /path/to/your/project
saddlepoint
```

The CLI automatically starts or reuses the workspace daemon in `.saddlepoint/` and restarts it when rebuilt.

### CLI Flags

```bash
saddlepoint                     # Start a fresh conversation in the current directory
saddlepoint --workspace <dir>   # Target a specific workspace
saddlepoint --resume [id]       # Resume a session by id prefix (or latest)
saddlepoint -c                  # Continue the most recent session in this workspace
saddlepoint --model <route>     # Override the initial model/route
saddlepoint -p "<prompt>"       # Non-interactive one-shot print mode
```

## Connect a Provider

Run `/accounts` inside the TUI to connect subscriptions, OAuth accounts, or API keys — or set environment variables directly:

| Provider | Interactive Login | API Key (Keychain) | Environment Variable |
| --- | --- | --- | --- |
| Claude | `/login claude` (Claude Code) | `/credential anthropic-api` | `ANTHROPIC_API_KEY` |
| ChatGPT / OpenAI | `/login chatgpt` (Codex CLI) | `/credential openai-api` | `OPENAI_API_KEY` |
| Google Gemini | `/login gemini` (Gemini CLI) | `/credential google-api` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| OpenRouter | `/login openrouter` (OAuth PKCE) | `/credential openrouter-api` | `OPENROUTER_API_KEY` |
| Auto-routing (Jev) | — | `/credential typesafe-api` | `TYPESAFE_API_KEY` |

Copy [saddlepoint.example.yaml](./saddlepoint.example.yaml) to `saddlepoint.yaml` (or run `/config`) to customize routes, profiles, budgets, MCP servers, or skill library filters (`skills.disabled`, `skills.disabledSources`, `skills.extraDirs`).

## Key Shortcuts & Commands

| Shortcut / Command | Action |
| --- | --- |
| `Shift+Tab` | Cycle approval mode (`contained` → `ask all` → `always approve`) |
| `Ctrl+O` | Cycle action lists (`compact` → `expanded` → `collapsed`) |
| `↑` / `↓` | Recall previous prompts |
| `Ctrl+C ×2` / `Ctrl+D ×2` | Exit the TUI (background daemon & tasks continue) |
| `@skill` / `@file` | Autocomplete skills and workspace files |
| `!<command>` | Run a workspace shell command directly without spending tokens |
| `/resume`, `/agents`, `/clear` | Switch sessions, inspect/switch sub-agents, or start fresh |
| `/model`, `/route`, `/usage` | Pick model/effort, inspect routing trace, or view token/cost breakdown |
| `/library`, `/diff`, `/decisions` | Manage skills by source, view git diff, or review pending approvals |
| `/evals`, `/eval <suite>`, `/settings` | Run deterministic eval suites or manage accounts, MCP, and config |

## Repository Layout

- `packages/protocol` — Zod domain schemas, wire contracts, and shared composer types
- `packages/core` — `HarnessEngine`, SQLite store, provider runtimes, routing/adjudication, guarded tools, MCP v2, skills, workflows, and eval runner
- `packages/client` — Typed HTTP/WebSocket RPC client, daemon launcher, and conversation reconstruction
- `apps/daemon` — Authenticated local HTTP/WebSocket control plane
- `apps/tui` — Ink terminal UI and `saddlepoint` CLI entrypoint

## Development & Verification

```bash
pnpm typecheck
pnpm test
pnpm build
```

For deeper design invariants and specifications, see [ARCHITECTURE.md](./ARCHITECTURE.md) and [`docs/`](./docs):
[Security](./docs/security.md) · [Reliability](./docs/reliability.md) · [Tool Contracts](./docs/tool-contracts.md) · [Context](./docs/context.md) · [Skills](./docs/skills.md) · [Evaluations](./docs/evaluations.md) · [Execution Plans](./docs/execution-plans.md) · [UI Principles](./docs/ui.md)
