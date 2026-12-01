# Saddlepoint

Saddlepoint is a local, model-agnostic multimodal agent harness. One durable daemon coordinates OpenAI, Anthropic, OpenRouter, ChatGPT subscription, and Claude subscription runtimes. The Electron workbench and Ink TUI connect to the same sessions, agent tree, approvals, events, checkpoints, budgets, skills, workflows, evaluations, tools, and MCP servers.

## Start it

Requirements are Node 22+, pnpm 9, macOS, and at least one configured provider. The built-in defaults use the OpenAI API. Set `OPENAI_API_KEY` or store the `openai-api` credential in Settings; configure another provider to choose a different default.

```bash
pnpm install
pnpm build
pnpm dev:electron
```

Both clients start a background daemon automatically. For the TUI:

```bash
pnpm dev:tui
```

To install the terminal command from this checkout:

```bash
pnpm --dir apps/tui link --global
cd /path/to/your/project
saddlepoint
```

Run `saddlepoint` from any project directory to open a conversation-first terminal session, or pass `--workspace <path>`, `--resume [id]`, `-c` / `--continue`, `--model <route>`, or `-p "<prompt>"` for headless one-shot execution (`saddlepoint --help` lists all options).
It reuses that workspace's daemon or starts one on a free local port. No second terminal is needed.
Closing the TUI (`Ctrl+D` twice or `/exit`) leaves the daemon and its tasks running; the next launch reconnects.
Startup errors are logged to `.saddlepoint/daemon.log` (or `$SADDLEPOINT_HOME/daemon.log`).
The global link follows this checkout; rebuild with `pnpm build` after source changes.

Copy [saddlepoint.example.yaml](./saddlepoint.example.yaml) to `saddlepoint.yaml` to configure multiple routes. Configuration is loaded from `saddlepoint.yaml`, then `.saddlepoint/config.yaml`, then the built-in API routes. Electron’s Settings view provides an exact validated JSON editor for every route, profile, tool, and MCP setting; changes reload without losing active persisted state. Only host/port changes require a daemon restart.

## Providers and routing

Routes independently select provider, runtime, model, reasoning effort, temperature, output limit, capabilities, credential, base URL, and optional pricing metadata. Profiles assign routes by role, constrain allowed routes, define ordered fallbacks, concurrency, and optional aggregate budgets. New sessions have no lifetime token cap unless one is configured; usage is always recorded. A session can override roles in its prompt:

```text
/route root=astra-high reviewer=anthropic-reviewer
Implement the change, then have the reviewer audit it.
```

Automatic routing uses Jev before each user prompt and each Saddlepoint child assignment. It compares authenticated, allowed model-and-thinking combinations across providers and generations, preferring an adequate subscription model. Explicit user, workflow, and skill routes preserve their complete model/thinking settings. Root overrides apply to Root; role overrides apply to that role. An agent's `spawn_agent.route` is a hint. Role routes and the profile default are the fallback when adjudication is unavailable or uncertain. Provider-error fallback still stops after a mutating tool begins.

Connect Jev by storing a named `typesafe-api` credential in Settings, or setting `TYPESAFE_API_KEY` in the daemon environment. Settings → Accounts includes an automatic-routing toggle; advanced configuration accepts:

```yaml
adjudication:
  enabled: true
  auth: typesafe-api
  model: jev-1.13.0
  timeoutMs: 3000
  confidenceThreshold: 0.6
  inputCostPerMillion: 0.042
```

A profile can set `automaticRouting: false`. Missing configuration uses these defaults; missing credentials retain configured routing. The confidence floor is an initial policy, not a calibrated accuracy guarantee. Jev receives a bounded text view of the request, conversation, contract, skills and durable context; images remain with the execution provider. Catalog entries without sufficient capability evidence remain available for manual selection but are excluded from automatic selection.

Select **Auto · Jev** in either client's model picker, or `/model auto` in the TUI, to clear a manual pin. Messages arriving during execution are saved and handled in order after the active provider turn completes. Decisions, thinking settings, Jev version, confidence, latency and usage are recorded in `agent.route` events and shown in the Agent inspector. The TUI shows the current model and thinking level beside the composer; `/route` opens the selected agent’s recorded routing reason, candidates, confidence and fallbacks. Draft model overrides are labeled `Next`. Jev usage counts toward Session and Agent budgets. Completed decisions survive restart without being judged again.

Saddlepoint refreshes the model catalogs advertised by authenticated providers and materializes every discovered model as an executable route. A discovered route inherits credentials and runtime settings from its configured route template. If a connected subscription provider has no template yet, Saddlepoint creates a provider-backed template automatically; profiles include these routes by default and can set `allowDiscoveredModels: false` to exclude them. The default OpenRouter connection uses the `openrouter-api` Keychain credential, so its catalog becomes routable without a manual route entry. In Electron, use the model button beside the composer to search models or select **Auto · Jev**. In the TUI, use `/models [query]` to inspect the current profile's catalog and `/model <model-id-or-route>` to select the Root model for new sessions. Root agents can call `list_models` and pass a returned route as an optional preference to `spawn_agent`. Managed provider delegation uses Saddlepoint’s durable `spawn_agent` so child routing cannot bypass Jev.

Authentication options are:

- ChatGPT subscription: Install the official `codex` CLI, then connect ChatGPT in Electron Settings or run `/login chatgpt` in the TUI (`/login chatgpt device-code` for device authentication). Existing CLI sign-ins are discovered automatically; credentials remain in the official CLI store. Routes use `provider: openai` and `runtime: codex`, preserving existing configurations and checkpoints. Use `/default-model` to choose a subscription model; API defaults remain available.
- Claude subscription: Connect in Electron Settings or `/login claude`; Saddlepoint opens the official Claude Code login in Terminal, observes its authenticated status, and uses the official Claude Agent SDK and CLI session.
- OpenRouter: OAuth PKCE from Settings or `/login openrouter [auth-name]` stores the resulting key in macOS Keychain.
- OpenAI/Anthropic/OpenRouter API: environment variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`) or a named Keychain credential `saddlepoint:<auth-name>`.

Set `SADDLEPOINT_CODEX_BIN` or `SADDLEPOINT_CLAUDE_BIN` when a CLI is installed in a non-standard location.

## Sessions and control

Direct sessions support general, research, code, and enforced read-only plan profiles. A plan completes at an explicit approval gate; approval creates a linked code session. Electron keeps the conversation primary. Progress updates fold into expandable groups; answers, failures, and approval requests remain visible. The agent hierarchy opens automatically for delegated tasks; **Agents** hides or reopens it. Select a Saddlepoint Agent to view its conversation and send it a prompt directly. Each agent keeps its own draft while you switch; **Back to Root** returns to the main conversation. The hierarchy preserves logical branches across retries and follow-ups, with model choices, permissions, usage, and recovery controls available in the inspector. The inspector includes both Saddlepoint Agents and provider-native workers, with task, state, model, and latest handling status. Select a Saddlepoint Agent there to pause, resume, cancel, retry, steer, fork, reassign, merge, or clean up its worktree. Provider questions and MCP elicitations are durable structured approval forms.

The Electron and TUI conversation composers keep contextual slash commands and `@skill` autocomplete available after task creation. In the TUI, type `/` or a partial command, use Up/Down to navigate, and press Enter or Tab to apply it. `/tools` and `/skills` open searchable multi-select pickers (Space toggles and Enter applies); `/model`, `/routing`, `/workstyle`, and `/workflow` open searchable contextual pickers. Follow-up drafts can attach images, select skills or tools, switch the next-turn model, and update capability or ordinary-approval modes. These overrides reset after the message is sent. Profile, workflow, environment, and orchestration changes remain new-task operations so an in-flight conversation cannot bypass plan or authority boundaries.

In Electron, click **New task**, choose a working directory, enter the task, and click **Start task**. The composer shows model and approval policy directly. **Options** contains attachments, skills, tools, workflows, environment grants, work style, and agent limits; slash commands remain available as shortcuts. An active session has persistent conversations for Root and its subagents: follow-ups continue the selected logical agent, older history is folded behind one control, and pending decisions on other agents stay visible above the conversation. Delete the selected session from its `•••` menu; confirmation is required before its history, agents, approvals, artifacts, and isolated worktrees are removed.

The TUI opens directly into a clean welcome banner and focused prompt ready to chat. Completed turns flow into native terminal scrollback so mouse scroll and text selection work naturally, while live progress, running agents, inline approvals, and overlays stay anchored above the composer. Press `Shift+Tab` to cycle approval mode (`contained` → `ask all` → `always approve`), `Ctrl+O` (or `/expand`) to expand or collapse live actions and tool/step traces, `Ctrl+D` twice to exit, `/clear` (or `/new`) for a fresh chat, `/history` to load earlier messages, and `/help` for shortcuts.

Use `/resume` (or `/tasks`) to search and switch durable sessions (`Tab` filters active-only tasks). Whenever a session spawns subagents, an **Agents** bar stays visible above the composer with each agent's live status, current action, and elapsed time; `/agents` opens the interactive hierarchy to inspect and switch conversations. Plain text addresses the current conversation's agent, whose name appears in the footer. `/root` or `Esc` from a subagent returns to Root. Drafts survive switching conversations and agent retries, and navigation leaves running tasks alone.

Pending decisions remain visible across views. `/decisions` opens approvals and questions; `o` opens the requesting agent. `/settings` groups model, workspace, access and capability controls. `/output` opens the full last command result, including long lists and login URLs. Subagent composers allow messages, images and model selection; task-wide permissions and capabilities remain with Root. Use `/new <task>`, `/plan <task>`, or `/code <task>` to create another session, `/cwd <path>` to choose its directory, and `/delete-session <session-id> confirm` to delete one.

The activity line shows the current tool, elapsed time, queued messages, and explicit completion or waiting states. After 15 seconds without new activity it shows the quiet interval; a dropped connection stops the working animation and reconnects with event replay. History is reconstructed from durable events, fetched in bounded pages as you scroll back.


Each Session persists a task contract and orchestration policy. `auto` begins with one Agent, plans when complexity warrants it, delegates only independent work, and requests independent review only when deterministic verification is insufficient. Electron can override planning, review, delegation, maximum depth, children per Agent, and total Agents per Session.

Every code agent receives its own git worktree when the workspace is a repository. `merge` applies a reviewed squash commit into a clean parent or session workspace; cleanup is explicit. Children can only narrow their parent’s tools, paths, hosts, secrets, and approval authority. `contained` automatically permits file writes only inside an active isolated worktree; commands, external effects, authority changes, workflow gates, and merges still require a decision. `strict` asks before every mutation, while `unrestricted` skips ordinary tool prompts. Plan approval is always explicit. Agent-controlled processes receive a sanitized environment; a Session can grant individual variable names without exposing the daemon's other credentials. Built-in shell commands run without network access inside a macOS filesystem sandbox by default; `tools.shell.sandbox: disabled` is an explicit unsafe compatibility option.

Images can be attached when creating a Session or in any later Root conversation turn. Electron exposes **Image** beside both composers; the TUI queues PNG, JPEG, GIF, or WebP files with `/attach <path>` and clears them with `/detach`. Saddlepoint validates the file signature, declared media type, and 20 MB size limit before persisting the image and sending it natively to a vision-capable route. On macOS, Dictate uses Apple Speech Recognition and Read aloud uses the system voice.

TUI settings match Electron Settings. `/settings` lists every section. Under **Accounts**, `/accounts` shows connection status and connects Claude or OpenRouter; `/default-model` persists the routing profile's default model and effort; `/routing-models` enables or disables whole providers, models, or individual efforts; `/auto-routing on|off` toggles Jev; and `/credential <name>` stores a hidden API key in macOS Keychain. Under **Skills & tools**, use `/skill new|edit|duplicate|delete`, `/try <tool> [json]`, `/mcp-add <name> <command> [args…]` or `<name> <url> [sse]`, `/mcp-reconnect <server>`, and `/local-tool <slug> <tool> <description>`. Under **Advanced**, `/config` edits the full configuration in `$VISUAL`/`$EDITOR` and validates it before reloading. `/eval-cancel <run-id>` stops an evaluation. Skill edits also open `$EDITOR`.

To make the Claude subscription the default, run `/login claude` if needed, then `/default-model` and choose a Claude model (subscription models are listed first), then `/auto-routing off`. Model pickers nest provider → model → effort: ←/→ fold groups, typing searches, Enter selects. In `/routing-models`, Space toggles the whole highlighted group and Enter saves; `[-]` means partly enabled. The saved default and role routes must stay enabled; change them before disabling their group. The saved pool uses exact configured routes and effort levels, excluding newly discovered models until selected. With Jev enabled, the default model is only the fallback when Jev is unsure.

Useful TUI commands include `/sessions`, `/session`, `/models`, `/model`, `/attach`, `/detach`, `/plan`, `/code`, `/research`, `/routing`, `/approvals`, `/secrets`, `/use-skills`, `/message`, `/steer`, `/pause`, `/resume`, `/cancel`, `/retry`, `/fork`, `/reassign`, `/merge`, `/cleanup`, `/approve`, `/deny`, `/answer`, `/providers`, `/skills`, `/mcp`, `/workflows`, `/workflow`, `/evals`, `/eval`, `/eval-runs`, and `/eval-run`. `/session <id-prefix>` selects which durable session the TUI controls. `/routing <profile>` selects the routing profile for new sessions; `/model <model-id-or-route>` selects the next task’s Root model or the selected agent’s next-turn model, including a Root override for `/eval <suite>`. `/approvals strict|contained|unrestricted` selects the policy for the next submission, and `/secrets NAME,NAME` controls explicit environment grants. `/attach <path>` queues an image for the next new Session or selected agent message. `@skill` autocomplete is the fastest way to attach one skill; `/skills` selects several, while `/use-skills skill-one,skill-two` remains a compatibility alias. `/yolo` remains a compatibility alias for one unrestricted code Session.

## Skills

Saddlepoint ships ten read-only skills: `blast-radius` for change-impact reviews, `benchmark-checklist` for performance evidence, `why` for design history, `create-verification-skill` and `maintain-verification-skill` for repeatable app verification, `create-formal-verification-skill` and `statechart` for bounded invariant checks and diagrams, `architect` for types and module boundaries, `ponytail` for the smallest complete coding solution, and `socratic-tutor` for structured learning through questions and spaced review. They appear in the skill picker and lazy discovery in every workspace. Built-ins update with the app; duplicate one into the workspace to customize it. Workspace and user skills with the same name take precedence over built-ins.

The bundled sources and Pstack attribution live in [`packages/core/skills`](./packages/core/skills). See [skill maintenance](./docs/skills.md) for the pinned upstream and update checks.

Saddlepoint discovers recursive `SKILL.md` files in `.saddlepoint/skills`, `skills`, `.agents/skills`, `.claude/skills`, and the user `.agents/skills` and `.claude/skills` directories. Earlier roots have precedence. Select discovered skills in Electron’s new-session composer or with the TUI’s `/use-skills` command. Standard `name`, `description`, `model`/`route`, and `allowed-tools` frontmatter is supported, plus harness metadata:

```yaml
---
name: security-review
description: Audit a change for security regressions.
saddlepoint:
  route: anthropic-reviewer
  role: reviewer
  tools: [filesystem.read, filesystem.list, git.diff]
  budget:
    maxTokens: 20000
---
Review the implementation and report concrete findings.
```

Skill tools are intersected with, and can never expand, the agent permission envelope.

## Workflows

Validated deterministic YAML workflows live in `.saddlepoint/workflows` or `workflows`. Steps are durably checkpointed, so a daemon restart resumes without repeating completed work. Supported primitives are phases, approval gates, agents, and parallel agent groups; templates can read `args` and prior `steps`.

```yaml
version: 1
id: review_change
description: Implement and independently review a requested change.
steps:
  - id: planning
    type: phase
    title: Planning {{args.request}}
  - id: implement
    type: agent
    role: coder
    task: Implement {{args.request}}
    skills: [coding]
  - id: review
    type: agent
    role: reviewer
    task: Review this implementation result: {{steps.implement}}
  - id: accept
    type: approval
    title: Accept the reviewed implementation?
output: "{{steps.review}}"
```

Start it from Electron’s composer or with `/workflow review_change {"request":"..."}`.

## Evaluations

Versioned YAML suites live in `.saddlepoint/evals` or `evals`. Each case snapshots its fixture directory into a fresh Git repository, starts an ordinary linked Session with no secret grants, and grades the resulting workspace or Root output. Supported deterministic graders cover session status, output text or regex, file existence/content, and argv-based command exit codes. Runs and trials are stored in SQLite and resume from their linked Session after a daemon restart.

Open **Evals** in Electron to run a suite, override its Root model, compare prior scores, inspect individual graders, or open a trial’s Session. In the TUI, use `/evals`, `/eval <suite>`, `/eval-runs [suite]`, and `/eval-run <run-id>`. The included [harness smoke suite](./evals/harness_smoke.yaml) is a minimal example. [Routing acceptance](./evals/routing_acceptance.yaml) covers routine, reasoning, and delegated assignments with deterministic outcome graders; compare its Auto runs against explicit-model runs for quality, tokens, cost and route decisions. Every run records fingerprints for the protocol, engine, prompts, tools, context policy, permissions, routing, workflows, skills, and suite catalog.

## MCP and built-in tools

Built-ins cover bounded file reads/listings, structured repository search, exact text replacement, guarded writes, sandboxed shell execution, git status/diff, public web fetch, and web search. Tool groups or exact tool names can be disabled in config. Providers initially receive at most twelve task-relevant tools; `list_tools` and `invoke_tool` provide lazy access to the rest. Oversized results become artifacts instead of filling model context. Mutating tool calls are recorded before execution with idempotency and side-effect metadata: committed calls replay their stored result, while an interrupted non-idempotent call fails closed rather than running twice.

MCP uses the v2 TypeScript client with automatic legacy/`2026-07-28` negotiation, durable cacheable catalogs, multi-round input handling, list-change invalidation, pagination, cancellation, and reconnect. Stdio and Streamable HTTP are preferred; SSE remains for compatibility. Remote servers can use environment-expanded headers or issuer-bound OAuth client credentials without placing secrets in config.

Sessions also expose provider-neutral durable context. Agents can record decisions, facts, progress, and structured handoffs, then recover them after retry, route reassignment, provider migration, or context reset. Events carry Session/Agent/tool/model trace identifiers and latency metadata; credential-shaped fields and bearer tokens are redacted before persistence.

## Persistence and packaging

SQLite state, events, artifacts, worktrees, the daemon discovery token, and generated config live under `.saddlepoint/` unless `SADDLEPOINT_HOME` is set. Discovery/config files are owner-only. The daemon binds to `127.0.0.1` by default and requires a random bearer token for snapshots, RPC, artifacts, and WebSockets.

Build an unsigned local arm64 app with:

```bash
pnpm package:mac
open release/mac-arm64/Saddlepoint.app
```

The packaged app includes the daemon and compiled Apple dictation helper; provider CLIs remain user-managed so subscription credentials stay in their official stores.

## Verify

```bash
pnpm typecheck
pnpm test
pnpm build
```

Real-provider integration tests in `packages/core/test/provider.integration.test.ts` are opt-in through their documented environment flags. The deterministic mock runtime exists only for tests and is never selected by production defaults.

Repository navigation and invariants are summarized in [AGENTS.md](./AGENTS.md) and [ARCHITECTURE.md](./ARCHITECTURE.md).
