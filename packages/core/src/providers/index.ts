import type { ModelRoute } from "@saddlepoint/protocol";
import { AnthropicApiRuntime, OpenAiApiRuntime, OpenRouterApiRuntime } from "./api.js";
import { ClaudeAgentSdkRuntime } from "./claude.js";
import { CodexAppServerRuntime } from "./codex.js";
import { MockRuntime } from "./mock.js";
import type { AgentRuntime } from "./runtime.js";

export * from "./runtime.js";
export * from "./accounts.js";
export * from "./tool-names.js";

export function runtimeFor(route: ModelRoute): AgentRuntime {
  if (route.runtime === "mock") return new MockRuntime();
  if (route.runtime === "codex") return new CodexAppServerRuntime();
  if (route.runtime === "claude") return new ClaudeAgentSdkRuntime();
  if (route.provider === "openai") return new OpenAiApiRuntime();
  if (route.provider === "anthropic") return new AnthropicApiRuntime();
  if (route.provider === "openrouter") return new OpenRouterApiRuntime();
  throw new Error(`No runtime for ${route.provider}/${route.runtime}`);
}
