import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  AgentCommandSchema,
  CreateSessionInputSchema,
  parseComposerPrompt,
  PROTOCOL_VERSION,
  resolveTaskProfile,
  StartWorkflowInputSchema,
  TryToolInputSchema,
  type Agent,
  type AgentCommand,
  type AgentTaskItem,
  type Approval,
  type AvailableModelRoute,
  type Budget,
  type Capability,
  type CapabilityMode,
  type ContextRecord,
  type ContextRecordKind,
  type CreateSessionInput,
  type ImageAttachmentInput,
  type HarnessComponentVersions,
  type StartWorkflowInput,
  type Message,
  type MessageContent,
  type ModelRoute,
  type ModelRouteCatalog,
  type PermissionEnvelope,
  type ProviderNeutralContext,
  type Session,
  type SkillSummary,
  type TaskProfile,
  type ToolCallRecord,
  type TryToolInput,
  type RoutingDecision,
  type Usage,
  type WorktreeState,
} from "@saddlepoint/protocol";
import { adjudicateRoute, ROUTING_POLICY_VERSION } from "./adjudication.js";
import type { SaddlepointConfig } from "./config.js";
import { ArtifactStore } from "./artifacts.js";
import { defaultPermissions, effectiveApprovalMode, intersectToolPermissions, isNarrowerPermission, isWithin } from "./permissions.js";
import { recoverModelRoute, routeAllowed } from "./model-catalog.js";
import { runtimeFor, type RuntimeToolDefinition } from "./providers/index.js";
import { fallbackRoutes, parseRouteDirectives, resolveRoute } from "./routing.js";
import { SkillRegistry, type LoadedSkill } from "./skills.js";
import { StateStore } from "./store.js";
import { ToolRegistry } from "./tools.js";
import { WorktreeManager, type WorktreeResult } from "./worktrees.js";
import { WorkflowRegistry, WorkflowRunner, type WorkflowDefinition, type WorkflowAgentOptions } from "./workflows.js";
import { McpManager } from "./mcp.js";
import { contentHash, EvalRegistry, EvalRunner } from "./evals.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface AgentController {
  abort: AbortController;
  paused: boolean;
  resume?: Deferred<void>;
  runtime?: ReturnType<typeof runtimeFor>;
  executionSignal?: AbortSignal;
  mutatingEffects: boolean;
}

interface SpawnInput {
  sessionId: string;
  parentId?: string | null;
  role: string;
  task: string;
  route?: string;
  routeHint?: string;
  workflowRoute?: string;
  reuseDecision?: RoutingDecision;
  routeSnapshot?: ModelRoute;
  pinned?: boolean;
  trigger?: "prompt" | "followup" | "spawn";
  skills?: string[];
  permission?: PermissionEnvelope;
  budget?: Budget;
  logicalId?: string;
  attempt?: number;
  background?: boolean;
  ignorePromptOverrides?: boolean;
  workspace?: string;
  worktree?: WorktreeState | null;
}

interface ApprovalDecision { approved: boolean; response: unknown }
interface ApprovalWaiter extends Deferred<ApprovalDecision> {}
type ApprovalRisk = "read" | "workspace_write" | "command" | "external" | "destructive" | "authority";
interface ApprovalOptions { risk?: ApprovalRisk; mandatory?: boolean }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function now(): string { return new Date().toISOString(); }
function emptyUsage(): Usage { return { inputTokens: 0, outputTokens: 0, costUsd: 0 }; }
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

interface LoadedImageAttachment extends ImageAttachmentInput {
  absolutePath: string;
  data: Buffer;
}

function detectedImageType(data: Buffer): ImageAttachmentInput["mediaType"] | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && ["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

async function loadImageAttachments(baseDirectory: string, images: ImageAttachmentInput[]): Promise<LoadedImageAttachment[]> {
  return Promise.all(images.map(async (image) => {
    const absolutePath = path.resolve(baseDirectory, image.path);
    let details;
    try { details = await stat(absolutePath); } catch { throw new Error(`Image does not exist: ${absolutePath}`); }
    if (!details.isFile()) throw new Error(`Image is not a file: ${absolutePath}`);
    if (details.size === 0) throw new Error(`Image is empty: ${absolutePath}`);
    if (details.size > MAX_IMAGE_BYTES) throw new Error(`Image exceeds the 20 MB limit: ${absolutePath}`);
    const data = await readFile(absolutePath);
    const detected = detectedImageType(data);
    if (!detected) throw new Error(`Unsupported or invalid image file: ${absolutePath}`);
    if (detected !== image.mediaType) throw new Error(`Image media type mismatch for ${absolutePath}: expected ${detected}, received ${image.mediaType}`);
    return { ...image, absolutePath, data };
  }));
}

async function resolveWorkingDirectory(candidate: string): Promise<string> {
  const absolute = path.resolve(candidate);
  let details;
  try { details = await stat(absolute); } catch { throw new Error(`Working directory does not exist: ${absolute}`); }
  if (!details.isDirectory()) throw new Error(`Working directory is not a directory: ${absolute}`);
  return absolute;
}

function composerStateCommands(
  commands: string[],
  initial: { profile: import("@saddlepoint/protocol").TaskProfileRequest; capabilityMode: CapabilityMode; approvalMode: import("@saddlepoint/protocol").ApprovalMode },
): typeof initial {
  let state = { ...initial };
  for (const command of commands) {
    if (command === "reset") state = { profile: "auto", capabilityMode: "default", approvalMode: "contained" };
    else if (["auto", "general", "code", "research", "plan"].includes(command)) state.profile = command as typeof state.profile;
    else if (command === "default" || command === "all") state.capabilityMode = command;
    else if (command === "safe") state.approvalMode = "contained";
    else if (command === "ask") state.approvalMode = "strict";
    else if (command === "dangerous") state.approvalMode = "unrestricted";
  }
  return state;
}

class Semaphore {
  private active = 0;
  private reserved = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private limit: number) {}
  async acquire(): Promise<() => void> {
    if (this.active + this.reserved >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
      this.reserved -= 1;
    }
    this.active += 1;
    return () => {
      this.active -= 1;
      this.drain();
    };
  }

  updateLimit(limit: number): void {
    this.limit = limit;
    this.drain();
  }

  private drain(): void {
    let available = this.limit - this.active - this.reserved;
    while (available > 0 && this.queue.length > 0) {
      this.reserved += 1;
      available -= 1;
      this.queue.shift()?.();
    }
  }
}

export class HarnessEngine {
  readonly skills = new SkillRegistry();
  readonly workflows: WorkflowRunner;
  readonly workflowRegistry = new WorkflowRegistry();
  readonly evalRegistry = new EvalRegistry();
  readonly evaluations: EvalRunner;
  readonly tools = new ToolRegistry();
  readonly mcp: McpManager;
  private readonly artifacts: ArtifactStore;
  private readonly worktrees: WorktreeManager;
  private readonly semaphores = new Map<string, Semaphore>();
  private readonly controllers = new Map<string, AgentController>();
  private readonly completions = new Map<string, Deferred<Agent>>();
  private readonly approvalWaiters = new Map<string, ApprovalWaiter>();
  private readonly routeOverrides = new Map<string, Record<string, string>>();
  private readonly workflowExecutions = new Set<string>();
  private readonly workflowCompletions = new Map<string, Deferred<void>>();
  private readonly deletingSessions = new Set<string>();
  private readonly toolExecutions = new Map<string, Promise<unknown>>();
  private dynamicRoutes: Record<string, ModelRoute> = {};
  private availableModels: AvailableModelRoute[] = [];
  private modelCatalogCheckedAt = now();

  constructor(
    readonly config: SaddlepointConfig,
    readonly store: StateStore,
    stateDirectory: string,
  ) {
    this.mcp = new McpManager(store);
    this.artifacts = new ArtifactStore(path.join(stateDirectory, "artifacts"), store);
    this.worktrees = new WorktreeManager(path.join(stateDirectory, "worktrees"));
    this.workflows = new WorkflowRunner(store);
    this.evaluations = new EvalRunner(store, this.evalRegistry, stateDirectory, {
      createSession: (input) => this.createSession(input),
      commandAgent: (agentId, command) => this.commandAgent(agentId, command),
      componentVersions: () => this.componentVersions(),
    });
  }

  setModelRouteCatalog(catalog: ModelRouteCatalog, dynamicRoutes: Record<string, ModelRoute>): void {
    this.availableModels = [...catalog.routes];
    this.dynamicRoutes = { ...dynamicRoutes };
    this.modelCatalogCheckedAt = catalog.checkedAt;
  }

  modelRouteCatalog(profileName?: string): ModelRouteCatalog {
    const profile = profileName ? this.config.profiles[profileName] : undefined;
    if (profileName && !profile) throw new Error(`Unknown routing profile '${profileName}'`);
    return {
      routes: profile ? this.availableModels.filter((entry) => routeAllowed(entry.route, profile)) : [...this.availableModels],
      checkedAt: this.modelCatalogCheckedAt,
    };
  }

  private routeDefinition(route: string, recover = false): ModelRoute | undefined {
    return this.dynamicRoutes[route] ?? this.config.routes[route] ?? (recover ? recoverModelRoute(this.config, route) : undefined);
  }

  async initialize(workspace = process.cwd()): Promise<void> {
    await this.reloadConfiguration(workspace);
    for (const session of this.store.listSessions()) this.routeOverrides.set(session.id, session.routeOverrides);
    for (const approval of this.store.listApprovals().filter((item) => item.status === "pending" && item.kind !== "plan")) {
      const resolved: Approval = { ...approval, status: "denied", resolvedAt: now() };
      this.store.saveApproval(resolved);
      this.store.appendEvent("approval.resolved", { approval: resolved, recovered: true, reason: "Daemon restarted; the provider will re-request if still needed" }, approval.sessionId, approval.agentId);
    }
    for (const session of this.store.listSessions().filter((item) => item.status === "waiting_approval")) {
      if (this.store.listApprovals(session.id).some((approval) => approval.status === "pending")) continue;
      for (const agent of this.store.listAgents(session.id).filter((item) => item.status === "waiting_approval")) {
        const updated = { ...agent, status: "running" as const, updatedAt: now() };
        this.store.saveAgent(updated);
        this.store.appendEvent("agent.status", { status: "running", recovered: true, reason: "No pending approval remains" }, session.id, agent.id);
      }
      const updated = { ...session, status: "running" as const, updatedAt: now() };
      this.store.saveSession(updated);
      this.store.appendEvent("session.status", { status: "running", recovered: true, reason: "No pending approval remains" }, session.id, session.rootAgentId);
    }
    const activeAgents = this.store.listAgents().filter((agent) => ["running", "queued", "waiting_tool", "waiting_approval", "paused"].includes(agent.status));
    for (const agent of activeAgents) {
      const checkpointRuntime = agent.runtimeState?.runtime;
      const safelyRecoverable = agent.routingPending === true || agent.turnCompleted === true || ["codex", "claude", "gemini", "openai-api", "anthropic-api", "google-api", "openrouter-api"].includes(String(checkpointRuntime))
        || (agent.status === "queued" && agent.runtimeState === null);
      if (!safelyRecoverable) {
        const updated = { ...agent, status: "failed" as const, error: "Daemon restarted during a provider call that has no durable checkpoint", updatedAt: now() };
        this.store.saveAgent(updated);
        this.store.appendEvent("agent.failed", { error: updated.error, recovered: true }, agent.sessionId, agent.id);
        continue;
      }
      const route = agent.routeSnapshot ?? this.routeDefinition(agent.route, true);
      if (!route) {
        const updated = { ...agent, status: "failed" as const, error: `Configured route '${agent.route}' no longer exists`, updatedAt: now() };
        this.store.saveAgent(updated);
        this.store.appendEvent("agent.failed", { error: updated.error, recovered: true }, agent.sessionId, agent.id);
        continue;
      }
      const completion = deferred<Agent>();
      this.completions.set(agent.id, completion);
      this.controllers.set(agent.id, { abort: new AbortController(), paused: agent.status === "paused", mutatingEffects: false });
      const skills = agent.skills.map((name) => this.skills.get(name)).filter((skill): skill is LoadedSkill => skill !== undefined);
      const decision: RoutingDecision = agent.routingDecision ?? {
        selected: agent.route,
        source: agent.routingSource as RoutingDecision["source"],
        fallbacksTried: [],
        capabilities: route.capabilities,
      };
      this.store.appendEvent("system.notice", { message: "Resuming agent from durable provider checkpoint", runtimeState: agent.runtimeState }, agent.sessionId, agent.id);
      void this.executeAgent(agent, skills, decision).then(completion.resolve, completion.reject);
    }
    for (const session of this.store.listSessions().filter((item) => ["running", "queued", "paused"].includes(item.status))) {
      if (session.workflowId) {
        const workflow = this.workflowRegistry.get(session.workflowId);
        if (!workflow) {
          const updated = { ...session, status: "failed" as const, updatedAt: now() };
          this.store.saveSession(updated);
          this.store.appendEvent("session.failed", { error: `Workflow '${session.workflowId}' is no longer available during recovery` }, session.id);
        } else {
          this.store.appendEvent("system.notice", { message: "Resuming workflow from durable step checkpoints", workflowId: session.workflowId }, session.id);
          void this.executeWorkflowSession(session, workflow.document, session.workflowArgs ?? {});
        }
        continue;
      }
      const agents = this.store.listAgents(session.id);
      if (agents.some((agent) => ["running", "queued", "waiting_tool", "waiting_approval", "paused"].includes(agent.status))) continue;
      const root = agents.find((agent) => agent.id === session.rootAgentId);
      if (root?.status === "completed") await this.maybeCompleteSession(session.id);
      else {
        const updated = { ...session, status: "failed" as const, updatedAt: now() };
        this.store.saveSession(updated);
        this.store.appendEvent("session.failed", { error: root?.error ?? "No recoverable active root agent remained after restart" }, session.id, root?.id ?? null);
      }
    }
    this.evaluations.recover();
  }

  async reloadConfiguration(workspace = process.cwd()): Promise<void> {
    this.tools.configure(this.config.tools);
    this.skills.configure(this.config.skills);
    for (const [profile, semaphore] of this.semaphores) semaphore.updateLimit(this.config.profiles[profile]?.maxConcurrency ?? 1);
    await this.skills.load(workspace);
    await this.workflowRegistry.load(workspace);
    await this.evalRegistry.load(workspace);
    const mcp = await this.mcp.initialize(this.config, this.tools);
    for (const result of mcp) this.store.appendEvent("system.notice", { mcp: result });
    for (const issue of this.skills.issues()) this.store.appendEvent("system.notice", { message: "Skill could not be loaded", ...issue });
  }

  shutdown(): void {
    this.mcp.close();
  }

  componentVersions(): HarnessComponentVersions {
    return {
      protocol: String(PROTOCOL_VERSION),
      engine: contentHash({ version: 5, automaticProfiles: true, capabilityModes: true, durableRoutedTurns: true }),
      prompts: contentHash({ version: 6, profiles: ["auto", "plan", "code", "research", "general"], taskContracts: true, adaptiveOrchestration: true, lazySkills: true }),
      tools: contentHash(this.tools.catalog()),
      context: contentHash({ version: 3, source: "session-events-structured-records-provider-checkpoints-and-completed-turns" }),
      permissions: contentHash({ version: 3, modes: ["strict", "contained", "unrestricted"], capabilities: ["default", "all", "custom"], planReadOnly: true }),
      routing: contentHash({ policy: ROUTING_POLICY_VERSION, adjudication: this.config.adjudication, routes: this.config.routes, profiles: this.config.profiles, catalog: this.availableModels, dynamicRoutes: this.dynamicRoutes }),
      workflows: contentHash(this.workflowRegistry.list().map((item) => item.document)),
      skills: contentHash({ version: 3, lazyControls: true, catalog: this.skills.list().map(({ path: _path, ...skill }) => skill) }),
      evaluations: this.evalRegistry.digest(),
      orchestration: contentHash(this.config.orchestration),
      mcp: contentHash({ sdk: "@modelcontextprotocol/client@2", versionNegotiation: "auto", protocol: "2026-07-28", cache: "sqlite", inputRequiredRounds: 10 }),
    };
  }

  providerContext(
    sessionId: string,
    options: { sinceSequence?: number; eventLimit?: number; includeOutputs?: boolean } = {},
  ): ProviderNeutralContext {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session '${sessionId}' not found`);
    const eventLimit = Math.min(100, Math.max(1, options.eventLimit ?? 30));
    const events = this.store.eventsSince(Math.max(0, options.sinceSequence ?? 0), sessionId)
      .filter((event) => event.kind !== "agent.delta")
      .slice(-eventLimit);
    const snapshot = this.store.snapshot();
    const summarize = (payload: Record<string, unknown>): string => {
      const value = payload.message ?? payload.title ?? payload.status ?? payload.error ?? payload.output ?? payload.name ?? "";
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return text.length > 800 ? `${text.slice(0, 800)}…` : text;
    };
    return {
      session: {
        id: session.id,
        title: session.title,
        objective: session.prompt,
        profile: session.profile,
        status: session.status,
        workspace: session.workspace,
        usage: session.usage,
        contract: session.contract,
        orchestration: session.orchestration,
      },
      agents: this.store.listAgents(sessionId).map((agent) => ({
        id: agent.id,
        parentId: agent.parentId,
        role: agent.role,
        task: agent.task,
        taskList: agent.taskList,
        route: agent.route,
        status: agent.status,
        output: options.includeOutputs === false ? null : agent.output?.slice(0, 4_000) ?? null,
        error: agent.error,
      })),
      records: this.store.listContextRecords(sessionId),
      approvals: this.store.listApprovals(sessionId).map(({ id, agentId, kind, title, status }) => ({ id, agentId, kind, title, status })),
      artifacts: this.store.listArtifacts(sessionId),
      recentEvents: events.map((event) => ({
        sequence: event.sequence,
        agentId: event.agentId,
        kind: event.kind,
        summary: summarize(event.payload),
        createdAt: event.createdAt,
      })),
      lastSequence: snapshot.lastSequence,
    };
  }

  private permissionsForCapabilities(
    profile: TaskProfile,
    workspace: string,
    approvalMode: import("@saddlepoint/protocol").ApprovalMode,
    capabilityMode: CapabilityMode,
    selectedTools: string[],
    allowSecrets: string[],
    restrictCustomToProfile = false,
  ): PermissionEnvelope {
    const base = { ...defaultPermissions(profile, workspace, approvalMode), allowSecrets };
    if (capabilityMode === "default") return base;
    const enabled = this.tools.catalog().filter((entry) => entry.enabled);
    if (capabilityMode === "all") {
      const available = profile === "plan"
        ? enabled.filter((entry) => !entry.mutating && !entry.destructive && entry.risk !== "command")
        : enabled;
      return {
        ...base,
        tools: available.map((entry) => entry.definition.name),
        readPaths: [path.resolve(workspace)],
        writePaths: profile === "plan" ? [] : [path.resolve(workspace)],
        networkHosts: ["*"],
      };
    }
    if (restrictCustomToProfile) {
      const allowedTools = intersectToolPermissions(base.tools, selectedTools);
      const unavailable = selectedTools.filter((name) => !allowedTools.includes(name));
      if (unavailable.length > 0) throw new Error(`Tool${unavailable.length === 1 ? "" : "s"} unavailable in ${profile} mode: ${unavailable.join(", ")}`);
      return { ...base, tools: allowedTools };
    }
    const selected = selectedTools.map((name) => this.tools.get(name)).filter((entry) => entry !== undefined);
    if (profile === "plan") {
      const mutating = selectedTools.filter((_name, index) => {
        const entry = selected[index];
        return entry?.mutating || entry?.destructive || entry?.risk === "command";
      });
      if (mutating.length > 0) throw new Error(`Tool${mutating.length === 1 ? "" : "s"} unavailable in plan mode: ${mutating.join(", ")}`);
    }
    return {
      ...base,
      tools: selectedTools,
      readPaths: [path.resolve(workspace)],
      writePaths: profile !== "plan" && selected.some((entry) => entry?.mutating) ? [path.resolve(workspace)] : [],
      networkHosts: selected.some((entry, index) => entry?.externalSideEffect
        || /^(web\.|browser\.|mcp\.)/.test(selectedTools[index] ?? "")) ? ["*"] : [],
    };
  }

  async createSession(rawInput: CreateSessionInput): Promise<Session> {
    const input = CreateSessionInputSchema.parse(rawInput);
    const workspace = await resolveWorkingDirectory(input.workspace);
    const loadedImages = await loadImageAttachments(workspace, input.images);
    const parsedComposer = parseComposerPrompt(input.prompt);
    const commandState = composerStateCommands(parsedComposer.commands, {
      profile: input.profile,
      capabilityMode: rawInput.capabilityMode === undefined && input.tools.length > 0 ? "custom" : input.capabilityMode,
      approvalMode: input.yolo ? "unrestricted" : input.approvalMode,
    });
    if (!parsedComposer.prompt) throw new Error("Describe what Saddlepoint should accomplish after applying commands");
    const directive = parseRouteDirectives(parsedComposer.prompt);
    const resolution = resolveTaskProfile(directive.prompt, commandState.profile);
    const profile = resolution.profile as TaskProfile;
    const overrides = { ...directive.overrides, ...input.routeOverrides };
    const id = randomUUID();
    const timestamp = now();
    const profileConfig = this.config.profiles[input.routingProfile];
    if (!profileConfig) throw new Error(`Unknown routing profile '${input.routingProfile}'`);
    const mentionedSkills = [...directive.prompt.matchAll(/(?:^|\s)@([A-Za-z0-9][A-Za-z0-9_-]*)\b/g)]
      .map((match) => match[1]!)
      .filter((name) => this.skills.get(name));
    const requestedSkills = parsedComposer.commands.some((command) => command === "reset" || command === "default") ? [] : input.skills;
    const selectedSkills = [...new Set([...requestedSkills, ...mentionedSkills])];
    const missingSkills = requestedSkills.filter((name) => !this.skills.get(name));
    if (missingSkills.length > 0) throw new Error(`Unknown skill${missingSkills.length === 1 ? "" : "s"}: ${missingSkills.join(", ")}`);
    const selectedTools = parsedComposer.commands.some((command) => command === "reset" || command === "default" || command === "all")
      ? []
      : [...new Set(input.tools)];
    const unknownTools = selectedTools.filter((name) => !this.tools.get(name));
    if (unknownTools.length > 0) throw new Error(`Unknown or disabled tool${unknownTools.length === 1 ? "" : "s"}: ${unknownTools.join(", ")}`);
    const permission = this.permissionsForCapabilities(
      profile,
      workspace,
      commandState.approvalMode,
      commandState.capabilityMode,
      selectedTools,
      input.allowSecrets,
      rawInput.capabilityMode === undefined && input.tools.length > 0,
    );
    const session: Session = {
      id,
      title: input.title ?? (directive.prompt.slice(0, 80) || "Untitled session"),
      prompt: directive.prompt,
      profile,
      requestedProfile: commandState.profile,
      profileSource: resolution.source,
      routingProfile: input.routingProfile,
      routeOverrides: overrides,
      capabilityMode: commandState.capabilityMode,
      selectedTools,
      selectedSkills,
      workspace,
      status: "queued",
      rootAgentId: null,
      approvedPlanSessionId: null,
      workflowId: null,
      workflowArgs: null,
      origin: input.origin,
      contract: input.contract ?? {
        objective: directive.prompt,
        deliverables: [],
        nonGoals: [],
        verification: [],
        completionCriteria: [],
      },
      orchestration: { ...this.config.orchestration, ...(input.orchestration ?? {}) },
      permission,
      budget: profileConfig.budget,
      usage: emptyUsage(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.store.saveSession(session);
    this.routeOverrides.set(id, overrides);
    this.store.appendEvent("session.created", { session, routeOverrides: overrides, skills: selectedSkills, tools: selectedTools }, id);

    let root: Agent;
    try {
      for (const image of loadedImages) {
        await this.artifacts.put({ sessionId: id, kind: "image", title: path.basename(image.absolutePath), mediaType: image.mediaType, data: image.data });
      }
      root = await this.startAgent({
        sessionId: id,
        role: profile === "plan" ? "planner" : "root",
        task: directive.prompt,
        parentId: null,
        skills: selectedSkills,
      });
    } catch (error) {
      const artifacts = this.store.deleteSession(id);
      if (artifacts) await this.artifacts.deleteFilesIfUnreferenced(artifacts);
      this.routeOverrides.delete(id);
      throw error;
    }
    const updated = { ...(this.store.getSession(id) ?? session), rootAgentId: root.id, status: "running" as const, updatedAt: now() };
    this.store.saveSession(updated);
    this.store.appendEvent("session.status", { status: "running", rootAgentId: root.id }, id, root.id);
    return updated;
  }

  async tryTool(rawInput: TryToolInput): Promise<Session> {
    const input = TryToolInputSchema.parse(rawInput);
    const workspace = await resolveWorkingDirectory(input.workspace);
    const tool = this.tools.get(input.tool);
    if (!tool) throw new Error(`Unknown or disabled tool '${input.tool}'`);
    const profileEntry = this.config.profiles.default
      ? ["default", this.config.profiles.default] as const
      : Object.entries(this.config.profiles)[0];
    if (!profileEntry) throw new Error("No routing profile is configured");
    const [routingProfile, profile] = profileEntry;
    const id = randomUUID();
    const agentId = randomUUID();
    const timestamp = now();
    const permission: PermissionEnvelope = {
      ...defaultPermissions("code", workspace, input.approvalMode),
      tools: [input.tool],
      writePaths: tool.mutating ? [workspace] : [],
      networkHosts: tool.externalSideEffect || input.tool.startsWith("web.") ? ["*"] : [],
    };
    const session: Session = {
      id,
      title: `Try ${input.tool}`,
      prompt: `Direct tool trial: ${input.tool}`,
      profile: "general",
      requestedProfile: "general",
      profileSource: "explicit",
      routingProfile,
      routeOverrides: {},
      capabilityMode: "custom",
      selectedTools: [input.tool],
      selectedSkills: [],
      workspace,
      status: "queued",
      rootAgentId: agentId,
      approvedPlanSessionId: null,
      workflowId: null,
      workflowArgs: null,
      origin: { kind: "user" },
      contract: {
        objective: `Run ${input.tool} once with user-supplied input`,
        deliverables: ["Persist the tool result or failure in the session trace"],
        nonGoals: ["Invoke a model or expand the selected tool permission"],
        verification: ["The ordinary approval and tool-call pipeline reaches a terminal state"],
        completionCriteria: ["The tool call is committed or fails explicitly"],
      },
      orchestration: { ...this.config.orchestration, delegation: "disabled", maxDepth: 0, maxChildrenPerAgent: 0, maxAgentsPerSession: 1 },
      permission,
      budget: profile.budget,
      usage: emptyUsage(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const agent: Agent = {
      id: agentId,
      logicalId: randomUUID(),
      attempt: 1,
      sessionId: id,
      parentId: null,
      role: "tool-trial",
      task: `Run ${input.tool}`,
      taskList: [],
      skills: [],
      route: profile.defaultRoute,
      routingSource: "tool-trial",
      status: "queued",
      workspace,
      permission,
      budget: profile.budget,
      usage: emptyUsage(),
      output: null,
      error: null,
      runtimeState: { runtime: "tool-trial", tool: input.tool },
      worktree: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.store.saveSession(session);
    this.store.saveAgent(agent);
    this.routeOverrides.set(id, {});
    this.store.appendEvent("session.created", { session, toolTrial: { tool: input.tool, input: input.input } }, id);
    this.store.appendEvent("agent.created", { agent, source: "tool-trial", background: false }, id, agentId);
    this.controllers.set(agentId, { abort: new AbortController(), paused: false, mutatingEffects: false });
    const completion = deferred<Agent>();
    this.completions.set(agentId, completion);
    const runningSession = { ...session, status: "running" as const, updatedAt: now() };
    this.store.saveSession(runningSession);
    this.store.appendEvent("session.status", { status: "running", rootAgentId: agentId, source: "tool-trial" }, id, agentId);
    void this.runToolTrial(agent, input.tool, input.input).then(completion.resolve, completion.reject);
    return runningSession;
  }

  private async runToolTrial(initial: Agent, tool: string, input: Record<string, unknown>): Promise<Agent> {
    let agent = this.updateAgent(initial, { status: "running" });
    try {
      const result = await this.executeAgentTool(agent, tool, input, `trial:${randomUUID()}`);
      const output = typeof result === "string" ? result : JSON.stringify(result, null, 2) ?? String(result);
      agent = this.updateAgent(this.store.getAgent(agent.id) ?? agent, { status: "completed", output, error: null });
      this.store.appendEvent("agent.completed", { output, source: "tool-trial" }, agent.sessionId, agent.id);
      const session = this.store.getSession(agent.sessionId);
      if (session) {
        const completed = { ...session, status: "completed" as const, updatedAt: now() };
        this.store.saveSession(completed);
        this.store.appendEvent("session.completed", { status: "completed", output, source: "tool-trial" }, session.id, agent.id);
      }
      return agent;
    } catch (error) {
      const controller = this.controllers.get(agent.id);
      const cancelled = controller?.abort.signal.aborted === true;
      const message = error instanceof Error ? error.message : String(error);
      agent = this.updateAgent(this.store.getAgent(agent.id) ?? agent, { status: cancelled ? "cancelled" : "failed", error: message });
      this.store.appendEvent(cancelled ? "agent.status" : "agent.failed", { status: agent.status, error: message, source: "tool-trial" }, agent.sessionId, agent.id);
      const session = this.store.getSession(agent.sessionId);
      if (session) {
        const status = cancelled ? "cancelled" as const : "failed" as const;
        this.store.saveSession({ ...session, status, updatedAt: now() });
        this.store.appendEvent(cancelled ? "session.status" : "session.failed", { status, error: message, source: "tool-trial" }, session.id, agent.id);
      }
      return agent;
    } finally {
      this.controllers.delete(agent.id);
      this.completions.delete(agent.id);
    }
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const session = this.store.getSession(sessionId);
    if (!session) return false;
    if (this.deletingSessions.has(sessionId)) throw new Error(`Session '${sessionId}' is already being deleted`);
    this.deletingSessions.add(sessionId);
    try {
      const agents = this.store.listAgents(sessionId);
      for (const approval of this.store.listApprovals(sessionId).filter((item) => item.status === "pending")) {
        this.approvalWaiters.get(approval.id)?.resolve({ approved: false, response: null });
        this.approvalWaiters.delete(approval.id);
      }
      for (const agent of agents) {
        const controller = this.controllers.get(agent.id);
        if (!controller) continue;
        controller.paused = false;
        controller.resume?.resolve();
        void controller.runtime?.interrupt?.();
        controller.abort.abort(new Error("Session deleted"));
      }
      const pendingAgents = agents
        .map((agent) => this.completions.get(agent.id)?.promise)
        .filter((promise): promise is Promise<Agent> => promise !== undefined);
      const pendingWorkflow = this.workflowCompletions.get(sessionId)?.promise;
      await Promise.allSettled([...pendingAgents, ...(pendingWorkflow ? [pendingWorkflow] : [])]);

      await Promise.all(agents
        .filter((agent) => agent.worktree?.isolated && agent.worktree.status !== "removed")
        .map((agent) => this.worktrees.discard(this.worktreeResult(agent.worktree!, agent.workspace), agent.id)));

      const artifacts = this.store.deleteSession(sessionId);
      if (!artifacts) return false;
      await this.artifacts.deleteFilesIfUnreferenced(artifacts);
      this.routeOverrides.delete(sessionId);
      for (const agent of agents) {
        this.controllers.delete(agent.id);
        this.completions.delete(agent.id);
      }
      return true;
    } finally {
      this.deletingSessions.delete(sessionId);
    }
  }

  async startWorkflow(rawInput: StartWorkflowInput): Promise<Session> {
    const input = StartWorkflowInputSchema.parse(rawInput);
    const workspace = await resolveWorkingDirectory(input.workspace);
    const loaded = this.workflowRegistry.get(input.workflowId);
    if (!loaded) throw new Error(`Unknown workflow '${input.workflowId}'`);
    const profileConfig = this.config.profiles[input.routingProfile];
    if (!profileConfig) throw new Error(`Unknown routing profile '${input.routingProfile}'`);
    const id = randomUUID();
    const timestamp = now();
    const selectedSkills = [...new Set(input.skills)];
    const missingSkills = selectedSkills.filter((name) => !this.skills.get(name));
    if (missingSkills.length > 0) throw new Error(`Unknown skill${missingSkills.length === 1 ? "" : "s"}: ${missingSkills.join(", ")}`);
    const selectedTools = [...new Set(input.tools)];
    const unknownTools = selectedTools.filter((name) => !this.tools.get(name));
    if (unknownTools.length > 0) throw new Error(`Unknown or disabled tool${unknownTools.length === 1 ? "" : "s"}: ${unknownTools.join(", ")}`);
    const permission = this.permissionsForCapabilities(input.profile, workspace, input.yolo ? "unrestricted" : input.approvalMode, input.capabilityMode, selectedTools, input.allowSecrets);
    const session: Session = {
      id,
      title: input.title ?? loaded.document.description ?? loaded.document.id,
      prompt: `Workflow: ${loaded.document.id}`,
      profile: input.profile,
      requestedProfile: input.profile,
      profileSource: "explicit",
      routingProfile: input.routingProfile,
      routeOverrides: input.routeOverrides,
      capabilityMode: input.capabilityMode,
      selectedTools,
      selectedSkills,
      workspace,
      status: "running",
      rootAgentId: null,
      approvedPlanSessionId: null,
      workflowId: loaded.document.id,
      workflowArgs: input.args,
      origin: { kind: "workflow", workflowId: loaded.document.id },
      contract: {
        objective: `Execute workflow ${loaded.document.id}`,
        deliverables: loaded.document.output ? [loaded.document.output] : [],
        nonGoals: [],
        verification: ["All workflow steps complete from durable checkpoints"],
        completionCriteria: ["No workflow step or background agent failed"],
      },
      orchestration: this.config.orchestration,
      permission,
      budget: profileConfig.budget,
      usage: emptyUsage(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.store.saveSession(session);
    this.routeOverrides.set(id, input.routeOverrides);
    this.store.appendEvent("session.created", { session, workflow: { id: loaded.document.id, path: loaded.path }, args: input.args }, id);
    void this.executeWorkflowSession(session, loaded.document, input.args);
    return session;
  }

  async approvePlan(approvalId: string, approved: boolean): Promise<Session | null> {
    const approval = this.store.getApproval(approvalId);
    if (!approval || approval.kind !== "plan" || approval.status !== "pending") throw new Error("Pending plan approval not found");
    const resolved: Approval = { ...approval, status: approved ? "approved" : "denied", resolvedAt: now() };
    this.store.saveApproval(resolved);
    this.store.appendEvent("approval.resolved", { approval: resolved, durationMs: Date.now() - Date.parse(approval.createdAt) }, approval.sessionId, approval.agentId);
    const planSession = this.store.getSession(approval.sessionId);
    if (!planSession) throw new Error("Plan session not found");
    if (!approved) {
      const updated = { ...planSession, status: "cancelled" as const, updatedAt: now() };
      this.store.saveSession(updated);
      this.store.appendEvent("session.status", { status: "cancelled" }, updated.id);
      return null;
    }
    const planAgent = this.store.getAgent(approval.agentId);
    const execution = await this.createSession({
      prompt: `Execute this approved plan exactly, verifying the result:\n\n${planAgent?.output ?? planSession.prompt}`,
      title: `Execute: ${planSession.title}`,
      profile: "code",
      routingProfile: planSession.routingProfile,
      workspace: planSession.workspace,
      routeOverrides: this.routeOverrides.get(planSession.id) ?? {},
      capabilityMode: planSession.capabilityMode,
      skills: planSession.selectedSkills,
      tools: planSession.selectedTools,
      images: [],
      approvalMode: effectiveApprovalMode(planSession.permission),
      allowSecrets: planSession.permission.allowSecrets,
      yolo: planSession.permission.yolo,
      orchestration: planSession.orchestration,
      contract: {
        objective: `Execute the approved plan for ${planSession.contract?.objective ?? planSession.prompt}`,
        deliverables: planSession.contract?.deliverables ?? [],
        nonGoals: planSession.contract?.nonGoals ?? [],
        verification: planSession.contract?.verification ?? ["Verify the approved plan's resulting environment"],
        completionCriteria: planSession.contract?.completionCriteria ?? ["Every approved plan step is complete"],
      },
    });
    const linked = { ...execution, approvedPlanSessionId: planSession.id, updatedAt: now() };
    this.store.saveSession(linked);
    return linked;
  }

  async resolveApproval(
    approvalId: string,
    approved: boolean,
    response: unknown = null,
    options: { alwaysApprove?: boolean } = {},
  ): Promise<void> {
    const approval = this.store.getApproval(approvalId);
    if (!approval || approval.status !== "pending") throw new Error("Pending approval not found");
    if (options.alwaysApprove && !approved) throw new Error("Always approve requires approving the current request");
    if (options.alwaysApprove) this.enableUnrestrictedApprovals(approval.sessionId, approval.agentId);
    const resolved: Approval = { ...approval, status: approved ? "approved" : "denied", response, resolvedAt: now() };
    this.store.saveApproval(resolved);
    this.store.appendEvent("approval.resolved", {
      approval: resolved,
      durationMs: Date.now() - Date.parse(approval.createdAt),
      alwaysApprove: options.alwaysApprove === true,
    }, approval.sessionId, approval.agentId);
    this.approvalWaiters.get(approvalId)?.resolve({ approved, response });
    this.approvalWaiters.delete(approvalId);
  }

  private enableUnrestrictedApprovals(sessionId: string, requestingAgentId: string): void {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error("Session not found");
    const permission = { ...session.permission, approvalMode: "unrestricted" as const, yolo: true };
    this.store.saveSession({ ...session, permission, updatedAt: now() });
    for (const agent of this.store.listAgents(sessionId)) {
      this.store.saveAgent({
        ...agent,
        permission: { ...agent.permission, approvalMode: "unrestricted", yolo: true },
        updatedAt: now(),
      });
    }
    this.store.appendEvent("system.notice", {
      message: "Ordinary approvals set to Always approve for this task",
      approvalMode: "unrestricted",
      requestedByAgentId: requestingAgentId,
      mandatoryGatesRemain: true,
    }, sessionId, requestingAgentId);
  }

  async commandAgent(agentId: string, rawCommand: AgentCommand): Promise<Agent | null> {
    const command = AgentCommandSchema.parse(rawCommand);
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent '${agentId}' not found`);
    const controller = this.controllers.get(agentId);
    switch (command.type) {
      case "pause":
        if (!controller) throw new Error("Agent is not active");
        controller.paused = true;
        await controller.runtime?.pause?.();
        this.updateAgent(agent, { status: "paused" });
        return this.store.getAgent(agentId) ?? null;
      case "resume":
        if (!controller) throw new Error("Agent is not active");
        controller.paused = false;
        await controller.runtime?.resume?.();
        controller.resume?.resolve();
        controller.resume = undefined;
        this.updateAgent(agent, { status: "running" });
        return this.store.getAgent(agentId) ?? null;
      case "cancel":
        this.cancelTree(agent);
        return this.store.getAgent(agentId) ?? null;
      case "steer": {
        if (!command.message.trim() && command.images.length === 0) throw new Error("A message or image is required");
        let session = this.store.getSession(agent.sessionId);
        if (!session) throw new Error("Session not found");
        const followupRoute = command.route === null ? undefined : command.route ?? (this.routePinned(agent) ? this.reusableRoute(agent) : undefined);
        const routingProfile = this.config.profiles[session.routingProfile];
        if (!routingProfile || (followupRoute && (!routeAllowed(followupRoute, routingProfile) || !this.routeDefinition(followupRoute, true)))) {
          throw new Error(`Model route '${followupRoute}' is not available to routing profile '${session.routingProfile}'`);
        }
        if (followupRoute && command.images.length > 0 && !this.routeDefinition(followupRoute, true)?.capabilities.includes("vision")) {
          throw new Error(`Route '${followupRoute}' lacks capabilities: vision`);
        }
        const loadedImages = await loadImageAttachments(session.workspace, command.images);
        if (agent.parentId === null && command.route !== undefined) {
          const overrides = { ...session.routeOverrides };
          delete overrides[agent.role];
          if (command.route === null) delete overrides.root;
          else overrides.root = command.route;
          session = { ...session, routeOverrides: overrides, updatedAt: now() };
          this.store.saveSession(session);
          this.routeOverrides.set(session.id, overrides);
        }
        const requestedSkills = command.skills ? [...new Set(command.skills)] : undefined;
        const requestedTools = command.tools ? [...new Set(command.tools)] : undefined;
        const unknownSkills = requestedSkills?.filter((name) => !this.skills.get(name)) ?? [];
        if (unknownSkills.length > 0) throw new Error(`Unknown skill${unknownSkills.length === 1 ? "" : "s"}: ${unknownSkills.join(", ")}`);
        const unknownTools = requestedTools?.filter((name) => !this.tools.get(name)) ?? [];
        if (unknownTools.length > 0) throw new Error(`Unknown or disabled tool${unknownTools.length === 1 ? "" : "s"}: ${unknownTools.join(", ")}`);

        const capabilityMode = command.capabilityMode ?? (requestedTools ? "custom" : session.capabilityMode);
        const selectedTools = command.capabilityMode === "default" || command.capabilityMode === "all"
          ? []
          : requestedTools ?? session.selectedTools;
        const selectedSkills = command.capabilityMode === "default"
          ? requestedSkills ?? []
          : command.capabilityMode === "custom" && requestedSkills
            ? requestedSkills
            : [...new Set([...session.selectedSkills, ...(requestedSkills ?? [])])];
        const approvalMode = command.approvalMode ?? effectiveApprovalMode(session.permission);
        const hasDraftOverrides = command.capabilityMode !== undefined
          || command.tools !== undefined
          || command.skills !== undefined
          || command.approvalMode !== undefined;
        let currentAgent = agent;
        if (hasDraftOverrides) {
          const permission = this.permissionsForCapabilities(
            session.profile,
            session.workspace,
            approvalMode,
            capabilityMode,
            selectedTools,
            session.permission.allowSecrets,
          );
          session = {
            ...session,
            capabilityMode,
            selectedTools,
            selectedSkills,
            permission,
            updatedAt: now(),
          };
          this.store.saveSession(session);
          for (const existingAgent of this.store.listAgents(session.id)) {
            const nextPermission = existingAgent.id === agent.id
              ? permission
              : command.approvalMode === undefined
                ? existingAgent.permission
                : { ...existingAgent.permission, approvalMode, yolo: approvalMode === "unrestricted" };
            const nextSkills = existingAgent.id === agent.id
              ? [...new Set([...existingAgent.skills, ...(requestedSkills ?? [])])]
              : existingAgent.skills;
            this.store.saveAgent({ ...existingAgent, permission: nextPermission, skills: nextSkills, updatedAt: now() });
          }
          currentAgent = this.store.getAgent(agent.id) ?? agent;
          this.store.appendEvent("system.notice", {
            message: "Conversation overrides applied",
            capabilityMode,
            selectedTools,
            selectedSkills,
            approvalMode,
            mandatoryGatesRemain: true,
          }, session.id, agent.id);
        }
        const newlyLoadedSkills = (requestedSkills ?? [])
          .filter((name) => !agent.skills.includes(name))
          .map((name) => this.skills.get(name))
          .filter((skill): skill is LoadedSkill => skill !== undefined);
        for (const skillName of requestedSkills ?? []) {
          const skill = this.skills.get(skillName)!;
          this.store.appendEvent("skill.read", {
            name: skill.name,
            digest: skill.digest,
            source: skill.source,
            selectedBy: "composer",
          }, session.id, agent.id);
        }
        const imageContent: MessageContent[] = [];
        const imageEvents: Array<{ artifactId: string; title: string; mediaType: string; size: number }> = [];
        for (const image of loadedImages) {
          const artifact = await this.artifacts.put({
            sessionId: session.id,
            agentId: agent.id,
            kind: "image",
            title: path.basename(image.absolutePath),
            mediaType: image.mediaType,
            data: image.data,
          });
          imageContent.push({ type: "image", mediaType: artifact.mediaType, artifactId: artifact.id });
          imageEvents.push({ artifactId: artifact.id, title: artifact.title, mediaType: artifact.mediaType, size: artifact.size });
        }
        const followupText = command.message.trim() || "Describe the attached image.";
        const runtimeFollowupText = newlyLoadedSkills.length === 0 ? followupText : [
          "The user explicitly selected these skill instructions for this follow-up:",
          ...newlyLoadedSkills.map((skill) => `<skill name="${skill.name}">\n${skill.body}\n</skill>`),
          `User follow-up:\n${followupText}`,
        ].join("\n\n");
        const followup = this.userMessage([{ type: "text", text: runtimeFollowupText }, ...imageContent]);
        this.store.appendEvent("agent.steered", {
          message: followupText,
          input: followup,
          images: imageEvents,
          skills: requestedSkills ?? [],
          tools: requestedTools ?? [],
          capabilityMode: command.capabilityMode ?? null,
          approvalMode: command.approvalMode ?? null,
          route: command.route ?? null,
        }, agent.sessionId, agent.id);
        // Re-read after asynchronous attachment work: the provider may have completed meanwhile.
        const latest = this.store.getAgent(agent.id) ?? agent;
        if (this.controllers.has(agent.id) && !["completed", "failed", "cancelled"].includes(latest.status)) {
          this.updateAgent(latest, { pendingInputs: [...(latest.pendingInputs ?? []), { message: followup, route: command.route }] });
          const pendingApprovals = this.store.listApprovals(agent.sessionId)
            .filter((item) => item.status === "pending" && item.agentId === agent.id);
          for (const approval of pendingApprovals) {
            await this.resolveApproval(approval.id, false, { reason: "superseded_by_message", message: followupText });
          }
          return this.store.getAgent(agent.id) ?? null;
        }
        if (!["completed", "failed", "cancelled"].includes(latest.status)) throw new Error("Agent is not available for a message yet");
        if (session.workflowId) throw new Error("Completed workflows cannot be continued as a conversation");
        for (const approval of this.store.listApprovals(session.id).filter((item) => item.status === "pending" && item.kind === "plan" && item.agentId === agent.id)) {
          const resolved: Approval = {
            ...approval,
            status: "denied",
            response: { reason: "superseded_by_message", message: followupText },
            resolvedAt: now(),
          };
          this.store.saveApproval(resolved);
          this.store.appendEvent("approval.resolved", { approval: resolved, superseded: true }, session.id, approval.agentId);
        }
        return this.startManualAgent(agent, {
          sessionId: agent.sessionId,
          parentId: agent.parentId,
          role: agent.role,
          task: runtimeFollowupText,
          route: followupRoute,
          routeSnapshot: command.route === undefined && followupRoute === agent.route ? agent.routeSnapshot : undefined,
          trigger: "followup",
          permission: currentAgent.permission,
          budget: agent.budget,
          skills: currentAgent.skills,
          logicalId: agent.logicalId,
          attempt: agent.attempt + 1,
          ignorePromptOverrides: true,
          workspace: agent.workspace,
          worktree: agent.worktree,
        }, true);
      }
      case "retry":
        return this.startManualAgent(agent, {
          sessionId: agent.sessionId,
          parentId: agent.parentId,
          role: agent.role,
          task: agent.task,
          route: this.reusableRoute(agent),
          reuseDecision: agent.routingDecision,
          routeSnapshot: agent.routeSnapshot,
          pinned: agent.routingPinned,
          permission: agent.permission,
          budget: agent.budget,
          skills: agent.skills,
          logicalId: agent.logicalId,
          attempt: agent.attempt + 1,
          ignorePromptOverrides: true,
        }, true);
      case "fork":
        return this.startManualAgent(agent, {
          sessionId: agent.sessionId,
          parentId: agent.id,
          role: agent.role,
          task: command.task ?? `${agent.task}\n\nPrior attempt output:\n${agent.output ?? agent.error ?? "No output"}`,
          route: command.route,
          permission: agent.permission,
          budget: agent.budget,
          skills: agent.skills,
          ignorePromptOverrides: true,
        }, false);
      case "reassign":
        return this.startManualAgent(agent, {
          sessionId: agent.sessionId,
          parentId: agent.parentId,
          role: agent.role,
          task: command.task ?? `${agent.task}\n\nPrior attempt output:\n${agent.output ?? agent.error ?? "No output"}`,
          route: command.route,
          permission: agent.permission,
          budget: agent.budget,
          skills: agent.skills,
          logicalId: agent.logicalId,
          attempt: agent.attempt + 1,
          ignorePromptOverrides: true,
        }, true);
      case "merge": {
        if (!agent.worktree?.isolated) throw new Error("Agent does not have an isolated worktree");
        const session = this.store.getSession(agent.sessionId);
        if (!session) throw new Error("Session not found");
        const parent = agent.parentId ? this.store.getAgent(agent.parentId) : undefined;
        const targetWorkspace = command.target === "session" ? session.workspace : parent?.workspace ?? session.workspace;
        const approved = await this.requestApproval(session, agent.id, "tool", "Merge agent worktree", {
          agentId: agent.id,
          branch: agent.worktree.branch,
          sourceWorkspace: agent.workspace,
          targetWorkspace,
        }, { risk: "destructive", mandatory: true });
        if (!approved) throw new Error("Worktree merge was denied");
        try {
          const result = await this.worktrees.merge(this.worktreeResult(agent.worktree, agent.workspace), targetWorkspace, agent.id);
          const worktree: WorktreeState = { ...agent.worktree, status: "merged", targetWorkspace, mergedCommit: result.commit };
          const updated = this.updateAgent(agent, { worktree });
          this.store.appendEvent("system.notice", { message: result.changed ? "Agent worktree merged" : "Agent worktree had no changes", result }, session.id, agent.id);
          return updated;
        } catch (error) {
          const worktree: WorktreeState = { ...agent.worktree, status: "conflict", targetWorkspace, error: error instanceof Error ? error.message : String(error) };
          this.updateAgent(agent, { worktree });
          throw error;
        }
      }
      case "cleanup_worktree": {
        if (!agent.worktree?.isolated) throw new Error("Agent does not have an isolated worktree");
        if (agent.worktree.status !== "merged") throw new Error("Only a merged worktree can be cleaned up");
        await this.worktrees.cleanup(this.worktreeResult(agent.worktree, agent.workspace));
        const updated = this.updateAgent(agent, { worktree: { ...agent.worktree, status: "removed" } });
        this.store.appendEvent("system.notice", { message: "Agent worktree removed", branch: agent.worktree.branch }, agent.sessionId, agent.id);
        return updated;
      }
    }
  }

  async executeWorkflow<T>(sessionId: string, definition: WorkflowDefinition<T>, args: unknown): Promise<T> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session '${sessionId}' not found`);
    return this.workflows.run(definition, args, {
      sessionId,
      spawn: async <R>(stepId: string, task: string, options?: WorkflowAgentOptions) => {
        const checkpoint = this.store.getWorkflowStepRecord(sessionId, definition.id, stepId);
        const linkedId = (checkpoint?.output as { agentId?: string } | undefined)?.agentId;
        const linked = linkedId ? this.store.getAgent(linkedId) : undefined;
        if (linked) {
          if (options?.background) return { agentId: linked.id } as R;
          const completed = ["completed", "failed", "cancelled"].includes(linked.status) ? linked : await this.waitForAgent(linked.id);
          if (completed.status !== "completed") throw new Error(completed.error ?? `Workflow agent '${linked.id}' ${completed.status}`);
          return completed.output as R;
        }
        const agent = await this.startAgent({ sessionId, role: options?.role ?? "general", task, workflowRoute: options?.route, skills: options?.skills, budget: options?.budget, background: options?.background });
        this.store.saveWorkflowStep(sessionId, definition.id, stepId, "running", { agentId: agent.id, background: options?.background ?? false });
        if (options?.background) return { agentId: agent.id } as R;
        const completed = await this.waitForAgent(agent.id);
        if (completed.status !== "completed") throw new Error(completed.error ?? `Workflow agent '${agent.id}' ${completed.status}`);
        return completed.output as R;
      },
      approve: async (_stepId, title, detail) => this.requestApproval(session, session.rootAgentId ?? "workflow", "tool", title, detail, { risk: "external", mandatory: true }),
      phase: (title) => { this.store.appendEvent("workflow.phase", { title, workflowId: definition.id }, sessionId); },
      remainingBudget: () => this.remainingBudget(sessionId),
    });
  }

  private async executeWorkflowSession(session: Session, document: import("./workflows.js").WorkflowDocument, args: unknown): Promise<void> {
    if (this.workflowExecutions.has(session.id)) return;
    this.workflowExecutions.add(session.id);
    const workflowCompletion = deferred<void>();
    this.workflowCompletions.set(session.id, workflowCompletion);
    try {
      const output = await this.workflows.runDocument(document, args, {
        sessionId: session.id,
        spawn: async <R>(stepId: string, task: string, options?: WorkflowAgentOptions) => {
          const checkpoint = this.store.getWorkflowStepRecord(session.id, document.id, stepId);
          const linkedId = (checkpoint?.output as { agentId?: string } | undefined)?.agentId;
          const linked = linkedId ? this.store.getAgent(linkedId) : undefined;
          if (linked) {
            if (options?.background) return { agentId: linked.id } as R;
            const completed = ["completed", "failed", "cancelled"].includes(linked.status) ? linked : await this.waitForAgent(linked.id);
            if (completed.status !== "completed") throw new Error(completed.error ?? `Workflow agent '${linked.id}' ${completed.status}`);
            return completed.output as R;
          }
          const agent = await this.startAgent({ sessionId: session.id, role: options?.role ?? "general", task, workflowRoute: options?.route, skills: options?.skills, budget: options?.budget, background: options?.background });
          this.store.saveWorkflowStep(session.id, document.id, stepId, "running", { agentId: agent.id, background: options?.background ?? false });
          const current = this.store.getSession(session.id);
          if (current && current.rootAgentId === null) this.store.saveSession({ ...current, rootAgentId: agent.id, updatedAt: now() });
          if (options?.background) return { agentId: agent.id } as R;
          const completed = await this.waitForAgent(agent.id);
          if (completed.status !== "completed") throw new Error(completed.error ?? `Workflow agent '${agent.id}' ${completed.status}`);
          return completed.output as R;
        },
        approve: async (_stepId, title, detail) => this.requestApproval(session, session.rootAgentId ?? "workflow", "tool", title, detail, { risk: "external", mandatory: true }),
        phase: (title) => {
          if (this.deletingSessions.has(session.id)) throw new Error("Session deleted");
          this.store.appendEvent("workflow.phase", { title, workflowId: document.id }, session.id);
        },
        remainingBudget: () => this.remainingBudget(session.id),
      });
      const background = this.store.listAgents(session.id).filter((agent) => ["queued", "running", "waiting_tool", "waiting_approval", "paused"].includes(agent.status));
      const completedBackground = await Promise.all(background.map((agent) => this.waitForAgent(agent.id)));
      const failed = completedBackground.find((agent) => agent.status !== "completed");
      if (failed) throw new Error(failed.error ?? `Background workflow agent '${failed.id}' ${failed.status}`);
      if (this.deletingSessions.has(session.id)) return;
      await this.artifacts.put({ sessionId: session.id, kind: "result", title: `Workflow ${document.id} result`, mediaType: "application/json", data: JSON.stringify(output, null, 2) });
      const current = this.store.getSession(session.id) ?? session;
      this.store.saveSession({ ...current, status: "completed", updatedAt: now() });
      this.store.appendEvent("session.completed", { status: "completed", workflowId: document.id, output }, session.id, current.rootAgentId);
    } catch (error) {
      if (this.deletingSessions.has(session.id)) return;
      const current = this.store.getSession(session.id) ?? session;
      this.store.saveSession({ ...current, status: "failed", updatedAt: now() });
      this.store.appendEvent("session.failed", { workflowId: document.id, error: error instanceof Error ? error.message : String(error) }, session.id, current.rootAgentId);
    } finally {
      this.workflowExecutions.delete(session.id);
      this.workflowCompletions.delete(session.id);
      workflowCompletion.resolve();
    }
  }

  private async startAgent(input: SpawnInput): Promise<Agent> {
    if (this.deletingSessions.has(input.sessionId)) throw new Error("Session is being deleted");
    const session = this.store.getSession(input.sessionId);
    if (!session) throw new Error(`Session '${input.sessionId}' not found`);
    const parent = input.parentId ? this.store.getAgent(input.parentId) : undefined;
    this.assertAgentLimit(session, parent);
    const skillNames = input.skills ?? parent?.skills ?? session.selectedSkills;
    const skills = skillNames.map((name) => this.skills.get(name)).filter((skill) => skill !== undefined);
    const skillRoute = skills.map((skill) => skill.saddlepoint.route).find((route) => route);
    const requiredCapabilities: Capability[] = ["text"];
    if ((input.parentId ?? null) === null && this.store.listArtifacts(session.id).some((artifact) => artifact.kind === "image")) {
      requiredCapabilities.push("vision");
    }
    const decision = input.reuseDecision ?? resolveRoute(this.config, {
      profile: session.routingProfile,
      role: input.role,
      root: !input.parentId,
      promptOverrides: input.ignorePromptOverrides ? {} : this.routeOverrides.get(session.id),
      spawnRoute: input.route,
      workflowRoute: input.workflowRoute,
      skillRoute,
      requiredCapabilities: [],
    }, this.dynamicRoutes);
    const pinned = input.pinned ?? ["prompt", "spawn", "workflow", "skill"].includes(decision.source);
    const routeSnapshot = input.routeSnapshot ?? this.routeDefinition(decision.selected, true)!;
    const automaticCandidate = this.config.adjudication?.enabled !== false && this.config.profiles[session.routingProfile]?.automaticRouting !== false
      && this.availableModels.some((entry) => entry.routingMetadata?.authenticated && entry.routingMetadata.capabilityEvidence
        && routeAllowed(entry.route, this.config.profiles[session.routingProfile]!) && requiredCapabilities.every((capability) => entry.capabilities.includes(capability)));
    if (pinned || !automaticCandidate) {
      const missing = requiredCapabilities.filter((capability) => !routeSnapshot.capabilities.includes(capability));
      if (missing.length) throw new Error(`Route '${decision.selected}' lacks capabilities: ${missing.join(", ")}`);
    }
    let permission = input.permission ?? parent?.permission ?? session.permission;
    if (parent && !isNarrowerPermission(permission, parent.permission)) throw new Error("Child permissions must narrow parent permissions");
    const skillTools = skills.flatMap((skill) => skill.saddlepoint.tools ?? []);
    if (skillTools.length > 0) permission = { ...permission, tools: intersectToolPermissions(permission.tools, skillTools) };
    const id = randomUUID();
    const sourceWorkspace = input.workspace ?? parent?.workspace ?? session.workspace;
    let workspace = sourceWorkspace;
    let worktree: WorktreeState | null = input.worktree ?? null;
    if (session.profile === "code" && input.workspace === undefined) {
      const isolated = await this.worktrees.create(sourceWorkspace, id);
      workspace = isolated.workspace;
      if (isolated.isolated) {
        permission = {
          ...permission,
          readPaths: permission.readPaths.map(() => workspace),
          writePaths: permission.writePaths.map(() => workspace),
        };
        worktree = {
          isolated: true,
          repository: isolated.repository,
          branch: isolated.branch,
          baseCommit: isolated.baseCommit,
          sourceWorkspace,
          status: "active",
        };
      } else {
        worktree = { isolated: false, sourceWorkspace, status: "unavailable", error: isolated.reason };
        this.store.appendEvent("system.notice", { message: "Agent is using the shared workspace because git worktree isolation was unavailable", reason: isolated.reason }, session.id, id);
      }
    }
    const timestamp = now();
    const agent: Agent = {
      id,
      logicalId: input.logicalId ?? randomUUID(),
      attempt: input.attempt ?? 1,
      sessionId: session.id,
      parentId: input.parentId ?? null,
      role: input.role,
      task: input.task,
      taskList: [],
      skills: skillNames,
      route: decision.selected,
      routingSource: decision.source,
      routingDecision: decision,
      routeSnapshot,
      routingPending: !input.reuseDecision,
      routingPinned: pinned,
      routingHint: input.routeHint,
      routingTrigger: input.trigger ?? (input.parentId ? "spawn" : "prompt"),
      pendingInputs: [],
      activeInput: { id: `initial-${id}`, role: "user", content: [{ type: "text", text: input.task }], createdAt: timestamp },
      status: "queued",
      workspace,
      permission,
      budget: input.budget ?? session.budget,
      usage: emptyUsage(),
      output: null,
      error: null,
      runtimeState: null,
      worktree,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.store.saveAgent(agent);
    this.store.appendEvent("agent.created", { agent, background: input.background ?? false }, session.id, id);
    this.store.appendEvent("agent.route", { decision }, session.id, id);
    const completion = deferred<Agent>();
    this.completions.set(id, completion);
    this.controllers.set(id, { abort: new AbortController(), paused: false, mutatingEffects: false });
    void this.executeAgent(agent, skills, decision).then(completion.resolve, completion.reject);
    return agent;
  }

  private routePinned(agent: Agent): boolean {
    return agent.routingPinned ?? ["prompt", "spawn", "workflow", "skill"].includes(agent.routingSource);
  }

  private runtimeContextHash(agent: Agent): string {
    return contentHash({ permission: agent.permission, tools: this.toolDefinitions(agent), skills: agent.skills.map((name) => ({ name, digest: this.skills.get(name)?.digest })) });
  }

  private reusableRoute(agent: Agent): string {
    const session = this.store.getSession(agent.sessionId);
    if (!session) throw new Error(`Session '${agent.sessionId}' not found`);
    const profile = this.config.profiles[session.routingProfile];
    if (!profile) throw new Error(`Unknown routing profile '${session.routingProfile}'`);
    const allowed = routeAllowed(agent.route, profile);
    if (allowed && this.routeDefinition(agent.route, true)) return agent.route;
    this.store.appendEvent("system.notice", {
      message: "Legacy agent route is unavailable; using the routing profile default",
      previousRoute: agent.route,
      selectedRoute: profile.defaultRoute,
    }, session.id, agent.id);
    return profile.defaultRoute;
  }

  private async startManualAgent(original: Agent, input: SpawnInput, replaceOriginal: boolean): Promise<Agent> {
    const next = await this.startAgent(input);
    const session = this.store.getSession(original.sessionId);
    if (!session) return next;
    const replacesRoot = replaceOriginal && session.rootAgentId === original.id;
    const updated: Session = {
      ...session,
      status: this.store.listApprovals(session.id).some((approval) => approval.status === "pending") ? "waiting_approval" : "running",
      rootAgentId: replacesRoot ? next.id : session.rootAgentId,
      updatedAt: now(),
    };
    this.store.saveSession(updated);
    this.store.appendEvent("session.status", {
      status: updated.status,
      command: replaceOriginal ? "replacement" : "fork",
      previousAgentId: original.id,
      agentId: next.id,
      recoveredRoute: next.route !== original.route,
    }, session.id, next.id);
    return next;
  }

  private async preflight(agent: Agent, session: Session, messages: Message[], signal: AbortSignal): Promise<Agent> {
    if (!agent.routingPending) return agent;
    const baseline = agent.routingDecision!;
    const baselineRoute = agent.routingPinned && baseline.selected === agent.route
      ? agent.routeSnapshot ?? this.routeDefinition(baseline.selected, true)!
      : this.routeDefinition(baseline.selected, true)!;
    const text = (message: Message) => message.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
    const current = agent.activeInput ?? messages.at(-1)!;
    const request = text(current);
    const required: Capability[] = ["text", "tools"];
    if (messages.some((message) => message.content.some((item) => item.type === "image"))) required.push("vision");
    const skills = agent.skills.map((name) => this.skills.get(name)).filter((skill) => skill !== undefined);
    const system = this.systemPrompt(agent, session, skills.map((skill) => skill.body));
    const result = await adjudicateRoute({
      config: this.config, profile: this.config.profiles[session.routingProfile]!, baseline, baselineRoute,
      pinned: agent.routingPinned === true, trigger: agent.routingTrigger ?? "prompt", inputId: current.id,
      state: {
        request: request.slice(0, 7_000), role: agent.role, taskProfile: session.profile,
        conversation: messages.filter((message) => message.id !== current.id).slice(-6).map((message) => ({ role: message.role, text: text(message).slice(0, 450) })),
        contract: JSON.stringify(session.contract).slice(0, 900),
        parentAssignment: agent.parentId ? this.store.getAgent(agent.parentId)?.task.slice(0, 700) : undefined,
        skills: skills.map((skill) => ({ name: skill.name, description: skill.description?.slice(0, 150) })),
        records: this.store.listContextRecords(session.id).slice(-4).map((record) => ({ kind: record.kind, title: record.title, content: record.content.slice(0, 250) })),
        attachments: messages.flatMap((message) => message.content.filter((item) => item.type === "image").map((item) => ({ type: item.type, mediaType: item.mediaType }))),
        suggestedRoute: agent.routingHint, truncated: request.length > 7_000,
      },
      contextTokens: Buffer.byteLength(system) + messages.reduce((sum, message) => sum + Buffer.byteLength(text(message)), 0),
      required, catalog: this.availableModels, definitions: { ...this.config.routes, ...this.dynamicRoutes },
      budget: this.effectiveBudget(session, agent), signal,
      onUsage: (extra) => this.store.transaction(() => {
        const latest = this.store.getAgent(agent.id);
        if (!latest || this.deletingSessions.has(session.id)) return;
        const usage = { inputTokens: latest.usage.inputTokens + extra.inputTokens, outputTokens: latest.usage.outputTokens + extra.outputTokens, costUsd: latest.usage.costUsd + extra.costUsd };
        this.addSessionUsage(session.id, extra);
        this.updateAgent(latest, { usage, turnUsageBase: usage });
      }),
    });
    signal.throwIfAborted();
    const profile = this.config.profiles[session.routingProfile]!;
    if (!routeAllowed(result.decision.selected, profile)) throw new Error("Selected route is no longer allowed by this profile");
    if (result.decision.source === "jev" && !this.availableModels.some((entry) => entry.route === result.decision.selected && entry.routingMetadata?.authenticated)) {
      result.route = baselineRoute;
      result.decision = { ...baseline, reasoning: baselineRoute.reasoning, capabilities: baselineRoute.capabilities, adjudication: { ...result.decision.adjudication!, outcome: "fallback", reason: "Selected candidate is no longer connected" } };
    }
    const prior = agent.routeSnapshot;
    const compatible = prior && ["provider", "runtime", "model", "auth", "baseUrl"].every((key) => prior[key as keyof ModelRoute] === result.route[key as keyof ModelRoute])
      && (!agent.runtimeState?.followupPending || agent.runtimeState.harnessContextHash === this.runtimeContextHash(agent));
    return this.store.transaction(() => {
      const latest = this.store.getAgent(agent.id) ?? agent;
      const usage = latest.usage;
      const updated = this.updateAgent(latest, {
        route: result.decision.selected, routingSource: result.decision.source, routeSnapshot: result.route,
        routingDecision: result.decision, routingPending: false, usage, turnUsageBase: usage,
        runtimeState: compatible ? latest.runtimeState : null,
      });
      this.store.appendEvent("agent.route", { decision: result.decision }, session.id, agent.id);
      return updated;
    });
  }

  private nextAgentInput(agent: Agent, session: Session): Agent | null {
    const latest = this.store.getAgent(agent.id) ?? agent;
    const [next, ...pendingInputs] = latest.pendingInputs ?? [];
    if (!next) return null;
    const pin = next.route === null ? undefined : next.route ?? (this.routePinned(latest) ? latest.route : undefined);
    const skillRoute = latest.skills.map((name) => this.skills.get(name)?.saddlepoint.route).find(Boolean);
    const decision = resolveRoute(this.config, {
      profile: session.routingProfile, role: latest.role, root: latest.parentId === null,
      spawnRoute: pin, skillRoute, requiredCapabilities: [],
    }, this.dynamicRoutes);
    return this.updateAgent(latest, {
      pendingInputs, activeInput: next.message, routingTrigger: "followup", routingPending: true,
      routingPinned: ["spawn", "skill"].includes(decision.source), routingDecision: decision,
      turnCompleted: false, turnUsageBase: latest.usage,
      runtimeState: latest.runtimeState ? { ...latest.runtimeState, followupPending: true, usage: emptyUsage(), output: [] } : null,
    });
  }

  private async executeAgent(initial: Agent, skills: LoadedSkill[], decision: RoutingDecision): Promise<Agent> {
    const initialSession = this.store.getSession(initial.sessionId);
    if (!initialSession) throw new Error(`Session '${initial.sessionId}' not found`);
    const release = await this.semaphoreFor(initialSession.routingProfile).acquire();
    let agent = this.store.getAgent(initial.id) ?? initial;
    const controller = this.controllers.get(agent.id)!;
    let durationExpired = false;
    let durationTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const durationAbort = new AbortController();
      controller.executionSignal = AbortSignal.any([controller.abort.signal, durationAbort.signal]);
      const duration = this.effectiveBudget(initialSession, agent).maxDurationMs;
      if (duration !== undefined) {
        durationTimer = setTimeout(() => { durationExpired = true; durationAbort.abort(new Error("Agent duration budget exhausted")); void controller.runtime?.interrupt?.(); }, duration);
        durationTimer.unref?.();
      }
      for (;;) {
        await this.waitIfPaused(agent.id);
        controller.executionSignal.throwIfAborted();
        agent = this.store.getAgent(agent.id) ?? agent;
        const session = this.store.getSession(agent.sessionId)!;
        if (agent.turnCompleted) {
          const next = this.nextAgentInput(agent, session);
          if (!next) {
            agent = this.closeAgentTaskList(agent, "Agent finished before completing this item");
            agent = this.updateAgent(agent, { status: "completed", error: null });
            this.store.appendEvent("agent.completed", { output: agent.output, usage: agent.usage }, session.id, agent.id);
            await this.onAgentTerminal(agent);
            return agent;
          }
          agent = next;
          controller.mutatingEffects = false;
        }
        this.assertBudget(session, agent);
        const messages = await this.initialMessages(agent, session);
        agent = await this.preflight(agent, session, messages, controller.executionSignal);
        await this.waitIfPaused(agent.id);
        controller.executionSignal.throwIfAborted();
        this.assertBudget(this.store.getSession(session.id)!, agent);
        decision = agent.routingDecision ?? decision;
        skills = agent.skills.map((name) => this.skills.get(name)).filter((skill): skill is LoadedSkill => skill !== undefined);
        const system = this.systemPrompt(agent, this.store.getSession(session.id)!, skills.map((skill) => skill.body));
        const required: Capability[] = ["text", "tools"];
        if (messages.some((message) => message.content.some((item) => item.type === "image"))) required.push("vision");
        const selected = agent.routeSnapshot ?? this.routeDefinition(agent.route, true);
        const missing = required.filter((capability) => !selected?.capabilities.includes(capability));
        if (missing.length) throw new Error(`Route '${agent.route}' lacks capabilities: ${missing.join(", ")}`);
        const routes = [agent.route, ...fallbackRoutes(this.config, session.routingProfile, agent.route, this.dynamicRoutes)];
        let lastError: unknown;
        let completed = false;
        for (const [index, routeName] of routes.entries()) {
          const route = index === 0 ? selected : this.routeDefinition(routeName, true);
          if (!route || !required.every((capability) => route.capabilities.includes(capability))) continue;
          if (index > 0) {
            decision = { ...decision, selected: routeName, source: "fallback", reasoning: route.reasoning, capabilities: route.capabilities, fallbacksTried: routes.slice(0, index) };
            agent = this.updateAgent(agent, { route: routeName, routeSnapshot: route, routingSource: "fallback", routingDecision: decision, runtimeState: null, turnUsageBase: agent.usage });
            this.store.appendEvent("agent.route", { decision }, session.id, agent.id);
          }
          if (!agent.turnUsageBase) agent = this.updateAgent(agent, { turnUsageBase: agent.runtimeState ? emptyUsage() : agent.usage });
          const modelCallId = randomUUID();
          const started = Date.now();
          try {
            agent = this.updateAgent(agent, { status: "running" });
            const runtime = runtimeFor(route);
            controller.runtime = runtime;
            const budget = this.effectiveBudget(this.store.getSession(session.id)!, agent);
            const checkpointUsage = agent.runtimeState?.usage as Usage | undefined;
            const runtimeBudget = { ...budget,
              maxTokens: budget.maxTokens === undefined ? undefined : budget.maxTokens + (checkpointUsage?.inputTokens ?? 0) + (checkpointUsage?.outputTokens ?? 0),
              maxCostUsd: budget.maxCostUsd === undefined ? undefined : budget.maxCostUsd + (checkpointUsage?.costUsd ?? 0),
            };
            this.store.appendEvent("model.started", {
              modelCallId, route: routeName, provider: route.provider, runtime: route.runtime, model: route.model, reasoning: route.reasoning,
              inputId: agent.activeInput?.id, messageCount: messages.length,
              contextCharacters: messages.reduce((sum, message) => sum + message.content.reduce((count, item) => count + (item.type === "text" ? item.text.length : 0), 0), 0),
              toolCount: this.toolDefinitions(agent).length,
            }, session.id, agent.id, { spanId: modelCallId, parentSpanId: agent.id });
            const runtimeContextHash = this.runtimeContextHash(agent);
            const result = await runtime.run({
              agentId: agent.id, workspace: agent.workspace, system, messages, route, permission: agent.permission,
              budget: runtimeBudget, tools: this.toolDefinitions(agent), skills: skills.map(({ name, path: skillPath }) => ({ name, path: skillPath })),
              checkpoint: agent.runtimeState, continuation: agent.runtimeState?.followupPending === true, signal: controller.executionSignal,
              onDelta: (delta, metadata) => this.store.appendEvent("agent.delta", { delta, ...metadata }, session.id, agent.id),
              onActivity: (activity) => this.store.appendEvent("agent.activity", { activity }, session.id, agent.id),
              onCheckpoint: (state) => { agent = this.store.transaction(() => this.updateCheckpoint(agent, { ...state, harnessContextHash: runtimeContextHash })); },
              executeTool: (name, input, callId) => this.executeAgentTool(agent, name, input, callId),
              requestApproval: (kind, title, detail) => this.handleRuntimeApproval(session, agent.id, kind, title, detail),
              requestInput: (title, detail) => this.requestInput(session, agent.id, title, detail),
            });
            controller.executionSignal.throwIfAborted();
            agent = this.store.transaction(() => {
              const updated = this.recordAgentUsage(agent, result.usage);
              this.store.appendEvent("model.completed", {
                modelCallId, route: routeName, durationMs: Date.now() - started, usage: result.usage,
                outputCharacters: result.text.length, message: this.assistantMessage(result.text), inputId: agent.activeInput?.id,
              }, session.id, agent.id, { spanId: modelCallId, parentSpanId: agent.id });
              return this.updateAgent(updated, { turnCompleted: true, output: result.text });
            });
            this.assertAgentUsageBudget(agent);
            const total = this.store.getSession(session.id)!;
            if (total.budget.maxTokens !== undefined && total.usage.inputTokens + total.usage.outputTokens > total.budget.maxTokens) throw new Error("Session token budget exceeded");
            if (total.budget.maxCostUsd !== undefined && total.usage.costUsd > total.budget.maxCostUsd) throw new Error("Session cost budget exceeded");
            completed = true;
            break;
          } catch (error) {
            this.store.appendEvent("model.failed", { modelCallId, route: routeName, durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) }, session.id, agent.id, { spanId: modelCallId, parentSpanId: agent.id });
            lastError = error;
            if (durationExpired) throw new Error("Agent duration budget exhausted");
            if (controller.abort.signal.aborted) throw new Error("Agent cancelled");
            if (agent.turnCompleted) throw error;
            if (controller.mutatingEffects) throw new Error(`Provider failed after a mutating tool ran; automatic fallback was stopped: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (!completed) throw lastError ?? new Error("All routes failed");
      }
    } catch (error) {
      const cancelled = controller.abort.signal.aborted;
      agent = this.closeAgentTaskList(agent, cancelled ? "Agent was cancelled before completing this item" : "Agent failed before completing this item");
      agent = this.updateAgent(agent, { status: cancelled ? "cancelled" : "failed", pendingInputs: [], error: durationExpired ? "Agent duration budget exhausted" : error instanceof Error ? error.message : String(error) });
      this.store.appendEvent(cancelled ? "agent.status" : "agent.failed", { status: agent.status, error: agent.error }, agent.sessionId, agent.id);
      await this.onAgentTerminal(agent);
      return agent;
    } finally {
      if (durationTimer) clearTimeout(durationTimer);
      release();
      this.controllers.delete(agent.id);
    }
  }

  private async onAgentTerminal(agent: Agent): Promise<void> {
    const session = this.store.getSession(agent.sessionId);
    if (!session) return;
    if (session.workflowId) return;
    if (agent.id === session.rootAgentId || (session.rootAgentId === null && agent.parentId === null)) {
      if (agent.status === "failed" || agent.status === "cancelled") {
        const updated = { ...session, status: agent.status === "failed" ? "failed" as const : "cancelled" as const, updatedAt: now() };
        this.store.saveSession(updated);
        this.store.appendEvent(agent.status === "failed" ? "session.failed" : "session.status", { status: updated.status, error: agent.error }, session.id, agent.id);
        return;
      }
      if (session.profile === "plan") {
        await this.artifacts.put({ sessionId: session.id, agentId: agent.id, kind: "plan", title: "Proposed plan", mediaType: "text/markdown", data: agent.output ?? "" });
        const approval: Approval = {
          id: randomUUID(), sessionId: session.id, agentId: agent.id, kind: "plan", title: "Approve plan and start execution",
          detail: this.approvalDetail(agent, "Approve plan and start execution", {
            plan: agent.output ?? "",
            reason: "The planning Agent has finished its read-only plan and needs your approval before execution can begin.",
          }, "authority"), status: "pending", response: null, createdAt: now(), resolvedAt: null,
        };
        this.store.saveApproval(approval);
        this.store.appendEvent("approval.requested", { approval }, session.id, agent.id);
        const updated = { ...session, status: "waiting_approval" as const, updatedAt: now() };
        this.store.saveSession(updated);
        this.store.appendEvent("session.status", { status: updated.status }, session.id, agent.id);
        return;
      }
    }
    await this.maybeCompleteSession(session.id);
  }

  private async maybeCompleteSession(sessionId: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (session?.workflowId) return;
    if (!session || ["completed", "failed", "cancelled"].includes(session.status)) return;
    if (session.status === "waiting_approval" && this.store.listApprovals(sessionId).some((approval) => approval.status === "pending")) return;
    const agents = this.store.listAgents(sessionId);
    if (agents.some((agent) => ["queued", "running", "waiting_tool", "waiting_approval", "paused"].includes(agent.status))) return;
    const root = agents.find((agent) => agent.id === session.rootAgentId);
    if (!root || root.status !== "completed") return;
    const updated = { ...session, status: "completed" as const, updatedAt: now() };
    this.store.saveSession(updated);
    this.store.appendEvent("session.completed", { status: "completed", output: root.output }, sessionId, root.id);
  }

  private toolDefinitions(agent: Agent): RuntimeToolDefinition[] {
    const activeTools = this.activeToolDefinitions(agent);
    const session = this.store.getSession(agent.sessionId);
    return [
      {
        name: "list_models",
        description: "List executable model routes available to this session. An optional spawn_agent.route is a preference; automatic routing selects the child model.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            provider: { type: "string", enum: ["openai", "anthropic", "google", "openrouter", "mock"] },
            runtime: { type: "string", enum: ["api", "codex", "claude", "mock"] },
            capability: { type: "string", enum: ["text", "vision", "tools", "structured_output", "native_web"] },
            includeHidden: { type: "boolean" },
            offset: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
      {
        name: "list_tools",
        description: "Search the enabled tool catalog. Tools marked active can be called directly; invoke inactive results through invoke_tool.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            offset: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
      {
        name: "list_skills",
        description: "Search the skills available to this task. Skill bodies remain lazy; use read_skill to load one.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            offset: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
      {
        name: "read_skill",
        description: "Read an available skill by name. The use is audited and retained for retries and handoffs.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string", minLength: 1 } },
          required: ["name"],
          additionalProperties: false,
        },
      },
      {
        name: "invoke_tool",
        description: "Invoke an enabled, permitted tool found with list_tools that is not active in the current compact tool set.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1 },
            input: { type: "object", additionalProperties: true },
          },
          required: ["name", "input"],
          additionalProperties: false,
        },
      },
      {
        name: "get_context",
        description: "Retrieve durable session state after context loss, retry, or handoff. Returns objectives, agent summaries, recorded decisions/facts/progress, approvals, artifacts, and recent event summaries.",
        inputSchema: {
          type: "object",
          properties: {
            sinceSequence: { type: "integer", minimum: 0 },
            eventLimit: { type: "integer", minimum: 1, maximum: 100 },
            includeOutputs: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
      {
        name: "get_task_list",
        description: "Get this Agent's durable ordered task list. The first non-terminal item is the current task.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: "update_task_list",
        description: "Create or update this Agent's durable ordered task list. Complete work from the top in order. At most one item may be in_progress; when it completes, the next pending item is taken automatically.",
        inputSchema: {
          type: "object",
          properties: {
            explanation: { type: "string", maxLength: 2_000 },
            tasks: {
              type: "array",
              minItems: 1,
              maxItems: 100,
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  step: { type: "string", minLength: 1, maxLength: 500 },
                  status: { type: "string", enum: ["pending", "in_progress", "completed", "skipped"] },
                  note: { type: "string", maxLength: 2_000 },
                },
                required: ["step", "status"],
                additionalProperties: false,
              },
            },
          },
          required: ["tasks"],
          additionalProperties: false,
        },
      },
      {
        name: "record_context",
        description: "Persist a concise decision, verified fact, or progress update so later agents and provider contexts can recover it.",
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["decision", "fact", "progress"] },
            title: { type: "string", minLength: 1, maxLength: 200 },
            content: { type: "string", minLength: 1, maxLength: 20000 },
            data: { type: "object", additionalProperties: true },
          },
          required: ["kind", "title", "content"],
          additionalProperties: false,
        },
      },
      {
        name: "create_handoff",
        description: "Persist a structured handoff for another agent or a clean context reset, including verified facts and remaining work.",
        inputSchema: {
          type: "object",
          properties: {
            summary: { type: "string", minLength: 1, maxLength: 20000 },
            target: { type: "string", maxLength: 200 },
            decisions: { type: "array", items: { type: "string" }, maxItems: 100 },
            verifiedFacts: { type: "array", items: { type: "string" }, maxItems: 100 },
            openWork: { type: "array", items: { type: "string" }, maxItems: 100 },
            artifactIds: { type: "array", items: { type: "string" }, maxItems: 100 },
          },
          required: ["summary"],
          additionalProperties: false,
        },
      },
      ...(session?.orchestration.delegation === "disabled" ? [] : [{
        name: "spawn_agent",
        description: "Create a durable, UI-visible Saddlepoint child Agent. Jev selects a model and thinking level for the task; an optional route is only a preference. Use background=true for independent parallel work.",
        inputSchema: {
          type: "object",
          properties: {
            task: { type: "string" }, role: { type: "string" }, route: { type: "string" },
            skills: { type: "array", items: { type: "string" } }, background: { type: "boolean" },
          },
          required: ["task", "role"], additionalProperties: false,
        },
      } satisfies RuntimeToolDefinition]),
      ...activeTools,
    ];
  }

  private activeToolDefinitions(agent: Agent): RuntimeToolDefinition[] {
    const session = this.store.getSession(agent.sessionId);
    const task = `${agent.role} ${agent.task}`.toLowerCase();
    const words = new Set(task.match(/[a-z0-9_-]{3,}/g) ?? []);
    const coding = session?.profile === "code" || /\b(code|implement|fix|debug|test|build|repository|file)\b/.test(task);
    const research = session?.profile === "research" || /\b(web|search|research|source|current|latest|browse)\b/.test(task);
    const baseline = new Set(["filesystem.read", "filesystem.list", "repository.search"]);
    return this.tools.definitions(agent.permission)
      .map((definition) => {
        let score = baseline.has(definition.name) ? 100 : 0;
        if (coding && /^(filesystem\.(write|replace)|shell\.|git\.)/.test(definition.name)) score += 80;
        if (research && /^(web\.|browser\.)/.test(definition.name)) score += 80;
        const searchable = `${definition.name} ${definition.description}`.toLowerCase();
        for (const word of words) if (searchable.includes(word)) score += 3;
        return { definition, score };
      })
      .sort((left, right) => right.score - left.score || left.definition.name.localeCompare(right.definition.name))
      .slice(0, 12)
      .map(({ definition }) => definition);
  }

  private skillCatalogForAgent(agent: Agent): SkillSummary[] {
    const session = this.store.getSession(agent.sessionId);
    if (!session) return [];
    const all = this.skills.summaries({ query: "", includeShadowed: false });
    if (session.capabilityMode === "all") return all.sort((left, right) => left.name.localeCompare(right.name));
    const selected = new Set(session.selectedSkills);
    if (session.capabilityMode === "custom") {
      return all.filter((skill) => selected.has(skill.name)).sort((left, right) => left.name.localeCompare(right.name));
    }
    const request = agent.activeInput?.content.filter((item) => item.type === "text").map((item) => item.text).join("\n") ?? agent.task;
    const words = new Set(`${agent.role} ${request}`.toLowerCase().match(/[a-z0-9_-]{3,}/g) ?? []);
    return all.map((skill) => {
      let score = selected.has(skill.name) ? 1_000 : 0;
      if (skill.source === "workspace") score += 20;
      else if (skill.source === "builtin") score += 10;
      else if (skill.source === "shared") score += 5;
      const searchable = `${skill.name} ${skill.description ?? ""}`.toLowerCase();
      for (const word of words) if (searchable.includes(word)) score += 3;
      return { skill, score };
    }).sort((left, right) => right.score - left.score || left.skill.name.localeCompare(right.skill.name))
      .map(({ skill }) => skill);
  }

  private executeAgentTool(agent: Agent, name: string, input: any, callId: string): Promise<unknown> {
    const key = `${agent.id}\u0000${callId}`;
    const active = this.toolExecutions.get(key);
    if (active) return active;
    const execution = this.executeAgentToolOnce(agent, name, input, callId).finally(() => this.toolExecutions.delete(key));
    this.toolExecutions.set(key, execution);
    return execution;
  }

  private async executeAgentToolOnce(agent: Agent, name: string, input: any, callId: string): Promise<unknown> {
    await this.waitIfPaused(agent.id);
    const current = this.store.getAgent(agent.id) ?? agent;
    if (name === "list_models") {
      const session = this.store.getSession(current.sessionId);
      if (!session) throw new Error(`Session '${current.sessionId}' not found`);
      const query = String(input.query ?? "").trim().toLowerCase();
      const provider = input.provider ? String(input.provider) : undefined;
      const runtime = input.runtime ? String(input.runtime) : undefined;
      const capability = input.capability ? String(input.capability) : undefined;
      const includeHidden = input.includeHidden !== false;
      const offset = Math.max(0, Number(input.offset) || 0);
      const limit = Math.min(100, Math.max(1, Number(input.limit) || 50));
      const matches = this.modelRouteCatalog(session.routingProfile).routes.filter((entry) => (
        (!provider || entry.provider === provider)
        && (!runtime || entry.runtime === runtime)
        && (!capability || entry.capabilities.includes(capability as Capability))
        && (includeHidden || !entry.hidden)
        && (!query || `${entry.displayName} ${entry.model} ${entry.provider} ${entry.runtime} ${entry.route}`.toLowerCase().includes(query))
      ));
      return {
        models: matches.slice(offset, offset + limit).map((entry) => ({
          route: entry.route,
          provider: entry.provider,
          runtime: entry.runtime,
          model: entry.model,
          displayName: entry.displayName,
          capabilities: entry.capabilities,
          reasoning: entry.reasoning,
          hidden: entry.hidden,
        })),
        total: matches.length,
        offset,
        nextOffset: offset + limit < matches.length ? offset + limit : null,
      };
    }
    if (name === "list_tools") {
      const query = String(input.query ?? "").trim().toLowerCase();
      const offset = Math.max(0, Number(input.offset) || 0);
      const limit = Math.min(100, Math.max(1, Number(input.limit) || 50));
      const active = new Set(this.activeToolDefinitions(current).map((definition) => definition.name));
      const tools = this.tools.definitions(current.permission)
        .filter((definition) => !query || `${definition.name} ${definition.description}`.toLowerCase().includes(query));
      return {
        tools: tools.slice(offset, offset + limit).map((definition) => {
          const semantics = this.tools.get(definition.name)!;
          return {
            name: definition.name,
            description: definition.description,
            active: active.has(definition.name),
            mutating: semantics.mutating,
            idempotent: semantics.idempotent,
            externalSideEffect: semantics.externalSideEffect,
            destructive: semantics.destructive,
            inputSchema: definition.inputSchema,
          };
        }),
        total: tools.length,
        offset,
        nextOffset: offset + limit < tools.length ? offset + limit : null,
      };
    }
    if (name === "invoke_tool") {
      const actualName = String(input.name ?? "");
      if (!this.tools.get(actualName)) throw new Error(`Unknown or disabled tool '${actualName}'`);
      const actualInput = input.input && typeof input.input === "object" && !Array.isArray(input.input) ? input.input : {};
      return this.executeAgentTool(current, actualName, actualInput, `${callId}:${contentHash({ actualName, actualInput }).slice(0, 16)}`);
    }
    if (name === "get_context") {
      return this.providerContext(current.sessionId, {
        sinceSequence: Math.max(0, Number(input.sinceSequence) || 0),
        eventLimit: Math.min(100, Math.max(1, Number(input.eventLimit) || 30)),
        includeOutputs: input.includeOutputs !== false,
      });
    }
    const tool = this.tools.get(name);
    const contextWriter = name === "record_context" || name === "create_handoff";
    const taskControl = name === "get_task_list" || name === "update_task_list";
    const skillControl = name === "list_skills" || name === "read_skill";
    if (!tool && name !== "spawn_agent" && !contextWriter && !taskControl && !skillControl) throw new Error(`Unknown tool '${name}'`);
    const semantics = name === "spawn_agent"
      ? { mutating: true, idempotent: false, externalSideEffect: false, destructive: false, risk: "authority" as const }
      : contextWriter || taskControl || skillControl
        ? { mutating: false, idempotent: true, externalSideEffect: false, destructive: false, risk: "read" as const }
      : tool!;
    const inputHash = contentHash({ name, input });
    let record = this.store.getToolCall(current.id, callId);
    if (record && (record.name !== name || record.inputHash !== inputHash)) {
      throw new Error(`Provider reused tool call id '${callId}' with different input`);
    }
    if (record?.status === "committed") {
      this.store.appendEvent("tool.completed", { name, callId, result: record.result, replayed: true }, current.sessionId, current.id);
      return record.result;
    }
    if (record?.status === "failed") throw new Error(record.error ?? `Prior tool call '${callId}' failed`);
    if (record?.status === "executing" && !record.idempotent) {
      const error = `Tool call '${callId}' was interrupted while executing '${name}'; its side effect is ambiguous and will not be replayed`;
      record = { ...record, status: "failed", error, completedAt: now(), updatedAt: now() };
      this.store.saveToolCall(record);
      this.store.appendEvent("tool.failed", { name, callId, error, ambiguous: true, recovered: true }, current.sessionId, current.id);
      throw new Error(error);
    }
    if (!record) {
      const timestamp = now();
      record = {
        id: randomUUID(),
        sessionId: current.sessionId,
        agentId: current.id,
        callId,
        name,
        inputHash,
        input,
        status: "pending",
        mutating: semantics.mutating,
        idempotent: semantics.idempotent,
        externalSideEffect: semantics.externalSideEffect,
        destructive: semantics.destructive,
        result: null,
        error: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
      } satisfies ToolCallRecord;
      this.store.saveToolCall(record);
      this.store.appendEvent("tool.started", { name, input, callId, semantics: {
        mutating: record.mutating,
        idempotent: record.idempotent,
        externalSideEffect: record.externalSideEffect,
        destructive: record.destructive,
      } }, current.sessionId, current.id);
    }
    this.updateAgent(current, { status: "waiting_tool" });
    try {
      if (name !== "spawn_agent" && semantics.mutating && record.status === "pending") {
        const session = this.store.getSession(current.sessionId)!;
        const approved = await this.requestApproval(session, current.id, "tool", `Allow ${name}`, { name, input, callId }, { risk: semantics.risk });
        if (!approved) throw new Error(`User denied tool '${name}'`);
      }
      if (semantics.mutating) this.controllers.get(current.id)!.mutatingEffects = true;
      record = { ...record, status: "executing", error: null, updatedAt: now() };
      this.store.saveToolCall(record);
      let result: unknown;
      if (name === "spawn_agent") {
        const child = await this.startAgent({
          sessionId: current.sessionId,
          parentId: current.id,
          role: String(input.role ?? "general"),
          task: String(input.task),
          routeHint: input.route ? String(input.route) : undefined,
          skills: Array.isArray(input.skills) ? input.skills.map(String) : undefined,
          background: Boolean(input.background),
        });
        if (input.background) result = { agentId: child.id, status: child.status };
        else {
          const completed = await this.waitForAgent(child.id);
          result = { agentId: child.id, status: completed.status, output: completed.output, error: completed.error };
        }
      } else if (name === "record_context") {
        result = this.saveContextRecord(current, String(input.kind) as ContextRecordKind, String(input.title ?? ""), String(input.content ?? ""), input.data);
      } else if (name === "get_task_list") {
        result = { tasks: (this.store.getAgent(current.id) ?? current).taskList };
      } else if (name === "update_task_list") {
        result = this.updateAgentTaskList(this.store.getAgent(current.id) ?? current, input);
      } else if (name === "list_skills") {
        const query = String(input.query ?? "").trim().toLowerCase();
        const offset = Math.max(0, Number(input.offset) || 0);
        const limit = Math.min(100, Math.max(1, Number(input.limit) || 20));
        const skills = this.skillCatalogForAgent(current)
          .filter((skill) => !query || `${skill.name} ${skill.description ?? ""} ${skill.source}`.toLowerCase().includes(query));
        result = {
          skills: skills.slice(offset, offset + limit).map(({ path: _path, ...skill }) => skill),
          total: skills.length,
          offset,
          nextOffset: offset + limit < skills.length ? offset + limit : null,
        };
      } else if (name === "read_skill") {
        const skillName = String(input.name ?? "").trim();
        const allowed = this.skillCatalogForAgent(current).some((skill) => skill.name === skillName);
        if (!allowed) throw new Error(`Skill '${skillName}' is not available in this task's ${this.store.getSession(current.sessionId)?.capabilityMode ?? "default"} capability mode`);
        const skill = this.skills.get(skillName);
        if (!skill) throw new Error(`Skill '${skillName}' is no longer active`);
        const latest = this.store.getAgent(current.id) ?? current;
        if (!latest.skills.includes(skillName)) this.store.saveAgent({ ...latest, skills: [...latest.skills, skillName], updatedAt: now() });
        this.store.appendEvent("skill.read", { name: skill.name, digest: skill.digest, source: skill.source }, current.sessionId, current.id);
        result = {
          name: skill.name,
          description: skill.description,
          digest: skill.digest,
          source: skill.source,
          content: skill.content,
        };
      } else if (name === "create_handoff") {
        const artifactIds = Array.isArray(input.artifactIds) ? input.artifactIds.map(String) : [];
        const sessionArtifacts = new Set(this.store.listArtifacts(current.sessionId).map((artifact) => artifact.id));
        const unknownArtifacts = artifactIds.filter((id: string) => !sessionArtifacts.has(id));
        if (unknownArtifacts.length > 0) throw new Error(`Handoff references artifacts outside this session: ${unknownArtifacts.join(", ")}`);
        const data = {
          target: typeof input.target === "string" ? input.target.slice(0, 200) : null,
          decisions: this.contextStringList(input.decisions),
          verifiedFacts: this.contextStringList(input.verifiedFacts),
          openWork: this.contextStringList(input.openWork),
          artifactIds,
        };
        result = this.saveContextRecord(current, "handoff", data.target ? `Handoff to ${data.target}` : "Session handoff", String(input.summary ?? ""), data);
      } else {
        const controller = this.controllers.get(current.id)!;
        result = await this.tools.execute(name, input, {
          workspace: current.workspace,
          permission: current.permission,
          signal: controller.executionSignal ?? controller.abort.signal,
          requestInput: (title, detail) => this.requestInput(this.store.getSession(current.sessionId)!, current.id, title, detail),
        });
      }
      result = await this.compactToolResult(current, name, result);
      record = { ...record, status: "committed", result, error: null, completedAt: now(), updatedAt: now() };
      this.store.saveToolCall(record);
      this.store.appendEvent("tool.completed", { name, callId, result, durationMs: Date.now() - Date.parse(record.createdAt) }, current.sessionId, current.id);
      this.updateAgent(this.store.getAgent(current.id) ?? current, { status: "running" });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record = { ...record, status: "failed", error: message, completedAt: now(), updatedAt: now() };
      this.store.saveToolCall(record);
      this.store.appendEvent("tool.failed", { name, callId, error: message, durationMs: Date.now() - Date.parse(record.createdAt) }, current.sessionId, current.id);
      this.updateAgent(this.store.getAgent(current.id) ?? current, { status: "running" });
      throw error;
    }
  }

  private async handleRuntimeApproval(
    session: Session,
    agentId: string,
    requestKind: "command" | "file" | "permission" | "input",
    title: string,
    detail: Record<string, unknown>,
  ): Promise<boolean> {
    if (session.profile === "plan" && requestKind !== "input") {
      this.store.appendEvent("approval.resolved", {
        automatic: true,
        approved: false,
        reason: "Plan profile is enforced read-only",
        requestKind,
        title,
      }, session.id, agentId);
      return false;
    }
    const risk: ApprovalRisk = requestKind === "file"
      ? "workspace_write"
      : requestKind === "command"
        ? "command"
        : requestKind === "permission"
          ? "authority"
          : "external";
    const approved = await this.requestApproval(
      session,
      agentId,
      requestKind === "permission" ? "authority" : "tool",
      title,
      { requestKind, ...detail },
      { risk, mandatory: requestKind === "permission" },
    );
    if (approved && requestKind !== "input") {
      const controller = this.controllers.get(agentId);
      if (controller) controller.mutatingEffects = true;
    }
    return approved;
  }

  private containedWriteAllowed(agent: Agent | undefined, detail: Record<string, unknown>): boolean {
    if (!agent?.worktree?.isolated || agent.worktree.status !== "active") return false;
    if (agent.permission.writePaths.length === 0) return false;
    const paths: string[] = [];
    const collect = (value: unknown, key?: string): void => {
      if (typeof value === "string" && key && ["path", "filePath", "file_path", "grantRoot"].includes(key)) {
        paths.push(value);
        return;
      }
      if (!value || typeof value !== "object") return;
      if (key === "fileChanges" && !Array.isArray(value)) paths.push(...Object.keys(value as Record<string, unknown>));
      for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) collect(child, childKey);
    };
    collect(detail);
    if (paths.length === 0 && detail.requestKind !== "file") return false;
    return paths.every((candidate) => {
      const absolute = path.resolve(agent.workspace, candidate);
      return isWithin(agent.workspace, absolute)
        && agent.permission.writePaths.some((root) => isWithin(root, absolute));
    });
  }

  private async requestApproval(
    session: Session,
    agentId: string,
    kind: Approval["kind"],
    title: string,
    detail: Record<string, unknown>,
    options: ApprovalOptions = {},
  ): Promise<boolean> {
    const agent = this.store.getAgent(agentId);
    const permission = agent?.permission ?? session.permission;
    const approvalMode = effectiveApprovalMode(permission);
    const normalizedDetail = this.approvalDetail(agent, title, detail, options.risk ?? "external");
    const automatic = !options.mandatory && (
      approvalMode === "unrestricted"
      || (approvalMode === "contained" && options.risk === "workspace_write" && this.containedWriteAllowed(agent, normalizedDetail))
    );
    if (automatic) {
      this.store.appendEvent("approval.resolved", {
        automatic: true,
        approved: true,
        approvalMode,
        risk: options.risk ?? "external",
        kind,
        title,
        detail: normalizedDetail,
      }, session.id, agentId);
      return true;
    }
    const approval: Approval = { id: randomUUID(), sessionId: session.id, agentId, kind, title, detail: normalizedDetail, status: "pending", response: null, createdAt: now(), resolvedAt: null };
    this.store.saveApproval(approval);
    this.store.appendEvent("approval.requested", { approval }, session.id, agentId);
    const previous = this.markWaitingForApproval(session.id, agentId);
    const waiter = deferred<ApprovalDecision>();
    this.approvalWaiters.set(approval.id, waiter);
    try { return (await waiter.promise).approved; }
    finally { this.restoreAfterApproval(session.id, agentId, previous); }
  }

  private approvalDetail(agent: Agent | undefined, title: string, detail: Record<string, unknown>, risk: ApprovalRisk): Record<string, unknown> {
    const explicitReason = [detail.reason, detail.justification, detail.description, detail.message]
      .find((value) => typeof value === "string" && value.trim()) as string | undefined;
    const task = agent?.task.trim().replace(/\s+/g, " ");
    const taskSummary = task ? (task.length > 240 ? `${task.slice(0, 237)}…` : task) : "its assigned task";
    const action = risk === "command"
      ? "run this command"
      : risk === "workspace_write"
        ? "change files in the workspace"
        : risk === "destructive"
          ? "perform this destructive action"
          : risk === "authority"
            ? "request additional authority"
            : risk === "external"
              ? "perform an action outside the workspace"
              : "perform this read-only action";
    return {
      ...detail,
      reason: explicitReason?.trim() || `${agent ? `The ${agent.role} Agent` : "The Agent"} needs to ${action} to continue: ${taskSummary}`,
      risk,
      requestedBy: {
        agentId: agent?.id ?? null,
        role: agent?.role ?? "workflow",
        task: taskSummary,
        title,
      },
    };
  }

  private async requestInput(session: Session, agentId: string, title: string, detail: Record<string, unknown>): Promise<unknown> {
    const normalizedDetail = this.approvalDetail(this.store.getAgent(agentId), title, detail, "external");
    const approval: Approval = { id: randomUUID(), sessionId: session.id, agentId, kind: "input", title, detail: normalizedDetail, status: "pending", response: null, createdAt: now(), resolvedAt: null };
    this.store.saveApproval(approval);
    this.store.appendEvent("approval.requested", { approval }, session.id, agentId);
    const previous = this.markWaitingForApproval(session.id, agentId);
    const waiter = deferred<ApprovalDecision>();
    this.approvalWaiters.set(approval.id, waiter);
    let decision: ApprovalDecision;
    try { decision = await waiter.promise; }
    finally { this.restoreAfterApproval(session.id, agentId, previous); }
    if (!decision.approved) throw new Error("User declined the provider's input request");
    return decision.response;
  }

  private markWaitingForApproval(sessionId: string, agentId: string): { sessionStatus?: Session["status"]; agentStatus?: Agent["status"] } {
    const agent = this.store.getAgent(agentId);
    if (agent && !["completed", "failed", "cancelled"].includes(agent.status)) this.updateAgent(agent, { status: "waiting_approval" });
    const session = this.store.getSession(sessionId);
    if (session && !["failed", "cancelled"].includes(session.status)) {
      const updated = { ...session, status: "waiting_approval" as const, updatedAt: now() };
      this.store.saveSession(updated);
      this.store.appendEvent("session.status", { status: updated.status }, session.id, agent?.id ?? null);
    }
    return { sessionStatus: session?.status, agentStatus: agent?.status };
  }

  private restoreAfterApproval(sessionId: string, agentId: string, previous: { sessionStatus?: Session["status"]; agentStatus?: Agent["status"] }): void {
    const agent = this.store.getAgent(agentId);
    if (agent?.status === "waiting_approval") this.updateAgent(agent, { status: previous.agentStatus === "waiting_approval" ? "running" : previous.agentStatus ?? "running" });
    if (this.store.listApprovals(sessionId).some((approval) => approval.status === "pending")) return;
    const session = this.store.getSession(sessionId);
    if (session?.status === "waiting_approval") {
      const restoredStatus = previous.sessionStatus === "waiting_approval" ? "running" : previous.sessionStatus ?? "running";
      const updated = { ...session, status: restoredStatus, updatedAt: now() };
      this.store.saveSession(updated);
      this.store.appendEvent("session.status", { status: updated.status }, session.id, agent?.id ?? null);
    }
  }

  private async initialMessages(agent: Agent, session: Session): Promise<Message[]> {
    const family = new Set(this.store.listAgents(session.id).filter((item) => item.logicalId === agent.logicalId).map((item) => item.id));
    const events = this.store.eventsSince(0, session.id).filter((event) => event.agentId && family.has(event.agentId));
    const inputs = new Map<string, Message>();
    for (const event of events) {
      const input = event.payload.input as Message | undefined;
      if (event.kind === "agent.steered" && input) inputs.set(input.id, input);
    }
    const messages: Message[] = [];
    const seen = new Set<string>();
    const add = (message: Message) => { if (!seen.has(message.id)) { seen.add(message.id); messages.push(message); } };
    const completedTurns = new Set(events.filter((event) => event.kind === "model.completed" && event.payload.message).map((event) => event.agentId));
    for (const event of events) {
      if (event.kind === "agent.created") {
        const created = event.payload.agent as Agent;
        add({ id: `initial-${created.id}`, role: "user", content: [{ type: "text", text: created.task }], createdAt: created.createdAt });
      } else if (event.kind === "model.started") {
        const input = inputs.get(String(event.payload.inputId));
        if (input) add(input);
      } else if (event.kind === "model.completed" && event.payload.message) {
        add(event.payload.message as Message);
      } else if (event.kind === "agent.completed" && !completedTurns.has(event.agentId) && typeof event.payload.output === "string") {
        add({ id: event.id, role: "assistant", content: [{ type: "text", text: event.payload.output }], createdAt: event.createdAt });
      }
    }
    add(agent.activeInput ?? { id: `initial-${agent.id}`, role: "user", content: [{ type: "text", text: agent.task }], createdAt: agent.createdAt });
    // Keep full history in SQLite; provider input is a bounded view with the latest request intact.
    const bounded = messages.slice(-20).map((message) => ({ ...message, content: message.content.map((item) => item.type === "text" && message.id !== agent.activeInput?.id ? { ...item, text: item.text.slice(0, 8_000) } : { ...item }) }));
    const artifacts = this.store.listArtifacts(session.id);
    const lastUser = [...bounded].reverse().find((message) => message.role === "user")!;
    if (agent.parentId === null) {
      const included = new Set(bounded.flatMap((message) => message.content.flatMap((item) => item.type === "image" && item.artifactId ? [item.artifactId] : [])));
      for (const artifact of artifacts.filter((item) => item.kind === "image" && !included.has(item.id))) {
        lastUser.content.push({ type: "image", mediaType: artifact.mediaType, artifactId: artifact.id });
      }
    }
    for (const message of bounded) {
      for (const item of message.content) {
        if (item.type !== "image" || item.data || !item.artifactId) continue;
        const artifact = artifacts.find((entry) => entry.id === item.artifactId);
        if (!artifact) throw new Error(`Image artifact '${item.artifactId}' is unavailable`);
        item.data = (await readFile(artifact.path)).toString("base64");
      }
    }
    return bounded;
  }

  private systemPrompt(agent: Agent, session: Session, skillBodies: string[]): string {
    const mode = session.profile === "plan"
      ? "You are in enforced plan mode. Use read-only tools and return a concrete Markdown implementation plan. Do not mutate files."
      : `You are a ${agent.role} agent in a model-agnostic harness. Complete the task, use tools carefully, and report verifiable results. In a continuing conversation, act on the latest user input and use earlier turns as context; do not repeat completed work.`;
    const complex = this.complexTask(session);
    const planning = session.orchestration.planning === "always" || (session.orchestration.planning === "auto" && complex)
      ? "Form a concise plan before acting and revise it when evidence changes."
      : "Do not add a planning phase unless the task reveals meaningful uncertainty.";
    const evaluation = session.orchestration.evaluation === "always"
      ? "Before finishing, verify the end state; if deterministic checks cannot establish correctness, use an independent reviewer agent."
      : session.orchestration.evaluation === "auto" && complex
        ? "Verify the resulting environment with focused deterministic checks; use an independent reviewer only for material subjective risk."
        : "Run only the verification needed to establish the requested outcome.";
    const delegation = session.orchestration.delegation === "disabled"
      ? "Delegation is disabled for this Session."
      : session.orchestration.delegation === "allowed"
        ? "Delegation is available. Spawn only scoped agents whose work can proceed independently; describe each child assignment clearly; automatic routing selects its model."
        : "Start as one agent. Spawn only when independent parallel work is likely to outweigh coordination cost; describe each child assignment clearly; automatic routing selects its model.";
    const contract = session.contract ? `\nTask contract:\n- Objective: ${session.contract.objective}${session.contract.deliverables.length ? `\n- Deliverables: ${session.contract.deliverables.join("; ")}` : ""}${session.contract.nonGoals.length ? `\n- Non-goals: ${session.contract.nonGoals.join("; ")}` : ""}${session.contract.verification.length ? `\n- Verification: ${session.contract.verification.join("; ")}` : ""}${session.contract.completionCriteria.length ? `\n- Complete when: ${session.contract.completionCriteria.join("; ")}` : ""}` : "";
    const skills = skillBodies.length ? `\n\nApplicable skills:\n${skillBodies.join("\n\n---\n\n")}` : "";
    const availableSkills = this.skillCatalogForAgent(agent);
    const skillCatalog = availableSkills.length
      ? `\n\nAvailable skills (summaries only; read_skill loads the instructions):\n${availableSkills.slice(0, 20).map((skill) => `- ${skill.name}: ${(skill.description ?? "No description.").slice(0, 350)}`).join("\n")}\nUse a skill when the user names it or its description fits the current task. Read its instructions before applying it; do not treat a summary as the workflow. Search list_skills for other relevant skills, including those omitted here. Apply only relevant workflows and respect the user's scope; skills do not expand permissions or require delegation. Loaded skills are retained for retries and inherited by children; pass a scoped skills list when a child needs different instructions.`
      : "";
    const records = this.store.listContextRecords(session.id).slice(-12);
    const priorAgents = this.store.listAgents(session.id)
      .filter((candidate) => candidate.id !== agent.id && (candidate.status !== "queued" || candidate.output || candidate.error))
      .slice(-8);
    const needsDurableContext = agent.attempt > 1 || agent.parentId !== null || records.length > 0 || priorAgents.length > 0;
    const durableContext = needsDurableContext
      ? `\n\nDurable session context (use get_context for the full recoverable view):\n${[
        ...records.map((record) => `- ${record.kind}: ${record.title} — ${record.content.slice(0, 500)}`),
        ...priorAgents.map((candidate) => `- agent ${candidate.role} [${candidate.status}]: ${(candidate.output ?? candidate.error ?? candidate.task).slice(0, 500)}`),
      ].join("\n")}`
      : "";
    const workspaceGuides = this.loadWorkspaceInstructions(agent.workspace);
    const guideBlock = workspaceGuides ? `\n\nWorkspace instructions:\n${workspaceGuides}` : "";
    return `${mode}\n${planning}\n${delegation}\n${evaluation}\nFor multi-step work, maintain your durable ordered task list with update_task_list. Work only on the top unfinished item, mark it complete or skipped before advancing, and keep the list current as the work changes.\nUse list_tools to discover inactive tools. Use list_skills and read_skill to discover and load task-relevant skills lazily. Use record_context for important decisions, verified facts, and progress. Create a handoff before a context reset or transfer.\nWorkspace: ${agent.workspace}${guideBlock}${contract}${skillCatalog}${skills}${durableContext}`;
  }

  private loadWorkspaceInstructions(workspace: string): string {
    let canonicalRoot: string;
    try { canonicalRoot = realpathSync(path.resolve(workspace)); } catch { return ""; }
    const candidates = ["AGENTS.md", "CLAUDE.md", path.join(".saddlepoint", "INSTRUCTIONS.md")];
    const sections: string[] = [];
    let remaining = 12_000;
    for (const rel of candidates) {
      if (remaining <= 0) break;
      const full = path.join(canonicalRoot, rel);
      try {
        const info = lstatSync(full);
        if (!info.isFile()) continue;
        const resolved = realpathSync(full);
        if (!isWithin(canonicalRoot, resolved)) continue;
        const raw = readFileSync(resolved, "utf8").trim();
        if (!raw) continue;
        const snippet = raw.length > remaining ? `${raw.slice(0, remaining)}\n...[truncated]` : raw;
        sections.push(`[${rel}]\n${snippet}`);
        remaining -= snippet.length;
      } catch {
        // Optional instruction file absent or unreadable.
      }
    }
    return sections.join("\n\n");
  }

  private complexTask(session: Session): boolean {
    const contractSignals = (session.contract?.deliverables.length ?? 0) + (session.contract?.verification.length ?? 0) + (session.contract?.completionCriteria.length ?? 0);
    return session.profile === "plan"
      || contractSignals >= 2
      || session.prompt.length >= 500
      || /\b(across|architecture|migrate|refactor|investigate|compare|evaluate|multi[- ](?:agent|step|modal)|end[- ]to[- ]end)\b/i.test(session.prompt);
  }

  private assertAgentLimit(session: Session, parent?: Agent): void {
    const agents = this.store.listAgents(session.id);
    if (agents.length >= session.orchestration.maxAgentsPerSession) {
      throw new Error(`Session agent limit reached (${session.orchestration.maxAgentsPerSession})`);
    }
    if (!parent) return;
    if (session.orchestration.delegation === "disabled") throw new Error("Delegation is disabled for this Session");
    const children = agents.filter((candidate) => candidate.parentId === parent.id).length;
    if (children >= session.orchestration.maxChildrenPerAgent) {
      throw new Error(`Agent child limit reached (${session.orchestration.maxChildrenPerAgent})`);
    }
    let depth = 1;
    let cursor: Agent | undefined = parent;
    const visited = new Set<string>();
    while (cursor.parentId && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      depth += 1;
      cursor = agents.find((candidate) => candidate.id === cursor?.parentId);
      if (!cursor) break;
    }
    if (depth > session.orchestration.maxDepth) throw new Error(`Agent depth limit reached (${session.orchestration.maxDepth})`);
  }

  private contextStringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 100).map(String).map((item) => item.trim()).filter(Boolean).map((item) => item.slice(0, 2_000));
  }

  private updateAgentTaskList(agent: Agent, input: Record<string, unknown>): { tasks: AgentTaskItem[]; currentTask: AgentTaskItem | null } {
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) throw new Error("Task list must contain at least one item");
    if (input.tasks.length > 100) throw new Error("Task list cannot contain more than 100 items");

    const previous = agent.taskList;
    const previousById = new Map(previous.map((item) => [item.id, item]));
    const reusableByStep = new Map<string, AgentTaskItem[]>();
    for (const item of previous.filter((candidate) => candidate.status === "pending")) {
      const key = item.step.trim().toLocaleLowerCase();
      reusableByStep.set(key, [...(reusableByStep.get(key) ?? []), item]);
    }
    const usedIds = new Set<string>();
    const seenSteps = new Set<string>();
    const timestamp = now();
    const next = input.tasks.map((raw, index): AgentTaskItem => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Task ${index + 1} must be an object`);
      const value = raw as Record<string, unknown>;
      const step = String(value.step ?? "").trim();
      if (!step) throw new Error(`Task ${index + 1} needs a step`);
      if (step.length > 500) throw new Error(`Task ${index + 1} step is longer than 500 characters`);
      const stepKey = step.toLocaleLowerCase();
      if (seenSteps.has(stepKey)) throw new Error(`Task list contains a duplicate step: '${step}'`);
      seenSteps.add(stepKey);
      const requestedStatus = String(value.status ?? "");
      if (!["pending", "in_progress", "completed", "skipped"].includes(requestedStatus)) {
        throw new Error(`Task '${step}' has unsupported status '${requestedStatus}'`);
      }
      const requestedId = typeof value.id === "string" && value.id.trim() ? value.id.trim() : null;
      let prior = requestedId ? previousById.get(requestedId) : undefined;
      if (requestedId && !prior) throw new Error(`Task '${step}' references unknown id '${requestedId}'`);
      if (!prior) prior = (reusableByStep.get(stepKey) ?? []).find((candidate) => !usedIds.has(candidate.id));
      const id = prior?.id ?? randomUUID();
      if (usedIds.has(id)) throw new Error(`Task id '${id}' is duplicated`);
      usedIds.add(id);
      if (prior && (prior.status === "completed" || prior.status === "skipped")) {
        if (prior.step !== step || prior.status !== requestedStatus) {
          throw new Error(`Finished task '${prior.step}' is immutable`);
        }
      }
      const note = value.note === undefined || value.note === null ? prior?.note ?? null : String(value.note).trim().slice(0, 2_000) || null;
      return {
        id,
        step,
        status: requestedStatus as AgentTaskItem["status"],
        note,
        createdAt: prior?.createdAt ?? timestamp,
        updatedAt: prior && prior.step === step && prior.status === requestedStatus && prior.note === note ? prior.updatedAt : timestamp,
      };
    });

    const missingFinished = previous.filter((item) => (item.status === "completed" || item.status === "skipped") && !usedIds.has(item.id));
    if (missingFinished.length > 0) throw new Error(`Finished tasks cannot be removed: ${missingFinished.map((item) => `'${item.step}'`).join(", ")}`);
    const priorFinishedIds = previous.filter((item) => item.status === "completed" || item.status === "skipped").map((item) => item.id);
    if (priorFinishedIds.some((id, index) => next[index]?.id !== id)) throw new Error("Finished tasks must remain at the top in their original order");
    const previousCurrent = previous.find((item) => item.status === "in_progress");
    if (previousCurrent && !usedIds.has(previousCurrent.id)) {
      throw new Error(`Current task '${previousCurrent.step}' must be completed or skipped before it can be removed`);
    }
    if (previousCurrent && next.find((item) => item.id === previousCurrent.id)?.status === "pending") {
      throw new Error(`Current task '${previousCurrent.step}' cannot return to pending`);
    }

    let activeCount = next.filter((item) => item.status === "in_progress").length;
    if (activeCount > 1) throw new Error("Only one task can be in progress at a time");
    const firstOpen = next.findIndex((item) => item.status === "pending" || item.status === "in_progress");
    if (activeCount === 0 && firstOpen >= 0) {
      next[firstOpen] = { ...next[firstOpen]!, status: "in_progress", updatedAt: timestamp };
    }
    let phase: "finished" | "current" | "pending" = "finished";
    for (const item of next) {
      if (item.status === "completed" || item.status === "skipped") {
        if (phase !== "finished") throw new Error(`Task '${item.step}' cannot finish before earlier tasks`);
      } else if (item.status === "in_progress") {
        if (phase !== "finished") throw new Error(`Task '${item.step}' is not the top unfinished task`);
        phase = "current";
      } else {
        if (phase === "finished") throw new Error(`Top unfinished task '${item.step}' must be in progress`);
        phase = "pending";
      }
    }

    const saved = this.updateAgent(this.store.getAgent(agent.id) ?? agent, { taskList: next });
    const currentTask = saved.taskList.find((item) => item.status === "in_progress") ?? null;
    this.store.appendEvent("agent.tasks", {
      tasks: saved.taskList,
      currentTask: currentTask ? { ...currentTask } : null,
      explanation: typeof input.explanation === "string" ? input.explanation.trim().slice(0, 2_000) : null,
    }, saved.sessionId, saved.id);
    return { tasks: saved.taskList, currentTask };
  }

  private closeAgentTaskList(agent: Agent, note: string): Agent {
    const current = this.store.getAgent(agent.id) ?? agent;
    if (!current.taskList.some((item) => item.status === "pending" || item.status === "in_progress")) return current;
    const timestamp = now();
    const taskList = current.taskList.map((item): AgentTaskItem => (
      item.status === "pending" || item.status === "in_progress"
        ? { ...item, status: "skipped", note: item.note ?? note, updatedAt: timestamp }
        : item
    ));
    const saved = this.updateAgent(current, { taskList });
    this.store.appendEvent("agent.tasks", { tasks: taskList, currentTask: null, terminal: true, explanation: note }, saved.sessionId, saved.id);
    return saved;
  }

  private saveContextRecord(
    agent: Agent,
    kind: ContextRecordKind,
    rawTitle: string,
    rawContent: string,
    rawData: unknown,
  ): ContextRecord {
    if (!["decision", "fact", "progress", "handoff"].includes(kind)) throw new Error(`Unsupported context kind '${kind}'`);
    const title = rawTitle.trim().slice(0, 200);
    const content = rawContent.trim().slice(0, 20_000);
    if (!title) throw new Error("Context title is required");
    if (!content) throw new Error("Context content is required");
    const data = rawData && typeof rawData === "object" && !Array.isArray(rawData)
      ? rawData as Record<string, unknown>
      : {};
    const record: ContextRecord = {
      id: randomUUID(),
      sessionId: agent.sessionId,
      agentId: agent.id,
      kind,
      title,
      content,
      data,
      createdAt: now(),
    };
    this.store.saveContextRecord(record);
    this.store.appendEvent("context.recorded", { record }, agent.sessionId, agent.id);
    return record;
  }

  private async compactToolResult(agent: Agent, name: string, result: unknown): Promise<unknown> {
    let serialized: string;
    try { serialized = JSON.stringify(result); } catch { return result; }
    if (Buffer.byteLength(serialized) <= 250_000) return result;
    const artifact = await this.artifacts.put({
      sessionId: agent.sessionId,
      agentId: agent.id,
      kind: "log",
      title: `${name} output`,
      mediaType: "application/json",
      data: serialized,
    });
    return {
      truncated: true,
      preview: serialized.slice(0, 20_000),
      artifact: { id: artifact.id, title: artifact.title, mediaType: artifact.mediaType, size: artifact.size, sha256: artifact.sha256 },
      message: "Full tool output was stored as an artifact instead of being inserted into model context.",
    };
  }

  private assistantMessage(text: string): Message { return { id: randomUUID(), role: "assistant", content: [{ type: "text", text }], createdAt: now() }; }
  private userMessage(value: string | Message["content"]): Message {
    return { id: randomUUID(), role: "user", content: typeof value === "string" ? [{ type: "text", text: value }] : value, createdAt: now() };
  }

  private updateAgent(agent: Agent, patch: Partial<Agent>): Agent {
    const updated = { ...(this.store.getAgent(agent.id) ?? agent), ...patch, updatedAt: now() };
    this.store.saveAgent(updated);
    this.store.appendEvent("agent.status", { status: updated.status, patch }, updated.sessionId, updated.id);
    return updated;
  }

  private addSessionUsage(sessionId: string, usage: Usage): void {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    const total = {
      inputTokens: session.usage.inputTokens + usage.inputTokens,
      outputTokens: session.usage.outputTokens + usage.outputTokens,
      costUsd: session.usage.costUsd + usage.costUsd,
    };
    this.store.saveSession({ ...session, usage: total, updatedAt: now() });
    this.store.appendEvent("usage.updated", { usage: total }, sessionId);
  }

  private recordAgentUsage(agent: Agent, usage: Usage): Agent {
    const current = this.store.getAgent(agent.id) ?? agent;
    const base = current.turnUsageBase ?? emptyUsage();
    usage = { inputTokens: Math.max(current.usage.inputTokens, base.inputTokens + usage.inputTokens), outputTokens: Math.max(current.usage.outputTokens, base.outputTokens + usage.outputTokens), costUsd: Math.max(current.usage.costUsd, base.costUsd + usage.costUsd) };
    const delta: Usage = {
      inputTokens: Math.max(0, usage.inputTokens - current.usage.inputTokens),
      outputTokens: Math.max(0, usage.outputTokens - current.usage.outputTokens),
      costUsd: Math.max(0, usage.costUsd - current.usage.costUsd),
    };
    if (delta.inputTokens || delta.outputTokens || delta.costUsd) this.addSessionUsage(agent.sessionId, delta);
    return this.updateAgent(current, { usage });
  }

  private updateCheckpoint(agent: Agent, runtimeState: Record<string, unknown>): Agent {
    const raw = runtimeState.usage as Partial<Usage> | undefined;
    const usage = raw && Number.isFinite(raw.inputTokens) && Number.isFinite(raw.outputTokens) && Number.isFinite(raw.costUsd)
      ? { inputTokens: Number(raw.inputTokens), outputTokens: Number(raw.outputTokens), costUsd: Number(raw.costUsd) }
      : undefined;
    const current = usage ? this.recordAgentUsage(agent, usage) : this.store.getAgent(agent.id) ?? agent;
    return this.updateAgent(current, { runtimeState });
  }

  private remainingBudget(sessionId: string): Budget {
    const session = this.store.getSession(sessionId);
    if (!session) return {};
    return {
      maxTokens: session.budget.maxTokens === undefined ? undefined : Math.max(0, session.budget.maxTokens - session.usage.inputTokens - session.usage.outputTokens),
      maxCostUsd: session.budget.maxCostUsd === undefined ? undefined : Math.max(0, session.budget.maxCostUsd - session.usage.costUsd),
      maxDurationMs: session.budget.maxDurationMs === undefined
        ? undefined
        : Math.max(0, session.budget.maxDurationMs - (Date.now() - Date.parse(session.createdAt))),
    };
  }

  private effectiveBudget(session: Session, agent: Agent): Budget {
    const remaining = this.remainingBudget(session.id);
    const agentTokens = agent.budget.maxTokens === undefined
      ? undefined
      : Math.max(0, agent.budget.maxTokens - agent.usage.inputTokens - agent.usage.outputTokens);
    const agentCost = agent.budget.maxCostUsd === undefined
      ? undefined
      : Math.max(0, agent.budget.maxCostUsd - agent.usage.costUsd);
    const agentDuration = agent.budget.maxDurationMs === undefined
      ? undefined
      : Math.max(0, agent.budget.maxDurationMs - (Date.now() - Date.parse(agent.createdAt)));
    const minimum = (left?: number, right?: number): number | undefined => {
      if (left === undefined) return right;
      if (right === undefined) return left;
      return Math.min(left, right);
    };
    return {
      maxTokens: minimum(remaining.maxTokens, agentTokens),
      maxCostUsd: minimum(remaining.maxCostUsd, agentCost),
      maxDurationMs: minimum(remaining.maxDurationMs, agentDuration),
    };
  }

  private assertAgentUsageBudget(agent: Agent): void {
    if (agent.budget.maxTokens !== undefined && agent.usage.inputTokens + agent.usage.outputTokens > agent.budget.maxTokens) {
      throw new Error("Agent token budget exceeded");
    }
    if (agent.budget.maxCostUsd !== undefined && agent.usage.costUsd > agent.budget.maxCostUsd) {
      throw new Error("Agent cost budget exceeded");
    }
  }

  private assertBudget(session: Session, agent: Agent): void {
    const remaining = this.effectiveBudget(session, agent);
    if (remaining.maxTokens === 0) throw new Error("Session token budget exhausted");
    if (remaining.maxCostUsd === 0 && (agent.budget.maxCostUsd ?? 0) > 0) throw new Error("Session cost budget exhausted");
    if (remaining.maxDurationMs === 0) throw new Error("Session or agent duration budget exhausted");
  }

  private semaphoreFor(profile: string): Semaphore {
    let semaphore = this.semaphores.get(profile);
    if (!semaphore) {
      semaphore = new Semaphore(this.config.profiles[profile]?.maxConcurrency ?? 1);
      this.semaphores.set(profile, semaphore);
    }
    return semaphore;
  }

  private async waitIfPaused(agentId: string): Promise<void> {
    const controller = this.controllers.get(agentId);
    if (!controller?.paused) return;
    controller.resume ??= deferred<void>();
    await controller.resume.promise;
  }

  private async waitForAgent(agentId: string): Promise<Agent> {
    const terminal = this.store.getAgent(agentId);
    if (terminal && ["completed", "failed", "cancelled"].includes(terminal.status)) return terminal;
    const completion = this.completions.get(agentId);
    if (!completion) throw new Error(`No completion tracked for agent '${agentId}'`);
    return completion.promise;
  }

  private cancelTree(agent: Agent): void {
    void this.controllers.get(agent.id)?.runtime?.interrupt?.();
    this.controllers.get(agent.id)?.abort.abort();
    const updated = this.updateAgent(agent, { status: "cancelled", error: "Cancelled by user" });
    this.store.appendEvent("agent.status", { status: updated.status }, agent.sessionId, agent.id);
    for (const child of this.store.listAgents(agent.sessionId).filter((candidate) => candidate.parentId === agent.id)) this.cancelTree(child);
  }

  private worktreeResult(state: WorktreeState, workspace: string): WorktreeResult {
    return {
      workspace,
      sourceWorkspace: state.sourceWorkspace,
      isolated: state.isolated,
      repository: state.repository,
      branch: state.branch,
      baseCommit: state.baseCommit,
      reason: state.error,
    };
  }
}
