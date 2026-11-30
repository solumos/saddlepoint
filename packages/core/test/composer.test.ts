import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalComposerCommand,
  composerCommandFragment,
  composerCommandMatches,
  composerSkillMentionFragment,
  parseComposerPrompt,
  removeComposerCommandFragment,
  replaceComposerSkillMention,
  resolveTaskProfile,
  type Session,
} from "@saddlepoint/protocol";
import { DEFAULT_CONFIG, HarnessEngine, StateStore, type SaddlepointConfig } from "../src/index.js";
import { MockRuntime } from "../src/providers/mock.js";

const temporary: string[] = [];
const CONFIG: SaddlepointConfig = {
  ...DEFAULT_CONFIG,
  tools: { ...DEFAULT_CONFIG.tools, shell: { enabled: true, sandbox: "disabled" } },
  routes: {
    mock: { provider: "mock", runtime: "mock", model: "deterministic-test", capabilities: ["text", "tools", "structured_output"] },
  },
  profiles: {
    default: {
      defaultRoute: "mock", roles: {}, allowedRoutes: ["mock"], allowDiscoveredModels: true,
      fallbacks: {}, maxConcurrency: 4, budget: { maxTokens: 100_000 },
    },
  },
};

async function fixture(setup?: (directory: string) => Promise<void>): Promise<{ directory: string; store: StateStore; engine: HarnessEngine }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-composer-"));
  temporary.push(directory);
  await setup?.(directory);
  const store = new StateStore(path.join(directory, "state.sqlite"));
  const engine = new HarnessEngine(CONFIG, store, directory);
  await engine.initialize(directory);
  return { directory, store, engine };
}

async function waitFor(store: StateStore, sessionId: string, statuses = ["completed", "failed", "waiting_approval"]): Promise<Session> {
  const started = Date.now();
  while (Date.now() - started < 5_000) {
    const session = store.getSession(sessionId);
    if (session && statuses.includes(session.status)) return session;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for session");
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("shared composer grammar", () => {
  it("finds commands only on otherwise empty lines and removes exactly the applied fragment", () => {
    const prompt = "Implement the API\n  /dan";
    const fragment = composerCommandFragment(prompt);
    expect(fragment).toMatchObject({ query: "dan" });
    expect(composerCommandMatches(fragment!.query).map((command) => command.id)).toEqual(["dangerous"]);
    expect(removeComposerCommandFragment(prompt, fragment!)).toBe("Implement the API");
    expect(composerCommandFragment("Read https://example.com/a/b")).toBeNull();
    expect(composerCommandFragment("Use /code in normal prose")).toBeNull();
  });

  it("preserves unknown commands and normal slashes while stripping recognized state commands", () => {
    expect(parseComposerPrompt("/code\nBuild it\n/unknown\nhttps://example.com/a/b")).toEqual({
      prompt: "Build it\n/unknown\nhttps://example.com/a/b",
      commands: ["code"],
    });
    expect(canonicalComposerCommand("/yolo")).toBe("dangerous");
    expect(canonicalComposerCommand("/use-skills")).toBe("skills");
  });

  it("shares contextual follow-up commands and skill mention replacement", () => {
    const followup = composerCommandMatches("", "followup").map((command) => command.id);
    expect(followup).toEqual(["default", "all", "tools", "skills", "safe", "ask", "dangerous", "model", "attach", "reset"]);
    expect(followup).not.toContain("workflow");
    expect(composerCommandMatches("dan", "followup").map((command) => command.id)).toEqual(["dangerous"]);

    const text = "Please use @lazy-rev for this";
    const cursor = text.indexOf(" for");
    const fragment = composerSkillMentionFragment(text, cursor);
    expect(fragment).toMatchObject({ query: "lazy-rev" });
    expect(replaceComposerSkillMention(text, fragment!, "lazy-review")).toEqual({
      text: "Please use @lazy-review for this",
      cursor: "Please use @lazy-review".length,
    });
    expect(composerSkillMentionFragment("Email me@example.com")).toBeNull();
  });
});

describe("automatic profile resolution", () => {
  it("resolves plan-only, code, research, mixed, and fallback prompts deterministically", () => {
    expect(resolveTaskProfile("Write a read-only plan; do not implement it.")).toEqual({ profile: "plan", source: "inferred" });
    expect(resolveTaskProfile("Debug the application and run its tests.")).toEqual({ profile: "code", source: "inferred" });
    expect(resolveTaskProfile("Compare the latest sources and cite them.")).toEqual({ profile: "research", source: "inferred" });
    expect(resolveTaskProfile("Plan and implement the repository migration.")).toEqual({ profile: "code", source: "inferred" });
    expect(resolveTaskProfile("Help me organize my thoughts.")).toEqual({ profile: "general", source: "inferred" });
    expect(resolveTaskProfile("Research the current API", "general")).toEqual({ profile: "general", source: "explicit" });
  });

  it("creates prompt-only sessions with Auto, Default, Safe, and no command text", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "/code\nImplement a small API", workspace: directory });
    expect(session).toMatchObject({
      prompt: "Implement a small API",
      profile: "code",
      requestedProfile: "code",
      profileSource: "explicit",
      capabilityMode: "default",
      permission: { approvalMode: "contained", yolo: false },
    });
    const automatic = await engine.createSession({ prompt: "Summarize this for me", workspace: directory });
    expect(automatic).toMatchObject({ requestedProfile: "auto", profile: "general", profileSource: "inferred", capabilityMode: "default" });
    await waitFor(store, session.id); await waitFor(store, automatic.id);
    engine.shutdown(); store.close();
  });
});

describe("capability and access overrides", () => {
  it("builds distinct Default, All, and Custom envelopes while Plan remains read-only", async () => {
    const { directory, store, engine } = await fixture();
    const standard = await engine.createSession({ prompt: "General assistance", profile: "general", workspace: directory });
    const all = await engine.createSession({ prompt: "General assistance", profile: "general", capabilityMode: "all", workspace: directory });
    const custom = await engine.createSession({ prompt: "Read one file", profile: "general", capabilityMode: "custom", tools: ["filesystem.read"], workspace: directory });
    const resetByCommand = await engine.createSession({ prompt: "/default\nGeneral assistance", profile: "general", capabilityMode: "custom", tools: ["filesystem.write"], workspace: directory });
    const plan = await engine.createSession({ prompt: "Plan only for this change", capabilityMode: "all", workspace: directory });

    expect(standard.permission.tools).not.toContain("shell.exec");
    expect(all.permission.tools).toContain("shell.exec");
    expect(all.permission).toMatchObject({ writePaths: [directory], networkHosts: ["*"] });
    expect(custom.permission.tools).toEqual(["filesystem.read"]);
    expect(custom.permission.writePaths).toEqual([]);
    expect(resetByCommand).toMatchObject({ capabilityMode: "default", selectedTools: [] });
    expect(resetByCommand.permission.tools).not.toContain("filesystem.write");
    expect(plan.profile).toBe("plan");
    expect(plan.permission.writePaths).toEqual([]);
    expect(plan.permission.tools).not.toContain("shell.exec");
    await expect(engine.createSession({ prompt: "Plan only", profile: "plan", capabilityMode: "custom", tools: ["shell.exec"], workspace: directory })).rejects.toThrow("unavailable in plan mode");

    await Promise.all([standard.id, all.id, custom.id, resetByCommand.id, plan.id].map((id) => waitFor(store, id)));
    engine.shutdown(); store.close();
  });

  it("treats Dangerous independently from All and bypasses only ordinary approvals", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "/dangerous\nrequest-approval", workspace: directory });
    await waitFor(store, session.id);
    expect(session.capabilityMode).toBe("default");
    expect(session.permission).toMatchObject({ approvalMode: "unrestricted", yolo: true });
    expect(store.listApprovals(session.id)).toEqual([]);
    expect(store.eventsSince(0, session.id)).toContainEqual(expect.objectContaining({
      kind: "approval.resolved",
      payload: expect.objectContaining({ automatic: true, approvalMode: "unrestricted" }),
    }));
    const plan = await engine.createSession({ prompt: "/dangerous\nPlan only; request-approval before doing anything", capabilityMode: "all", workspace: directory });
    await waitFor(store, plan.id);
    expect(plan).toMatchObject({ profile: "plan", capabilityMode: "all", permission: { approvalMode: "unrestricted", writePaths: [] } });
    expect(store.listApprovals(plan.id)).toEqual([expect.objectContaining({ kind: "plan", status: "pending" })]);
    expect(store.eventsSince(0, plan.id)).toContainEqual(expect.objectContaining({
      kind: "approval.resolved",
      payload: expect.objectContaining({ approved: false, reason: "Plan profile is enforced read-only" }),
    }));
    engine.shutdown(); store.close();
  });
});

describe("lazy skills", () => {
  it("advertises bounded summaries while searching, reading, and retaining skills beyond the preview", async () => {
    const { directory, store, engine } = await fixture(async (directory) => {
      for (let index = 0; index < 25; index++) {
        const name = `preview-${index}`;
        const skillDirectory = path.join(directory, "skills", name);
        await mkdir(skillDirectory, { recursive: true });
        await writeFile(path.join(skillDirectory, "SKILL.md"), `---\nname: ${name}\ndescription: Preview fixture\n---\nFixture body.\n`);
      }
    });
    const run = vi.spyOn(MockRuntime.prototype, "run").mockImplementationOnce(async (request) => {
      const first = await request.executeTool("list_skills", { limit: 20 }, "first") as { skills: unknown[]; total: number; nextOffset: number };
      const next = await request.executeTool("list_skills", { offset: first.nextOffset }, "next") as { skills: Array<{ name: string }> };
      const search = await request.executeTool("list_skills", { query: "why" }, "search") as { skills: Array<{ name: string }> };
      expect(first.skills).toHaveLength(20);
      expect(first.total).toBeGreaterThan(25);
      expect(next.skills.length).toBeGreaterThan(0);
      expect(search.skills.map((skill) => skill.name)).toContain("why");
      await request.executeTool("read_skill", { name: "why" }, "read");
      return { text: "Loaded the rationale workflow.", usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 } };
    });
    try {
      const session = await engine.createSession({ prompt: "Preview fixture", profile: "general", workspace: directory });
      expect((await waitFor(store, session.id)).status, store.getAgent(session.rootAgentId!)?.error ?? "").toBe("completed");
      const initialPrompt = run.mock.calls[0]![0].system;
      expect(initialPrompt).toContain("Available skills (summaries only");
      expect(initialPrompt.match(/^- preview-/gm)).toHaveLength(20);
      expect(initialPrompt).not.toContain("- why:");
      expect(initialPrompt).not.toContain("Fixture body.");
      expect(initialPrompt).not.toContain(engine.skills.get("why")!.body);
      const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
      expect(root.skills).toContain("why");
      expect(store.eventsSince(0, session.id)).toContainEqual(expect.objectContaining({
        kind: "skill.read", payload: expect.objectContaining({ name: "why", source: "builtin", digest: engine.skills.get("why")!.digest }),
      }));
      const retry = await engine.commandAgent(root.id, { type: "retry" });
      expect((await waitFor(store, session.id)).status).toBe("completed");
      expect(retry?.skills).toContain("why");
      expect(run.mock.calls.at(-1)![0].system).toContain(engine.skills.get("why")!.body);
      await engine.commandAgent(retry!.id, { type: "steer", message: "Explain a bounded state-machine model and TLA+ counterexamples" });
      expect((await waitFor(store, session.id)).status).toBe("completed");
      expect(run.mock.calls.at(-1)![0].system).toContain("- statechart:");
      const child = await engine.commandAgent(retry!.id, { type: "fork", task: "Explain recorded rationale" });
      expect((await waitFor(store, session.id)).status).toBe("completed");
      expect(child?.skills).toContain("why");
      expect(run.mock.calls.at(-1)![0].system).toContain(engine.skills.get("why")!.body);
    } finally { engine.shutdown(); store.close(); }
  });

  it("advertises bundled guidance without loading bodies and respects custom selection", async () => {
    const { directory, store, engine } = await fixture();
    const run = vi.spyOn(MockRuntime.prototype, "run");
    try {
      const session = await engine.createSession({ prompt: "Assess compatibility changes with uncertain downstream effects", workspace: directory });
      expect((await waitFor(store, session.id)).status).toBe("completed");
      expect(run.mock.calls.at(-1)![0].system).toContain("- blast-radius:");
      expect(run.mock.calls.at(-1)![0].system).not.toContain(engine.skills.get("blast-radius")!.body);
      expect(store.getAgent(session.rootAgentId!)?.skills).toEqual([]);

      const denied = await engine.createSession({ prompt: "read-skill:why", profile: "general", capabilityMode: "custom", skills: ["blast-radius"], workspace: directory });
      expect((await waitFor(store, denied.id)).status).toBe("failed");
      const customPrompt = run.mock.calls.at(-1)![0].system;
      expect(customPrompt).toContain("- blast-radius:");
      expect(customPrompt).not.toContain("- why:");
      expect(store.getAgent(denied.rootAgentId!)?.skills).toEqual(["blast-radius"]);
      expect(store.eventsSince(0, denied.id).some((event) => event.kind === "skill.read")).toBe(false);
    } finally { engine.shutdown(); store.close(); }
  });

  const setupSkill = async (directory: string) => {
    const skillDirectory = path.join(directory, ".saddlepoint", "skills", "lazy-review");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(path.join(skillDirectory, "SKILL.md"), "---\nname: lazy-review\ndescription: Review lazy skill behavior\n---\nUse the lazy review checklist.\n");
  };

  it("permission-checks, audits, and persists lazy skill reads for retries", async () => {
    const { directory, store, engine } = await fixture(setupSkill);
    const session = await engine.createSession({ prompt: "read-skill:lazy-review", profile: "general", capabilityMode: "all", workspace: directory });
    await waitFor(store, session.id);
    const root = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;
    expect(root.skills).toContain("lazy-review");
    expect(store.eventsSince(0, session.id)).toContainEqual(expect.objectContaining({ kind: "skill.read", payload: expect.objectContaining({ name: "lazy-review" }) }));
    const retry = await engine.commandAgent(root.id, { type: "retry" });
    expect(retry?.skills).toContain("lazy-review");
    await waitFor(store, session.id, ["completed", "failed"]);

    const denied = await engine.createSession({ prompt: "read-skill:lazy-review", profile: "general", capabilityMode: "custom", tools: ["filesystem.read"], workspace: directory });
    await waitFor(store, denied.id, ["failed"]);
    expect(store.eventsSince(0, denied.id).some((event) => event.kind === "skill.read")).toBe(false);
    expect(store.getSession(denied.id)?.status).toBe("failed");
    engine.shutdown(); store.close();
  });

  it("applies an explicitly selected skill to a durable follow-up", async () => {
    const { directory, store, engine } = await fixture(setupSkill);
    const session = await engine.createSession({ prompt: "Start a conversation", profile: "general", workspace: directory });
    await waitFor(store, session.id, ["completed"]);
    const firstRoot = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;

    const continuation = await engine.commandAgent(firstRoot.id, {
      type: "steer",
      message: "Apply @lazy-review to this follow-up.",
      skills: ["lazy-review"],
    });

    expect(store.getSession(session.id)?.selectedSkills).toContain("lazy-review");
    expect(continuation?.skills).toContain("lazy-review");
    expect(store.eventsSince(0, session.id)).toContainEqual(expect.objectContaining({
      kind: "skill.read",
      payload: expect.objectContaining({ name: "lazy-review", selectedBy: "composer" }),
    }));
    expect(store.eventsSince(0, session.id)).toContainEqual(expect.objectContaining({
      kind: "agent.steered",
      payload: expect.objectContaining({ message: "Apply @lazy-review to this follow-up.", skills: ["lazy-review"] }),
    }));
    await waitFor(store, session.id, ["completed"]);
    engine.shutdown(); store.close();
  });
});

describe("follow-up composer overrides", () => {
  it("persists capability and access changes while Plan stays read-only", async () => {
    const { directory, store, engine } = await fixture();
    const session = await engine.createSession({ prompt: "Start a conversation", profile: "general", workspace: directory });
    await waitFor(store, session.id, ["completed"]);
    const firstRoot = store.getAgent(store.getSession(session.id)!.rootAgentId!)!;

    const continuation = await engine.commandAgent(firstRoot.id, {
      type: "steer",
      message: "Continue with every enabled capability.",
      capabilityMode: "all",
      approvalMode: "unrestricted",
    });
    expect(store.getSession(session.id)).toMatchObject({
      capabilityMode: "all",
      selectedTools: [],
      permission: { approvalMode: "unrestricted", yolo: true, writePaths: [directory], networkHosts: ["*"] },
    });
    expect(continuation?.permission).toMatchObject({ approvalMode: "unrestricted", yolo: true });
    await waitFor(store, session.id, ["completed"]);

    const plan = await engine.createSession({ prompt: "Plan only for a repository change", capabilityMode: "default", workspace: directory });
    await waitFor(store, plan.id, ["waiting_approval"]);
    const planner = store.getAgent(store.getSession(plan.id)!.rootAgentId!)!;
    await engine.commandAgent(planner.id, {
      type: "steer",
      message: "Revise the plan with all capabilities.",
      capabilityMode: "all",
      approvalMode: "unrestricted",
    });
    expect(store.getSession(plan.id)).toMatchObject({
      profile: "plan",
      capabilityMode: "all",
      permission: { approvalMode: "unrestricted", writePaths: [] },
    });
    await waitFor(store, plan.id, ["waiting_approval"]);
    engine.shutdown(); store.close();
  });
});
