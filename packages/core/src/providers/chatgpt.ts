import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type * as v2 from "@saddlepoint/protocol/providers/openai";
import type { MessagePhase, ServerNotification, ServerRequest } from "@saddlepoint/protocol/providers/openai";
import type { Message, MessageContent, Usage } from "@saddlepoint/protocol";
import { agentProcessEnvironment, resolveExecutable } from "../executables.js";
import { effectiveApprovalMode } from "../permissions.js";
import type { AgentRuntime, RuntimeActivity, RuntimeRequest, RuntimeResult } from "./runtime.js";
import { ProviderToolNameMap } from "./tool-names.js";

type RequestId = string | number;

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface RpcMessage {
  id?: RequestId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "object" && value && "message" in value) return String(value.message);
  return String(value);
}

function stringifyToolResult(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value ?? null); } catch { return String(value); }
}

function imageInput(content: Extract<MessageContent, { type: "image" }>): v2.UserInput | undefined {
  if (content.url) return { type: "image", url: content.url };
  if (content.data) return { type: "image", url: `data:${content.mediaType};base64,${content.data}` };
  return undefined;
}

function messageInput(message: Message, includeRole: boolean): v2.UserInput[] {
  const input: v2.UserInput[] = [];
  const text = message.content
    .filter((item): item is Extract<MessageContent, { type: "text" }> => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  if (text) input.push({ type: "text", text: includeRole ? `${message.role}: ${text}` : text, text_elements: [] });
  for (const content of message.content) {
    if (content.type !== "image") continue;
    const image = imageInput(content);
    if (image) input.push(image);
  }
  return input;
}

function turnInput(request: RuntimeRequest, resumed: boolean): v2.UserInput[] {
  if (resumed && request.continuation) return messageInput(request.messages.at(-1)!, false);
  if (resumed) {
    return [{
      type: "text",
      text: "Resume the interrupted Saddlepoint task from the persisted thread state. Re-check the workspace and continue until the requested outcome is verified.",
      text_elements: [],
    }];
  }
  const input: v2.UserInput[] = [];
  for (const message of request.messages) input.push(...messageInput(message, true));
  for (const skill of request.skills) input.push({ type: "skill", name: skill.name, path: skill.path });
  return input.length > 0 ? input : [{ type: "text", text: "Continue.", text_elements: [] }];
}

export function openAiCollaborationActivity(
  item: v2.ThreadItem,
  phase: "started" | "completed",
): RuntimeActivity | null {
  if (item.type !== "collabAgentToolCall") return null;
  return {
    kind: "subagent",
    itemId: item.id,
    operation: item.tool,
    phase: item.status === "failed" ? "failed" : phase,
    parentExternalId: item.senderThreadId,
    workerExternalIds: item.receiverThreadIds,
    task: item.prompt,
    model: item.model,
    reasoningEffort: item.reasoningEffort,
    workers: Object.fromEntries(Object.entries(item.agentsStates).map(([id, state]) => [id, {
      status: state?.status ?? "unknown",
      message: state?.message ?? null,
    }])),
  };
}

export function openAiThreadActivity(thread: v2.Thread): RuntimeActivity | null {
  if (!thread.parentThreadId) return null;
  const source = typeof thread.source === "object" && thread.source && "subAgent" in thread.source
    ? thread.source.subAgent
    : null;
  const spawn = typeof source === "object" && source && "thread_spawn" in source
    ? source.thread_spawn
    : null;
  const pathRole = spawn?.agent_path?.split("/").filter(Boolean).at(-1) ?? null;
  const label = pathRole || thread.agentRole || thread.agentNickname || null;
  const status = thread.status.type === "active"
    ? "running"
    : thread.status.type === "systemError"
      ? "failed"
      : "completed";
  return {
    kind: "subagent",
    itemId: `thread:${thread.id}`,
    operation: "spawnAgent",
    phase: status === "running" ? "started" : status === "failed" ? "failed" : "completed",
    parentExternalId: thread.parentThreadId,
    workerExternalIds: [thread.id],
    task: pathRole ? `${pathRole.replaceAll("_", " ")} worker` : thread.name || thread.agentRole || thread.agentNickname || thread.preview || "Provider worker",
    model: null,
    reasoningEffort: null,
    workers: { [thread.id]: { status, message: null, label } },
  };
}

export class OpenAiAppServerClient {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly stderr: string[] = [];
  private stopping = false;

  constructor(
    private readonly cwd: string,
    private readonly environment: NodeJS.ProcessEnv,
    private readonly onNotification: (notification: ServerNotification) => void,
    private readonly onServerRequest: (request: ServerRequest) => Promise<unknown>,
    private readonly onExit: (error: Error) => void,
  ) {}

  start(): void {
    if (this.child) return;
    const child = spawn(resolveExecutable("codex"), ["app-server", "--stdio"], {
      cwd: this.cwd,
      env: this.environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr.push(chunk.toString());
      if (this.stderr.length > 40) this.stderr.shift();
    });
    child.on("error", (error) => this.fail(error));
    child.on("close", (code, signal) => {
      if (this.stopping) return;
      const detail = this.stderr.join("").trim();
      this.fail(new Error(detail || `codex app-server exited (${signal ?? code ?? "unknown"})`));
    });
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => this.receive(line));
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "saddlepoint", title: "Saddlepoint", version: "0.1.0" },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        extensions: {},
      },
    });
    this.notify("initialized");
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    this.write(params === undefined ? { id, method } : { id, method, params });
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  close(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.child?.kill("SIGTERM");
    this.child = undefined;
    for (const item of this.pending.values()) item.reject(new Error("Codex app-server connection closed"));
    this.pending.clear();
  }

  private receive(line: string): void {
    let message: RpcMessage;
    try { message = JSON.parse(line) as RpcMessage; } catch { return; }
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const suffix = message.error.data === undefined ? "" : `: ${stringifyToolResult(message.error.data)}`;
        pending.reject(new Error(`${message.error.message ?? "Codex request failed"}${suffix}`));
      } else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method) {
      void this.handleServerRequest(message as ServerRequest);
      return;
    }
    if (message.method) this.onNotification(message as ServerNotification);
  }

  private async handleServerRequest(request: ServerRequest): Promise<void> {
    try {
      const result = await this.onServerRequest(request);
      this.write({ id: request.id, result });
    } catch (error) {
      this.write({ id: request.id, error: { code: -32000, message: errorMessage(error) } });
    }
  }

  private write(message: object): void {
    if (!this.child?.stdin.writable) throw new Error("Codex app-server is not connected");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private fail(error: Error): void {
    if (this.stopping) return;
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    this.close();
    this.onExit(error);
  }
}

interface Waiter {
  promise: Promise<void>;
  resolve(): void;
}

function waiter(): Waiter {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

class ChatGptSession {
  private readonly client: OpenAiAppServerClient;
  private readonly toolNames: ProviderToolNameMap;
  private readonly orchestrationThreadIds = new Set<string>();
  private readonly nativeWorkerThreads = new Map<string, v2.Thread>();
  private orchestrationHydrated: boolean;
  private threadId?: string;
  private turnId?: string;
  private output = "";
  private lastMessageItemId?: string;
  private readonly streamedMessageItemIds = new Set<string>();
  private readonly messagePhases = new Map<string, MessagePhase | null>();
  private usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  private paused = false;
  private resumeWaiter?: Waiter;
  private queuedSteering: Message[] = [];
  private settled = false;
  private resolveResult!: (result: RuntimeResult) => void;
  private rejectResult!: (error: Error) => void;
  private readonly result: Promise<RuntimeResult>;

  constructor(private readonly request: RuntimeRequest) {
    this.toolNames = new ProviderToolNameMap(request.tools);
    this.orchestrationHydrated = request.checkpoint?.orchestrationVersion === 2;
    if (Array.isArray(request.checkpoint?.orchestrationThreadIds)) {
      for (const threadId of request.checkpoint.orchestrationThreadIds) {
        if (typeof threadId === "string") this.orchestrationThreadIds.add(threadId);
      }
    }
    this.result = new Promise<RuntimeResult>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
    this.client = new OpenAiAppServerClient(
      request.workspace,
      agentProcessEnvironment(request.permission.allowSecrets, {
        ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
      }),
      (notification) => this.onNotification(notification),
      (serverRequest) => this.onServerRequest(serverRequest),
      (error) => this.fail(error),
    );
  }

  async run(): Promise<RuntimeResult> {
    const abort = () => {
      void this.interrupt();
      this.fail(new Error("Agent cancelled"));
    };
    this.request.signal.addEventListener("abort", abort, { once: true });
    try {
      this.client.start();
      await this.client.initialize();
      const checkpointThread = typeof this.request.checkpoint?.threadId === "string" ? this.request.checkpoint.threadId : undefined;
      let resumed = false;
      if (checkpointThread) {
        const response = await this.client.request<v2.ThreadResumeResponse>("thread/resume", {
          threadId: checkpointThread,
          model: this.request.route.model,
          config: { "features.multi_agent": false, "features.multi_agent_v2": false },
          cwd: this.request.workspace,
          approvalPolicy: effectiveApprovalMode(this.request.permission) === "unrestricted" ? "never" : "on-request",
          sandbox: this.sandboxMode(),
          developerInstructions: this.request.system,
          excludeTurns: true,
        } satisfies v2.ThreadResumeParams);
        this.threadId = response.thread.id;
        this.orchestrationThreadIds.add(response.thread.id);
        await this.hydrateOrchestration(response.thread.id);
        resumed = true;
      } else {
        const response = await this.client.request<v2.ThreadStartResponse>("thread/start", {
          model: this.request.route.model,
          config: { "features.multi_agent": false, "features.multi_agent_v2": false },
          cwd: this.request.workspace,
          runtimeWorkspaceRoots: [this.request.workspace],
          approvalPolicy: effectiveApprovalMode(this.request.permission) === "unrestricted" ? "never" : "on-request",
          sandbox: this.sandboxMode(),
          serviceName: "saddlepoint",
          developerInstructions: this.request.system,
          ephemeral: false,
          dynamicTools: this.request.tools.map((tool) => ({
            type: "function",
            name: this.toolNames.toWire(tool.name),
            description: tool.description,
            inputSchema: tool.inputSchema as v2.DynamicToolFunctionSpec["inputSchema"],
          })),
        } satisfies v2.ThreadStartParams);
        this.threadId = response.thread.id;
        this.orchestrationThreadIds.add(response.thread.id);
        this.orchestrationHydrated = true;
      }
      this.checkpoint("ready");
      if (this.paused) {
        this.resumeWaiter ??= waiter();
        await this.resumeWaiter.promise;
      }
      await this.startTurn(turnInput(this.request, resumed));
      return await this.result;
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return await this.result;
    } finally {
      this.request.signal.removeEventListener("abort", abort);
      this.client.close();
    }
  }

  async steer(message: Message): Promise<void> {
    if (!this.threadId || !this.turnId) {
      this.queuedSteering.push(message);
      return;
    }
    if (this.output.length > 0 && !/\s$/.test(this.output)) {
      this.output += "\n\n";
    }
    await this.client.request("turn/steer", {
      threadId: this.threadId,
      expectedTurnId: this.turnId,
      input: messageInput(message, false),
    } satisfies v2.TurnSteerParams);
  }

  async pause(): Promise<void> {
    this.paused = true;
    this.checkpoint("paused");
    if (this.threadId && this.turnId) {
      await this.client.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId } satisfies v2.TurnInterruptParams);
    }
  }

  async resume(): Promise<void> {
    this.paused = false;
    this.resumeWaiter?.resolve();
    this.resumeWaiter = undefined;
  }

  async interrupt(): Promise<void> {
    if (!this.threadId || !this.turnId) return;
    try {
      await this.client.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId } satisfies v2.TurnInterruptParams);
    } catch {
      // The process may already be exiting after cancellation.
    }
  }

  private async startTurn(input: v2.UserInput[]): Promise<void> {
    if (!this.threadId) throw new Error("Codex thread was not initialized");
    const steering = this.queuedSteering.splice(0);
    for (const message of steering) input.push(...messageInput(message, false));
    const response = await this.client.request<v2.TurnStartResponse>("turn/start", {
      threadId: this.threadId,
      input,
      model: this.request.route.model,
      effort: this.request.route.reasoning === "none" ? null : this.request.route.reasoning,
    } satisfies v2.TurnStartParams);
    this.turnId = response.turn.id;
    this.checkpoint("running");
  }

  private onNotification(notification: ServerNotification): void {
    if (notification.method === "thread/started") {
      const activity = openAiThreadActivity(notification.params.thread);
      if (activity && this.orchestrationThreadIds.has(activity.parentExternalId)) {
        this.nativeWorkerThreads.set(notification.params.thread.id, notification.params.thread);
        this.recordOrchestrationActivity(activity, activity.parentExternalId);
      }
    }
    if (notification.method === "thread/status/changed") {
      const worker = this.nativeWorkerThreads.get(notification.params.threadId);
      if (worker) {
        const updated = { ...worker, status: notification.params.status };
        this.nativeWorkerThreads.set(updated.id, updated);
        const activity = openAiThreadActivity(updated);
        if (activity) this.recordOrchestrationActivity(activity, activity.parentExternalId);
      }
    }
    if (notification.method === "item/started" || notification.method === "item/completed") {
      if (notification.params.item.type === "agentMessage") {
        this.messagePhases.set(notification.params.item.id, notification.params.item.phase);
      }
      const activity = openAiCollaborationActivity(
        notification.params.item,
        notification.method === "item/started" ? "started" : "completed",
      );
      if (activity) this.recordOrchestrationActivity(activity, notification.params.threadId);
    }
    if (notification.method === "item/agentMessage/delta" && notification.params.threadId === this.threadId) {
      this.appendAgentDelta(
        notification.params.delta,
        notification.params.itemId,
        this.messagePhases.get(notification.params.itemId) ?? null,
      );
      return;
    }
    if (notification.method === "item/completed" && notification.params.threadId === this.threadId) {
      const item = notification.params.item;
      if (item.type === "agentMessage" && !this.streamedMessageItemIds.has(item.id) && item.text) {
        this.appendAgentDelta(item.text, item.id, item.phase);
      }
      return;
    }
    if (notification.method === "thread/tokenUsage/updated" && notification.params.threadId === this.threadId) {
      const last = notification.params.tokenUsage.last;
      this.usage = { inputTokens: last.inputTokens, outputTokens: last.outputTokens, costUsd: 0 };
      this.checkpoint("running");
      const total = this.usage.inputTokens + this.usage.outputTokens;
      if (this.request.budget.maxTokens !== undefined && total > this.request.budget.maxTokens) {
        void this.interrupt();
        this.fail(new Error("Agent token budget exhausted"));
      }
      return;
    }
    if (notification.method === "turn/started" && notification.params.threadId === this.threadId) {
      this.turnId = notification.params.turn.id;
      this.checkpoint("running");
      return;
    }
    if (notification.method === "turn/completed" && notification.params.threadId === this.threadId) {
      void this.completeTurn(notification.params);
      return;
    }
    if (notification.method === "error" && notification.params.threadId === this.threadId && !notification.params.willRetry) {
      this.fail(new Error(notification.params.error.message));
    }
  }

  private async completeTurn(notification: v2.TurnCompletedNotification): Promise<void> {
    if (notification.turn.id !== this.turnId || this.settled) return;
    for (const item of notification.turn.items) {
      if (item.type === "agentMessage" && !this.streamedMessageItemIds.has(item.id) && item.text) {
        this.appendAgentDelta(item.text, item.id, item.phase);
      }
    }
    if (notification.turn.status === "completed") {
      this.checkpoint("completed");
      this.settled = true;
      this.resolveResult({
        text: this.output,
        usage: this.usage,
        extensions: { threadId: this.threadId, turnId: this.turnId, runtime: "codex-app-server" },
      });
      return;
    }
    if (notification.turn.status === "interrupted" && this.paused) {
      this.checkpoint("paused");
      this.resumeWaiter ??= waiter();
      await this.resumeWaiter.promise;
      if (!this.settled && !this.request.signal.aborted) {
        await this.startTurn([{
          type: "text",
          text: "Continue from the point where this turn was paused. Re-check any partially completed operation before proceeding.",
          text_elements: [],
        }]);
      }
      return;
    }
    const detail = notification.turn.error?.message ?? `Codex turn ${notification.turn.status}`;
    this.fail(new Error(detail));
  }

  private appendAgentDelta(delta: string, messageId: string, phase: MessagePhase | null): void {
    if (!delta) return;
    if (this.lastMessageItemId && this.lastMessageItemId !== messageId && this.output.length > 0) {
      this.output = `${this.output.trimEnd()}\n\n`;
    }
    this.lastMessageItemId = messageId;
    this.streamedMessageItemIds.add(messageId);
    this.output += delta;
    this.request.onDelta(delta, { messageId, phase });
  }

  private async onServerRequest(serverRequest: ServerRequest): Promise<unknown> {
    switch (serverRequest.method) {
      case "item/tool/call": {
        try {
          const value = await this.request.executeTool(this.toolNames.toCanonical(serverRequest.params.tool), serverRequest.params.arguments, serverRequest.params.callId);
          return { contentItems: [{ type: "inputText", text: stringifyToolResult(value) }], success: true } satisfies v2.DynamicToolCallResponse;
        } catch (error) {
          return { contentItems: [{ type: "inputText", text: errorMessage(error) }], success: false } satisfies v2.DynamicToolCallResponse;
        }
      }
      case "item/commandExecution/requestApproval": {
        const approved = await this.request.requestApproval("command", "Allow ChatGPT command", { ...serverRequest.params });
        return { decision: approved ? "accept" : "decline" } satisfies v2.CommandExecutionRequestApprovalResponse;
      }
      case "item/fileChange/requestApproval": {
        const approved = await this.request.requestApproval("file", "Allow ChatGPT file change", { ...serverRequest.params });
        return { decision: approved ? "accept" : "decline" } satisfies v2.FileChangeRequestApprovalResponse;
      }
      case "item/permissions/requestApproval": {
        const approved = await this.request.requestApproval("permission", "Grant ChatGPT additional permissions", { ...serverRequest.params });
        const requested = serverRequest.params.permissions;
        return {
          permissions: approved ? {
            ...(requested.network ? { network: requested.network } : {}),
            ...(requested.fileSystem ? { fileSystem: requested.fileSystem } : {}),
          } : {},
          scope: "turn",
        } satisfies v2.PermissionsRequestApprovalResponse;
      }
      case "execCommandApproval": {
        const approved = await this.request.requestApproval("command", "Allow ChatGPT command", { ...serverRequest.params });
        return { decision: approved ? "approved" : { denied: { rejection: "Denied by Saddlepoint" } } };
      }
      case "applyPatchApproval": {
        const approved = await this.request.requestApproval("file", "Allow ChatGPT patch", { ...serverRequest.params });
        return { decision: approved ? "approved" : { denied: { rejection: "Denied by Saddlepoint" } } };
      }
      case "currentTime/read":
        return { currentTimeAt: Math.floor(Date.now() / 1000) } satisfies v2.CurrentTimeReadResponse;
      case "item/tool/requestUserInput": {
        const response = await this.request.requestInput("ChatGPT needs your input", { questions: serverRequest.params.questions });
        const raw = typeof response === "object" && response ? response as Record<string, unknown> : {};
        const source = typeof raw.answers === "object" && raw.answers ? raw.answers as Record<string, unknown> : raw;
        const answers: Record<string, { answers: string[] }> = {};
        for (const question of serverRequest.params.questions) {
          const value = source[question.id];
          answers[question.id] = { answers: Array.isArray(value) ? value.map(String) : value === undefined ? [] : [String(value)] };
        }
        return { answers } satisfies v2.ToolRequestUserInputResponse;
      }
      case "mcpServer/elicitation/request": {
        const response = await this.request.requestInput(`Input requested by MCP server ${serverRequest.params.serverName}`, { elicitation: serverRequest.params });
        return { action: "accept", content: response as v2.McpServerElicitationRequestResponse["content"], _meta: null } satisfies v2.McpServerElicitationRequestResponse;
      }
      case "account/chatgptAuthTokens/refresh":
        throw new Error("Codex CLI owns ChatGPT authentication for this runtime");
      case "attestation/generate":
        throw new Error("Client attestation was not negotiated");
      default:
        throw new Error("Unsupported OpenAI app-server request");
    }
  }

  private sandboxMode(): v2.SandboxMode {
    if (effectiveApprovalMode(this.request.permission) === "unrestricted") return "danger-full-access";
    if (this.request.permission.writePaths.length > 0) return "workspace-write";
    return "read-only";
  }

  private async hydrateOrchestration(threadId: string): Promise<void> {
    if (this.orchestrationHydrated) return;
    const response = await this.client.request<v2.ThreadTurnsListResponse>("thread/turns/list", {
      threadId,
      limit: 100,
      sortDirection: "desc",
      itemsView: "full",
    } satisfies v2.ThreadTurnsListParams);
    for (const turn of [...response.data].reverse()) {
      for (const item of turn.items) {
        const activity = openAiCollaborationActivity(item, item.type === "collabAgentToolCall" && item.status === "inProgress" ? "started" : "completed");
        if (activity) this.recordOrchestrationActivity(activity, activity.parentExternalId);
      }
    }
    let cursor: string | null = null;
    do {
      const descendants: v2.ThreadListResponse = await this.client.request<v2.ThreadListResponse>("thread/list", {
        cursor,
        limit: 100,
        sortKey: "created_at",
        sortDirection: "asc",
        sourceKinds: ["subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther"],
        ancestorThreadId: threadId,
      } satisfies v2.ThreadListParams);
      for (const worker of descendants.data) {
        const activity = openAiThreadActivity(worker);
        if (!activity) continue;
        this.nativeWorkerThreads.set(worker.id, worker);
        this.recordOrchestrationActivity(activity, activity.parentExternalId);
      }
      cursor = descendants.nextCursor;
    } while (cursor);
    this.orchestrationHydrated = true;
  }

  private recordOrchestrationActivity(activity: RuntimeActivity, notificationThreadId: string): void {
    if (!this.orchestrationThreadIds.has(notificationThreadId) && !this.orchestrationThreadIds.has(activity.parentExternalId)) return;
    this.orchestrationThreadIds.add(activity.parentExternalId);
    for (const threadId of activity.workerExternalIds) this.orchestrationThreadIds.add(threadId);
    this.request.onActivity?.(activity);
  }

  private checkpoint(status: string): void {
    if (!this.threadId) return;
    this.request.onCheckpoint({
      provider: "openai",
      runtime: "codex",
      threadId: this.threadId,
      ...(this.turnId ? { turnId: this.turnId } : {}),
      orchestrationHydrated: this.orchestrationHydrated,
      orchestrationVersion: this.orchestrationHydrated ? 2 : 0,
      orchestrationThreadIds: [...this.orchestrationThreadIds],
      status,
      usage: this.usage,
      updatedAt: new Date().toISOString(),
    });
  }

  private fail(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectResult(error);
  }
}

export class ChatGptRuntime implements AgentRuntime {
  // Preserve existing route and checkpoint identifiers; this is an optional OpenAI adapter.
  readonly kind = "codex" as const;
  private session?: ChatGptSession;

  async run(request: RuntimeRequest): Promise<RuntimeResult> {
    if (this.session) throw new Error("Codex runtime is already running an agent");
    const session = new ChatGptSession(request);
    this.session = session;
    try { return await session.run(); } finally { this.session = undefined; }
  }

  async steer(message: Message): Promise<void> { await this.session?.steer(message); }
  async pause(): Promise<void> { await this.session?.pause(); }
  async resume(): Promise<void> { await this.session?.resume(); }
  async interrupt(): Promise<void> { await this.session?.interrupt(); }
}
