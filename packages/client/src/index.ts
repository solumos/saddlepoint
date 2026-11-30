import { readFile } from "node:fs/promises";
import path from "node:path";
import WebSocket from "ws";
import {
  CapabilityCatalogSchema,
  HarnessEventSchema,
  EventPageSchema,
  type EventPage,
  type EventPageRequest,
  EvalRunSchema,
  EvalTrialSchema,
  ModelRouteCatalogSchema,
  LocalMcpToolScaffoldResultSchema,
  ProviderSnapshotSchema,
  ProviderNeutralContextSchema,
  SkillDeleteResultSchema,
  SkillDocumentSchema,
  SkillIssueSchema,
  SkillSummarySchema,
  SkillValidationResultSchema,
  SnapshotSchema,
  type AgentCommand,
  type CapabilityCatalog,
  type CapabilityCatalogRequest,
  type CreateSessionInput,
  type DeleteSessionInput,
  type EvalRun,
  type EvalSuite,
  type EvalTrial,
  type HarnessEvent,
  type ModelRouteCatalog,
  type LocalMcpToolScaffoldInput,
  type LocalMcpToolScaffoldResult,
  type RpcRequest,
  type RpcResponse,
  type Session,
  type StartWorkflowInput,
  type StartEvalInput,
  type TryToolInput,
  type ProviderSnapshot,
  type ProviderNeutralContext,
  type SkillCreateInput,
  type SkillDeleteInput,
  type SkillDeleteResult,
  type SkillDocument,
  type SkillDuplicateInput,
  type SkillIssue,
  type SkillListRequest,
  type SkillReadInput,
  type SkillSummary,
  type SkillUpdateInput,
  type SkillValidateInput,
  type SkillValidationResult,
  type Snapshot,
} from "@saddlepoint/protocol";

export interface DaemonConnection {
  host: string;
  port: number;
  token: string;
  pid?: number;
  protocolVersion?: number;
  buildId?: string;
}

export async function discoverDaemon(workspace = process.cwd()): Promise<DaemonConnection> {
  const stateDirectory = path.resolve(process.env.SADDLEPOINT_HOME ?? path.join(workspace, ".saddlepoint"));
  const raw = JSON.parse(await readFile(path.join(stateDirectory, "daemon.json"), "utf8")) as Record<string, unknown>;
  const pid = Number(raw.pid);
  const protocolVersion = Number(raw.protocolVersion);
  return {
    host: String(raw.host),
    port: Number(raw.port),
    token: String(raw.token),
    pid: Number.isInteger(pid) && pid > 1 ? pid : undefined,
    protocolVersion: Number.isInteger(protocolVersion) ? protocolVersion : undefined,
    buildId: typeof raw.buildId === "string" ? raw.buildId : undefined,
  };
}

export class HarnessClient {
  private requestId = 0;
  constructor(readonly connection: DaemonConnection) {}

  get baseUrl(): string { return `http://${this.connection.host}:${this.connection.port}`; }

  async health(): Promise<boolean> {
    try { return (await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2_000) })).ok; } catch { return false; }
  }

  async snapshot(): Promise<Snapshot> {
    const response = await fetch(`${this.baseUrl}/snapshot`, { headers: { authorization: `Bearer ${this.connection.token}` } });
    if (!response.ok) throw new Error(`Snapshot failed: HTTP ${response.status}`);
    return SnapshotSchema.parse(await response.json());
  }

  async rpc<T>(method: string, params?: unknown): Promise<T> {
    const request: RpcRequest = { id: ++this.requestId, method, params };
    const response = await fetch(`${this.baseUrl}/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.connection.token}`, "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error(`RPC failed: HTTP ${response.status}`);
    const body = await response.json() as RpcResponse<T>;
    if (body.error) throw new Error(body.error.message);
    return body.result as T;
  }

  async eventPage(input: EventPageRequest): Promise<EventPage> { return EventPageSchema.parse(await this.rpc("events.page", input)); }

  createSession(input: CreateSessionInput): Promise<Session> { return this.rpc("session.create", input); }
  deleteSession(input: DeleteSessionInput): Promise<{ deleted: boolean }> { return this.rpc("session.delete", input); }
  startWorkflow(input: StartWorkflowInput): Promise<Session> { return this.rpc("workflow.start", input); }
  evalSuites(): Promise<Array<EvalSuite & { path: string; digest: string }>> { return this.rpc("evals.list"); }
  async startEval(input: StartEvalInput): Promise<EvalRun> { return EvalRunSchema.parse(await this.rpc("eval.start", input)); }
  async evalRuns(suiteId?: string): Promise<EvalRun[]> {
    return EvalRunSchema.array().parse(await this.rpc("eval.runs", { suiteId }));
  }
  async evalRun(evalRunId: string): Promise<{ run: EvalRun | null; trials: EvalTrial[] }> {
    const value = await this.rpc<{ run: unknown; trials: unknown }>("eval.get", { evalRunId });
    return { run: value.run ? EvalRunSchema.parse(value.run) : null, trials: EvalTrialSchema.array().parse(value.trials) };
  }
  cancelEval(evalRunId: string): Promise<{ cancelled: boolean }> { return this.rpc("eval.cancel", { evalRunId }); }
  async context(sessionId: string, options: { sinceSequence?: number; eventLimit?: number; includeOutputs?: boolean } = {}): Promise<ProviderNeutralContext> {
    return ProviderNeutralContextSchema.parse(await this.rpc("context.get", { sessionId, ...options }));
  }
  commandAgent(agentId: string, command: AgentCommand): Promise<unknown> { return this.rpc("agent.command", { agentId, command }); }
  async providers(): Promise<ProviderSnapshot> {
    return ProviderSnapshotSchema.parse(await this.rpc("providers.status"));
  }
  async models(profile?: string, refresh = false): Promise<ModelRouteCatalog> {
    return ModelRouteCatalogSchema.parse(await this.rpc("routes.catalog", { profile, refresh }));
  }
  async capabilities(options: CapabilityCatalogRequest = {}): Promise<CapabilityCatalog> {
    return CapabilityCatalogSchema.parse(await this.rpc("capabilities.catalog", options));
  }
  async skills(options: SkillListRequest = {}): Promise<SkillSummary[]> {
    return SkillSummarySchema.array().parse(await this.rpc("skills.list", options));
  }
  async readSkill(input: SkillReadInput): Promise<SkillDocument> {
    return SkillDocumentSchema.parse(await this.rpc("skills.read", input));
  }
  async validateSkill(input: SkillValidateInput): Promise<SkillValidationResult> {
    return SkillValidationResultSchema.parse(await this.rpc("skills.validate", input));
  }
  async createSkill(input: SkillCreateInput): Promise<SkillDocument> {
    return SkillDocumentSchema.parse(await this.rpc("skills.create", input));
  }
  async updateSkill(input: SkillUpdateInput): Promise<SkillDocument> {
    return SkillDocumentSchema.parse(await this.rpc("skills.update", input));
  }
  async duplicateSkill(input: SkillDuplicateInput): Promise<SkillDocument> {
    return SkillDocumentSchema.parse(await this.rpc("skills.duplicate", input));
  }
  async deleteSkill(input: SkillDeleteInput): Promise<SkillDeleteResult> {
    return SkillDeleteResultSchema.parse(await this.rpc("skills.delete", input));
  }
  async skillIssues(): Promise<SkillIssue[]> {
    return SkillIssueSchema.array().parse(await this.rpc("skills.issues"));
  }
  mcpStatus(): Promise<unknown[]> { return this.rpc("mcp.status"); }
  reconnectMcp(server: string): Promise<unknown> { return this.rpc("mcp.reconnect", { server }); }
  mcpResources(server: string): Promise<unknown[]> { return this.rpc("mcp.resources", { server }); }
  mcpResourceTemplates(server: string): Promise<unknown[]> { return this.rpc("mcp.resourceTemplates", { server }); }
  readMcpResource(server: string, uri: string): Promise<unknown> { return this.rpc("mcp.resource.read", { server, uri }); }
  mcpPrompts(server: string): Promise<unknown[]> { return this.rpc("mcp.prompts", { server }); }
  getMcpPrompt(server: string, prompt: string, args: Record<string, string> = {}): Promise<unknown> {
    return this.rpc("mcp.prompt.get", { server, prompt, arguments: args });
  }
  tryTool(input: TryToolInput): Promise<Session> { return this.rpc("tools.try", input); }
  async scaffoldLocalTool(input: LocalMcpToolScaffoldInput): Promise<LocalMcpToolScaffoldResult> {
    return LocalMcpToolScaffoldResultSchema.parse(await this.rpc("mcp.local.scaffold", input));
  }
  resolveApproval(approvalId: string, approved: boolean, plan = false, response: unknown = null, alwaysApprove = false): Promise<unknown> {
    return this.rpc(plan ? "plan.resolve" : "approval.resolve", { approvalId, approved, response, alwaysApprove });
  }

  subscribe(since: number, onEvent: (event: HarnessEvent) => void, onState?: (state: "open" | "closed" | "error") => void): () => void {
    const url = `ws://${this.connection.host}:${this.connection.port}/events?token=${encodeURIComponent(this.connection.token)}&since=${since}`;
    const socket = new WebSocket(url);
    socket.on("open", () => onState?.("open"));
    socket.on("message", (data) => onEvent(HarnessEventSchema.parse(JSON.parse(data.toString()))));
    socket.on("close", () => onState?.("closed"));
    socket.on("error", () => onState?.("error"));
    return () => socket.close();
  }
}

export { agentConversation, agentHierarchy, conversationGroups, type ConversationEntry } from "./conversation.js";
