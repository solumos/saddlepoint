import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultPermissions } from "../src/permissions.js";
import { ToolRegistry } from "../src/tools.js";

describe("filesystem.glob and repository.search fallback", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("finds nested files via filesystem.glob and skips .git and node_modules", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-glob-"));
    dirs.push(workspace);
    await mkdir(path.join(workspace, "src", "nested"), { recursive: true });
    await mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(workspace, ".git"), { recursive: true });
    await writeFile(path.join(workspace, "src", "app.ts"), "export const answer = 42;\n");
    await writeFile(path.join(workspace, "src", "nested", "util.ts"), "export const util = true;\n");
    await writeFile(path.join(workspace, "node_modules", "pkg", "index.ts"), "ignored\n");
    await writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");

    const tools = new ToolRegistry();
    const permission = defaultPermissions("code", workspace);
    const context = { workspace, permission, signal: new AbortController().signal };

    const globbed = await tools.execute("filesystem.glob", { pattern: "**/*.ts" }, context) as { files: string[] };
    expect(globbed.files).toEqual(["src/app.ts", "src/nested/util.ts"]);

    const searched = await tools.execute("repository.search", { query: "answer = 42", glob: "*.ts" }, context) as { matches: Array<{ path: string; line: number; text: string }> };
    expect(searched.matches).toEqual([
      expect.objectContaining({ path: "src/app.ts", line: 1, text: "export const answer = 42;" }),
    ]);
  });
});
