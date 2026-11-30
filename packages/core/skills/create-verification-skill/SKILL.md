---
name: create-verification-skill
description: Create and exercise a reusable project verification skill that launches an isolated app, drives a real user journey, checks observable results, and preserves evidence. Use when a repository lacks a repeatable verification workflow.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/create-verification-skill/SKILL.md
---

# Create a verification skill

Inspect the repository's instructions, startup commands, public surfaces, existing test drivers, and isolation controls. Determine how to launch a usable instance from empty state, establish readiness and identity, drive it, observe the result, and shut it down. Prefer existing harnesses and supported interfaces. Ask only for prerequisites that the repository and connected tools cannot supply.

Write `verify-<app>/SKILL.md` in `.saddlepoint/skills` for a managed workspace skill, or in `skills` when the project tracks skills in version control. Include a precise name and description. Ground every command, route, selector, and prerequisite in this repository. Keep helpers beside the skill when they make a repeated operation reliable; document their invocation.

The generated workflow must cover:

- **Launch and identity:** exact commands, configuration, isolated ports and data directories, readiness, and a read-only check of the instance and build being driven. A health response alone does not prove that migrations or required data are ready.
- **Drive and evidence:** at least one concrete user journey through a supported UI, CLI, or API, with its prerequisites and observable end state. Capture both the action and result, including relevant stored effects. A mock provider may isolate an external dependency, but label that boundary and do not claim it verifies the real provider or an unexercised UI.
- **Feature coverage:** a small map of meaningful journeys, their entry points, expected results, and known prerequisites. Mark each as exercised or unverified. Keep substantial recipes in linked references instead of duplicating them.
- **Cleanup:** stop only owned processes and remove only scratch state created by the run. Preserve evidence outside the state being removed. Run cleanup after failed attempts too. Never drive or kill an existing user instance merely because its process name matches.

Follow the generated instructions end to end once, including cleanup and checking that evidence survives. Correct workflow defects and rerun the affected journey. Report product defects without weakening expected behavior. A workflow you cannot execute is a draft; name the missing prerequisite and the unverified steps. Verification is not authorization to deploy, publish, send messages, or change shared environments.

Record the verified build, commands, feature coverage, and evidence paths. Explain how to rerun it. When the app changes, compare the map with source and rerun affected journeys before updating the instructions; do not treat changed expectations as a fix for a regression.
