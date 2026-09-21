# Evaluations

Evaluation suites are versioned YAML in `.saddlepoint/evals` or `evals`. Each case snapshots its fixture into an isolated Git workspace and creates an ordinary linked evaluation Session without secret grants.

Prefer deterministic end-state graders: Session status, output text/regex, file existence/content, and argv command exit. A grader should inspect the resulting environment rather than an expected tool trajectory. Every run stores score, usage, errors, linked Sessions, and hashes for protocol, engine, prompts, tools, context, permissions, routing, workflows, skills, orchestration, MCP, and the suite catalog.

When changing harness behavior, state the expected improvement, add or select representative cases, compare runs across relevant routes, and retain the change only when the result and traces support it.

`routing_acceptance` supplies routine, reasoning, and delegated prompts with deterministic output graders. Run it with Auto and explicit route overrides to compare end-state scores, total usage, latency, and `agent.route` adjudication traces. Routing fingerprints include the policy version, Jev settings, provider metadata and available model/effort catalog. `adjudication.test.ts` uses fixed Jev answers and controlled provider calls to verify policy, boundaries and recovery independently of live judgment quality. The initial 0.6 selection-confidence floor requires calibration against representative live outcomes.
