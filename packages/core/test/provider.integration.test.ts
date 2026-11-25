import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelRoute } from "@saddlepoint/protocol";
import { runtimeFor } from "../src/index.js";

async function invoke(route: ModelRoute): Promise<string> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-provider-integration-"));
  try {
    const runtime = runtimeFor(route);
    const result = await runtime.run({
      agentId: "integration-agent",
      workspace,
      system: "You are running a provider transport integration test. Follow the user instruction exactly and do not use tools.",
      messages: [{ id: "message-1", role: "user", content: [{ type: "text", text: "Reply with exactly SADDLEPOINT_PROVIDER_OK" }], createdAt: new Date().toISOString() }],
      route,
      permission: { tools: [], readPaths: [workspace], writePaths: [], networkHosts: [], allowSecrets: [], approvalMode: "strict", yolo: false },
      budget: { maxTokens: 50_000, maxCostUsd: 2, maxDurationMs: 120_000 },
      tools: [{
        name: "filesystem.read",
        description: "Read a UTF-8 file within the permitted workspace",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      }],
      skills: [],
      checkpoint: null,
      signal: AbortSignal.timeout(120_000),
      onDelta: () => undefined,
      onCheckpoint: () => undefined,
      executeTool: async () => { throw new Error("No tools are exposed in this integration test"); },
      requestApproval: async () => false,
      requestInput: async () => { throw new Error("No input is expected in this integration test"); },
    });
    expect(result.usage.inputTokens + result.usage.outputTokens).toBeGreaterThan(0);
    return result.text.trim();
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

describe.runIf(process.env.RUN_CHATGPT_INTEGRATION === "1")("ChatGPT subscription integration", () => {
  it("runs an authenticated app-server turn", async () => {
    if (!process.env.CHATGPT_INTEGRATION_MODEL) throw new Error("CHATGPT_INTEGRATION_MODEL is required");
    expect(await invoke({ provider: "openai", runtime: "codex", model: process.env.CHATGPT_INTEGRATION_MODEL, capabilities: ["text", "tools"] })).toBe("SADDLEPOINT_PROVIDER_OK");
  }, 150_000);
});

describe.runIf(process.env.RUN_OPENAI_INTEGRATION === "1")("OpenAI Responses integration", () => {
  it("streams a real API response", async () => {
    if (!process.env.OPENAI_INTEGRATION_MODEL) throw new Error("OPENAI_INTEGRATION_MODEL is required");
    expect(await invoke({ provider: "openai", runtime: "api", model: process.env.OPENAI_INTEGRATION_MODEL, capabilities: ["text", "tools"] })).toBe("SADDLEPOINT_PROVIDER_OK");
  }, 150_000);
});

describe.runIf(process.env.RUN_ANTHROPIC_INTEGRATION === "1")("Anthropic Messages integration", () => {
  it("streams a real API response", async () => {
    if (!process.env.ANTHROPIC_INTEGRATION_MODEL) throw new Error("ANTHROPIC_INTEGRATION_MODEL is required");
    expect(await invoke({ provider: "anthropic", runtime: "api", model: process.env.ANTHROPIC_INTEGRATION_MODEL, capabilities: ["text", "tools"] })).toBe("SADDLEPOINT_PROVIDER_OK");
  }, 150_000);
});

describe.runIf(process.env.RUN_OPENROUTER_INTEGRATION === "1")("OpenRouter integration", () => {
  it("streams a real API response", async () => {
    if (!process.env.OPENROUTER_INTEGRATION_MODEL) throw new Error("OPENROUTER_INTEGRATION_MODEL is required");
    expect(await invoke({ provider: "openrouter", runtime: "api", model: process.env.OPENROUTER_INTEGRATION_MODEL, capabilities: ["text", "tools"] })).toBe("SADDLEPOINT_PROVIDER_OK");
  }, 150_000);
});

describe.runIf(process.env.RUN_CLAUDE_INTEGRATION === "1")("Claude Agent SDK integration", () => {
  it("runs a real subscription turn", async () => {
    if (!process.env.CLAUDE_INTEGRATION_MODEL) throw new Error("CLAUDE_INTEGRATION_MODEL is required");
    expect(await invoke({ provider: "anthropic", runtime: "claude", model: process.env.CLAUDE_INTEGRATION_MODEL, capabilities: ["text", "tools"] })).toBe("SADDLEPOINT_PROVIDER_OK");
  }, 150_000);
});
