---
name: why
description: Recover the recorded rationale behind a design, dependency, threshold, or past change from commits, PRs, and linked decisions. Use for architectural history and tradeoffs; source code alone explains behavior, not author intent.
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/41e400932eca14f289e7db717a70455256b6d388/pstack/skills/why/SKILL.md
---

# Why

Locate the behavior in today's code, then trace its introduction and later revisions with focused history searches such as `git log -S`, `git log -G`, `git blame`, and `git show`. Follow relevant PR discussions, issues, and decision documents when available. Discover connected tools before assuming access to an external record.

Explain the original constraints, considered alternatives, and later changes in rationale. Cite commits, source locations, or linked discussions for each conclusion. Distinguish what an author explicitly recorded from your inference about the code. When the trail is missing or inaccessible, say what remains unknown; do not manufacture intent or treat a plausible story as a historical fact.

Keep the investigation read-only unless the user also requests a change. Summarize the answer at the level needed for the current decision, and record durable findings in Saddlepoint context when they will matter to continuing work.
