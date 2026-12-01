import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import readline from "node:readline";
import type { Message, Usage } from "@saddlepoint/protocol";
import { agentProcessEnvironment, resolveExecutable } from "../executables.js";
import { effectiveApprovalMode } from "../permissions.js";
import type { AgentRuntime, RuntimeRequest, RuntimeResult } from "./runtime.js";
import { allText, messageText } from "./runtime.js";

export interface GeminiCliRuntimeOptions {
  executable?: string;
  env?: NodeJS.ProcessEnv;
}

export interface GeminiStreamEvent {
  type?: string;
  session_id?: string;
  sessionId?: string;
  role?: string;
  content?: unknown;
  delta?: boolean;
  response?: string;
  status?: string;
  severity?: string;
  message?: string;
  error?: { message?: string } | string;
  tool_name?: string;
  tool_id?: string;
  stats?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    models?: Record<string, {
      tokens?: {
        input?: number;
        prompt?: number;
        candidates?: number;
        output?: number;
      };
    }>;
  };
}

interface ResumeWaiter {
  promise: Promise<void>;
  resolve(): void;
}

function resumeWaiter(): ResumeWaiter {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function addUsage(left: Usage, right: Usage): Usage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    costUsd: left.costUsd + right.costUsd,
  };
}

function assertRuntimeBudget(request: RuntimeRequest, usage: Usage): void {
  if (request.budget.maxTokens !== undefined && usage.inputTokens + usage.outputTokens > request.budget.maxTokens) {
    throw new Error("Agent token budget exhausted");
  }
  if (request.budget.maxCostUsd !== undefined && usage.costUsd > request.budget.maxCostUsd) {
    throw new Error("Agent cost budget exhausted");
  }
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "text" in item && typeof item.text === "string") return item.text;
      return "";
    }).join("");
  }
  return "";
}

export function extractGeminiUsage(stats: GeminiStreamEvent["stats"]): Usage {
  if (!stats) return { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let inputTokens = Number(stats.input_tokens ?? 0);
  let outputTokens = Number(stats.output_tokens ?? 0);
  if (inputTokens === 0 && outputTokens === 0 && stats.models && typeof stats.models === "object") {
    for (const model of Object.values(stats.models)) {
      inputTokens += Number(model?.tokens?.input ?? model?.tokens?.prompt ?? 0);
      outputTokens += Number(model?.tokens?.candidates ?? model?.tokens?.output ?? 0);
    }
  }
  return {
    inputTokens: Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0,
    costUsd: 0,
  };
}

export function parseGeminiStreamLine(line: string): GeminiStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as GeminiStreamEvent
      : null;
  } catch {
    return null;
  }
}

export class GeminiStreamTracker {
  private currentMessageId = randomUUID();
  private segmentText = "";
  private readonly segments: string[] = [];
  sessionId?: string;
  usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  resultText?: string;
  errorMessage?: string;

  handle(event: GeminiStreamEvent, onDelta: RuntimeRequest["onDelta"]): void {
    const incomingSessionId = event.session_id ?? event.sessionId;
    if (typeof incomingSessionId === "string" && incomingSessionId) {
      this.sessionId = incomingSessionId;
    }

    if (event.type === "message") {
      if (event.role && event.role !== "assistant" && event.role !== "model") return;
      const chunk = extractTextContent(event.content);
      if (!chunk) return;
      if (event.delta === false) {
        if (chunk.startsWith(this.segmentText)) {
          const suffix = chunk.slice(this.segmentText.length);
          if (suffix) {
            this.segmentText = chunk;
            onDelta(suffix, { messageId: this.currentMessageId });
          }
        } else {
          this.flushSegment();
          this.segmentText = chunk;
          onDelta(chunk, { messageId: this.currentMessageId });
        }
        return;
      }
      this.segmentText += chunk;
      onDelta(chunk, { messageId: this.currentMessageId });
      return;
    }

    if (event.type === "tool_use") {
      this.flushSegment();
      return;
    }

    if (event.type === "error") {
      if (event.severity === "warning") return;
      const message = typeof event.error === "string"
        ? event.error
        : event.error?.message ?? event.message;
      if (message) this.errorMessage = message;
      return;
    }

    if (event.type === "result") {
      if (event.stats) this.usage = addUsage(this.usage, extractGeminiUsage(event.stats));
      if (typeof event.response === "string" && event.response) this.resultText = event.response;
      if (event.status === "error") {
        const message = typeof event.error === "string"
          ? event.error
          : event.error?.message ?? event.message ?? "Gemini CLI turn failed";
        this.errorMessage = message;
      }
    }
  }

  private flushSegment(): void {
    if (this.segmentText) {
      this.segments.push(this.segmentText);
      this.segmentText = "";
    }
    this.currentMessageId = randomUUID();
  }

  finalText(onDelta?: RuntimeRequest["onDelta"]): string {
    this.flushSegment();
    if (this.segments.length > 0) return this.segments.join("\n\n");
    if (this.resultText) {
      onDelta?.(this.resultText, { messageId: this.currentMessageId });
      return this.resultText;
    }
    return "";
  }
}

export function buildGeminiCliArgs(request: RuntimeRequest, sessionId?: string, inlinePrompt?: string): string[] {
  const args = ["--output-format", "stream-json"];
  if (request.route.model && request.route.model !== "auto") {
    args.push("--model", request.route.model);
  }
  if (sessionId) {
    args.push("--resume", sessionId);
  }
  const approvalMode = effectiveApprovalMode(request.permission);
  if (approvalMode === "unrestricted") args.push("--approval-mode", "yolo");
  else if (approvalMode === "contained") args.push("--approval-mode", "auto_edit");
  else args.push("--approval-mode", "default");
  args.push("-p", inlinePrompt ?? "Process the prompt provided on standard input.");
  return args;
}

export function buildGeminiPrompt(request: RuntimeRequest, resumed: boolean): string {
  if (resumed && request.continuation) {
    const last = request.messages.at(-1);
    return (last ? messageText(last) : "").trim() || "Continue.";
  }
  if (resumed) {
    return "Resume the interrupted Saddlepoint task from the persisted Gemini CLI session. Re-check partial operations and continue until the requested outcome is verified.";
  }
  const parts: string[] = [];
  if (request.system.trim()) parts.push(request.system.trim());
  if (request.skills.length > 0) {
    parts.push(`Active skills:\n${request.skills.map((skill) => `- ${skill.name}: ${skill.path}`).join("\n")}`);
  }
  const conversation = allText(request.messages).trim();
  if (conversation) parts.push(conversation);
  return parts.join("\n\n") || "Continue.";
}

function geminiRuntimeEnvironment(request: RuntimeRequest, override?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (override) return { ...override };
  const env = agentProcessEnvironment(request.permission.allowSecrets);
  const allowed = new Set(request.permission.allowSecrets);
  if (!allowed.has("GEMINI_API_KEY")) delete env.GEMINI_API_KEY;
  if (!allowed.has("GOOGLE_API_KEY")) delete env.GOOGLE_API_KEY;
  return env;
}

export class GeminiCliRuntime implements AgentRuntime {
  readonly kind = "gemini" as const;
  private activeChild?: ChildProcessWithoutNullStreams;
  private activeAbort?: AbortController;
  private paused = false;
  private resumeWaiter?: ResumeWaiter;
  private steering: Message[] = [];
  private interrupted = false;

  constructor(private readonly options: GeminiCliRuntimeOptions = {}) {}

  async run(request: RuntimeRequest): Promise<RuntimeResult> {
    let checkpoint = request.checkpoint?.runtime === "gemini" ? request.checkpoint : null;
    let messages = [...request.messages];
    let continuation = request.continuation === true;

    while (!request.signal.aborted && !this.interrupted) {
      if (this.paused) {
        this.resumeWaiter ??= resumeWaiter();
        await this.resumeWaiter.promise;
      }
      const abort = new AbortController();
      this.activeAbort = abort;
      const attempt: RuntimeRequest = {
        ...request,
        messages,
        checkpoint,
        continuation,
        signal: AbortSignal.any([request.signal, abort.signal]),
        onCheckpoint: (state) => {
          checkpoint = state;
          request.onCheckpoint(state);
        },
      };
      try {
        const result = await this.execute(attempt);
        if (this.paused) {
          this.resumeWaiter ??= resumeWaiter();
          await this.resumeWaiter.promise;
        }
        const steering = this.steering.splice(0);
        if (steering.length === 0) return result;
        messages = [...messages, ...steering];
        continuation = true;
      } catch (error) {
        if (request.signal.aborted || this.interrupted || !abort.signal.aborted) throw error;
        if (this.paused) {
          this.resumeWaiter ??= resumeWaiter();
          await this.resumeWaiter.promise;
        }
        const steering = this.steering.splice(0);
        if (steering.length > 0) {
          messages = [...messages, ...steering];
          continuation = true;
        } else {
          continuation = false;
        }
      } finally {
        if (this.activeAbort === abort) this.activeAbort = undefined;
      }
    }
    throw new Error("Gemini CLI runtime interrupted");
  }

  async steer(message: Message): Promise<void> {
    this.steering.push(message);
    this.activeAbort?.abort(new Error("Steered"));
    this.activeChild?.kill("SIGTERM");
  }

  async pause(): Promise<void> {
    this.paused = true;
    this.activeAbort?.abort(new Error("Paused"));
    this.activeChild?.kill("SIGTERM");
  }

  async resume(): Promise<void> {
    this.paused = false;
    this.resumeWaiter?.resolve();
    this.resumeWaiter = undefined;
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    this.resumeWaiter?.resolve();
    this.activeAbort?.abort(new Error("Interrupted"));
    this.activeChild?.kill("SIGTERM");
  }

  private async execute(request: RuntimeRequest): Promise<RuntimeResult> {
    const executable = this.options.executable ?? resolveExecutable("gemini");
    const restoredSessionId = typeof request.checkpoint?.sessionId === "string"
      ? request.checkpoint.sessionId
      : undefined;
    const baseUsage: Usage = (request.checkpoint?.usage as Usage | undefined) ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const prompt = buildGeminiPrompt(request, Boolean(restoredSessionId));
    const useStdin = prompt.length > 64_000;
    const args = buildGeminiCliArgs(request, restoredSessionId, useStdin ? undefined : prompt);
    const child = spawn(executable, args, {
      cwd: request.workspace,
      env: geminiRuntimeEnvironment(request, this.options.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.activeChild = child;

    const tracker = new GeminiStreamTracker();
    tracker.sessionId = restoredSessionId;
    const stderr: string[] = [];
    const onAbort = () => child.kill("SIGTERM");
    request.signal.addEventListener("abort", onAbort, { once: true });

    if (useStdin) child.stdin.end(prompt);
    else child.stdin.end();

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) stderr.push(text);
    });

    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const event = parseGeminiStreamLine(line);
      if (!event) return;
      tracker.handle(event, request.onDelta);
      if (event.type === "init" || event.type === "tool_use" || event.type === "tool_result") {
        request.onCheckpoint({
          provider: "google",
          runtime: "gemini",
          sessionId: tracker.sessionId ?? null,
          usage: addUsage(baseUsage, tracker.usage),
          status: "running",
          updatedAt: new Date().toISOString(),
        });
      }
    });

    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once("error", (error) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            reject(new Error("Gemini CLI ('gemini') is not installed. Install with 'npm install -g @google/gemini-cli' or use an API key via '/credential google-api'."));
            return;
          }
          reject(error);
        });
        child.once("exit", (code) => resolve(code));
      });
      lines.close();

      if (request.signal.aborted) throw new Error("Gemini CLI execution aborted");
      const totalUsage = addUsage(baseUsage, tracker.usage);
      assertRuntimeBudget(request, totalUsage);

      if (tracker.errorMessage) throw new Error(tracker.errorMessage);
      if (exitCode !== 0) {
        const detail = stderr.join("\n").trim();
        throw new Error(detail ? `Gemini CLI exited with status ${exitCode}: ${detail}` : `Gemini CLI exited with status ${exitCode}`);
      }

      const text = tracker.finalText(request.onDelta);
      request.onCheckpoint({
        provider: "google",
        runtime: "gemini",
        sessionId: tracker.sessionId ?? null,
        usage: totalUsage,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });
      return {
        text,
        usage: totalUsage,
        extensions: {
          runtime: "gemini-cli",
          ...(tracker.sessionId ? { sessionId: tracker.sessionId } : {}),
        },
      };
    } finally {
      lines.close();
      request.signal.removeEventListener("abort", onAbort);
      if (this.activeChild === child) this.activeChild = undefined;
    }
  }
}
