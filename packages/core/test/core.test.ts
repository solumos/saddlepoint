import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Session } from "@saddlepoint/protocol";
import {
  DEFAULT_CONFIG,
  credentialDirectories,
  loadConfig,
  runtimeFor,
  HarnessEngine,
  StateStore,
  WorkflowRunner,
  buildModelRouteCatalog,
  defaultPermissions,
  isNarrowerPermission,
  parseRouteDirectives,
  modelRouteId,
  providerTemplateRoute,
  recoverModelRoute,
  ProviderToolNameMap,
  resolveRoute,
  ToolRegistry,
  McpManager,
  SaddlepointConfigSchema,
  WorktreeManager,
  agentProcessEnvironment,
} from "../src/index.js";

const TEST_CONFIG = {
  ...DEFAULT_CONFIG,
  tools: { ...DEFAULT_CONFIG.tools, shell: { enabled: true, sandbox: "disabled" as const } },
  routes: {
    "test-mock": {
      provider: "mock" as const,
      runtime: "mock" as const,
      model: "deterministic-test",
      capabilities: ["text", "vision", "tools", "structured_output"] as const,
    },
  },
  profiles: {
    default: {
      defaultRoute: "test-mock",
      roles: {},
      allowedRoutes: ["test-mock"],
      allowDiscoveredModels: true,
      fallbacks: {},
      maxConcurrency: 4,
      budget: { maxTokens: 100_000 },
    },
  },
};

const temporary: string[] = [];
const PNG_PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z2S8AAAAASUVORK5CYII=", "base64");

async function fixture(): Promise<{ directory: string; store: StateStore; engine: HarnessEngine }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-test-"));
  temporary.push(directory);
  const store = new StateStore(path.join(directory, "state.sqlite"));
  const engine = new HarnessEngine(TEST_CONFIG, store, directory);
  await engine.initialize(directory);
  return { directory, store, engine };
}

async function waitFor(store: StateStore, predicate: (sessions: Session[]) => boolean, timeout = 5_000): Promise<void> {
  const started = Date.now();
  while (!predicate(store.listSessions())) {
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("routing", () => {
  it("rejects unsupported runtimes rather than silently selecting a provider API", () => {
    for (const runtime of ["retired-adapter", "claude", "mock"]) {
      const route = { ...DEFAULT_CONFIG.routes["astra-high"]!, runtime };
      expect(() => runtimeFor(route)).toThrow("No runtime for");
      expect(() => SaddlepointConfigSchema.parse({ ...DEFAULT_CONFIG, routes: { ...DEFAULT_CONFIG.routes, unavailable: route } })).toThrow("cannot use runtime");
    }
    expect(runtimeFor(DEFAULT_CONFIG.routes["astra-high"]!).kind).toBe("api");
  });

  it("loads the documented example with only supported routes", async () => {
    const example = fileURLToPath(new URL("../../../saddlepoint.example.yaml", import.meta.url));
    const { config } = await loadConfig(process.cwd(), example);
    expect(config.routes[config.profiles.default!.defaultRoute]?.runtime).toBe("api");
    for (const route of Object.values(config.routes)) expect(() => runtimeFor(route)).not.toThrow();
  });

  it("offers every supported Astra reasoning level with Astra High as the default", () => {
    expect(DEFAULT_CONFIG.profiles.default?.defaultRoute).toBe("astra-high");
    for (const reasoning of ["low", "medium", "high", "xhigh", "max"] as const) {
      const route = `astra-${reasoning}`;
      expect(DEFAULT_CONFIG.profiles.default?.allowedRoutes).toContain(route);
      expect(DEFAULT_CONFIG.routes[route]).toMatchObject({ provider: "openai", runtime: "api", auth: "openai-api", model: "gpt-6-astra", reasoning });
    }
  });

  it("labels configured thinking levels instead of the provider default", () => {
    const { catalog } = buildModelRouteCatalog(DEFAULT_CONFIG, {
      accounts: [], checkedAt: "now",
      models: [{ provider: "openai", runtime: "api", id: "gpt-6-astra", displayName: "Astra", description: "", isDefault: true, hidden: false,
        reasoning: ["low", "medium", "high", "xhigh", "max"], inputModalities: ["text"], detail: { defaultReasoningEffort: "medium" } }],
    });
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(catalog.routes.find((route) => route.route === `astra-${effort}`)?.routingMetadata?.defaultReasoning).toBe(effort);
    }
  });

  it("parses prompt directives and applies explicit precedence", () => {
    const parsed = parseRouteDirectives("/route root=test-mock reviewer=other\nDo the work");
    expect(parsed.prompt).toBe("Do the work");
    expect(parsed.overrides).toEqual({ root: "test-mock", reviewer: "other" });
    const decision = resolveRoute(TEST_CONFIG, { profile: "default", role: "root", promptOverrides: parsed.overrides });
    expect(decision).toMatchObject({ selected: "test-mock", source: "prompt" });
  });

  it("enforces least-privilege child permissions", () => {
    const parent = defaultPermissions("code", "/tmp/project", true);
    const child = { ...parent, tools: ["filesystem.read"], writePaths: [], approvalMode: "strict" as const, yolo: false };
    expect(isNarrowerPermission(child, parent)).toBe(true);
    expect(isNarrowerPermission({ ...child, networkHosts: ["unapproved.example"] }, { ...parent, networkHosts: [] })).toBe(false);
  });

  it("rejects invalid provider runtimes and dangling profile routes", () => {
    expect(() => SaddlepointConfigSchema.parse({
      version: 1,
      routes: { broken: { provider: "openai", runtime: "claude", model: "wrong", capabilities: ["text"] } },
      profiles: { default: { defaultRoute: "missing", allowedRoutes: ["missing"] } },
    })).toThrow();
  });

  it("materializes every discovered model as an executable route under its allowed template", () => {
    const snapshot = {
      accounts: [],
      models: [
        { provider: "mock" as const, runtime: "mock" as const, id: "deterministic-test", displayName: "Default mock", description: "", isDefault: true, hidden: false, reasoning: [], inputModalities: ["text"], detail: {} },
        { provider: "mock" as const, runtime: "mock" as const, id: "alternate/model", displayName: "Alternate mock", description: "", isDefault: false, hidden: false, reasoning: ["high"], inputModalities: ["text", "image"], detail: {} },
        { provider: "mock" as const, runtime: "mock" as const, id: "hidden-model", displayName: "Hidden mock", description: "", isDefault: false, hidden: true, reasoning: [], inputModalities: ["text"], detail: {} },
      ],
      checkedAt: "2026-08-24T00:00:00.000Z",
    };
    const materialized = buildModelRouteCatalog(TEST_CONFIG, snapshot);
    const alternate = modelRouteId("test-mock", "alternate/model");

    expect(materialized.catalog.routes).toHaveLength(3);
    expect(materialized.catalog.routes.find((entry) => entry.route === alternate)).toMatchObject({
      templateRoute: "test-mock",
      source: "discovered",
      model: "alternate/model",
      displayName: "Alternate mock",
    });
    expect(materialized.dynamicRoutes[alternate]).toMatchObject({ model: "alternate/model", provider: "mock", runtime: "mock" });
    expect(recoverModelRoute(TEST_CONFIG, alternate)).toMatchObject({ model: "alternate/model", provider: "mock", runtime: "mock" });
    expect(resolveRoute(TEST_CONFIG, { profile: "default", role: "root", promptOverrides: { root: alternate } }, materialized.dynamicRoutes)).toMatchObject({ selected: alternate, source: "prompt" });
    expect(() => resolveRoute({ ...TEST_CONFIG, profiles: { default: { ...TEST_CONFIG.profiles.default, allowedRoutes: ["not-this-template"] } } }, { profile: "default", role: "root", promptOverrides: { root: alternate } }, materialized.dynamicRoutes)).toThrow("outside profile allowlist");
  });

  it("makes authenticated provider models routable without a preconfigured provider template", () => {
    const snapshot = {
      accounts: [{
        id: "anthropic:claude",
        provider: "anthropic" as const,
        runtime: "claude" as const,
        authenticated: true,
        authMethod: "subscription",
        label: "Claude",
        detail: {},
        error: null,
      }],
      models: [{
        provider: "anthropic" as const,
        runtime: "claude" as const,
        id: "claude-new",
        displayName: "Claude New",
        description: "",
        isDefault: true,
        hidden: false,
        reasoning: ["high"],
        inputModalities: ["text", "image"],
        detail: {},
      }],
      checkedAt: "2026-08-25T00:00:00.000Z",
    };
    const materialized = buildModelRouteCatalog(TEST_CONFIG, snapshot);
    const route = modelRouteId(providerTemplateRoute("anthropic", "claude"), "claude-new");

    expect(materialized.catalog.routes.find((entry) => entry.route === route)).toMatchObject({
      provider: "anthropic",
      runtime: "claude",
      model: "claude-new",
      source: "discovered",
    });
    expect(resolveRoute(TEST_CONFIG, { profile: "default", role: "root", promptOverrides: { root: route } }, materialized.dynamicRoutes)).toMatchObject({ selected: route });
    expect(() => resolveRoute({
      ...TEST_CONFIG,
      profiles: { default: { ...TEST_CONFIG.profiles.default, allowDiscoveredModels: false } },
    }, { profile: "default", role: "root", promptOverrides: { root: route } }, materialized.dynamicRoutes)).toThrow("outside profile allowlist");
  });

  it("materializes OpenRouter models with their default credential and advertised capabilities", () => {
    const snapshot = {
      accounts: [{
        id: "openrouter:openrouter-api:api",
        provider: "openrouter" as const,
        runtime: "api" as const,
        authenticated: true,
        authMethod: "keychain-or-environment",
        label: "openrouter-api",
        detail: { authName: "openrouter-api" },
        error: null,
      }],
      models: [{
        provider: "openrouter" as const,
        runtime: "api" as const,
        id: "vendor/text-only",
        displayName: "Text only",
        description: "Does not support tools or images",
        isDefault: false,
        hidden: false,
        reasoning: [],
        inputModalities: ["text"],
        detail: {
          templateRoute: providerTemplateRoute("openrouter", "api"),
          authName: "openrouter-api",
          baseUrl: "https://openrouter.ai/api/v1",
          supportedParameters: ["temperature", "max_tokens"],
        },
      }, {
        provider: "openrouter" as const,
        runtime: "api" as const,
        id: "vendor/agent",
        displayName: "Agent model",
        description: "Supports tools, images, and structured output",
        isDefault: false,
        hidden: false,
        reasoning: ["low", "medium", "high"],
        inputModalities: ["text", "image"],
        detail: {
          templateRoute: providerTemplateRoute("openrouter", "api"),
          authName: "openrouter-api",
          baseUrl: "https://openrouter.ai/api/v1",
          supportedParameters: ["tools", "reasoning", "structured_outputs"],
        },
      }],
      checkedAt: "2026-08-26T00:00:00.000Z",
    };

    const materialized = buildModelRouteCatalog(TEST_CONFIG, snapshot);
    const textRoute = modelRouteId(providerTemplateRoute("openrouter", "api"), "vendor/text-only");
    const agentRoute = modelRouteId(providerTemplateRoute("openrouter", "api"), "vendor/agent");

    expect(materialized.dynamicRoutes[textRoute]).toMatchObject({
      provider: "openrouter",
      runtime: "api",
      model: "vendor/text-only",
      auth: "openrouter-api",
      baseUrl: "https://openrouter.ai/api/v1",
      capabilities: ["text"],
    });
    expect(materialized.dynamicRoutes[agentRoute]?.capabilities).toEqual(expect.arrayContaining(["text", "vision", "tools", "structured_output"]));
  });
});

describe("provider tool names", () => {
  it("maps namespaced tools to provider-safe names and reverses collisions", () => {
    const names = [
      "spawn_agent",
      "filesystem.read",
      "filesystem__read",
      "mcp.github.create.pull.request",
      `mcp.${"long-segment.".repeat(10)}tool`,
    ];
    const mapping = new ProviderToolNameMap(names.map((name) => ({ name, description: name, inputSchema: {} })));
    const wireNames = names.map((name) => mapping.toWire(name));

    expect(mapping.toWire("spawn_agent")).toBe("spawn_agent");
    expect(new Set(wireNames).size).toBe(names.length);
    expect(wireNames.every((name) => /^[a-zA-Z0-9_-]+$/.test(name) && name.length <= 64)).toBe(true);
    for (const name of names) expect(mapping.toCanonical(mapping.toWire(name))).toBe(name);
  });
});

describe("observability", () => {
  it("pages session events without gaps or duplicates while new events arrive", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-history-"));
    temporary.push(directory);
    const store = new StateStore(path.join(directory, "state.sqlite"));
    try {
      for (let n = 0; n < 12; n++) { store.appendEvent("system.notice", { n }, "target"); store.appendEvent("system.notice", { n }, "other"); }
      const latest = store.eventPage("target", undefined, 5);
      expect(latest.events.map((event) => event.payload.n)).toEqual([7, 8, 9, 10, 11]);
      store.appendEvent("system.notice", { n: 12 }, "target");
      const older = store.eventPage("target", latest.nextBefore!, 5);
      const first = store.eventPage("target", older.nextBefore!, 5);
      expect([...first.events, ...older.events, ...latest.events].map((event) => event.payload.n)).toEqual(Array.from({ length: 12 }, (_, n) => n));
      expect(first.nextBefore).toBeNull();
      expect(store.eventPage("missing")).toEqual({ events: [], nextBefore: null });
    } finally { store.close(); }
  });

  it("assigns trace identifiers and redacts sensitive event fields by default", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-observability-"));
    temporary.push(directory);
    const store = new StateStore(path.join(directory, "state.sqlite"));
    const event = store.appendEvent("system.notice", {
      safe: "visible",
      authorization: "Bearer should-not-persist",
      nested: { apiKey: "should-not-persist", note: "visible" },
    }, "trace-session", "trace-agent");
    expect(event).toMatchObject({ traceId: "trace-session", spanId: "trace-agent", parentSpanId: "trace-session" });
    expect(event.payload).toEqual({ safe: "visible", authorization: "[REDACTED]", nested: { apiKey: "[REDACTED]", note: "visible" } });
    expect(store.eventsSince(0)[0]).toMatchObject({ traceId: "trace-session", spanId: "trace-agent" });
    store.close();
  });
});

describe("tool security", () => {
  it("blocks symlink escapes and private network fetches", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-tool-security-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-tool-outside-"));
    temporary.push(directory, outside);
    await writeFile(path.join(outside, "secret.txt"), "outside");
    await symlink(path.join(outside, "secret.txt"), path.join(directory, "escape.txt"));
    const registry = new ToolRegistry();
    const context = {
      workspace: directory,
      permission: defaultPermissions("code", directory, false),
      signal: new AbortController().signal,
    };
    await expect(registry.execute("filesystem.read", { path: "escape.txt" }, context)).rejects.toThrow("outside permission envelope");
    await expect(registry.execute("filesystem.write", { path: "escape.txt", content: "changed" }, context)).rejects.toThrow("symbolic link");
    await expect(registry.execute("web.fetch", { url: "http://127.0.0.1:47831/health" }, context)).rejects.toThrow("Private or unresolved");
    expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("outside");
  });

  it("protects imported credential directories without depending on their harness names", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-credentials-"));
    temporary.push(home);
    const credentials = path.join(home, ".external-agent");
    await mkdir(credentials);
    await mkdir(path.join(home, ".ordinary-config"));
    await writeFile(path.join(credentials, "auth.json"), "{}");
    expect(credentialDirectories(home)).toEqual([credentials]);
  });

  it("withholds ambient secrets unless their names are explicitly granted", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-tool-environment-"));
    temporary.push(directory);
    process.env.SADDLEPOINT_TEST_SECRET = "not-for-agents";
    try {
      expect(agentProcessEnvironment().SADDLEPOINT_TEST_SECRET).toBeUndefined();
      expect(agentProcessEnvironment(["SADDLEPOINT_TEST_SECRET"]).SADDLEPOINT_TEST_SECRET).toBe("not-for-agents");

      const registry = new ToolRegistry();
      registry.configure({ shell: { enabled: true, sandbox: "disabled" } });
      const base = defaultPermissions("code", directory, "strict");
      const hidden = await registry.execute("shell.exec", { command: "printf '%s' \"${SADDLEPOINT_TEST_SECRET-unset}\"" }, {
        workspace: directory,
        permission: base,
        signal: new AbortController().signal,
      }) as { stdout: string };
      const granted = await registry.execute("shell.exec", { command: "printf '%s' \"${SADDLEPOINT_TEST_SECRET-unset}\"" }, {
        workspace: directory,
        permission: { ...base, allowSecrets: ["SADDLEPOINT_TEST_SECRET"] },
        signal: new AbortController().signal,
      }) as { stdout: string };
      expect(hidden.stdout).toBe("unset");
      expect(granted.stdout).toBe("not-for-agents");
    } finally {
      delete process.env.SADDLEPOINT_TEST_SECRET;
    }
  });

  it("bounds repository reads, search, listings, and exact replacements", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-repository-tools-"));
    temporary.push(directory);
    await writeFile(path.join(directory, "large.txt"), Array.from({ length: 600 }, (_value, index) => `line ${index + 1}`).join("\n"));
    await writeFile(path.join(directory, "target.ts"), "const needle = 'old';\n");
    const registry = new ToolRegistry();
    const context = {
      workspace: directory,
      permission: defaultPermissions("code", directory, "unrestricted"),
      signal: new AbortController().signal,
    };

    const page = await registry.execute("filesystem.read", { path: "large.txt", startLine: 101, lineCount: 20, maxBytes: 10_000 }, context) as any;
    expect(page).toMatchObject({ startLine: 101, endLine: 120, totalLines: 600, truncated: true, nextStartLine: 121 });
    expect(page.content).toContain("line 101");
    const listing = await registry.execute("filesystem.list", { path: ".", limit: 1 }, context) as any;
    expect(listing).toMatchObject({ total: 2, offset: 0, nextOffset: 1 });
    expect(listing.entries).toHaveLength(1);
    const search = await registry.execute("repository.search", { query: "needle", glob: "*.ts" }, context) as any;
    expect(search.matches).toMatchObject([{ path: "target.ts", line: 1, column: 7 }]);
    await registry.execute("filesystem.replace", { path: "target.ts", oldText: "'old'", newText: "'new'" }, context);
    expect(await readFile(path.join(directory, "target.ts"), "utf8")).toBe("const needle = 'new';\n");
  });
});

describe("state migration", () => {
  it("migrates legacy run tables, documents, and events to sessions", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-migration-test-"));
    temporary.push(directory);
    const databasePath = path.join(directory, "state.sqlite");
    const timestamp = new Date().toISOString();
    const legacyRun = {
      id: "legacy-run",
      title: "Preserved history",
      prompt: "Keep this",
      profile: "general",
      routingProfile: "default",
      routeOverrides: {},
      workspace: directory,
      status: "completed",
      rootAgentId: null,
      approvedPlanId: null,
      workflowId: null,
      workflowArgs: null,
      permission: defaultPermissions("general", directory, false),
      budget: {},
      usage: { inputTokens: 1, outputTokens: 2, costUsd: 0 },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        run_id TEXT,
        agent_id TEXT,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        extensions TEXT
      );
    `);
    database.prepare("INSERT INTO runs (id, status, updated_at, json) VALUES (?, ?, ?, ?)")
      .run(legacyRun.id, legacyRun.status, timestamp, JSON.stringify(legacyRun));
    database.prepare("INSERT INTO events (id, run_id, agent_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("legacy-event", legacyRun.id, null, "run.completed", JSON.stringify({ run: legacyRun }), timestamp);
    database.close();

    const store = new StateStore(databasePath);
    const session = store.getSession(legacyRun.id);
    expect(session).toMatchObject({ id: legacyRun.id, approvedPlanSessionId: null });
    expect(store.eventsSince(0)).toMatchObject([{
      sessionId: legacyRun.id,
      kind: "session.completed",
      payload: { session: { id: legacyRun.id, approvedPlanSessionId: null } },
    }]);
    store.close();

    const migrated = new DatabaseSync(databasePath);
    expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runs'").get()).toBeUndefined();
    expect((migrated.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).some((column) => column.name === "session_id")).toBe(true);
    migrated.close();
  });
});

describe("engine", () => {
  it("executes a session on a discovered model route", async () => {
    const { directory, store, engine } = await fixture();
    const materialized = buildModelRouteCatalog(TEST_CONFIG, {
      accounts: [],
      models: [{ provider: "mock", runtime: "mock", id: "alternate-model", displayName: "Alternate", description: "", isDefault: false, hidden: false, reasoning: [], inputModalities: ["text"], detail: {} }],
      checkedAt: new Date().toISOString(),
    });
    engine.setModelRouteCatalog(materialized.catalog, materialized.dynamicRoutes);
    const route = modelRouteId("test-mock", "alternate-model");
    const session = await engine.createSession({
      prompt: "Use a discovered model and list-models",
      profile: "general",
      routingProfile: "default",
      routeOverrides: { root: route },
      workspace: directory,
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!);
    expect(root).toMatchObject({ route, status: "completed" });
    expect(root?.output).toContain(route);
  });

  it("persists an independently selected working directory and rejects files", async () => {
    const { directory, store, engine } = await fixture();
    const workspace = path.join(directory, "selected-project");
    await mkdir(workspace);
    const session = await engine.createSession({ prompt: "Use this project", profile: "general", routingProfile: "default", workspace });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    expect(session.workspace).toBe(workspace);
    expect(store.getAgent(store.getSession(session.id)!.rootAgentId!)?.workspace).toBe(workspace);

    const file = path.join(directory, "not-a-directory.txt");
    await writeFile(file, "file");
    await expect(engine.createSession({ prompt: "Invalid directory", profile: "general", routingProfile: "default", workspace: file }))
      .rejects.toThrow(`Working directory is not a directory: ${file}`);
  });

  it("attaches a selected skill to the root and applies its route", async () => {
    const { directory, store, engine } = await fixture();
    const skillDirectory = path.join(directory, "skills", "focused");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(path.join(skillDirectory, "SKILL.md"), `---\nname: focused\ndescription: Focused test skill\nroute: test-mock\n---\nFollow the focused test workflow.\n`);
    await engine.reloadConfiguration(directory);

    const session = await engine.createSession({
      prompt: "Use the selected skill",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      skills: ["focused"],
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    expect(store.getAgent(store.getSession(session.id)!.rootAgentId!)).toMatchObject({
      skills: ["focused"],
      route: "test-mock",
      routingSource: "skill",
    });

    const before = store.listSessions().length;
    await expect(engine.createSession({
      prompt: "Use a missing skill",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      skills: ["missing"],
    })).rejects.toThrow("Unknown skill: missing");
    expect(store.listSessions()).toHaveLength(before);
  });

  it("discovers @skill mentions and narrows explicitly selected tools", async () => {
    const { directory, store, engine } = await fixture();
    const skillDirectory = path.join(directory, "skills", "mentioned");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(path.join(skillDirectory, "SKILL.md"), `---\nname: mentioned\ndescription: Mentioned test skill\n---\nFollow the mentioned workflow.\n`);
    await engine.reloadConfiguration(directory);

    const session = await engine.createSession({
      prompt: "Use @mentioned to inspect this workspace",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      tools: ["filesystem.read"],
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const persisted = store.getSession(session.id)!;
    const root = store.getAgent(persisted.rootAgentId!)!;
    expect(persisted.selectedTools).toEqual(["filesystem.read"]);
    expect(persisted.permission.tools).toEqual(["filesystem.read"]);
    expect(root.skills).toEqual(["mentioned"]);
    expect(root.permission.tools).toEqual(["filesystem.read"]);

    await expect(engine.createSession({
      prompt: "Plan without writes",
      profile: "plan",
      routingProfile: "default",
      workspace: directory,
      tools: ["filesystem.write"],
    })).rejects.toThrow("unavailable in plan mode");
  });

  it("persists and advances ordered task lists for root and child Agents", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({
      prompt: "ordered-task-list\ndelegate[role=worker]: ordered-task-list",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));

    const agents = store.listAgents(session.id);
    expect(agents).toHaveLength(2);
    for (const agent of agents) {
      expect(agent.taskList.map(({ step, status }) => ({ step, status }))).toEqual([
        { step: "Inspect the requested state", status: "completed" },
        { step: "Verify the finished state", status: "completed" },
      ]);
      const transitions = store.eventsSince(0, session.id)
        .filter((event) => event.agentId === agent.id && event.kind === "agent.tasks");
      expect(transitions).toHaveLength(3);
      expect((transitions[0]?.payload.currentTask as { step?: string })?.step).toBe("Inspect the requested state");
      expect((transitions[1]?.payload.currentTask as { step?: string })?.step).toBe("Verify the finished state");
      expect(transitions[2]?.payload.currentTask).toBeNull();
    }
    expect(engine.providerContext(session.id).agents.every((agent) => agent.taskList.every((task) => task.status === "completed"))).toBe(true);
  });

  it("closes unfinished task-list items explicitly when an Agent reaches a terminal state", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({
      prompt: "unfinished-task-list",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    expect(root.taskList).toHaveLength(2);
    expect(root.taskList.every((task) => task.status === "skipped")).toBe(true);
    expect(root.taskList.every((task) => task.note === "Agent finished before completing this item")).toBe(true);
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "agent.tasks" && event.payload.terminal === true)).toBe(true);
  });

  it("rejects an image session when its selected route lacks vision and removes partial state", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-vision-route-"));
    temporary.push(directory);
    const store = new StateStore(path.join(directory, "state.sqlite"));
    const engine = new HarnessEngine({
      ...TEST_CONFIG,
      routes: {
        "text-only": {
          provider: "mock" as const,
          runtime: "mock" as const,
          model: "text-only-test",
          capabilities: ["text", "tools"] as const,
        },
      },
      profiles: {
        default: {
          ...TEST_CONFIG.profiles.default,
          defaultRoute: "text-only",
          allowedRoutes: ["text-only"],
        },
      },
    }, store, directory);
    await engine.initialize(directory);
    const imagePath = path.join(directory, "fixture.png");
    await writeFile(imagePath, PNG_PIXEL);

    await expect(engine.createSession({
      prompt: "Describe the image",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      images: [{ path: imagePath, mediaType: "image/png" }],
    })).rejects.toThrow("lacks capabilities: vision");
    expect(store.listSessions()).toEqual([]);
    expect(store.listArtifacts()).toEqual([]);
    engine.shutdown();
    store.close();
  });

  it("persists and executes image follow-ups in the durable root conversation", async () => {
    const { directory, store, engine } = await fixture();
    const imagePath = path.join(directory, "follow-up.png");
    await writeFile(imagePath, PNG_PIXEL);
    const session = await engine.createSession({ prompt: "Start a conversation", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const firstRoot = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;

    await engine.commandAgent(firstRoot.id, { type: "steer", message: "What is attached?", images: [{ path: imagePath, mediaType: "image/png" }] });
    await waitFor(store, (sessions) => {
      const current = sessions.find((item) => item.id === session.id);
      return current?.status === "completed" && current.rootAgentId !== firstRoot.id;
    });

    const continued = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    expect(continued.output).toContain("Images received: 1");
    expect(store.listArtifacts(session.id).filter((artifact) => artifact.kind === "image")).toHaveLength(1);
    const event = store.eventsSince(0, session.id).find((item) => item.kind === "agent.steered");
    expect(event?.payload).toMatchObject({ message: "What is attached?", images: [{ title: "follow-up.png", mediaType: "image/png" }] });
    expect(JSON.stringify(event?.payload)).not.toContain(PNG_PIXEL.toString("base64"));
  });

  it("delivers an image while Root is waiting for approval and validates its declared type", async () => {
    const { directory, store, engine } = await fixture();
    const imagePath = path.join(directory, "guidance.png");
    await writeFile(imagePath, PNG_PIXEL);
    const session = await engine.createSession({ prompt: "request-approval", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, () => store.listApprovals(session.id).some((approval) => approval.status === "pending"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;

    await expect(engine.commandAgent(root.id, { type: "steer", message: "Wrong type", images: [{ path: imagePath, mediaType: "image/jpeg" }] }))
      .rejects.toThrow("Image media type mismatch");
    expect(store.listArtifacts(session.id)).toEqual([]);

    await engine.commandAgent(root.id, { type: "steer", message: "Use this image instead", images: [{ path: imagePath, mediaType: "image/png" }] });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    expect(store.getAgent(root.id)?.output).toContain("Images received: 1");
    expect(store.listApprovals(session.id)).toMatchObject([{ status: "denied", response: { reason: "superseded_by_message", message: "Use this image instead" } }]);
  });

  it("executes a complete persisted test agent", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "Summarize the harness", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!);
    expect(root?.status).toBe("completed");
    expect(root?.output).toContain("local demo completed");
    expect(store.eventsSince(0).map((event) => event.kind)).toContain("session.completed");
    expect(store.eventsSince(0, session.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "model.started", traceId: session.id, parentSpanId: root?.id }),
      expect.objectContaining({ kind: "model.completed", traceId: session.id, parentSpanId: root?.id, payload: expect.objectContaining({ durationMs: expect.any(Number) }) }),
    ]));
  });

  it("persists progressive assistant messages with stable boundaries and phases", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "progressive-response", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const deltas = store.eventsSince(0, session.id).filter((event) => event.kind === "agent.delta");

    expect(deltas.map((event) => event.payload)).toEqual([
      { delta: "I’m checking the **first condition**.", messageId: "mock-progress-1", phase: "commentary" },
      { delta: "## Result\n\n- First condition passed.\n- Final verification passed.", messageId: "mock-progress-2", phase: "final_answer" },
    ]);
    expect(store.getAgent(store.getSession(session.id)!.rootAgentId!)?.output).toContain("\n\n## Result");
  });

  it("commits mutating tool calls once and replays their stored result by call id", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({
      prompt: "repeat-workspace-write",
      profile: "code",
      routingProfile: "default",
      workspace: directory,
      approvalMode: "unrestricted",
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    expect(await readFile(path.join(root.workspace, "repeated.txt"), "utf8")).toBe("written once\n");
    expect(store.listToolCalls(session.id)).toMatchObject([{
      agentId: root.id,
      callId: "mock-repeat-workspace",
      name: "filesystem.write",
      status: "committed",
      idempotent: true,
      externalSideEffect: false,
    }]);
    const toolEvents = store.eventsSince(0, session.id).filter((event) => event.kind.startsWith("tool."));
    expect(toolEvents.filter((event) => event.kind === "tool.started")).toHaveLength(1);
    expect(toolEvents.filter((event) => event.kind === "tool.completed")).toHaveLength(2);
    expect(toolEvents.some((event) => event.kind === "tool.completed" && event.payload.replayed === true)).toBe(true);
  });

  it("runs direct tool trials through durable approvals and tool-call records", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.tryTool({
      tool: "filesystem.write",
      input: { path: "trial.txt", content: "trial result\n" },
      workspace: directory,
      approvalMode: "strict",
    });
    await waitFor(store, () => store.listApprovals(session.id).some((approval) => approval.status === "pending"));
    const approval = store.listApprovals(session.id).find((item) => item.status === "pending")!;
    expect(approval).toMatchObject({ kind: "tool", title: "Allow filesystem.write" });
    await engine.resolveApproval(approval.id, true);
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));

    expect(await readFile(path.join(directory, "trial.txt"), "utf8")).toBe("trial result\n");
    expect(store.getSession(session.id)).toMatchObject({ selectedTools: ["filesystem.write"], rootAgentId: expect.any(String) });
    expect(store.listToolCalls(session.id)).toMatchObject([{
      name: "filesystem.write",
      status: "committed",
      mutating: true,
      input: { path: "trial.txt", content: "trial result\n" },
    }]);
    expect(store.eventsSince(0, session.id).map((event) => event.kind)).toEqual(expect.arrayContaining([
      "session.created", "agent.created", "approval.requested", "approval.resolved", "tool.started", "tool.completed", "agent.completed", "session.completed",
    ]));
  });

  it("keeps retired runtime history readable and fails interrupted work without executing it", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "hello", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    engine.shutdown();
    const routeSnapshot = { ...root.routeSnapshot!, runtime: "retired-adapter" };
    store.saveAgent({ ...root, status: "running", turnCompleted: false, routeSnapshot, runtimeState: { runtime: "retired-adapter" } });
    store.saveSession({ ...store.getSession(session.id)!, status: "running" });
    const eventsBefore = store.eventsSince(0, session.id).filter((event) => event.kind === "model.started").length;
    const restarted = new HarnessEngine(TEST_CONFIG, store, directory);
    try {
      await restarted.initialize(directory);
      expect(store.getAgent(root.id)).toMatchObject({ status: "failed", routeSnapshot, error: expect.stringContaining("no durable checkpoint") });
      expect(store.getSession(session.id)?.status).toBe("failed");
      expect(store.eventsSince(0, session.id).filter((event) => event.kind === "model.started")).toHaveLength(eventsBefore);
    } finally {
      restarted.shutdown();
    }
  });

  it("fails closed instead of replaying an interrupted non-idempotent tool call", async () => {
    const { directory, store, engine } = await fixture();
    let executions = 0;
    engine.tools.register({
      definition: { name: "shell.exec", description: "Hanging test command", inputSchema: { type: "object" } },
      mutating: true,
      idempotent: false,
      externalSideEffect: true,
      destructive: false,
      risk: "external",
      execute: async () => {
        executions += 1;
        return new Promise(() => undefined);
      },
    });
    const session = await engine.createSession({
      prompt: "non-idempotent-call",
      profile: "code",
      routingProfile: "default",
      workspace: directory,
      approvalMode: "unrestricted",
    });
    const started = Date.now();
    while (store.listToolCalls(session.id)[0]?.status !== "executing") {
      if (Date.now() - started > 5_000) throw new Error("Timed out waiting for tool execution");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    store.saveAgent({ ...root, runtimeState: { runtime: "openai-api", checkpoint: "test-recovery" } });
    engine.shutdown();

    const restarted = new HarnessEngine(TEST_CONFIG, store, directory);
    await restarted.initialize(directory);
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "failed"));

    expect(executions).toBe(1);
    expect(store.listToolCalls(session.id)[0]).toMatchObject({
      status: "failed",
      idempotent: false,
      externalSideEffect: true,
      error: expect.stringContaining("side effect is ambiguous"),
    });
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "tool.failed" && event.payload.ambiguous === true)).toBe(true);
    restarted.shutdown();
  });

  it("persists provider-neutral context and injects it across root-agent continuations", async () => {
    const { directory, store, engine } = await fixture();
    const recorded = await engine.createSession({
      prompt: "record-context",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === recorded.id && item.status === "completed"));

    const records = store.listContextRecords(recorded.id);
    expect(records).toMatchObject([
      { kind: "decision", title: "Use durable context", data: { verified: true } },
      { kind: "handoff", title: "Handoff to reviewer", data: { openWork: ["Review the handoff"] } },
    ]);
    expect(engine.providerContext(recorded.id, { eventLimit: 5 })).toMatchObject({
      session: { id: recorded.id, objective: "record-context" },
      records: [{ kind: "decision" }, { kind: "handoff" }],
    });
    expect(store.eventsSince(0, recorded.id).filter((event) => event.kind === "context.recorded")).toHaveLength(2);
    expect(store.listToolCalls(recorded.id).map((call) => call.name)).toEqual(["record_context", "create_handoff"]);

    const originalRoot = store.getAgent(store.getSession(recorded.id)!.rootAgentId!)!;
    const continued = await engine.commandAgent(originalRoot.id, { type: "steer", message: "durable-context-check" });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === recorded.id && item.status === "completed" && item.rootAgentId === continued?.id));
    expect(store.getAgent(continued!.id)?.output).toContain("Durable context restored");
  });

  it("discovers inactive tools lazily and offloads oversized results to an artifact", async () => {
    const { directory, store, engine } = await fixture();
    for (let index = 0; index < 20; index += 1) {
      engine.tools.register({
        definition: { name: `mcp.fixture.tool${String(index).padStart(2, "0")}`, description: `Fixture tool ${index}`, inputSchema: { type: "object" } },
        mutating: false,
        idempotent: true,
        externalSideEffect: false,
        destructive: false,
        risk: "read",
        execute: async (input) => index === 19 ? { input, content: "x".repeat(300_000) } : { index },
      });
    }
    const session = await engine.createSession({
      prompt: "lazy-tool-discovery",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));

    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    expect(root.output).toContain("Full tool output was stored as an artifact");
    expect(root.output).toContain('"active":false');
    expect(store.listToolCalls(session.id)).toMatchObject([{ name: "mcp.fixture.tool19", status: "committed" }]);
    expect(store.listArtifacts(session.id)).toMatchObject([{ kind: "log", title: "mcp.fixture.tool19 output", size: expect.any(Number) }]);
  });

  it("persists adaptive orchestration policy and enforces delegation limits", async () => {
    const { directory, store, engine } = await fixture();
    const configured = await engine.createSession({
      prompt: "policy-check",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      contract: {
        objective: "Prove the policy reaches the agent",
        deliverables: ["Policy evidence"],
        nonGoals: ["No child work"],
        verification: ["Inspect mock output"],
        completionCriteria: ["All policy flags are true"],
      },
      orchestration: {
        planning: "always",
        evaluation: "always",
        delegation: "disabled",
        maxDepth: 0,
        maxChildrenPerAgent: 0,
        maxAgentsPerSession: 1,
      },
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === configured.id && item.status === "completed"));
    expect(store.getSession(configured.id)).toMatchObject({
      contract: { objective: "Prove the policy reaches the agent" },
      orchestration: { planning: "always", evaluation: "always", delegation: "disabled", maxAgentsPerSession: 1 },
    });
    expect(store.getAgent(store.getSession(configured.id)!.rootAgentId!)?.output).toContain('"planning":true');
    expect(store.getAgent(store.getSession(configured.id)!.rootAgentId!)?.output).toContain('"evaluation":true');
    expect(store.getAgent(store.getSession(configured.id)!.rootAgentId!)?.output).toContain('"delegationDisabled":true');

    const blocked = await engine.createSession({
      prompt: "delegate: this must not start",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      orchestration: { delegation: "disabled" },
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === blocked.id && item.status === "failed"));
    expect(store.listAgents(blocked.id)).toHaveLength(1);
    expect(store.getAgent(store.getSession(blocked.id)!.rootAgentId!)?.error).toContain("Delegation is disabled");
  });

  it("makes in-session delegation durable and visible in the Session snapshot", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({
      prompt: "delegate[role=reviewer]: inspect the durable child path",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      orchestration: { delegation: "allowed", maxDepth: 2, maxChildrenPerAgent: 2, maxAgentsPerSession: 3 },
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const persisted = store.getSession(session.id)!;
    const agents = store.listAgents(session.id);
    const root = agents.find((agent) => agent.id === persisted.rootAgentId)!;
    const child = agents.find((agent) => agent.parentId === root.id)!;

    expect(agents).toHaveLength(2);
    expect(child).toMatchObject({ role: "reviewer", status: "completed" });
    expect(isNarrowerPermission(child.permission, root.permission)).toBe(true);
    expect(store.listToolCalls(session.id)).toMatchObject([{ name: "spawn_agent", status: "committed" }]);
    expect(store.snapshot().agents.some((agent) => agent.id === child.id && agent.parentId === root.id)).toBe(true);
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "agent.created" && event.agentId === child.id)).toBe(true);
  });

  it("applies strict, contained, and unrestricted approval policies at execution time", async () => {
    const { directory, store, engine } = await fixture();
    const project = path.join(directory, "approval-project");
    await mkdir(project);
    execFileSync("git", ["init", "-q"], { cwd: project });
    await writeFile(path.join(project, "README.md"), "approval fixture\n");
    execFileSync("git", ["add", "README.md"], { cwd: project });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "initial"], { cwd: project });

    const contained = await engine.createSession({
      prompt: "write-workspace-file",
      profile: "code",
      routingProfile: "default",
      workspace: project,
      approvalMode: "contained",
      allowSecrets: ["SADDLEPOINT_EXPLICIT_TEST_GRANT"],
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === contained.id && item.status === "completed"));
    const containedRoot = store.getAgent(store.getSession(contained.id)!.rootAgentId!)!;
    expect(contained.permission).toMatchObject({ approvalMode: "contained", allowSecrets: ["SADDLEPOINT_EXPLICIT_TEST_GRANT"], yolo: false });
    expect(containedRoot.worktree).toMatchObject({ isolated: true, status: "active" });
    expect(await readFile(path.join(containedRoot.workspace, "contained.txt"), "utf8")).toBe("written by mock runtime\n");
    expect(store.listApprovals(contained.id)).toEqual([]);
    expect(store.eventsSince(0, contained.id).some((event) => event.kind === "approval.resolved"
      && event.payload.automatic === true
      && event.payload.approvalMode === "contained"
      && event.payload.risk === "workspace_write")).toBe(true);

    const strict = await engine.createSession({
      prompt: "write-workspace-file",
      profile: "code",
      routingProfile: "default",
      workspace: project,
      approvalMode: "strict",
    });
    await waitFor(store, () => store.listApprovals(strict.id).some((approval) => approval.status === "pending"));
    const strictApproval = store.listApprovals(strict.id).find((approval) => approval.status === "pending")!;
    expect(store.getSession(strict.id)?.status).toBe("waiting_approval");
    expect(strictApproval.detail).toMatchObject({
      reason: expect.stringContaining("Agent needs to change files in the workspace"),
      risk: "workspace_write",
      requestedBy: { agentId: strict.rootAgentId, role: "root", task: "write-workspace-file" },
    });
    await engine.resolveApproval(strictApproval.id, true);
    await waitFor(store, (sessions) => sessions.some((item) => item.id === strict.id && item.status === "completed"));
    const strictRoot = store.getAgent(store.getSession(strict.id)!.rootAgentId!)!;
    expect(await readFile(path.join(strictRoot.workspace, "contained.txt"), "utf8")).toBe("written by mock runtime\n");

    const unrestricted = await engine.createSession({
      prompt: "request-approval",
      profile: "general",
      routingProfile: "default",
      workspace: project,
      approvalMode: "unrestricted",
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === unrestricted.id && item.status === "completed"));
    expect(store.listApprovals(unrestricted.id)).toEqual([]);
    expect(store.eventsSince(0, unrestricted.id).some((event) => event.kind === "approval.resolved"
      && event.payload.automatic === true
      && event.payload.risk === "command")).toBe(true);
  }, 15_000);

  it("promotes a running task to Always approve through an explicit authority event", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({
      prompt: "request-approval",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
      approvalMode: "strict",
    });
    await waitFor(store, () => store.listApprovals(session.id).some((approval) => approval.status === "pending"));
    const approval = store.listApprovals(session.id).find((item) => item.status === "pending")!;
    await engine.resolveApproval(approval.id, true, null, { alwaysApprove: true });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));

    expect(store.getSession(session.id)?.permission).toMatchObject({ approvalMode: "unrestricted", yolo: true });
    expect(store.listAgents(session.id).every((agent) => agent.permission.approvalMode === "unrestricted" && agent.permission.yolo)).toBe(true);
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "system.notice"
      && event.payload.approvalMode === "unrestricted"
      && event.payload.mandatoryGatesRemain === true)).toBe(true);
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "approval.resolved"
      && event.payload.alwaysApprove === true)).toBe(true);
  });

  it("continues a completed session through its root agent", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "Start a conversation", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const original = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;

    const continuation = await engine.commandAgent(original.id, { type: "steer", message: "Now explain the tradeoff." });
    expect(continuation?.id).not.toBe(original.id);
    expect(continuation?.logicalId).toBe(original.logicalId);
    expect(continuation?.workspace).toBe(original.workspace);
    expect(store.getSession(session.id)?.rootAgentId).toBe(continuation?.id);
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed" && item.rootAgentId === continuation?.id));
    expect(store.getAgent(continuation!.id)?.output).toContain("Now explain the tradeoff.");
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "agent.steered" && event.payload.message === "Now explain the tradeoff.")).toBe(true);
  });

  it("declines a blocking approval when the user sends guidance and resumes the root conversation", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({
      prompt: "request-approval before continuing",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "waiting_approval"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    const approval = store.listApprovals(session.id).find((item) => item.status === "pending")!;

    await engine.commandAgent(root.id, { type: "steer", message: "Explain why this permission is necessary first." });

    expect(store.getApproval(approval.id)).toMatchObject({
      status: "denied",
      response: { reason: "superseded_by_message", message: "Explain why this permission is necessary first." },
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    expect(store.getAgent(root.id)?.output).toContain("Explain why this permission is necessary first.");
  });

  it("repairs a stale waiting-approval session after a daemon restart", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "Complete before restart", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    store.saveApproval({
      id: "orphaned-approval",
      sessionId: session.id,
      agentId: root.id,
      kind: "tool",
      title: "Orphaned request",
      detail: {},
      status: "pending",
      response: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });
    store.saveSession({ ...store.getSession(session.id)!, status: "waiting_approval" });
    engine.shutdown();

    const restarted = new HarnessEngine(TEST_CONFIG, store, directory);
    await restarted.initialize(directory);

    expect(store.getApproval("orphaned-approval")?.status).toBe("denied");
    expect(store.getSession(session.id)?.status).toBe("completed");
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "session.status" && event.payload.recovered === true)).toBe(true);
    restarted.shutdown();
  });

  it("deletes a session and its dependent state without removing shared artifacts", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "Disposable session", profile: "general", routingProfile: "default", workspace: directory });
    const retained = await engine.createSession({ prompt: "Retained session", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.filter((item) => [session.id, retained.id].includes(item.id) && item.status === "completed").length === 2);
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    const artifactPath = path.join(directory, "artifacts", "shared", "shared-artifact.txt");
    await mkdir(path.dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, "shared");
    const artifact = {
      agentId: null,
      kind: "file" as const,
      title: "Shared artifact",
      mediaType: "text/plain",
      path: artifactPath,
      size: 6,
      sha256: "shared-sha",
      createdAt: new Date().toISOString(),
    };
    store.saveArtifact({ ...artifact, id: "deleted-artifact", sessionId: session.id });
    store.saveArtifact({ ...artifact, id: "retained-artifact", sessionId: retained.id });
    store.saveApproval({
      id: "deleted-approval",
      sessionId: session.id,
      agentId: root.id,
      kind: "tool",
      title: "Delete with session",
      detail: {},
      status: "denied",
      response: null,
      createdAt: new Date().toISOString(),
      resolvedAt: new Date().toISOString(),
    });
    store.saveWorkflowStep(session.id, "test-workflow", "test-step", "completed", { ok: true });

    expect(await engine.deleteSession(session.id)).toBe(true);
    expect(store.getSession(session.id)).toBeUndefined();
    expect(store.listAgents(session.id)).toEqual([]);
    expect(store.listApprovals(session.id)).toEqual([]);
    expect(store.listArtifacts(session.id)).toEqual([]);
    expect(store.eventsSince(0, session.id)).toEqual([]);
    expect(store.getWorkflowStepRecord(session.id, "test-workflow", "test-step")).toBeUndefined();
    expect(await readFile(artifactPath, "utf8")).toBe("shared");
    expect(store.getSession(retained.id)).toBeDefined();

    expect(await engine.deleteSession(retained.id)).toBe(true);
    await expect(readFile(artifactPath, "utf8")).rejects.toThrow();
    expect(await engine.deleteSession(retained.id)).toBe(false);
  });

  it("recovers a persisted legacy route when retrying a completed root agent", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "Retry safely", profile: "general", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const original = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    store.saveAgent({ ...original, route: "local-demo" });
    const retry = await engine.commandAgent(original.id, { type: "retry" });
    expect(retry?.route).toBe("test-mock");
    expect(store.getSession(session.id)?.rootAgentId).toBe(retry?.id);
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    expect(store.eventsSince(0, session.id).some((event) => event.kind === "system.notice" && event.payload.previousRoute === "local-demo")).toBe(true);
  });

  it("spawns and monitors a child agent", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({
      prompt: "delegate[role=reviewer]: Review this architecture",
      profile: "general",
      routingProfile: "default",
      workspace: directory,
    });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    const agents = store.listAgents(session.id);
    expect(agents).toHaveLength(2);
    expect(agents.find((agent) => agent.role === "reviewer")?.parentId).toBe(session.rootAgentId);
  });

  it("gates a plan and creates a linked execution session on approval", async () => {
    const { directory, store, engine } = await fixture();
    const plan = await engine.createSession({ prompt: "Plan a small feature", profile: "plan", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === plan.id && item.status === "waiting_approval"));
    const approval = store.listApprovals(plan.id).find((item) => item.kind === "plan");
    expect(approval).toBeDefined();
    const execution = await engine.approvePlan(approval!.id, true);
    expect(execution?.profile).toBe("code");
    expect(execution?.approvedPlanSessionId).toBe(plan.id);
    await waitFor(store, (sessions) => sessions.some((item) => item.id === execution?.id && item.status === "completed"));
    expect(store.listArtifacts(plan.id).some((artifact) => artifact.kind === "plan")).toBe(true);
  });

  it("lets a user clarify a pending plan without leaving a stale approval", async () => {
    const { directory, store, engine } = await fixture();
    const plan = await engine.createSession({ prompt: "Plan an API", profile: "plan", routingProfile: "default", workspace: directory });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === plan.id && item.status === "waiting_approval"));
    const firstApproval = store.listApprovals(plan.id).find((item) => item.status === "pending")!;
    const firstRoot = store.getAgent(store.getSession(plan.id)!.rootAgentId!)!;

    const continuation = await engine.commandAgent(firstRoot.id, { type: "steer", message: "Revise it to include rollback steps." });
    expect(store.getApproval(firstApproval.id)?.status).toBe("denied");
    await waitFor(store, (sessions) => sessions.some((item) => item.id === plan.id && item.status === "waiting_approval" && item.rootAgentId === continuation?.id));
    const pending = store.listApprovals(plan.id).filter((item) => item.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).not.toBe(firstApproval.id);
  });
});

describe("workflow replay", () => {
  it("checkpoints completed primitives and does not repeat them", async () => {
    const { store } = await fixture();
    const runner = new WorkflowRunner(store);
    let calls = 0;
    const definition = {
      id: "checkpoint-example",
      run: async (context: any) => context.agent("review", "Review"),
    };
    const host = {
      sessionId: "session-1",
      spawn: async () => { calls += 1; return "done"; },
      approve: async () => true,
      phase: () => undefined,
      remainingBudget: () => ({}),
    };
    expect(await runner.run(definition, {}, host)).toBe("done");
    expect(await runner.run(definition, {}, host)).toBe("done");
    expect(calls).toBe(1);
  });

  it("loads and executes a deterministic YAML workflow", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-workflow-test-"));
    temporary.push(directory);
    const workflowDirectory = path.join(directory, "workflows");
    await mkdir(workflowDirectory, { recursive: true });
    await writeFile(path.join(workflowDirectory, "review.yaml"), `
version: 1
id: review_flow
description: Review flow
steps:
  - id: announce
    type: phase
    title: Reviewing {{args.subject}}
  - id: review
    type: agent
    role: reviewer
    task: Review {{args.subject}}
output: "{{steps.review}}"
`);
    const store = new StateStore(path.join(directory, "state.sqlite"));
    const engine = new HarnessEngine(TEST_CONFIG, store, directory);
    await engine.initialize(directory);
    const session = await engine.startWorkflow({ workflowId: "review_flow", args: { subject: "routing" }, workspace: directory, routingProfile: "default" });
    await waitFor(store, (sessions) => sessions.some((item) => item.id === session.id && item.status === "completed"));
    expect(store.listAgents(session.id)).toHaveLength(1);
    expect(store.eventsSince(0, session.id).map((event) => event.kind)).toContain("workflow.phase");
    expect(store.listArtifacts(session.id).some((artifact) => artifact.kind === "result")).toBe(true);
    engine.shutdown();
    store.close();
  });

  it("replays an active workflow invocation after daemon restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-workflow-restart-"));
    temporary.push(directory);
    await mkdir(path.join(directory, "workflows"), { recursive: true });
    await writeFile(path.join(directory, "workflows", "restart.yaml"), `
version: 1
id: restart_flow
steps:
  - id: recovered
    type: phase
    title: Recovered {{args.label}}
output: "{{steps.recovered.phase}}"
`);
    const store = new StateStore(path.join(directory, "state.sqlite"));
    const timestamp = new Date().toISOString();
    store.saveSession({
      id: "restart-session",
      title: "Restart workflow",
      prompt: "Workflow: restart_flow",
      profile: "general",
      routingProfile: "default",
      routeOverrides: {},
      workspace: directory,
      status: "running",
      rootAgentId: null,
      approvedPlanSessionId: null,
      workflowId: "restart_flow",
      workflowArgs: { label: "safely" },
      permission: defaultPermissions("general", directory, false),
      budget: { maxTokens: 100_000 },
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const engine = new HarnessEngine(TEST_CONFIG, store, directory);
    await engine.initialize(directory);
    await waitFor(store, (sessions) => sessions.some((session) => session.id === "restart-session" && session.status === "completed"));
    expect(store.eventsSince(0, "restart-session").filter((event) => event.kind === "workflow.phase")).toHaveLength(1);
    engine.shutdown();
    store.close();
  });
});

describe("evaluation runner", () => {
  it("runs deterministic end-state graders in an isolated, persisted trial workspace", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-eval-test-"));
    temporary.push(directory);
    const source = path.join(directory, "fixture");
    await mkdir(path.join(directory, "evals"), { recursive: true });
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "README.md"), "evaluation fixture\n");
    await writeFile(path.join(directory, "evals", "workspace-write.yaml"), `
version: 1
id: workspace_write
revision: test-1
description: Verify a contained workspace edit.
cases:
  - id: writes_file
    prompt: write-workspace-file
    workspace: fixture
    profile: code
    approvalMode: contained
    graders:
      - type: session_status
        expected: completed
      - type: file_exists
        path: contained.txt
      - type: file_contains
        path: contained.txt
        text: written by mock runtime
`);
    const store = new StateStore(path.join(directory, "state", "state.sqlite"));
    const engine = new HarnessEngine(TEST_CONFIG, store, path.join(directory, "state"));
    await engine.initialize(directory);

    const run = engine.evaluations.start({ suiteId: "workspace_write" });
    const started = Date.now();
    while (store.getEvalRun(run.id)?.status !== "completed") {
      if (Date.now() - started > 10_000) throw new Error("Timed out waiting for evaluation");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(store.getEvalRun(run.id)).toMatchObject({
      status: "completed",
      passedCount: 1,
      failedCount: 0,
      errorCount: 0,
      score: 1,
      harness: { protocol: expect.any(String), tools: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
    const trial = store.listEvalTrials(run.id)[0]!;
    expect(trial).toMatchObject({ status: "passed", score: 1 });
    expect(trial.workspace).not.toBe(source);
    expect(await readFile(path.join(trial.workspace, "contained.txt"), "utf8")).toBe("written by mock runtime\n");
    await expect(readFile(path.join(source, "contained.txt"), "utf8")).rejects.toThrow();
    expect(store.getSession(trial.sessionId!)?.origin).toMatchObject({
      kind: "evaluation",
      evalRunId: run.id,
      evalTrialId: trial.id,
      suiteId: "workspace_write",
      caseId: "writes_file",
    });
    expect(store.eventsSince(0).map((event) => event.kind)).toEqual(expect.arrayContaining(["eval.started", "eval.trial", "eval.completed"]));
    engine.shutdown();
    store.close();
  }, 15_000);
});

describe("MCP integration", () => {
  it("discovers and invokes stdio tools through the guarded registry", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-mcp-test-"));
    temporary.push(directory);
    const store = new StateStore(path.join(directory, "state.sqlite"));
    const registry = new ToolRegistry();
    const manager = new McpManager(store);
    const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-server.mjs");
    const config = {
      ...TEST_CONFIG,
      mcpServers: { fixture: { command: process.execPath, args: [fixturePath], env: {}, enabled: true } },
    };
    const result = await manager.initialize(config, registry);
    expect(result).toEqual([{ server: "fixture", tools: 1 }]);
    const output = await registry.execute("mcp.fixture.echo", { value: "hello" }, {
      workspace: process.cwd(),
      permission: { tools: ["mcp.*"], readPaths: [], writePaths: [], networkHosts: [], allowSecrets: [], approvalMode: "strict", yolo: false },
      signal: new AbortController().signal,
    });
    expect(output).toEqual({ content: [{ type: "text", text: "hello" }] });
    expect(manager.list()).toMatchObject([{ status: "connected", protocolEra: "legacy" }]);
    expect(store.countMcpCache()).toBeGreaterThan(0);
    await manager.close();
    expect(store.countMcpCache()).toBeGreaterThan(0);
    store.close();
  });
});

describe("worktree isolation", () => {
  it("merges an isolated agent patch into a clean target and cleans up", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-worktree-test-"));
    temporary.push(directory);
    execFileSync("git", ["init", "-q"], { cwd: directory });
    await writeFile(path.join(directory, "note.txt"), "before\n");
    execFileSync("git", ["add", "note.txt"], { cwd: directory });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "initial"], { cwd: directory });
    const manager = new WorktreeManager(path.join(directory, ".saddlepoint", "worktrees"));
    const isolated = await manager.create(directory, "agent-1234567890");
    expect(isolated.isolated).toBe(true);
    await writeFile(path.join(isolated.workspace, "note.txt"), "after\n");
    const merged = await manager.merge(isolated, directory, "agent-1234567890");
    expect(merged.changed).toBe(true);
    expect(await readFile(path.join(directory, "note.txt"), "utf8")).toBe("after\n");
    await manager.cleanup(isolated);
  }, 15_000);
});
