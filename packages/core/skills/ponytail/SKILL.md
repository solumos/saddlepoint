---
name: ponytail
description: Solve coding tasks with the smallest complete change, reusing existing code and avoiding speculative abstractions and dependencies. Use when implementing, fixing, refactoring, or reviewing code, especially when the user asks for simplicity, YAGNI, or less complexity.
license: MIT
metadata:
  upstream: https://github.com/DietrichGebert/ponytail/blob/ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10/skills/ponytail/SKILL.md
---

# Ponytail

Minimize the code needed to finish the whole task. Read the affected flow before choosing the solution: callers, contracts, configuration, tests, and persisted data can make a tiny local edit incomplete. For bugs, trace callers and fix the shared cause where appropriate.

Choose the first approach that meets the requirements:

1. Omit speculative features and flexibility nobody requested.
2. Reuse the project's existing component, helper, service, or convention.
3. Use a standard-library or native platform capability that fits the project.
4. Use an installed dependency before introducing another one.
5. Write the smallest clear implementation when existing tools do not suffice.

Keep the codebase's architectural boundaries. Avoid wrappers, configuration, and abstractions with no present use; do not compress readable code into clever one-liners. When equally simple options exist, prefer the one that handles real edge cases. Explain a deliberate shortcut's limit and the condition for replacing it where future maintainers need that information.

Simplicity does not remove requested behavior, validation, security, accessibility, data-loss protection, or durable recovery guarantees. Complete affected callers and fixtures. Run repository-required checks and use the smallest meaningful verification for changed behavior; do not add tests that merely repeat the implementation.

Apply this approach to the current coding task. If the user specifies a level, `lite` suggests a simpler alternative while completing the request, `full` uses the smallest complete solution, and `ultra` also challenges unnecessary scope without silently dropping requirements. Default to `full`; stop when asked. Skill selection does not authorize external actions or change tools, routing, permissions, or delegation.

Report the result and relevant verification concisely. Mention material limitations or deferred work when useful; provide the detail the user requests.
