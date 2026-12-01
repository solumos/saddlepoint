import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSchema, type AvailableModelRoute, type ModelRoute, type RoutingDecision } from "@saddlepoint/protocol";
import { adjudicateRoute, routingCandidates, type AdjudicationInput } from "../src/adjudication.js";
import { AdjudicationConfigSchema, DEFAULT_CONFIG, SaddlepointConfigSchema } from "../src/config.js";
import { HarnessEngine } from "../src/engine.js";
import { StateStore } from "../src/store.js";
import type { RuntimeRequest, RuntimeResult } from "../src/providers/runtime.js";
import { buildModelRouteCatalog, modelRouteId } from "../src/model-catalog.js";

const mocks = vi.hoisted(() => ({ credential: vi.fn(), run: vi.fn() }));
vi.mock("../src/auth.js", () => ({ resolveCredential: mocks.credential }));
vi.mock("../src/providers/index.js", async (original) => ({ ...await original<typeof import("../src/providers/index.js")>(), runtimeFor: () => ({ kind: "mock", run: mocks.run }) }));

const routes: Record<string, ModelRoute> = {
  light: { provider: "openai", runtime: "api", model: "light-generation-2", capabilities: ["text", "tools", "vision"] },
  deep: { provider: "openai", runtime: "api", model: "strong-generation-1", capabilities: ["text", "tools", "vision"], reasoning: "high" },
  api: { provider: "anthropic", runtime: "api", model: "specialist", capabilities: ["text", "tools", "vision"] },
};
const config = SaddlepointConfigSchema.parse({ ...DEFAULT_CONFIG, routes, adjudication: {}, profiles: { default: { defaultRoute: "deep", allowedRoutes: ["light", "deep", "api"], budget: { maxTokens: 500_000 }, roles: {} } } });
const catalog: AvailableModelRoute[] = Object.entries(routes).map(([route, definition]) => ({
  route, templateRoute: route, source: "configured", provider: definition.provider, runtime: definition.runtime, model: definition.model,
  displayName: definition.model, description: route === "light" ? "Efficient model; high thinking can solve complex bounded tasks" : route === "deep" ? "Strong reasoning for novel and ambiguous work" : "Specialized capability missing from subscriptions",
  isDefault: route === "deep", hidden: false, capabilities: definition.capabilities, reasoning: ["low", "high"], inputModalities: ["text", "image"],
  routingMetadata: { authenticated: true, billing: route === "api" ? "metered" : "subscription", capabilityEvidence: true },
}));
const baseline: RoutingDecision = { selected: "deep", source: "global", capabilities: routes.deep!.capabilities, fallbacksTried: [] };
function input(overrides: Partial<AdjudicationInput> = {}): AdjudicationInput {
  return { config, profile: config.profiles.default!, baseline, baselineRoute: routes.deep!, pinned: false, trigger: "prompt", inputId: "input-1", state: { request: "simple" }, contextTokens: 100, required: ["text", "tools"], catalog, definitions: routes, budget: { maxTokens: 500_000 }, signal: new AbortController().signal, ...overrides };
}

type Selector = (criteria: Record<string, any>, request: string) => string;
let choose: Selector;
let requests: Array<any>;
function installJev(): void {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const answers = Object.fromEntries(Object.entries(body.questions).map(([name, raw]) => {
      const question = raw as any;
      if (question.type === "score") return [name, { type: "score", score: 1, confidence: 0.9 }];
      const choice = choose(question.criteria, body.state.request);
      return [name, { type: "choice", choice, confidence: 0.95, probabilities: Object.fromEntries(Object.keys(question.criteria).map((key) => [key, key === choice ? 1 : 0])) }];
    }));
    return new Response(JSON.stringify({ model: "jev-1.13.0", answers, usage: { input_tokens: 100, output_tokens: 20 } }), { status: 200 });
  }));
}
const directories: string[] = [];
const engines: HarnessEngine[] = [];
const stores: StateStore[] = [];
beforeEach(() => {
  requests = [];
  mocks.credential.mockReset().mockResolvedValue("test-only-key");
  choose = (criteria, request) => {
    const desired = request.includes("hard") ? "strong-generation-1" : "light-generation-2";
    return Object.keys(criteria).find((key) => criteria[key].model === desired && criteria[key].thinking === (request.includes("crossover") ? "high" : "low")) ?? "none";
  };
  mocks.run.mockReset().mockImplementation(async (request: RuntimeRequest): Promise<RuntimeResult> => {
    const usage = { inputTokens: 30, outputTokens: 10, costUsd: 0.001 };
    request.onCheckpoint({ runtime: "openai-api", threadId: request.agentId, usage });
    return { text: `Completed ${request.route.model}/${request.route.reasoning}: ${request.messages.at(-1)?.content.filter((item) => item.type === "text").map((item) => item.text).join("\n")}`, usage };
  });
  installJev();
});
afterEach(async () => {
  for (const engine of engines.splice(0)) engine.shutdown();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
});
async function fixture(engineConfig = config): Promise<{ engine: HarnessEngine; store: StateStore; directory: string }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-routing-"));
  directories.push(directory);
  const store = new StateStore(path.join(directory, "state.sqlite"));
  stores.push(store);
  const engine = new HarnessEngine(engineConfig, store, directory);
  engine.setModelRouteCatalog({ routes: catalog, checkedAt: new Date().toISOString() }, routes);
  await engine.initialize(directory);
  engines.push(engine);
  return { engine, store, directory };
}
async function until(predicate: () => boolean): Promise<void> {
  for (let n = 0; n < 500; n++) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error("Timed out waiting for routing end state");
}

describe("Jev routing policy", () => {
  it("compares generations and thinking levels, preferring adequate subscriptions", async () => {
    const result = await adjudicateRoute(input({ state: { request: "crossover" } }));
    expect(result.route).toMatchObject({ model: "light-generation-2", reasoning: "high" });
    expect(result.decision.adjudication).toMatchObject({ outcome: "selected", confidence: 0.95, intelligence: 1, usage: { inputTokens: 100, outputTokens: 20 } });
    expect(requests).toHaveLength(1);
    expect(Object.keys(requests[0].questions)).toEqual(["subscription", "metered", "intelligence"]);
  });
  it("uses a metered model only when subscriptions are confidently inadequate", async () => {
    choose = (criteria) => Object.keys(criteria).find((key) => criteria[key].model === "specialist") ?? "none";
    expect((await adjudicateRoute(input())).decision.selected).toBe("api");
  });
  it("preserves manual pins including their thinking settings without querying Jev", async () => {
    const result = await adjudicateRoute(input({ pinned: true }));
    expect(result.route.reasoning).toBe("high");
    expect(result.decision.adjudication?.outcome).toBe("pinned");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps unknown capabilities, inaccessible accounts, unsupported efforts and small contexts out of candidates", () => {
    const entries = catalog.map((entry) => ({ ...entry, routingMetadata: { ...entry.routingMetadata! } }));
    entries[0]!.routingMetadata.authenticated = false;
    entries[1]!.routingMetadata.contextWindow = 100;
    entries[2]!.reasoning = ["minimal", "ultra", "low", "bogus"];
    expect(routingCandidates(entries, routes, config.profiles.default!, ["text", "tools"], 100).map((item) => [item.route, item.definition.reasoning])).toEqual([["api", "low"]]);
    entries[2]!.routingMetadata.capabilityEvidence = false;
    expect(routingCandidates(entries, routes, config.profiles.default!, ["text"], 100)).toEqual([]);
  });
  it.each(["credential", "disabled", "truncated", "budget", "malformed", "confidence", "http"])("falls back to the configured route for %s", async (mode) => {
    const args = input();
    if (mode === "credential") mocks.credential.mockResolvedValue(undefined);
    if (mode === "disabled") args.config = { ...config, adjudication: AdjudicationConfigSchema.parse({ enabled: false }) };
    if (mode === "truncated") args.state = { request: "x".repeat(20_000) };
    if (mode === "budget") args.budget = { maxTokens: 1 };
    if (mode === "malformed") vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    if (mode === "http") vi.stubGlobal("fetch", vi.fn(async () => new Response("secret response must not reach events", { status: 429 })));
    if (mode === "confidence") {
      const original = fetch;
      vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetch>) => {
        const response = await original(...args); const body = await response.json();
        for (const answer of Object.values(body.answers) as any[]) answer.confidence = 0.2;
        return new Response(JSON.stringify(body));
      }));
    }
    const result = await adjudicateRoute(args);
    expect(result.decision.selected).toBe("deep");
    expect(result.decision.adjudication?.outcome).toBe("fallback");
    expect(JSON.stringify(result)).not.toContain("test-only-key");
    expect(JSON.stringify(result)).not.toContain("secret response");
  });
  it("bounds the whole pre-flight including credential lookup and propagates cancellation", async () => {
    mocks.credential.mockImplementation(() => new Promise(() => {}));
    const short = { ...config, adjudication: AdjudicationConfigSchema.parse({ timeoutMs: 20 }) };
    const result = await adjudicateRoute(input({ config: short }));
    expect(result.decision.adjudication?.reason).toBe("Pre-flight deadline exceeded");
    const controller = new AbortController();
    const cancelled = adjudicateRoute(input({ signal: controller.signal }));
    controller.abort(new Error("cancelled"));
    await expect(cancelled).rejects.toThrow("cancelled");
  });
  it("compares finalists from large pools without truncating the discovered model list", async () => {
    const many = Array.from({ length: 280 }, (_, index) => ({ ...catalog[0]!, route: `r${index}`, model: `model-${index}`, reasoning: ["low"] }));
    const definitions = Object.fromEntries(many.map((entry) => [entry.route, { ...routes.light!, model: entry.model }]));
    choose = (criteria) => Object.keys(criteria).find((key) => criteria[key].model === "model-279") ?? Object.keys(criteria).find((key) => key !== "none")!;
    const result = await adjudicateRoute(input({ catalog: many, definitions, profile: { ...config.profiles.default!, allowedRoutes: [] } }));
    expect(result.decision.selected).toBe("r279");
    expect(requests.length).toBeGreaterThan(1);
    const considered = new Set(requests.flatMap((request) => Object.values(request.questions).flatMap((question: any) => Object.values(question.criteria ?? {}).map((candidate: any) => candidate.model).filter(Boolean))));
    expect(considered.size).toBe(280);
    expect(requests.every((request) => Buffer.byteLength(JSON.stringify(request)) <= 30_000)).toBe(true);
  });
  it("preserves backward-compatible documents and carries real account metadata", () => {
    expect(SaddlepointConfigSchema.parse({ ...DEFAULT_CONFIG }).adjudication).toBeUndefined();
    const materialized = buildModelRouteCatalog(config, { checkedAt: "now", accounts: [{ id: "openai-api", provider: "openai", runtime: "api", authenticated: true, authMethod: "apiKey", label: "API", detail: {}, error: null }], models: [{ provider: "openai", runtime: "api", id: routes.light!.model, displayName: "Light", description: "Efficient", isDefault: false, hidden: false, reasoning: ["low", "high"], inputModalities: ["text"], detail: { defaultReasoningEffort: "low", reasoningDescriptions: { high: "Additional reasoning" } } }] });
    expect(materialized.catalog.routes.find((entry) => entry.route === "light")?.routingMetadata).toMatchObject({ authenticated: true, billing: "metered", defaultReasoning: "low", reasoningDescriptions: { high: "Additional reasoning" } });
  });
});

describe("durable routed execution", () => {
  it("executes only enabled model/effort variants and excludes discovered descendants of selected templates", async () => {
    const restricted = SaddlepointConfigSchema.parse({ ...config, profiles: { default: { ...config.profiles.default,
      allowedRoutes: ["deep"], allowDiscoveredModels: false, automaticReasoning: false,
    } } });
    const { engine, store, directory } = await fixture(restricted);
    const discovered = modelRouteId("deep", "unselected-model");
    engine.setModelRouteCatalog({ routes: [...catalog, { ...catalog[1]!, route: discovered, templateRoute: "deep", source: "discovered", model: "unselected-model" }], checkedAt: "now" }, {
      ...routes, [discovered]: { ...routes.deep!, model: "unselected-model" },
    });
    choose = (criteria) => Object.keys(criteria).find((key) => criteria[key].model === routes.deep!.model) ?? "none";
    const session = await engine.createSession({ prompt: "simple", workspace: directory });
    await until(() => store.getSession(session.id)?.status === "completed");
    expect(store.getAgent(session.rootAgentId!)?.routeSnapshot).toMatchObject({ model: routes.deep!.model, reasoning: "high" });
    const offered = Object.values(requests[0].questions.candidate.criteria).filter((item: any) => item.model);
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ model: routes.deep!.model, thinking: "high" });
    expect(mocks.run).toHaveBeenCalledTimes(1);
    await expect(engine.createSession({ prompt: "disabled override", workspace: directory, routeOverrides: { root: discovered } })).rejects.toThrow("outside profile allowlist");
  });

  it.each([false, true])("keeps lifetime token budgets opt-in (explicit cap: %s)", async (capped) => {
    const budget = capped ? { maxTokens: 500_000 } : DEFAULT_CONFIG.profiles.default!.budget;
    const engineConfig = SaddlepointConfigSchema.parse({ ...config,
      profiles: { default: { ...config.profiles.default, budget } },
    });
    const { engine, store, directory } = await fixture(engineConfig);
    mocks.run.mockImplementation(async (request: RuntimeRequest) => {
      const usage = { inputTokens: 300_000, outputTokens: 10, costUsd: 0 };
      request.onCheckpoint({ runtime: "openai-api", threadId: request.agentId, usage });
      return { text: "Done", usage };
    });
    const session = await engine.createSession({ prompt: "simple", workspace: directory, routeOverrides: { root: "deep" } });
    await until(() => store.getSession(session.id)?.status === "completed");
    const next = await engine.commandAgent(session.rootAgentId!, { type: "steer", message: "Continue" });
    await until(() => ["completed", "failed"].includes(store.getAgent(next!.id)?.status ?? ""));
    expect(store.getSession(session.id)?.usage).toMatchObject({ inputTokens: 600_000, outputTokens: 20 });
    expect(store.getSession(session.id)?.status).toBe(capped ? "failed" : "completed");
    expect(mocks.run.mock.calls[1]![0].budget.maxTokens).toBe(capped ? 199_990 : undefined);
    if (capped) expect(store.getAgent(next!.id)?.error).toMatch(/token budget/);
    else expect(store.getAgent(next!.id)?.error).toBeNull();
  });

  it("persists root and child decisions, treats parent routes as hints, and accounts for each request once", async () => {
    const { engine, store, directory } = await fixture();
    const normal = mocks.run.getMockImplementation()!;
    mocks.run.mockImplementation(async (request: RuntimeRequest) => {
      expect(store.getAgent(request.agentId)).toBeDefined();
      if (request.system.includes("You are a root agent")) await request.executeTool("spawn_agent", { role: "worker", task: "simple child", route: "deep" }, "child-1");
      return normal(request);
    });
    const session = await engine.createSession({ prompt: "hard root", workspace: directory, profile: "general" });
    await until(() => store.getSession(session.id)?.status === "completed");
    const agents = store.listAgents(session.id);
    expect(agents).toHaveLength(2);
    expect(agents.find((agent) => agent.parentId)?.route).toBe("light");
    expect(agents.find((agent) => !agent.parentId)?.route).toBe("deep");
    expect(store.getSession(session.id)?.usage).toMatchObject({ inputTokens: 260, outputTokens: 60 });
    expect(store.eventsSince(0, session.id).filter((event) => event.kind === "agent.route" && (event.payload.decision as RoutingDecision).adjudication?.outcome === "selected")).toHaveLength(2);
  });
  it("root pins do not suppress child adjudication, and Auto clears a full manual pin", async () => {
    const { engine, store, directory } = await fixture();
    const normal = mocks.run.getMockImplementation()!;
    let spawned = false;
    mocks.run.mockImplementation(async (request: RuntimeRequest) => {
      if (!spawned) { spawned = true; await request.executeTool("spawn_agent", { role: "worker", task: "simple child" }, "child-1"); }
      return normal(request);
    });
    const session = await engine.createSession({ prompt: "simple", workspace: directory, routeOverrides: { root: "deep" } });
    await until(() => store.getSession(session.id)?.status === "completed");
    const root = store.getAgent(session.rootAgentId!)!;
    expect(root.routingDecision?.adjudication?.outcome).toBe("pinned");
    expect(root.routeSnapshot?.reasoning).toBe("high");
    expect(store.listAgents(session.id).find((agent) => agent.parentId)?.route).toBe("light");
    const followup = await engine.commandAgent(root.id, { type: "steer", message: "simple again", route: null });
    await until(() => store.getAgent(followup!.id)?.status === "completed");
    expect(store.getAgent(followup!.id)?.route).toBe("light");
    expect(store.getSession(session.id)?.routeOverrides.root).toBeUndefined();
  });
  it.each([false, true])("continues only the addressed child and preserves other agents' approvals (pending plan: %s)", async (pendingPlan) => {
    const { engine, store, directory } = await fixture();
    const normal = mocks.run.getMockImplementation()!;
    let spawned = false;
    mocks.run.mockImplementation(async (request: RuntimeRequest) => {
      if (!spawned) { spawned = true; await request.executeTool("spawn_agent", { role: "worker", task: "simple child" }, "child-1"); }
      return normal(request);
    });
    const session = await engine.createSession({ prompt: "hard root", workspace: directory });
    await until(() => store.getSession(session.id)?.status === "completed");
    const root = store.getAgent(session.rootAgentId!)!;
    const child = store.listAgents(session.id).find((agent) => agent.parentId)!;
    if (pendingPlan) {
      store.saveApproval({ id: "root-plan", sessionId: session.id, agentId: root.id, kind: "plan", title: "Approve root plan", detail: {}, status: "pending", response: null, createdAt: new Date().toISOString(), resolvedAt: null });
      store.saveSession({ ...store.getSession(session.id)!, status: "waiting_approval" });
    }
    const next = await engine.commandAgent(child.id, { type: "steer", message: "hard child followup" });
    await until(() => store.getAgent(next!.id)?.status === "completed");
    expect(mocks.run).toHaveBeenCalledTimes(3);
    expect(store.getAgent(root.id)).toEqual(root);
    expect(store.getSession(session.id)).toMatchObject({ rootAgentId: root.id, status: pendingPlan ? "waiting_approval" : "completed" });
    expect(store.getAgent(next!.id)).toMatchObject({ logicalId: child.logicalId, parentId: root.id, attempt: child.attempt + 1, permission: child.permission, route: "deep" });
    expect(requests.at(-1).state).toMatchObject({ request: "hard child followup", parentAssignment: "hard root" });
    expect(mocks.run.mock.calls.at(-1)![0].agentId).toBe(next!.id);
    const steer = store.eventsSince(0, session.id).find((event) => event.kind === "agent.steered");
    expect(steer?.agentId).toBe(child.id);
    if (pendingPlan) expect(store.listApprovals(session.id)).toMatchObject([{ id: "root-plan", status: "pending" }]);
  });
  it("queues user inputs in order and switches only after a completed provider turn", async () => {
    const { engine, store, directory } = await fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const normal = mocks.run.getMockImplementation()!;
    mocks.run.mockImplementationOnce(async (request: RuntimeRequest) => { await blocked; return normal(request); });
    const session = await engine.createSession({ prompt: "simple", workspace: directory });
    await until(() => mocks.run.mock.calls.length === 1);
    await engine.commandAgent(session.rootAgentId!, { type: "steer", message: "hard followup" });
    await engine.commandAgent(session.rootAgentId!, { type: "steer", message: "simple final" });
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(store.getAgent(session.rootAgentId!)?.pendingInputs).toHaveLength(2);
    release();
    await until(() => store.getSession(session.id)?.status === "completed");
    expect(mocks.run.mock.calls.map(([request]) => request.route.model)).toEqual([routes.light!.model, routes.deep!.model, routes.light!.model]);
    expect(requests.map((request) => request.state.request)).toEqual(["simple", "hard followup", "simple final"]);
    expect(store.getAgent(session.rootAgentId!)?.pendingInputs).toEqual([]);
    expect(store.getSession(session.id)?.usage).toMatchObject({ inputTokens: 390, outputTokens: 90 });
    expect(mocks.run.mock.calls[1]![0].checkpoint).toBeNull();
    expect(mocks.run.mock.calls[2]![0].messages.some((message: any) => message.role === "assistant")).toBe(true);
  });
  it("reuses compatible checkpoints while adding each turn's usage exactly once", async () => {
    const { engine, store, directory } = await fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const normal = mocks.run.getMockImplementation()!;
    mocks.run.mockImplementationOnce(async (request: RuntimeRequest) => { await blocked; return normal(request); });
    const session = await engine.createSession({ prompt: "simple", workspace: directory });
    await until(() => mocks.run.mock.calls.length === 1);
    await engine.commandAgent(session.rootAgentId!, { type: "steer", message: "simple next" });
    release();
    await until(() => store.getSession(session.id)?.status === "completed");
    const second = mocks.run.mock.calls[1]![0] as RuntimeRequest;
    expect(second.continuation).toBe(true);
    expect(second.checkpoint).toMatchObject({ runtime: "openai-api", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } });
    expect(store.getSession(session.id)?.usage).toMatchObject({ inputTokens: 260, outputTokens: 60 });
  });

  it("carries conversation and permissions across providers at a safe boundary", async () => {
    const { engine, store, directory } = await fixture();
    const ordinary = choose;
    choose = (criteria, request) => request.includes("specialist") ? Object.keys(criteria).find((key) => criteria[key].model === "specialist") ?? "none" : ordinary(criteria, request);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const normal = mocks.run.getMockImplementation()!;
    mocks.run.mockImplementationOnce(async (request: RuntimeRequest) => { await blocked; return normal(request); });
    const session = await engine.createSession({ prompt: "simple", workspace: directory });
    await until(() => mocks.run.mock.calls.length === 1);
    await engine.commandAgent(session.rootAgentId!, { type: "steer", message: "Now use the specialist capability" });
    release();
    await until(() => store.getSession(session.id)?.status === "completed");
    const [first, second] = mocks.run.mock.calls.map(([request]) => request as RuntimeRequest);
    expect(second!.route.provider).toBe("anthropic");
    expect(second!.checkpoint).toBeNull();
    expect(second!.permission).toEqual(first!.permission);
    expect(second!.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  });

  it("cancels a pending adjudication before executing a provider", async () => {
    const { engine, store, directory } = await fixture();
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }));
    const session = await engine.createSession({ prompt: "simple", workspace: directory });
    await until(() => requests.length === 1);
    await engine.commandAgent(session.rootAgentId!, { type: "cancel" });
    await until(() => store.getSession(session.id)?.status === "cancelled");
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("retains input queued while pre-flight and usage updates are still in progress", async () => {
    const { engine, store, directory } = await fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const original = fetch;
    let held = false;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetch>) => {
      if (!held) { held = true; await blocked; }
      return original(...args);
    }));
    const session = await engine.createSession({ prompt: "simple", workspace: directory });
    await until(() => held);
    await engine.commandAgent(session.rootAgentId!, { type: "steer", message: "hard queued before execution" });
    release();
    await until(() => store.getSession(session.id)?.status === "completed");
    expect(mocks.run.mock.calls.map(([request]) => request.route.model)).toEqual([routes.light!.model, routes.deep!.model]);
    expect(store.getAgent(session.rootAgentId!)?.pendingInputs).toEqual([]);
  });

  it("recovers a completed boundary and pending message without replaying a committed effect", async () => {
    const { engine, store, directory } = await fixture();
    const normal = mocks.run.getMockImplementation()!;
    mocks.run.mockImplementationOnce(async (request: RuntimeRequest) => {
      await request.executeTool("filesystem.write", { path: "done.txt", content: "committed once" }, "write-1");
      return normal(request);
    });
    const session = await engine.createSession({ prompt: "simple", profile: "code", approvalMode: "unrestricted", workspace: directory });
    await until(() => store.getSession(session.id)?.status === "completed");
    const root = store.getAgent(session.rootAgentId!)!;
    const pending = { id: "recovered-user-input", role: "user" as const, content: [{ type: "text" as const, text: "hard recovered" }], createdAt: new Date().toISOString() };
    store.saveAgent({ ...root, status: "queued", pendingInputs: [{ message: pending }] });
    store.saveSession({ ...store.getSession(session.id)!, status: "running" });
    engine.shutdown();
    const restarted = new HarnessEngine(config, store, directory);
    restarted.setModelRouteCatalog({ routes: catalog, checkedAt: "now" }, routes);
    engines.push(restarted);
    await restarted.initialize(directory);
    await until(() => store.getSession(session.id)?.status === "completed");
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(root.workspace, "done.txt"), "utf8")).toBe("committed once");
    expect(store.getAgent(root.id)?.route).toBe("deep");
    expect(requests).toHaveLength(2);
  });
  it("reuses a committed adjudication on recovery without another Jev call", async () => {
    const { engine, store, directory } = await fixture();
    const session = await engine.createSession({ prompt: "simple", workspace: directory });
    await until(() => store.getSession(session.id)?.status === "completed");
    const root = store.getAgent(session.rootAgentId!)!;
    const legacy = { ...root };
    delete legacy.pendingInputs; delete legacy.routeSnapshot; delete legacy.routingDecision;
    expect(AgentSchema.parse(legacy).route).toBe("light");
    store.saveAgent({ ...root, status: "queued", turnCompleted: false, runtimeState: null, turnUsageBase: root.usage });
    store.saveSession({ ...store.getSession(session.id)!, status: "running" });
    engine.shutdown();
    const restarted = new HarnessEngine(config, store, directory); engines.push(restarted);
    await restarted.initialize(directory);
    await until(() => store.getSession(session.id)?.status === "completed");
    expect(requests).toHaveLength(1);
    expect(mocks.run.mock.calls[1]![0].route).toMatchObject({ model: routes.light!.model, reasoning: "low" });
  });
});
