import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiCliRuntime, SaddlepointConfigSchema, runtimeFor } from "../src/index.js";
import { googleModels } from "../src/providers/accounts.js";

const temporary: string[] = [];

function stream(...events: unknown[]): Response {
  const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("Gemini API runtime", () => {
  it("streams completions through Gemini's OpenAI-compatible endpoint and executes tool calls", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
    const requests: Array<{ url: string; headers: Headers; body: any }> = [];
    const responses = [
      stream(
        { id: "generation-1", choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "filesystem__read", arguments: '{"path":"README.md"}' } }] } }] },
        { choices: [{ delta: {} }], usage: { prompt_tokens: 5, completion_tokens: 1 } },
      ),
      stream(
        { id: "generation-2", choices: [{ delta: { content: "Saddlepoint" } }] },
        { choices: [{ delta: {} }], usage: { prompt_tokens: 6, completion_tokens: 2 } },
      ),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      const response = responses.shift();
      if (!response) throw new Error("Unexpected Gemini request");
      return response;
    }));
    const route = { provider: "google" as const, runtime: "api", model: "gemini-3-pro-preview", reasoning: "xhigh" as const, capabilities: ["text" as const, "tools" as const] };
    const executeTool = vi.fn(async () => ({ name: "Saddlepoint" }));
    const checkpoints: Record<string, unknown>[] = [];

    const result = await runtimeFor(route).run({
      agentId: "agent-gemini",
      workspace: "/tmp/gemini-test",
      system: "Use tools when needed.",
      messages: [{ id: "message-1", role: "user", content: [{ type: "text", text: "Read the project name" }], createdAt: "2026-12-01T00:00:00.000Z" }],
      route,
      permission: { tools: ["filesystem.read"], readPaths: ["/tmp/gemini-test"], writePaths: [], networkHosts: [], allowSecrets: [], approvalMode: "strict", yolo: false },
      budget: {},
      tools: [{ name: "filesystem.read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
      skills: [],
      checkpoint: null,
      signal: new AbortController().signal,
      onDelta: () => undefined,
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
      executeTool,
      requestApproval: async () => false,
      requestInput: async () => undefined,
    });

    expect(result).toMatchObject({ text: "Saddlepoint", usage: { inputTokens: 11, outputTokens: 3 }, extensions: { runtime: "google-chat" } });
    expect(executeTool).toHaveBeenCalledWith("filesystem.read", { path: "README.md" }, "call-1");
    expect(requests[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer test-gemini-key");
    // Gemini takes reasoning_effort, and only three levels.
    expect(requests[0]?.body).toMatchObject({ model: "gemini-3-pro-preview", reasoning_effort: "high", stream: true });
    expect(requests[0]?.body.reasoning).toBeUndefined();
    expect(requests[1]?.body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-1", name: "filesystem__read" });
    expect(checkpoints.at(-1)).toMatchObject({ provider: "google", runtime: "google-api" });
  });

  it("reports the provider error without leaking the credential", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "credential-that-must-not-appear");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "Model not found" } }), { status: 404, headers: { "content-type": "application/json" } })));
    const route = { provider: "google" as const, runtime: "api", model: "gemini-missing", capabilities: ["text" as const] };
    const run = runtimeFor(route).run({
      agentId: "agent-gemini-error", workspace: "/tmp/gemini-test", system: "Answer.",
      messages: [{ id: "message-1", role: "user", content: [{ type: "text", text: "Hello" }], createdAt: "2026-12-01T00:00:00.000Z" }],
      route,
      permission: { tools: [], readPaths: ["/tmp/gemini-test"], writePaths: [], networkHosts: [], allowSecrets: [], approvalMode: "strict", yolo: false },
      budget: {}, tools: [], skills: [], checkpoint: null, signal: new AbortController().signal,
      onDelta: () => undefined, onCheckpoint: () => undefined, executeTool: async () => undefined,
      requestApproval: async () => false, requestInput: async () => undefined,
    });
    await expect(run).rejects.toThrow("Model not found");
    await expect(run).rejects.not.toThrow("credential-that-must-not-appear");
  });

  it("keeps only generative Gemini models routable and marks thinking models", () => {
    const entries = googleModels([
      { name: "models/gemini-3-pro-preview", displayName: "Gemini 3 Pro", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1_048_576 },
      { name: "models/gemini-1.5-flash-8b", displayName: "Gemini 1.5 Flash 8B", supportedGenerationMethods: ["generateContent"] },
      { name: "models/text-embedding-004", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
    ], "provider/google/api", "google-api", "https://generativelanguage.googleapis.com/v1beta/openai");

    expect(entries.map((entry) => entry.id)).toEqual(["gemini-3-pro-preview", "gemini-1.5-flash-8b"]);
    expect(entries[0]).toMatchObject({ provider: "google", runtime: "api", reasoning: ["low", "medium", "high"], detail: { templateRoute: "provider/google/api", authName: "google-api", maxInputTokens: 1_048_576 } });
    expect(entries[1]?.reasoning).toEqual([]);
  });
});

describe("Gemini CLI runtime", () => {
  it("validates google/gemini routes in config and dispatches GeminiCliRuntime", () => {
    const route = { provider: "google" as const, runtime: "gemini", model: "gemini-2.5-pro", capabilities: ["text" as const, "tools" as const] };
    expect(runtimeFor(route)).toBeInstanceOf(GeminiCliRuntime);
    expect(() => SaddlepointConfigSchema.parse({
      routes: { gemini: route },
      profiles: { default: { defaultRoute: "gemini" } },
    })).not.toThrow();
    expect(() => SaddlepointConfigSchema.parse({
      routes: { bad: { ...route, provider: "openai" } },
      profiles: { default: { defaultRoute: "bad" } },
    })).toThrow(/cannot use runtime 'gemini'/);
  });

  it("streams NDJSON deltas, strips API key env vars, checkpoints session_id, and resumes on continuation", async () => {
    vi.stubEnv("GEMINI_API_KEY", "must-not-leak-to-cli");
    vi.stubEnv("GOOGLE_API_KEY", "must-not-leak-either");
    const workspace = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-gemini-cli-test-"));
    temporary.push(workspace);
    const fakeGemini = path.join(workspace, "fake-gemini");
    await writeFile(fakeGemini, [
      `#!${process.execPath}`,
      `const args = process.argv.slice(2);`,
      `if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) { process.stderr.write("API key leaked"); process.exit(2); }`,
      `console.log("Loaded cached credentials.");`,
      `const resumeIdx = args.indexOf("--resume");`,
      `if (resumeIdx >= 0) {`,
      `  console.log(JSON.stringify({ type: "init", session_id: args[resumeIdx + 1] }));`,
      `  console.log(JSON.stringify({ type: "message", role: "assistant", content: "Resumed ok", delta: true }));`,
      `  console.log(JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 4, output_tokens: 2 } }));`,
      `} else {`,
      `  console.log(JSON.stringify({ type: "init", session_id: "gem-session-42" }));`,
      `  console.log(JSON.stringify({ type: "message", role: "assistant", content: "Hello ", delta: true }));`,
      `  console.log(JSON.stringify({ type: "message", role: "assistant", content: "world", delta: true }));`,
      `  console.log(JSON.stringify({ type: "tool_use", tool_name: "read_file", tool_id: "t1" }));`,
      `  console.log(JSON.stringify({ type: "tool_result", tool_id: "t1", status: "success" }));`,
      `  console.log(JSON.stringify({ type: "message", role: "assistant", content: "Done.", delta: true }));`,
      `  console.log(JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 10, output_tokens: 5 } }));`,
      `}`,
    ].join("\n"), { mode: 0o755 });
    await chmod(fakeGemini, 0o755);

    const runtime = new GeminiCliRuntime({ executable: fakeGemini });
    const route = { provider: "google" as const, runtime: "gemini", model: "gemini-2.5-pro", capabilities: ["text" as const, "tools" as const] };
    const deltas: Array<{ delta: string; messageId?: string }> = [];
    const checkpoints: Record<string, unknown>[] = [];

    const first = await runtime.run({
      agentId: "agent-gem-1",
      workspace,
      system: "Be concise.",
      messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "Say hi" }], createdAt: "2026-12-01T00:00:00.000Z" }],
      route,
      permission: { tools: [], readPaths: [workspace], writePaths: [workspace], networkHosts: [], allowSecrets: [], approvalMode: "contained", yolo: false },
      budget: {},
      tools: [],
      skills: [],
      checkpoint: null,
      signal: new AbortController().signal,
      onDelta: (delta, metadata) => deltas.push({ delta, messageId: metadata?.messageId }),
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
      executeTool: async () => undefined,
      requestApproval: async () => false,
      requestInput: async () => undefined,
    });

    expect(first).toMatchObject({
      text: "Hello world\n\nDone.",
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
      extensions: { runtime: "gemini-cli", sessionId: "gem-session-42" },
    });
    expect(deltas[0]?.messageId).toBe(deltas[1]?.messageId);
    expect(deltas[2]?.messageId).not.toBe(deltas[0]?.messageId);
    expect(checkpoints.at(-1)).toMatchObject({ provider: "google", runtime: "gemini", sessionId: "gem-session-42", status: "completed" });

    const second = await runtime.run({
      agentId: "agent-gem-1",
      workspace,
      system: "Be concise.",
      messages: [
        { id: "m1", role: "user", content: [{ type: "text", text: "Say hi" }], createdAt: "2026-12-01T00:00:00.000Z" },
        { id: "m2", role: "user", content: [{ type: "text", text: "Follow up" }], createdAt: "2026-12-01T00:00:01.000Z" },
      ],
      route,
      permission: { tools: [], readPaths: [workspace], writePaths: [workspace], networkHosts: [], allowSecrets: [], approvalMode: "contained", yolo: false },
      budget: {},
      tools: [],
      skills: [],
      checkpoint: checkpoints.at(-1) ?? null,
      continuation: true,
      signal: new AbortController().signal,
      onDelta: () => undefined,
      onCheckpoint: () => undefined,
      executeTool: async () => undefined,
      requestApproval: async () => false,
      requestInput: async () => undefined,
    });

    expect(second).toMatchObject({
      text: "Resumed ok",
      usage: { inputTokens: 14, outputTokens: 7, costUsd: 0 },
      extensions: { runtime: "gemini-cli", sessionId: "gem-session-42" },
    });
  });
});
