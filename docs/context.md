# Context

The event log is the recoverable history; a provider context window is only a view. `get_context` returns a bounded provider-neutral snapshot: task contract, orchestration policy, Agent summaries, durable records, approvals, artifacts, and recent event summaries.

Agents use `record_context` for decisions, verified facts, and progress, and `create_handoff` for a summary, decisions, facts, open work, target, and artifact references. Records persist across retries, provider changes, daemon restarts, and clean context resets. Later Root attempts and children receive a compact context map in their system prompt and can retrieve more just in time.

Do not copy raw tool logs into durable context. Store large output as an artifact and record only the verified conclusion and reference.
