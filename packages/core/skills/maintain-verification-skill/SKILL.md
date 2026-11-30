---
name: maintain-verification-skill
description: Audit a project's existing verification skill and feature map against current source and live behavior, then repair proven documentation or harness drift. Use when verification recipes become stale or the user requests a verification audit.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/maintain-verification-skill/SKILL.md
---

# Maintain a verification skill

Locate the project's verification skill in its tracked `skills` directory, managed `.saddlepoint/skills`, or discovered catalog. Read its launch instructions, feature map, helpers, and repository guidance. Use the target implied by the task; ask only when several plausible targets remain. If none exists, use `create-verification-skill` when creation is in scope, otherwise report the missing workflow.

Check that feature-map links resolve and that entries are neither duplicated nor orphaned. Trace each mapped feature to source entry points, expected user-visible behavior, and required setup. Compare recent relevant changes for missing coverage, citing concrete code before adding a feature. Merge overlapping live recipes to minimize setup while preserving each feature's observable result.

Follow the workflow's own isolation model and drive every feature in the audit scope. Confirm instance identity and readiness before driving; after an unexpected failure, recheck health and reset affected state or relaunch if health alone cannot establish a usable instance. Never attach to an unrelated user instance. Keep one owner of shared mutable test state; this skill does not require parallel agents.

Capture actions, results, and stored effects where relevant. Keep evidence outside disposable state and verify it survives cleanup. Stop only owned processes and remove only owned scratch residue, including after failed attempts. For a feature that cannot run, record the attempted route and specific prerequisite; source inspection alone does not count as live coverage.

Distinguish three cases:

- **Document drift:** intended behavior changed and source plus observation support updating the recipe or map.
- **Harness gap:** behavior works but the driver cannot reach or observe it; repair the helper and rerun the affected journey.
- **Product regression:** observed behavior violates the intended contract; preserve the finding and expected behavior. Do not edit the map to normalize a bug.

Keep maintenance edits within the verification skill and its owned helpers unless the user's task also authorizes product fixes. Re-drive changed instructions and helpers before calling them verified. For setup drift, make an evidence-based correction and retry the affected path; if it remains blocked, retain the evidence and name the unresolved prerequisite rather than retrying blindly.

Report source and live coverage, corrections, regressions, and remaining gaps. Call the audit clean only when all scoped features were inspected and exercised without needed corrections; call it changed when repairs were validated, and incomplete when required coverage remains unavailable. Publishing or opening a PR follows the task's authorization, not skill selection.
