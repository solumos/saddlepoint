import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import type { Message, ModelRoute, Usage } from "@saddlepoint/protocol";
import { resolveCredential } from "../auth.js";
import type { AgentRuntime, RuntimeRequest, RuntimeResult } from "./runtime.js";
import { messageText } from "./runtime.js";
import { ProviderToolNameMap } from "./tool-names.js";

const MAX_TOOL_ITERATIONS = 40;
const CHAT_COMPLETION_CHECKPOINTS = new Set(["openrouter-api", "google-api"]);

function outputLimit(request: RuntimeRequest, fallback?: number): number | undefined {
  const values = [request.route.maxOutputTokens, request.budget.maxTokens, fallback].filter((value): value is number => value !== undefined);
  return values.length ? Math.min(...values) : undefined;
}

function assertRuntimeBudget(request: RuntimeRequest, usage: Usage): void {
  if (request.budget.maxTokens !== undefined && usage.inputTokens + usage.outputTokens > request.budget.maxTokens) {
    throw new Error("Agent token budget exhausted");
  }
  if (request.budget.maxCostUsd !== undefined && usage.costUsd > request.budget.maxCostUsd) {
    throw new Error("Agent cost budget exhausted");
  }
}

function usageFrom(value: any, route: ModelRoute): Usage {
  const inputTokens = Number(value?.input_tokens ?? value?.prompt_tokens ?? 0);
  const outputTokens = Number(value?.output_tokens ?? value?.completion_tokens ?? 0);
  const reportedCost = Number(value?.cost ?? value?.cost_usd ?? 0);
  const inputRate = Number(route.metadata?.inputCostPerMillion ?? 0);
  const outputRate = Number(route.metadata?.outputCostPerMillion ?? 0);
  const estimatedCost = (inputTokens * inputRate + outputTokens * outputRate) / 1_000_000;
  return {
    inputTokens,
    outputTokens,
    costUsd: Number.isFinite(reportedCost) && reportedCost > 0 ? reportedCost : estimatedCost,
  };
}

function anthropicEffort(effort: NonNullable<ModelRoute["reasoning"]>): "low" | "medium" | "high" | "xhigh" | "max" {
  if (effort === "none" || effort === "minimal" || effort === "ultra") {
    throw new Error(`Anthropic does not support '${effort}' output effort`);
  }
  return effort;
}

function addUsage(left: Usage, right: Usage): Usage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    costUsd: left.costUsd + right.costUsd,
  };
}

function safeJson(value: string | undefined): unknown {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}

interface ResumeWaiter { promise: Promise<void>; resolve(): void }

function resumeWaiter(): ResumeWaiter {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function followupMessage(content: Message["content"]): Message {
  return { id: randomUUID(), role: "user", content, createdAt: new Date().toISOString() };
}

function checkpointWithFollowups(checkpoint: Record<string, unknown> | null, followups: Message[]): Record<string, unknown> | null {
  if (!checkpoint) return null;
  if (checkpoint.runtime === "openai-api") return { ...checkpoint, followup: openAiMessages(followups) };
  if (checkpoint.runtime === "anthropic-api" && Array.isArray(checkpoint.messages)) {
    return { ...checkpoint, messages: [...checkpoint.messages, ...followups.map((message) => ({ role: "user", content: anthropicContent(message) }))] };
  }
  if (CHAT_COMPLETION_CHECKPOINTS.has(String(checkpoint.runtime)) && Array.isArray(checkpoint.messages)) {
    return { ...checkpoint, messages: [...checkpoint.messages, ...followups.map((message) => ({ role: "user", content: chatMessageContent(message) }))] };
  }
  return checkpoint;
}

abstract class ControllableApiRuntime implements AgentRuntime {
  readonly kind = "api" as const;
  private activeAbort?: AbortController;
  private paused = false;
  private resumeWaiter?: ResumeWaiter;
  private steering: Message[] = [];
  private interrupted = false;

  async run(request: RuntimeRequest): Promise<RuntimeResult> {
    let checkpoint = request.continuation ? checkpointWithFollowups(request.checkpoint, request.messages.slice(-1)) : request.checkpoint;
    let messages = [...request.messages];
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
        signal: AbortSignal.any([request.signal, abort.signal]),
        onCheckpoint: (state) => { checkpoint = state; request.onCheckpoint(state); },
      };
      try {
        const result = await this.execute(attempt);
        if (this.paused) {
          this.resumeWaiter ??= resumeWaiter();
          await this.resumeWaiter.promise;
        }
        const steering = this.steering.splice(0);
        if (steering.length === 0) return result;
        const augmented = checkpointWithFollowups(checkpoint, steering);
        if (augmented) checkpoint = augmented;
        else messages = [...messages, ...steering];
      } catch (error) {
        if (request.signal.aborted || this.interrupted || !abort.signal.aborted) throw error;
        if (this.paused) {
          this.resumeWaiter ??= resumeWaiter();
          await this.resumeWaiter.promise;
        }
        const steering = this.steering.splice(0);
        if (steering.length === 0) steering.push(followupMessage([{ type: "text", text: "Continue from the last durable checkpoint after the pause. Verify partial operations before proceeding." }]));
        const augmented = checkpointWithFollowups(checkpoint, steering);
        if (augmented) checkpoint = augmented;
        else messages = [...messages, ...steering];
      } finally {
        if (this.activeAbort === abort) this.activeAbort = undefined;
      }
    }
    throw new Error("API runtime interrupted");
  }

  async steer(message: Message): Promise<void> {
    this.steering.push(message);
    this.activeAbort?.abort(new Error("Steered"));
  }

  async pause(): Promise<void> {
    this.paused = true;
    this.activeAbort?.abort(new Error("Paused"));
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
  }

  protected abstract execute(request: RuntimeRequest): Promise<RuntimeResult>;
}

function outputText(response: any): string {
  if (typeof response.output_text === "string") return response.output_text;
  return (response.output ?? []).flatMap((item: any) => item.type === "message"
    ? (item.content ?? []).filter((part: any) => part.type === "output_text").map((part: any) => String(part.text ?? ""))
    : []).join("\n");
}

function openAiMessages(messages: Message[]): any[] {
  return messages.map((message) => ({
    role: message.role === "tool" ? "user" : message.role,
    content: message.content.map((part) => {
      if (part.type === "text") return { type: "input_text", text: part.text };
      if (part.type === "image") {
        const imageUrl = part.url ?? (part.data ? `data:${part.mediaType};base64,${part.data}` : undefined);
        return imageUrl ? { type: "input_image", image_url: imageUrl } : { type: "input_text", text: `[image:${part.artifactId ?? "unavailable"}]` };
      }
      return { type: "input_text", text: `[artifact:${part.artifactId}]` };
    }),
  }));
}

export class OpenAiApiRuntime extends ControllableApiRuntime {
  protected async execute(request: RuntimeRequest): Promise<RuntimeResult> {
    const credential = await resolveCredential(request.route.auth, "openai");
    if (!credential) throw new Error("OpenAI API credential is not configured");
    const client = new OpenAI({ apiKey: credential, baseURL: request.route.baseUrl ?? "https://api.openai.com/v1", maxRetries: 3 });
    const restored = request.checkpoint?.runtime === "openai-api" ? request.checkpoint : null;
    let input: any = restored?.responseId
      ? (restored.followup ?? "Resume the interrupted Saddlepoint task from the last completed response and verify partial operations before continuing.")
      : openAiMessages(request.messages);
    let previousResponseId = typeof restored?.responseId === "string" ? restored.responseId : undefined;
    let total: Usage = restored?.usage as Usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const final: string[] = Array.isArray(restored?.output) ? restored.output.map(String) : [];
    const toolNames = new ProviderToolNameMap(request.tools);

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration += 1) {
      const messageId = randomUUID();
      const stream = client.responses.stream({
        model: request.route.model,
        instructions: request.system,
        input,
        previous_response_id: previousResponseId,
        reasoning: request.route.reasoning && request.route.reasoning !== "none" ? { effort: request.route.reasoning } : undefined,
        temperature: request.route.temperature,
        max_output_tokens: outputLimit(request),
        tools: request.tools.map((tool) => ({ type: "function", name: toolNames.toWire(tool.name), description: tool.description, parameters: tool.inputSchema, strict: false })),
      } as any, { signal: request.signal });
      let streamed = "";
      for await (const event of stream) {
        if (event.type !== "response.output_text.delta") continue;
        streamed += event.delta;
        request.onDelta(event.delta, { messageId });
      }
      const response: any = await stream.finalResponse();
      previousResponseId = response.id;
      total = addUsage(total, usageFrom(response.usage, request.route));
      assertRuntimeBudget(request, total);
      const text = streamed || outputText(response);
      if (text) {
        final.push(text);
        if (!streamed) request.onDelta(text, { messageId });
      }
      request.onCheckpoint({ provider: "openai", runtime: "openai-api", responseId: response.id, usage: total, output: final, status: response.status, updatedAt: new Date().toISOString() });
      const calls = (response.output ?? []).filter((item: any) => item.type === "function_call");
      if (calls.length === 0) {
        if (response.status === "failed") throw new Error(response.error?.message ?? "OpenAI response failed");
        return { text: final.join("\n\n"), usage: total, extensions: { responseId: response.id, runtime: "openai-responses" } };
      }
      input = await Promise.all(calls.map(async (call: any) => {
        const result = await request.executeTool(toolNames.toCanonical(call.name), safeJson(call.arguments), call.call_id);
        return { type: "function_call_output", call_id: call.call_id, output: typeof result === "string" ? result : JSON.stringify(result ?? null) };
      }));
    }
    throw new Error(`OpenAI tool loop exceeded ${MAX_TOOL_ITERATIONS} iterations`);
  }
}

function anthropicContent(message: Message): any[] {
  return message.content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "image" && part.data) return { type: "image", source: { type: "base64", media_type: part.mediaType, data: part.data } };
    return { type: "text", text: part.type === "artifact" ? `[artifact:${part.artifactId}]` : `[image:${part.artifactId ?? part.url ?? "unavailable"}]` };
  });
}

export class AnthropicApiRuntime extends ControllableApiRuntime {
  protected async execute(request: RuntimeRequest): Promise<RuntimeResult> {
    const credential = await resolveCredential(request.route.auth, "anthropic");
    if (!credential) throw new Error("Anthropic API credential is not configured");
    const client = new Anthropic({ apiKey: credential, baseURL: request.route.baseUrl ?? "https://api.anthropic.com", maxRetries: 3 });
    const restored = request.checkpoint?.runtime === "anthropic-api" ? request.checkpoint : null;
    const messages: any[] = Array.isArray(restored?.messages) ? restored.messages : request.messages
      .filter((message) => message.role !== "system")
      .map((message) => ({ role: message.role === "assistant" ? "assistant" : "user", content: anthropicContent(message) }));
    let total: Usage = restored?.usage as Usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const final: string[] = Array.isArray(restored?.output) ? restored.output.map(String) : [];
    const toolNames = new ProviderToolNameMap(request.tools);

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration += 1) {
      const messageId = randomUUID();
      const stream = client.messages.stream({
        model: request.route.model,
        system: request.system,
        messages,
        max_tokens: outputLimit(request, 16_384) ?? 16_384,
        temperature: request.route.temperature,
        thinking: request.route.reasoning === "none" ? { type: "disabled" } : request.route.reasoning ? { type: "adaptive" } : undefined,
        output_config: request.route.reasoning && request.route.reasoning !== "none"
          ? { effort: anthropicEffort(request.route.reasoning) }
          : undefined,
        tools: request.tools.map((tool) => ({ name: toolNames.toWire(tool.name), description: tool.description, input_schema: tool.inputSchema as any })),
      } as any, { signal: request.signal });
      let streamed = "";
      stream.on("text", (delta) => { streamed += delta; request.onDelta(delta, { messageId }); });
      const response: any = await stream.finalMessage();
      total = addUsage(total, usageFrom(response.usage, request.route));
      assertRuntimeBudget(request, total);
      messages.push({ role: "assistant", content: response.content });
      const text = streamed || (response.content ?? []).filter((item: any) => item.type === "text").map((item: any) => item.text).join("\n");
      if (text) {
        final.push(text);
        if (!streamed) request.onDelta(text, { messageId });
      }
      request.onCheckpoint({ provider: "anthropic", runtime: "anthropic-api", messageId: response.id, messages, usage: total, output: final, status: response.stop_reason, updatedAt: new Date().toISOString() });
      const calls = (response.content ?? []).filter((item: any) => item.type === "tool_use");
      if (calls.length === 0) return { text: final.join("\n\n"), usage: total, extensions: { messageId: response.id, runtime: "anthropic-messages" } };
      messages.push({
        role: "user",
        content: await Promise.all(calls.map(async (call: any) => {
          const result = await request.executeTool(toolNames.toCanonical(call.name), call.input, call.id);
          return { type: "tool_result", tool_use_id: call.id, content: typeof result === "string" ? result : JSON.stringify(result ?? null) };
        })),
      });
    }
    throw new Error(`Anthropic tool loop exceeded ${MAX_TOOL_ITERATIONS} iterations`);
  }
}

async function checkedResponse(response: Response): Promise<Response> {
  if (response.ok) return response;
  const body = await response.json().catch(() => ({})) as any;
  throw new Error(body?.error?.message ?? body?.message ?? `${response.status} ${response.statusText}`);
}

async function readSse(response: Response, receive: (value: any) => void): Promise<void> {
  if (!response.body) throw new Error("Streaming response did not include a body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
      if (!data || data === "[DONE]") continue;
      receive(JSON.parse(data));
    }
    if (done) break;
  }
}

function chatMessageContent(message: Message): string | any[] {
  const hasImage = message.content.some((item) => item.type === "image");
  if (!hasImage) return messageText(message);
  return message.content.flatMap((item): any[] => {
    if (item.type === "text") return [{ type: "text", text: item.text }];
    if (item.type === "image") {
      const url = item.url ?? (item.data ? `data:${item.mediaType};base64,${item.data}` : undefined);
      return url ? [{ type: "image_url", image_url: { url } }] : [];
    }
    return [{ type: "text", text: `[artifact:${item.artifactId}]` }];
  });
}

/** OpenAI-compatible `/chat/completions` providers differ only in base URL, headers and reasoning parameter. */
abstract class ChatCompletionsApiRuntime extends ControllableApiRuntime {
  protected abstract readonly provider: "openrouter" | "google";
  protected abstract readonly label: string;
  protected abstract readonly defaultBaseUrl: string;

  protected headers(credential: string): Record<string, string> {
    return { authorization: `Bearer ${credential}`, "content-type": "application/json" };
  }

  protected reasoningParameters(effort: NonNullable<ModelRoute["reasoning"]>): Record<string, unknown> {
    return { reasoning: { effort } };
  }

  protected async execute(request: RuntimeRequest): Promise<RuntimeResult> {
    const credential = await resolveCredential(request.route.auth, this.provider);
    if (!credential) throw new Error(`${this.label} API credential is not configured`);
    const checkpointRuntime = `${this.provider}-api`;
    const restored = request.checkpoint?.runtime === checkpointRuntime ? request.checkpoint : null;
    const messages: any[] = Array.isArray(restored?.messages) ? restored.messages : [
      { role: "system", content: request.system },
      ...request.messages.map((message) => ({ role: message.role, content: chatMessageContent(message) })),
    ];
    let total: Usage = restored?.usage as Usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const final: string[] = Array.isArray(restored?.output) ? restored.output.map(String) : [];
    const toolNames = new ProviderToolNameMap(request.tools);

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration += 1) {
      const messageId = randomUUID();
      const response = await checkedResponse(await fetch(`${request.route.baseUrl ?? this.defaultBaseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers(credential),
        body: JSON.stringify({
          model: request.route.model,
          messages,
          temperature: request.route.temperature,
          max_tokens: outputLimit(request),
          ...(request.route.reasoning && request.route.reasoning !== "none" ? this.reasoningParameters(request.route.reasoning) : {}),
          stream: true,
          stream_options: { include_usage: true },
          tools: request.tools.map((tool) => ({ type: "function", function: { name: toolNames.toWire(tool.name), description: tool.description, parameters: tool.inputSchema } })),
        }),
        signal: request.signal,
      }));
      let text = "";
      let responseId: string | undefined;
      const calls = new Map<number, { id: string; type: "function"; function: { name: string; arguments: string } }>();
      await readSse(response, (chunk) => {
        responseId = chunk.id ?? responseId;
        if (chunk.usage) total = addUsage(total, usageFrom(chunk.usage, request.route));
        const delta = chunk.choices?.[0]?.delta ?? {};
        if (delta.content) { text += delta.content; request.onDelta(delta.content, { messageId }); }
        for (const call of delta.tool_calls ?? []) {
          const current = calls.get(call.index) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
          current.id += call.id ?? "";
          current.function.name += call.function?.name ?? "";
          current.function.arguments += call.function?.arguments ?? "";
          calls.set(call.index, current);
        }
      });
      const toolCalls = [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call);
      assertRuntimeBudget(request, total);
      messages.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      if (text) final.push(text);
      request.onCheckpoint({ provider: this.provider, runtime: checkpointRuntime, responseId, messages, usage: total, output: final, status: toolCalls.length ? "tool_calls" : "completed", updatedAt: new Date().toISOString() });
      if (toolCalls.length === 0) return { text: final.join("\n\n"), usage: total, extensions: { responseId, runtime: `${this.provider}-chat` } };
      for (const call of toolCalls) {
        const result = await request.executeTool(toolNames.toCanonical(call.function.name), safeJson(call.function.arguments), call.id);
        // Gemini rejects tool replies without the function name it called.
        messages.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: typeof result === "string" ? result : JSON.stringify(result ?? null) });
      }
    }
    throw new Error(`${this.label} tool loop exceeded ${MAX_TOOL_ITERATIONS} iterations`);
  }
}

export class OpenRouterApiRuntime extends ChatCompletionsApiRuntime {
  protected readonly provider = "openrouter" as const;
  protected readonly label = "OpenRouter";
  protected readonly defaultBaseUrl = "https://openrouter.ai/api/v1";

  protected headers(credential: string): Record<string, string> {
    return { ...super.headers(credential), "x-openrouter-title": "Saddlepoint" };
  }
}

export const GOOGLE_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

/** Gemini's OpenAI-compatible surface takes `reasoning_effort`, and only three levels. */
export function geminiReasoningEffort(effort: NonNullable<ModelRoute["reasoning"]>): "low" | "medium" | "high" {
  if (effort === "minimal" || effort === "low") return "low";
  if (effort === "medium") return "medium";
  return "high";
}

export class GoogleApiRuntime extends ChatCompletionsApiRuntime {
  protected readonly provider = "google" as const;
  protected readonly label = "Gemini";
  protected readonly defaultBaseUrl = GOOGLE_API_BASE_URL;

  protected reasoningParameters(effort: NonNullable<ModelRoute["reasoning"]>): Record<string, unknown> {
    return { reasoning_effort: geminiReasoningEffort(effort) };
  }
}
