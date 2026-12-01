import type { ModelRoute } from "@saddlepoint/protocol";
import { AnthropicApiRuntime, GoogleApiRuntime, OpenAiApiRuntime, OpenRouterApiRuntime } from "./api.js";
import { ClaudeAgentSdkRuntime } from "./claude.js";
import { ChatGptRuntime } from "./chatgpt.js";
import { GeminiCliRuntime } from "./gemini.js";
import { MockRuntime } from "./mock.js";
import type { AgentRuntime } from "./runtime.js";

export * from "./runtime.js";
export * from "./accounts.js";
export * from "./gemini.js";
export * from "./tool-names.js";

export function runtimeFor(route: ModelRoute): AgentRuntime {
  if (route.runtime === "codex" && route.provider === "openai") return new ChatGptRuntime();
  if (route.runtime === "mock" && route.provider === "mock") return new MockRuntime();
  if (route.runtime === "claude" && route.provider === "anthropic") return new ClaudeAgentSdkRuntime();
  if (route.runtime === "gemini" && route.provider === "google") return new GeminiCliRuntime();
  if (route.runtime === "api" && route.provider === "openai") return new OpenAiApiRuntime();
  if (route.runtime === "api" && route.provider === "anthropic") return new AnthropicApiRuntime();
  if (route.runtime === "api" && route.provider === "google") return new GoogleApiRuntime();
  if (route.runtime === "api" && route.provider === "openrouter") return new OpenRouterApiRuntime();
  throw new Error(`No runtime for ${route.provider}/${route.runtime}`);
}
