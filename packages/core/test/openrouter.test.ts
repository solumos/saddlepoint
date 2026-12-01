import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeFor } from "../src/index.js";

function stream(...events: unknown[]): Response {
  const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("OpenRouter API runtime", () => {
  it("streams completions, executes provider-safe tool calls, and reports usage", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
    const requests: Array<{ url: string; headers: Headers; body: any }> = [];
    const responses = [
      stream(
        { id: "generation-1", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "filesystem__read", arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.001 } },
      ),
      stream(
        { id: "generation-2", choices: [{ delta: { content: "Transport ready" } }] },
        { choices: [{ delta: {} }], usage: { prompt_tokens: 4, completion_tokens: 2, cost: 0.002 } },
      ),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      const response = responses.shift();
      if (!response) throw new Error("Unexpected OpenRouter request");
      return response;
    }));
    const executeTool = vi.fn(async () => ({ content: "Saddlepoint" }));
    const deltas: string[] = [];
    const checkpoints: Record<string, unknown>[] = [];

    const result = await runtimeFor({
      provider: "openrouter",
      runtime: "api",
      model: "vendor/agent-model",
      reasoning: "medium",
      capabilities: ["text", "tools"],
    }).run({
      agentId: "agent-openrouter",
      workspace: "/tmp/openrouter-test",
      system: "Use tools when needed.",
      messages: [{ id: "message-1", role: "user", content: [{ type: "text", text: "Read the project name" }], createdAt: "2026-08-26T00:00:00.000Z" }],
      route: {
        provider: "openrouter",
        runtime: "api",
        model: "vendor/agent-model",
        reasoning: "medium",
        capabilities: ["text", "tools"],
      },
      permission: { tools: ["filesystem.read"], readPaths: ["/tmp/openrouter-test"], writePaths: [], networkHosts: [], allowSecrets: [], approvalMode: "strict", yolo: false },
      budget: { maxTokens: 100, maxCostUsd: 1 },
      tools: [{ name: "filesystem.read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
      skills: [],
      checkpoint: null,
      signal: new AbortController().signal,
      onDelta: (delta) => deltas.push(delta),
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
      executeTool,
      requestApproval: async () => false,
      requestInput: async () => { throw new Error("No input expected"); },
    });

    expect(result).toMatchObject({
      text: "Transport ready",
      usage: { inputTokens: 7, outputTokens: 3, costUsd: 0.003 },
      extensions: { responseId: "generation-2", runtime: "openrouter-chat" },
    });
    expect(executeTool).toHaveBeenCalledWith("filesystem.read", { path: "README.md" }, "call-1");
    expect(deltas).toEqual(["Transport ready"]);
    expect(checkpoints).toHaveLength(2);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer test-openrouter-key");
    expect(requests[0]?.headers.get("x-openrouter-title")).toBe("Saddlepoint");
    expect(requests[0]?.body).toMatchObject({
      model: "vendor/agent-model",
      reasoning: { effort: "medium" },
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(requests[1]?.body.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "call-1", name: "filesystem__read", content: '{"content":"Saddlepoint"}' });
  });

  it("returns the provider error without leaking the credential", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "credential-that-must-not-appear");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "Model is unavailable" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    })));

    const run = runtimeFor({ provider: "openrouter", runtime: "api", model: "missing/model", capabilities: ["text"] }).run({
      agentId: "agent-openrouter-error",
      workspace: "/tmp/openrouter-test",
      system: "Answer.",
      messages: [{ id: "message-1", role: "user", content: [{ type: "text", text: "Hello" }], createdAt: "2026-08-26T00:00:00.000Z" }],
      route: { provider: "openrouter", runtime: "api", model: "missing/model", capabilities: ["text"] },
      permission: { tools: [], readPaths: ["/tmp/openrouter-test"], writePaths: [], networkHosts: [], allowSecrets: [], approvalMode: "strict", yolo: false },
      budget: {},
      tools: [],
      skills: [],
      checkpoint: null,
      signal: new AbortController().signal,
      onDelta: () => undefined,
      onCheckpoint: () => undefined,
      executeTool: async () => undefined,
      requestApproval: async () => false,
      requestInput: async () => undefined,
    });

    await expect(run).rejects.toThrow("Model is unavailable");
    await expect(run).rejects.not.toThrow("credential-that-must-not-appear");
  });
});
