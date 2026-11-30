---
name: statechart
description: Check a bounded state-machine model and explain its transitions and counterexamples with a Mermaid statechart. Use for TLA+ results, protocol or lifecycle reviews, or showing how an event sequence violates an invariant.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/statechart/SKILL.md
---

# Statechart

Use an existing model and its results when supplied. Otherwise derive a small model from the requested behavior and source, recording how actions correspond to real operations. Name the invariants in the reader's language. Keep the model, configuration, raw checker output, and chart together in a task-owned evidence directory. This adaptation provides a workflow, not Pstack's automatic chart generator or a bundled Java/TLC installation.

## Check before interpreting

Discover the repository's checker and documented invocation. For TLA+, use an available TLC installation with the actual spec and configuration. Record its version, command, constants, constraints, fairness assumptions, search mode, and resource limits. Inspect completion and per-property results; a tool invocation returning output is not evidence of success. If no checker is available, label the diagram as an unchecked design sketch and identify the missing setup.

Give model actions distinct names so counterexamples identify meaningful transitions. Represent legitimate terminal states explicitly, for example with a terminal-only stuttering action, while retaining detection of unintended deadlocks. A self-loop does not establish progress: verify liveness separately under stated fairness assumptions. Do not disable deadlock checking merely to hide a failure.

Keep the original configuration and results. A checker may stop at its first violation; report which properties remain unexamined. If checking additional properties in separate runs, save each configuration and result and retain the original failure. Do not interpret a partial search, timeout, or smaller constrained model as a complete pass of the original model.

## Draw from evidence

Produce a Mermaid `stateDiagram-v2` using stable identifiers and readable labels. Derive arrows from observed transitions or source-backed design behavior, and distinguish checked transitions from illustrative ones. Label actions and meaningful guards in the reader's words. For a failure, preserve the ordered counterexample steps and link the raw trace. Call a path shortest only when the checker/search establishes that claim; otherwise call it the observed counterexample.

Group states only when the abstraction preserves the distinction being reviewed. Never merge states that violate different properties, or make a mixed safe/unsafe group look uniformly safe. Show hidden conditions that determine an arrow's destination. Keep counterexample steps intact, disclose omitted transitions, and label a trace-only diagram as such. For a large graph, show a focused path or separate diagrams rather than imply a partial chart is the entire reachable state space.

Show the Mermaid text and explain each violated rule and path briefly. Report reductions such as symmetry or state projections, explored bounds, unchecked properties, and omitted behavior. A passing bounded model is not proof of the implementation. Replay counterexamples against the real code where possible; until then, describe them as model findings. Retain evidence outside temporary state being cleaned up and give the command that reproduces the checker result.
