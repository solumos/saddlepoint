import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CapabilityCatalogSchema } from "@saddlepoint/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCapabilityCatalog,
  DEFAULT_CONFIG,
  HarnessEngine,
  McpManager,
  SkillRegistry,
  StateStore,
  ToolRegistry,
  type SaddlepointConfig,
} from "../src/index.js";

const temporary: string[] = [];

const MOCK_CONFIG: SaddlepointConfig = {
  ...DEFAULT_CONFIG,
  routes: {
    "test-mock": {
      provider: "mock",
      runtime: "mock",
      model: "deterministic-test",
      capabilities: ["text", "tools", "structured_output"],
    },
  },
  profiles: {
    default: {
      defaultRoute: "test-mock",
      roles: {},
      allowedRoutes: ["test-mock"],
      allowDiscoveredModels: true,
      fallbacks: {},
      maxConcurrency: 1,
      budget: { maxTokens: 10_000 },
    },
  },
};

async function workspace(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-capabilities-"));
  temporary.push(directory);
  return directory;
}

async function waitForTerminal(store: StateStore, sessionId: string): Promise<void> {
  const started = Date.now();
  while (true) {
    const status = store.getSession(sessionId)?.status;
    if (status && ["completed", "failed", "cancelled"].includes(status)) return;
    if (Date.now() - started > 5_000) throw new Error("Timed out waiting for test session");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("capability catalog", () => {
  it("summarizes the live skill and built-in tool registries with filters and pagination", async () => {
    const directory = await workspace();
    const managedSkill = path.join(directory, ".saddlepoint", "skills", "catalog-test");
    const brokenSkill = path.join(directory, ".saddlepoint", "skills", "broken");
    await mkdir(managedSkill, { recursive: true });
    await mkdir(brokenSkill, { recursive: true });
    await writeFile(path.join(managedSkill, "SKILL.md"), "---\nname: catalog-test\ndescription: Catalog fixture\n---\nUse the fixture.\n");
    await writeFile(path.join(brokenSkill, "SKILL.md"), "---\nname: broken\n---\n");

    const store = new StateStore(path.join(directory, "state.sqlite"));
    const skills = new SkillRegistry({ homeDirectory: path.join(directory, "home") });
    const tools = new ToolRegistry();
    const mcp = new McpManager(store);
    const config: SaddlepointConfig = {
      ...MOCK_CONFIG,
      tools: { ...MOCK_CONFIG.tools, shell: { enabled: false, sandbox: "required" } },
      mcpServers: {
        offline: { transport: "stdio", command: process.execPath, args: [], env: {}, enabled: false, reconnect: false },
      },
    };
    await skills.load(directory);
    tools.configure(config.tools);

    const catalog = CapabilityCatalogSchema.parse(buildCapabilityCatalog(config, skills, tools, mcp, {
      query: "",
      includeDisabled: true,
      offset: 0,
      limit: 500,
    }));
    expect(catalog.skills).toContainEqual(expect.objectContaining({
      name: "catalog-test",
      source: "workspace",
      scope: "workspace",
      editable: true,
      active: true,
      slug: "catalog-test",
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(catalog.skillIssues).toContainEqual(expect.objectContaining({ source: "workspace", scope: "workspace" }));
    expect(catalog.skills.filter((skill) => skill.source === "builtin").map((skill) => skill.name).sort()).toEqual([
      "architect", "arena", "benchmark-checklist", "blast-radius", "create-formal-verification-skill", "create-verification-skill", "how", "maintain-verification-skill", "ponytail", "poteto-mode", "review-rigor", "socratic-tutor", "statechart", "why",
    ]);
    expect(catalog.tools).toContainEqual(expect.objectContaining({
      name: "filesystem.read",
      source: "builtin",
      enabled: true,
      risk: "read",
      mutating: false,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      inputSchema: expect.objectContaining({ type: "object" }),
    }));
    expect(catalog.tools).toContainEqual(expect.objectContaining({ name: "shell.exec", enabled: false, risk: "command" }));
    expect(catalog.mcpConnections).toEqual([expect.objectContaining({
      server: "offline",
      enabled: false,
      status: "disabled",
      catalog: { tools: 0, resources: 0, resourceTemplates: 0, prompts: 0 },
    })]);

    const firstPage = buildCapabilityCatalog(config, skills, tools, mcp, {
      query: "filesystem.", includeDisabled: true, offset: 0, limit: 1,
    });
    const secondPage = buildCapabilityCatalog(config, skills, tools, mcp, {
      query: "filesystem.", includeDisabled: true, offset: 1, limit: 1,
    });
    expect(firstPage.tools).toHaveLength(1);
    expect(firstPage.nextToolOffset).toBe(1);
    expect(firstPage.totalTools).toBeGreaterThan(1);
    expect(secondPage.tools[0]?.name).not.toBe(firstPage.tools[0]?.name);

    const enabledOnly = buildCapabilityCatalog(config, skills, tools, mcp, {
      query: "shell.exec", includeDisabled: false, offset: 0, limit: 10,
    });
    expect(enabledOnly).toMatchObject({ tools: [], totalTools: 0, mcpConnections: [] });
    await mcp.close();
    store.close();
  });

  it("reports connected MCP catalog state and MCP tool metadata from the guarded registry", async () => {
    const directory = await workspace();
    const store = new StateStore(path.join(directory, "state.sqlite"));
    const skills = new SkillRegistry({ homeDirectory: path.join(directory, "home") });
    const tools = new ToolRegistry();
    const mcp = new McpManager(store);
    const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-server.mjs");
    const config: SaddlepointConfig = {
      ...MOCK_CONFIG,
      mcpServers: {
        fixture: { transport: "stdio", command: process.execPath, args: [fixture], env: {}, enabled: true, reconnect: false },
      },
    };
    await skills.load(directory);
    tools.configure(config.tools);
    await mcp.initialize(config, tools);

    const catalog = buildCapabilityCatalog(config, skills, tools, mcp, {
      query: "fixture", includeDisabled: true, offset: 0, limit: 20,
    });
    expect(catalog.tools).toContainEqual(expect.objectContaining({
      name: "mcp.fixture.echo",
      source: "mcp",
      mcpServer: "fixture",
      enabled: true,
      risk: "read",
      externalSideEffect: false,
      inputSchema: expect.objectContaining({ type: "object" }),
    }));
    expect(catalog.mcpConnections).toEqual([expect.objectContaining({
      server: "fixture",
      transport: "stdio",
      enabled: true,
      status: "connected",
      attempts: 1,
      protocolEra: "legacy",
      catalog: { tools: 1, resources: 0, resourceTemplates: 0, prompts: 0 },
    })]);
    await mcp.close();
    store.close();
  });

  it("persists explicit tool selections and only narrows the profile permission envelope", async () => {
    const directory = await workspace();
    const store = new StateStore(path.join(directory, "state.sqlite"));
    const engine = new HarnessEngine(MOCK_CONFIG, store, directory);
    await engine.initialize(directory);

    const session = await engine.createSession({
      prompt: "Use only the selected read tool",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      tools: ["filesystem.read"],
    });
    expect(session.selectedTools).toEqual(["filesystem.read"]);
    expect(session.permission.tools).toEqual(["filesystem.read"]);
    expect(store.getAgent(session.rootAgentId!)?.permission.tools).toEqual(["filesystem.read"]);

    const count = store.listSessions().length;
    await expect(engine.createSession({
      prompt: "Do not expand permissions",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      tools: ["shell.exec"],
    })).rejects.toThrow("unavailable in general mode");
    await expect(engine.createSession({
      prompt: "Reject unknown tools",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      tools: ["missing.tool"],
    })).rejects.toThrow("Unknown or disabled tool");
    expect(store.listSessions()).toHaveLength(count);

    await waitForTerminal(store, session.id);
    engine.shutdown();
    store.close();
  });
});
