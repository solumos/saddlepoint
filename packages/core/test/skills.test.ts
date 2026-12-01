import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SkillDocumentSchema } from "@saddlepoint/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SkillConflictError, SkillRegistry, skillContentDigest } from "../src/skills.js";

const source = (name: string, body: string, description = `${name} description`): string => `---
name: ${name}
description: ${description}
saddlepoint:
  tools: [filesystem.read]
---
${body}
`;

describe("managed workspace skills", () => {
  let temporaryRoot: string;
  let workspace: string;
  let homeDirectory: string;

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-skills-"));
    workspace = path.join(temporaryRoot, "workspace");
    homeDirectory = path.join(temporaryRoot, "home");
    await mkdir(workspace);
    await mkdir(homeDirectory);
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("ships readable built-in skills in an empty workspace without writing to it", async () => {
    const registry = new SkillRegistry({ homeDirectory });
    await registry.load(workspace);
    expect(registry.issues()).toEqual([]);
    expect(await readdir(workspace)).toEqual([]);
    const bundled = registry.summaries({ query: "builtin", includeShadowed: false });
    expect(bundled.map((skill) => skill.name)).toEqual([
      "architect", "arena", "benchmark-checklist", "blast-radius", "create-formal-verification-skill", "create-verification-skill", "how", "maintain-verification-skill", "ponytail", "poteto-mode", "review-rigor", "socratic-tutor", "statechart", "why",
    ]);
    for (const skill of bundled) {
      const document = SkillDocumentSchema.parse(registry.read(skill.path));
      expect(document).toMatchObject({ source: "builtin", scope: "global", editable: false, active: true, precedence: 6 });
      expect(document.digest).toBe(skillContentDigest(await readFile(skill.path, "utf8")));
      expect(registry.validate(document.content, document.name).valid).toBe(true);
      await expect(registry.update(document.name, source(document.name, "Overwrite."), document.digest)).rejects.toThrow();
      await expect(registry.delete(document.name, document.digest)).rejects.toThrow();
      expect(await readFile(skill.path, "utf8")).toBe(document.content);
    }
  });

  it("lets personal and managed copies override a built-in and restores it when removed", async () => {
    const personal = path.join(homeDirectory, ".agents", "skills", "why");
    await mkdir(personal, { recursive: true });
    await writeFile(path.join(personal, "SKILL.md"), source("why", "Personal rationale workflow."));
    const registry = new SkillRegistry({ homeDirectory });
    await registry.load(workspace);
    expect(registry.get("why")?.body).toBe("Personal rationale workflow.");
    const bundled = registry.list().find((skill) => skill.name === "why" && skill.source === "builtin")!;
    expect(bundled.active).toBe(false);
    const copy = await registry.duplicate(bundled.path, "why", "why", bundled.digest);
    expect(copy).toMatchObject({ source: "workspace", editable: true, active: true });
    expect(registry.get("why")?.path).toBe(copy.path);
    await registry.delete("why", copy.digest);
    expect(registry.get("why")?.body).toBe("Personal rationale workflow.");
    await rm(personal, { recursive: true });
    await registry.load(workspace);
    expect(registry.get("why")).toMatchObject({ source: "builtin", active: true, digest: bundled.digest });
  });

  it("creates, reads, updates, lists, and deletes canonical SKILL.md documents with digest concurrency", async () => {
    const registry = new SkillRegistry({ homeDirectory });
    await registry.load(workspace);
    const initialContent = source("focused-review", "Review the change carefully.");

    const created = await registry.create("focused-review", initialContent);
    expect(created).toMatchObject({
      name: "focused-review",
      slug: "focused-review",
      source: "workspace",
      scope: "workspace",
      editable: true,
      active: true,
      precedence: 0,
      content: initialContent,
    });
    expect(created.path).toBe(path.join(await realpath(workspace), ".saddlepoint", "skills", "focused-review", "SKILL.md"));
    expect(created.digest).toBe(skillContentDigest(initialContent));
    expect(registry.read(created.path)).toEqual(created);
    expect(registry.summaries({ query: "focused", includeShadowed: true })).toHaveLength(1);

    const externallyEdited = source("focused-review", "An external editor changed these instructions.");
    const updatedContent = source("focused-review", "Review the updated change carefully.");
    await writeFile(created.path, externallyEdited);
    await expect(registry.update("focused-review", updatedContent, created.digest))
      .rejects.toBeInstanceOf(SkillConflictError);
    expect(await readFile(created.path, "utf8")).toBe(externallyEdited);

    const updated = await registry.update("focused-review", updatedContent, skillContentDigest(externallyEdited));
    expect(updated.digest).toBe(skillContentDigest(updatedContent));
    expect(registry.get("focused-review")?.body).toBe("Review the updated change carefully.");
    expect((await readdir(path.dirname(updated.path))).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);

    await expect(registry.delete("focused-review", created.digest)).rejects.toBeInstanceOf(SkillConflictError);
    const deleted = await registry.delete("focused-review", updated.digest);
    expect(deleted).toEqual({ deleted: true, path: updated.path, digest: updated.digest });
    expect(registry.get("focused-review")).toBeUndefined();
    await expect(readFile(updated.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps imported skills read-only and reports deterministic source precedence for shadowed names", async () => {
    const workspaceShared = path.join(workspace, ".agents", "skills", "workspace-copy");
    const globalShared = path.join(homeDirectory, ".agents", "skills", "global-copy");
    await mkdir(workspaceShared, { recursive: true });
    await mkdir(globalShared, { recursive: true });
    await writeFile(path.join(workspaceShared, "SKILL.md"), source("shared", "Workspace shared instructions."));
    await writeFile(path.join(globalShared, "SKILL.md"), source("shared", "Global shared instructions."));

    const registry = new SkillRegistry({ homeDirectory });
    await registry.load(workspace);
    const initial = registry.summaries({ query: "shared", includeShadowed: true });
    expect(initial).toHaveLength(2);
    expect(initial[0]).toMatchObject({ source: "shared", scope: "workspace", editable: false, precedence: 2, active: true });
    expect(initial[1]).toMatchObject({ source: "shared", scope: "global", editable: false, precedence: 4, active: false });
    expect(registry.get("shared")?.body).toBe("Workspace shared instructions.");

    const global = initial[1]!;
    expect(registry.read(global.path).content).toContain("Global shared instructions.");
    const duplicated = await registry.duplicate(global.path, "global-copy", "global-copy", global.digest);
    expect(duplicated).toMatchObject({ name: "global-copy", slug: "global-copy", source: "workspace", editable: true, precedence: 0 });
    expect(duplicated.content).toContain("Global shared instructions.");

    const managed = await registry.create("managed-shared", source("shared", "Managed instructions."));
    const afterCreate = registry.summaries({ query: "", includeShadowed: true }).filter((skill) => skill.name === "shared");
    expect(afterCreate).toHaveLength(3);
    expect(afterCreate[0]).toMatchObject({ path: managed.path, active: true, precedence: 0 });
    expect(afterCreate.slice(1).every((skill) => !skill.active)).toBe(true);
    expect(registry.get("shared")?.body).toBe("Managed instructions.");
  });

  it("returns parser issues inline and reloads the registry immediately after a repair", async () => {
    const invalidContent = "---\nname: broken\nThis frontmatter never closes.";
    const directory = path.join(workspace, ".saddlepoint", "skills", "broken");
    const skillPath = path.join(directory, "SKILL.md");
    await mkdir(directory, { recursive: true });
    await writeFile(skillPath, invalidContent);

    const registry = new SkillRegistry({ homeDirectory });
    await registry.load(workspace);
    expect(registry.issues()).toEqual([expect.objectContaining({
      path: path.join(await realpath(workspace), ".saddlepoint", "skills", "broken", "SKILL.md"),
      error: expect.stringContaining("closing '---'"),
      source: "workspace",
      scope: "workspace",
    })]);
    expect(registry.validate("", "broken")).toMatchObject({ valid: false, issues: [expect.objectContaining({ error: "Skill body is empty" })] });
    expect(registry.validate(invalidContent, "broken")).toMatchObject({ valid: false, issues: [expect.any(Object)] });

    const repaired = await registry.update("broken", source("broken", "Use the repaired instructions."), skillContentDigest(invalidContent));
    expect(repaired.name).toBe("broken");
    expect(registry.issues()).toEqual([]);
    expect(registry.get("broken")?.body).toBe("Use the repaired instructions.");
  });

  it("rejects traversal slugs and symlinked managed roots without touching the external target", async () => {
    const outside = path.join(temporaryRoot, "outside");
    await mkdir(path.join(outside, "skills"), { recursive: true });
    await symlink(outside, path.join(workspace, ".saddlepoint"));

    const registry = new SkillRegistry({ homeDirectory });
    await registry.load(workspace);
    expect(registry.issues()).toEqual([expect.objectContaining({ error: expect.stringContaining("not a real directory") })]);
    expect(registry.validate(source("escape", "Do not escape."), "../escape").valid).toBe(false);
    await expect(registry.create("escape", source("escape", "Do not escape.")))
      .rejects.toThrow("not a real directory");
    expect(await readdir(path.join(outside, "skills"))).toEqual([]);
  });

  it("supports disabling individual skills, muting entire sources, and mounting extraDirs", async () => {
    const claudeDir = path.join(homeDirectory, ".claude", "skills", "claude-helper");
    const extraLib = path.join(temporaryRoot, "team-skills");
    const extraSkill = path.join(extraLib, "custom-audit");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(extraSkill, { recursive: true });
    await writeFile(path.join(claudeDir, "SKILL.md"), source("claude-helper", "External Claude skill."));
    await writeFile(path.join(extraSkill, "SKILL.md"), source("custom-audit", "Team audit playbook."));

    const registry = new SkillRegistry({
      homeDirectory,
      policy: { disabled: ["socratic-tutor"], disabledSources: ["claude"], extraDirs: [extraLib] },
    });
    await registry.load(workspace);

    expect(registry.get("custom-audit")?.body).toBe("Team audit playbook.");
    expect(registry.get("claude-helper")).toBeUndefined();
    expect(registry.get("socratic-tutor")).toBeUndefined();
    expect(registry.get("poteto-mode")?.source).toBe("builtin");
    // Muted skills remain inspectable when includeShadowed is true so users can re-enable them.
    const all = registry.summaries({ query: "", includeShadowed: true });
    expect(all.find((item) => item.name === "claude-helper")?.active).toBe(false);
    expect(all.find((item) => item.name === "socratic-tutor")?.active).toBe(false);
  });

  it("discovers ~/.codex and ~/.cursor skills as model-agnostic without pinning vendor frontmatter.model", async () => {
    const codexSkill = path.join(homeDirectory, ".codex", "skills", "custom-codex");
    const codexSystem = path.join(homeDirectory, ".codex", "skills", ".system", "internal");
    const cursorSkill = path.join(homeDirectory, ".cursor", "skills", "cursor-helper");
    await mkdir(codexSkill, { recursive: true });
    await mkdir(codexSystem, { recursive: true });
    await mkdir(cursorSkill, { recursive: true });
    await writeFile(path.join(codexSkill, "SKILL.md"), `---\nname: custom-codex\ndescription: Imported skill\nmodel: gpt-5-codex\nallowed-tools: Read, Bash\n---\nModel-agnostic workflow.\n`);
    await writeFile(path.join(codexSystem, "SKILL.md"), source("internal", "Should be skipped."));
    await writeFile(path.join(cursorSkill, "SKILL.md"), source("cursor-helper", "Cursor skill body."));

    const registry = new SkillRegistry({ homeDirectory });
    await registry.load(workspace);

    const importedCodex = registry.get("custom-codex");
    expect(importedCodex?.source).toBe("codex");
    expect(importedCodex?.saddlepoint.route).toBeUndefined();
    expect(importedCodex?.saddlepoint.tools).toBeUndefined();
    expect(registry.get("internal")).toBeUndefined();
    expect(registry.get("cursor-helper")?.source).toBe("cursor");
  });
});
