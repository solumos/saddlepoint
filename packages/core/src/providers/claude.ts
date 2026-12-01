import { randomUUID } from "node:crypto";
import {
  createSdkMcpServer,
  query,
  type Query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  type SdkMcpToolDefinition,
} from "@anthropic-ai/claude-agent-sdk";
import type { Message, MessageContent, Usage } from "@saddlepoint/protocol";
import { z, type ZodTypeAny } from "zod";
import { agentProcessEnvironment, credentialDirectories, resolveClaudeAgentExecutable } from "../executables.js";
import { effectiveApprovalMode } from "../permissions.js";
import type { AgentRuntime, RuntimeRequest, RuntimeResult, RuntimeToolDefinition } from "./runtime.js";
import { ProviderToolNameMap } from "./tool-names.js";

const PROTECTED_CREDENTIAL_FILES = [
  "~/.claude",
  "~/.gemini",
  "~/.ssh",
  "~/.aws",
  "~/.config/gh",
  "~/.docker/config.json",
  "~/.git-credentials",
  "~/.netrc",
  "~/.npmrc",
];

const PROTECTED_CREDENTIAL_ENVIRONMENT = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "TYPESAFE_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
];

interface QueueWaiter {
  resolve(value: IteratorResult<SDKUserMessage>): void;
}

class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly values: SDKUserMessage[] = [];
  private readonly waiters: QueueWaiter[] = [];
  private closed = false;

  push(value: SDKUserMessage): void {
    if (this.closed) throw new Error("Claude input stream is closed");
    const waiting = this.waiters.shift();
    if (waiting) waiting.resolve({ value, done: false });
    else this.values.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiting of this.waiters.splice(0)) waiting.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value) return Promise.resolve({ value, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push({ resolve }));
      },
    };
  }
}

interface PauseWaiter {
  promise: Promise<void>;
  resolve(): void;
}

function pauseWaiter(): PauseWaiter {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function contentForMessages(messages: Message[], includeRole: boolean): SDKUserMessage["message"]["content"] {
  const content: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    const text = message.content
      .filter((item): item is Extract<MessageContent, { type: "text" }> => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    if (text) content.push({ type: "text", text: includeRole ? `${message.role}: ${text}` : text });
    for (const item of message.content) {
      if (item.type !== "image" || !item.data) continue;
      content.push({ type: "image", source: { type: "base64", media_type: item.mediaType, data: item.data } });
    }
  }
  return (content.length > 0 ? content : [{ type: "text", text: "Continue." }]) as unknown as SDKUserMessage["message"]["content"];
}

function contentForRequest(request: RuntimeRequest, resumed: boolean): SDKUserMessage["message"]["content"] {
  if (resumed && request.continuation) return contentForMessages(request.messages.slice(-1), false);
  if (resumed) return "Resume the interrupted Saddlepoint task from the durable Claude session. Re-check partial operations and continue until the requested outcome is verified.";
  return contentForMessages(request.messages, true);
}

function userMessage(content: SDKUserMessage["message"]["content"]): SDKUserMessage {
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

function schemaType(schema: unknown): ZodTypeAny {
  if (!schema || typeof schema !== "object") return z.unknown();
  const value = schema as Record<string, unknown>;
  let result: ZodTypeAny;
  if (Array.isArray(value.enum) && value.enum.length > 0) {
    const allowed = value.enum;
    result = z.unknown().refine((candidate) => allowed.some((item) => Object.is(item, candidate)), "Value is not in the allowed enum");
  } else if (value.type === "string") result = z.string();
  else if (value.type === "number") result = z.number();
  else if (value.type === "integer") result = z.number().int();
  else if (value.type === "boolean") result = z.boolean();
  else if (value.type === "array") result = z.array(schemaType(value.items));
  else if (value.type === "object" || value.properties) result = z.object(schemaShape(value)).passthrough();
  else result = z.unknown();
  return value.nullable === true ? result.nullable() : result;
}

function schemaShape(schema: Record<string, unknown>): Record<string, ZodTypeAny> {
  const properties = typeof schema.properties === "object" && schema.properties ? schema.properties as Record<string, unknown> : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  return Object.fromEntries(Object.entries(properties).map(([name, property]) => {
    const value = schemaType(property);
    return [name, required.has(name) ? value : value.optional()];
  }));
}

function sdkTool(definition: RuntimeToolDefinition, wireName: string, request: RuntimeRequest): SdkMcpToolDefinition<any> {
  return {
    name: wireName,
    description: definition.description,
    inputSchema: schemaShape(definition.inputSchema),
    handler: async (args) => {
      try {
        const result = await request.executeTool(definition.name, args, randomUUID());
        return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? null) }] };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  };
}

function usageOf(result: SDKResultMessage): Usage {
  const models = Object.values(result.modelUsage);
  return {
    inputTokens: models.reduce((total, item) => total + item.inputTokens, 0),
    outputTokens: models.reduce((total, item) => total + item.outputTokens, 0),
    costUsd: result.total_cost_usd,
  };
}

function finalError(result: SDKResultMessage): Error {
  if (result.subtype === "success") return new Error(result.result || "Claude ended with an error");
  return new Error(result.errors.join("\n") || `Claude query ended with ${result.subtype}`);
}

export class ClaudeStreamTracker {
  private messageId?: string;

  consume(message: SDKMessage): { text: string; messageId: string } | undefined {
    if (message.type === "assistant" || message.type === "result") {
      this.messageId = undefined;
      return undefined;
    }
    if (message.type !== "stream_event") return undefined;
    const event = message.event;
    if (event.type === "message_start") {
      const id = (event as { message?: { id?: unknown } }).message?.id;
      this.messageId = typeof id === "string" && id ? id : message.uuid;
      return undefined;
    }
    if (event.type === "message_stop") {
      this.messageId = undefined;
      return undefined;
    }
    if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") return undefined;
    const base = this.messageId ?? (this.messageId = message.uuid);
    const index = typeof event.index === "number" ? event.index : 0;
    return { text: event.delta.text, messageId: `${base}:${index}` };
  }
}

class ClaudeSession {
  private readonly input = new MessageQueue();
  private active?: Query;
  private sessionId?: string;
  private paused = false;
  private pauseWaiter?: PauseWaiter;
  private pendingFollowups = 0;
  private settled = false;

  constructor(private readonly request: RuntimeRequest) {}

  async run(): Promise<RuntimeResult> {
    const resumed = typeof this.request.checkpoint?.sessionId === "string";
    this.input.push(userMessage(contentForRequest(this.request, resumed)));
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    this.request.signal.addEventListener("abort", abort, { once: true });
    const toolNames = new ProviderToolNameMap(this.request.tools);
    const mcp = createSdkMcpServer({
      name: "saddlepoint",
      version: "0.1.0",
      instructions: "Saddlepoint-owned tools. These enforce the session's permission envelope and record tool activity.",
      tools: this.request.tools.map((tool) => sdkTool(tool, toolNames.toWire(tool.name), this.request)),
      alwaysLoad: true,
    });
    const builtins = this.builtinTools();
    const runtime = query({
      prompt: this.input,
      options: {
        abortController,
        cwd: this.request.workspace,
        model: this.request.route.model,
        pathToClaudeCodeExecutable: resolveClaudeAgentExecutable(),
        resume: resumed ? String(this.request.checkpoint?.sessionId) : undefined,
        systemPrompt: { type: "preset", preset: "claude_code", append: this.request.system },
        effort: this.claudeEffort(),
        includePartialMessages: true,
        forwardSubagentText: true,
        permissionMode: effectiveApprovalMode(this.request.permission) === "unrestricted" ? "bypassPermissions" : "default",
        allowDangerouslySkipPermissions: effectiveApprovalMode(this.request.permission) === "unrestricted",
        tools: builtins,
        allowedTools: this.request.tools.map((tool) => `mcp__saddlepoint__${toolNames.toWire(tool.name)}`),
        canUseTool: (toolName, input) => this.canUseTool(toolName, input),
        sandbox: this.sandboxSettings(),
        mcpServers: { saddlepoint: mcp },
        strictMcpConfig: true,
        settingSources: [],
        maxBudgetUsd: this.request.budget.maxCostUsd ?? this.request.route.metadata?.maxBudgetUsd as number | undefined,
        taskBudget: this.request.budget.maxTokens || this.request.route.maxOutputTokens
          ? { total: Math.min(this.request.budget.maxTokens ?? Infinity, this.request.route.maxOutputTokens ?? Infinity) }
          : undefined,
        env: agentProcessEnvironment(this.request.permission.allowSecrets, {
          CLAUDE_AGENT_SDK_CLIENT_APP: "saddlepoint/0.1.0",
          ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
        }),
      },
    });
    this.active = runtime;
    const streamTracker = new ClaudeStreamTracker();
    try {
      for await (const message of runtime) {
        if (message.session_id) {
          this.sessionId = message.session_id;
          this.checkpoint("running");
        }
        const delta = streamTracker.consume(message);
        if (delta) this.request.onDelta(delta.text, { messageId: delta.messageId });
        if (message.type !== "result") continue;
        if (this.paused) {
          this.checkpoint("paused");
          this.pauseWaiter ??= pauseWaiter();
          await this.pauseWaiter.promise;
          if (this.request.signal.aborted) throw new Error("Agent cancelled");
          this.input.push(userMessage("Continue from the point where the turn was paused. Re-check any partially completed operation before proceeding."));
          continue;
        }
        if (this.pendingFollowups > 0) {
          this.pendingFollowups -= 1;
          continue;
        }
        if (message.subtype !== "success" || message.is_error) throw finalError(message);
        this.settled = true;
        this.checkpoint("completed");
        return {
          text: message.result,
          usage: usageOf(message),
          extensions: { sessionId: message.session_id, runtime: "claude-agent-sdk" },
        };
      }
      throw new Error("Claude SDK stream ended without a result");
    } finally {
      this.request.signal.removeEventListener("abort", abort);
      this.input.close();
      runtime.close();
      this.active = undefined;
    }
  }

  async steer(message: Message): Promise<void> {
    if (this.settled) throw new Error("Claude session has completed");
    this.pendingFollowups += 1;
    this.input.push(userMessage(contentForMessages([message], false)));
    await this.active?.interrupt();
    this.checkpoint("steered");
  }

  async pause(): Promise<void> {
    this.paused = true;
    this.checkpoint("pausing");
    await this.active?.interrupt();
  }

  async resume(): Promise<void> {
    this.paused = false;
    this.pauseWaiter?.resolve();
    this.pauseWaiter = undefined;
  }

  async interrupt(): Promise<void> {
    try { await this.active?.interrupt(); } finally { this.active?.close(); }
  }

  private async canUseTool(toolName: string, input: Record<string, unknown>) {
    if (toolName === "AskUserQuestion") {
      const response = await this.request.requestInput("Claude needs your input", { questions: input.questions ?? [] });
      const answers = typeof response === "object" && response ? response as Record<string, unknown> : {};
      return { behavior: "allow" as const, updatedInput: { questions: input.questions ?? [], answers: answers.answers ?? answers } };
    }
    const approved = await this.request.requestApproval(
      toolName === "Write" || toolName === "Edit" ? "file" : "command",
      `Allow Claude ${toolName}`,
      { toolName, input },
    );
    return approved
      ? { behavior: "allow" as const, updatedInput: input }
      : { behavior: "deny" as const, message: "Denied by Saddlepoint" };
  }

  private builtinTools(): string[] {
    const tools = ["Read", "Glob", "Grep", "AskUserQuestion"];
    if (this.request.permission.writePaths.length > 0 || effectiveApprovalMode(this.request.permission) === "unrestricted") tools.push("Write", "Edit", "Bash");
    return tools;
  }

  private sandboxSettings() {
    if (effectiveApprovalMode(this.request.permission) === "unrestricted") return { enabled: false };
    const explicitlyGranted = new Set(this.request.permission.allowSecrets);
    const customConfig = process.env.CLAUDE_CONFIG_DIR;
    return {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: {
        allowedDomains: this.request.permission.networkHosts,
        strictAllowlist: true,
        allowLocalBinding: false,
        allowAllUnixSockets: false,
      },
      filesystem: {
        allowRead: this.request.permission.readPaths,
        allowWrite: this.request.permission.writePaths,
      },
      credentials: {
        files: [...new Set([...PROTECTED_CREDENTIAL_FILES, ...credentialDirectories(), ...(customConfig ? [customConfig] : [])])]
          .map((credentialPath) => ({ path: credentialPath, mode: "deny" as const })),
        envVars: PROTECTED_CREDENTIAL_ENVIRONMENT
          .filter((name) => !explicitlyGranted.has(name))
          .map((name) => ({ name, mode: "deny" as const })),
      },
    };
  }

  private claudeEffort(): "low" | "medium" | "high" | "xhigh" | "max" | undefined {
    const effort = this.request.route.reasoning;
    if (!effort || effort === "none") return undefined;
    if (effort === "minimal" || effort === "ultra") {
      throw new Error(`Claude does not support '${effort}' reasoning effort`);
    }
    return effort;
  }

  private checkpoint(status: string): void {
    if (!this.sessionId) return;
    this.request.onCheckpoint({
      provider: "anthropic",
      runtime: "claude",
      sessionId: this.sessionId,
      status,
      updatedAt: new Date().toISOString(),
    });
  }
}

export class ClaudeAgentSdkRuntime implements AgentRuntime {
  readonly kind = "claude" as const;
  private session?: ClaudeSession;

  async run(request: RuntimeRequest): Promise<RuntimeResult> {
    if (this.session) throw new Error("Claude runtime is already running an agent");
    const session = new ClaudeSession(request);
    this.session = session;
    try { return await session.run(); } finally { this.session = undefined; }
  }

  async steer(message: Message): Promise<void> { await this.session?.steer(message); }
  async pause(): Promise<void> { await this.session?.pause(); }
  async resume(): Promise<void> { await this.session?.resume(); }
  async interrupt(): Promise<void> { await this.session?.interrupt(); }
}
