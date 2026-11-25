import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiApiRuntime } from "../src/providers/api.js";
import { ChatGptRuntime, OpenAiAppServerClient } from "../src/providers/chatgpt.js";
import type { RuntimeRequest } from "../src/providers/runtime.js";

const api = vi.hoisted(() => ({ requests: [] as any[] }));
vi.mock("openai", () => ({ default: class {
  responses = { stream: (request: unknown) => {
    api.requests.push(request);
    return {
      async *[Symbol.asyncIterator]() { yield { type: "response.output_text.delta", delta: "Done" }; },
      async finalResponse() { return { id: "new-response", status: "completed", output: [], usage: { input_tokens: 7, output_tokens: 2 } }; },
    };
  } };
} }));
vi.mock("../src/auth.js", () => ({ resolveCredential: async () => "test-key" }));
afterEach(() => { vi.restoreAllMocks(); api.requests.length = 0; });

function request(): RuntimeRequest {
  return {
    agentId: "agent-1", workspace: "/tmp", system: "Follow the latest request.",
    messages: [{ id: "latest", role: "user", content: [{ type: "text", text: "Inspect the new image" }, { type: "image", mediaType: "image/png", data: "aW1hZ2U=" }], createdAt: "2026-09-21T00:00:00Z" }],
    route: { provider: "openai", runtime: "api", model: "test-model", reasoning: "low", capabilities: ["text", "tools", "vision"] },
    permission: { tools: [], readPaths: ["/tmp"], writePaths: [], networkHosts: [], allowSecrets: [], approvalMode: "strict", yolo: false },
    budget: {}, tools: [], skills: [], checkpoint: null, signal: AbortSignal.timeout(5_000),
    onDelta: () => undefined, onCheckpoint: () => undefined, executeTool: async () => undefined,
    requestApproval: async () => false, requestInput: async () => undefined,
  };
}

describe("provider turn boundaries", () => {
  it("resumes the OpenAI response chain with structured follow-up text and images", async () => {
    const result = await new OpenAiApiRuntime().run({ ...request(), continuation: true, checkpoint: {
      runtime: "openai-api", responseId: "previous-response", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, output: [],
    } });
    expect(result.text).toBe("Done");
    expect(api.requests[0]).toMatchObject({ previous_response_id: "previous-response", reasoning: { effort: "low" }, input: [{ role: "user", content: [
      { type: "input_text", text: "Inspect the new image" }, { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" },
    ] }] });
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 2 });
  });
  it.each([false, true])("keeps ChatGPT delegation in Saddlepoint and delivers the actual input (resume=%s)", async (resume) => {
    const calls: Array<{ method: string; params: any }> = [];
    const executeTool = vi.fn().mockResolvedValue({ accepted: true });
    const checkpoint = vi.fn();
    vi.spyOn(OpenAiAppServerClient.prototype, "start").mockImplementation(() => undefined);
    vi.spyOn(OpenAiAppServerClient.prototype, "initialize").mockResolvedValue(undefined);
    vi.spyOn(OpenAiAppServerClient.prototype, "close").mockImplementation(() => undefined);
    vi.spyOn(OpenAiAppServerClient.prototype, "request").mockImplementation(async function (this: any, method, params) {
      calls.push({ method, params });
      if (method === "thread/start" || method === "thread/resume") return { thread: { id: "thread-1" } };
      if (method === "turn/start") {
        expect(await this.onServerRequest({ method: "item/tool/call", params: { tool: "spawn_agent", arguments: { task: "Review" }, callId: "call-1" } }))
          .toEqual({ contentItems: [{ type: "inputText", text: '{"accepted":true}' }], success: true });
        this.onNotification({ method: "thread/tokenUsage/updated", params: { threadId: "thread-1", tokenUsage: { last: { inputTokens: 11, outputTokens: 3 } } } });
        setTimeout(() => this.onNotification({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "answer-1", text: "Done", phase: "final_answer" }] } } }), 0);
        return { turn: { id: "turn-1" } };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
    const original = request();
    const result = await new ChatGptRuntime().run({ ...original, route: { ...original.route, runtime: "codex" }, continuation: resume,
      checkpoint: resume ? { runtime: "codex", threadId: "thread-1", orchestrationVersion: 2 } : null,
      tools: [{ name: "spawn_agent", description: "Delegate through Saddlepoint", inputSchema: { type: "object" } }], executeTool, onCheckpoint: checkpoint,
    });
    expect(result.text).toBe("Done");
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 3, costUsd: 0 });
    expect(executeTool).toHaveBeenCalledExactlyOnceWith("spawn_agent", { task: "Review" }, "call-1");
    expect(checkpoint).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: "codex", threadId: "thread-1", turnId: "turn-1", status: "completed" }));
    expect(calls[0]?.params.config).toEqual({ "features.multi_agent": false, "features.multi_agent_v2": false });
    expect(calls.find((call) => call.method === "turn/start")?.params).toMatchObject({ model: "test-model", effort: "low", input: [
      expect.objectContaining({ type: "text", text: expect.stringContaining("Inspect the new image") }),
      expect.objectContaining({ type: "image" }),
    ] });
  });
});
