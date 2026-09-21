import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, McpManager, scaffoldLocalMcpTool, StateStore, ToolRegistry } from "../src/index.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("local MCP tool scaffolding", () => {
  it("creates a contained standard MCP server that is immediately discoverable", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-local-tool-"));
    temporaryDirectories.push(workspace);
    const scaffold = await scaffoldLocalMcpTool(workspace, {
      slug: "text-helper",
      toolName: "repeat_text",
      description: "Returns the supplied text.",
    });

    expect(scaffold.directory.startsWith(path.join(await realpath(workspace), ".saddlepoint", "tools"))).toBe(true);
    expect(await readFile(scaffold.entrypoint, "utf8")).toContain('const TOOL_NAME = "repeat_text"');

    const store = new StateStore(path.join(workspace, "state.sqlite"));
    const registry = new ToolRegistry();
    const manager = new McpManager(store);
    try {
      const initialized = await manager.initialize({
        ...DEFAULT_CONFIG,
        mcpServers: { "text-helper": scaffold.config },
      }, registry);
      expect(initialized).toEqual([{ server: "text-helper", tools: 1 }]);
      expect(registry.catalog().some((entry) => entry.definition.name === "mcp.text-helper.repeat_text")).toBe(true);
    } finally {
      await manager.close();
      store.close();
    }
  });

  it("rejects traversal and duplicate scaffold targets", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-local-tool-"));
    temporaryDirectories.push(workspace);
    await expect(scaffoldLocalMcpTool(workspace, {
      slug: "../outside",
      toolName: "unsafe",
      description: "Unsafe",
    })).rejects.toThrow("slug");
    await scaffoldLocalMcpTool(workspace, { slug: "safe", toolName: "safe", description: "Safe" });
    await expect(scaffoldLocalMcpTool(workspace, { slug: "safe", toolName: "safe", description: "Safe" })).rejects.toThrow();
  });
});
