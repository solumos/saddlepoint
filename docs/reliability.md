# Reliability

SQLite stores Sessions, Agents, approvals, artifacts, workflow checkpoints, evals, tool calls, structured context, traces, and MCP response cache data. Provider checkpoints are attached to Agents. Startup repairs stale approvals, resumes supported provider/workflow state, and fails unrecoverable calls explicitly.

Every tool call is keyed by Agent and provider call ID with a normalized input hash. A committed result is replayed without execution. A recovered idempotent call may run again; a recovered non-idempotent executing call is marked ambiguous and never replayed.

Routing fallback is permitted only before a mutating effect. Session and Agent token, cost, and duration budgets are opt-in and enforced around provider calls when configured. The default profile has no lifetime token cap; usage is still recorded across follow-ups and delegated work. Orchestration limits cap depth, children per Agent, total Agents, concurrency, and workflow fan-out.

Large tool results become content-addressed artifacts with only a preview and reference returned to the model. File reads, listings, repository search, shell output, web fetches, and catalogs are bounded and paginated.

Automatic pre-flight decisions and pending user messages are persisted on Agent documents. User messages execute FIFO at provider-turn boundaries. Each completed turn commits its response, usage, and completion marker in one SQLite transaction before the next queued input is consumed. Compatible checkpoints preserve provider context; provider/model/account or tool-envelope changes rebuild a bounded conversation from the durable event log. Jev usage is charged as each response arrives, including responses whose judgment is rejected.

Runtime identifiers in persisted route snapshots remain readable when an adapter is removed. Configuration and runtime dispatch reject unsupported identifiers; they never reinterpret an old runtime as an API route. Select a supported model for new work or follow-ups.
