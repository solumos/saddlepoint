# Execution plans

Every direct Session has a task contract with an objective and optional deliverables, non-goals, verification, and completion criteria. Its orchestration policy independently controls planning, review, delegation, depth, fan-out, and total Agents.

`auto` starts with one Agent. It asks for a concise plan only when task/contract signals indicate complexity, adds independent review only when deterministic verification is insufficient, and delegates only independent work whose benefit exceeds coordination cost. `always`/`allowed` and `never`/`disabled` provide explicit overrides.

Use a plan-profile Session when the user wants an approval gate before mutation. Use YAML workflows when the sequence, parallelism, models, approvals, and recovery checkpoints must be deterministic. Use Agent delegation for adaptive breadth, not tightly coupled implementation steps.

Product-visible delegation always goes through the in-session `spawn_agent` tool. A successful call creates a durable child Agent, emits `agent.created`, inherits or narrows the parent's permission envelope, consumes the Session's orchestration limits, and appears in client snapshots. Process-local or outer-runner workers are not Agents and must not be reported as durable Session delegation.

Root and child Agents can maintain their own durable ordered task list with `update_task_list` and inspect it with `get_task_list`. Finished items form an immutable prefix, at most one top unfinished item is `in_progress`, and later work remains `pending`. Completing or skipping the current item automatically takes the next item; reaching a terminal Agent state explicitly marks any remaining items skipped. Lists live in the persisted Agent document and every transition emits `agent.tasks`—there is no parallel checklist store.
