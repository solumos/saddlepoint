---
name: benchmark-checklist
description: Validate a measured speedup, regression, throughput, latency, or cost comparison before using it to make a decision. Check equivalent work, correctness, configuration, repeatability, and end-to-end relevance.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/benchmark-checklist/SKILL.md
---

# Benchmark checklist

Write down the claim, metric, unit, workload, and baseline before running. Read the measurement code to see what is timed, counted, awaited, and omitted.

- Confirm that the intended work completes inside the timed region and that its output is correct. Count failures, timeouts, retries, and skipped work. Fast rejection or an unconsumed result is not a speedup.
- Compare equivalent inputs, build modes, versions, cache states, concurrency, and resource limits. Use realistic settings for each option. Record machine load with platform-appropriate tools; alternate baseline and candidate runs when other workloads cannot be removed.
- For a decision, collect at least five runs per side when practical and report median and range. If the difference is within run-to-run variation, report no measurable difference. A requested ballpark may use one run, clearly labeled, after checking correctness and completed work. If costs or access prevent repetition, report the limited evidence rather than silently expanding the budget.
- Identify the bottleneck with a separate profiling run so instrumentation does not distort reported timing. Check the result against physical limits and the changed component's share of total time. A large improvement in a tiny component need not improve the user's wait.
- Measure the relevant end-to-end path alongside a microbenchmark. For model or harness comparisons, hold the task, graders, permissions, tools, and configuration constant; report completion quality and errors alongside latency, tokens, and cost. Retain the evaluation run IDs and harness fingerprints when available.

Lead with faster, slower, no measurable difference, or inconclusive. Include the unit, sample count, spread, configuration, and evidence of the limiting factor. Mark an unexplained result or an unequal comparison inconclusive. Keep raw runs and commands in an artifact or the existing evaluation record, and cite them from the report.
