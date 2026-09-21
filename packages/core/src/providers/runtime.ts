import type { Budget, Message, ModelRoute, PermissionEnvelope, Usage } from "@saddlepoint/protocol";

export interface RuntimeToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface RuntimeActivity {
  kind: "subagent";
  itemId: string;
  operation: "spawnAgent" | "sendInput" | "resumeAgent" | "wait" | "closeAgent";
  phase: "started" | "completed" | "failed";
  parentExternalId: string;
  workerExternalIds: string[];
  task: string | null;
  model: string | null;
  reasoningEffort: string | null;
  workers: Record<string, { status: string; message: string | null; label?: string | null }>;
}

export interface RuntimeDeltaMetadata {
  messageId?: string;
  phase?: "commentary" | "final_answer" | null;
}

export interface RuntimeRequest {
  agentId: string;
  workspace: string;
  system: string;
  messages: Message[];
  route: ModelRoute;
  permission: PermissionEnvelope;
  budget: Budget;
  tools: RuntimeToolDefinition[];
  skills: Array<{ name: string; path: string }>;
  checkpoint: Record<string, unknown> | null;
  continuation?: boolean;
  signal: AbortSignal;
  onDelta(delta: string, metadata?: RuntimeDeltaMetadata): void;
  onActivity?(activity: RuntimeActivity): void;
  onCheckpoint(state: Record<string, unknown>): void;
  executeTool(name: string, input: unknown, callId: string): Promise<unknown>;
  requestApproval(kind: "command" | "file" | "permission" | "input", title: string, detail: Record<string, unknown>): Promise<boolean>;
  requestInput(title: string, detail: Record<string, unknown>): Promise<unknown>;
}

export interface RuntimeResult {
  text: string;
  usage: Usage;
  extensions?: Record<string, unknown>;
}

export interface AgentRuntime {
  readonly kind: ModelRoute["runtime"];
  run(request: RuntimeRequest): Promise<RuntimeResult>;
  steer?(message: Message): Promise<void>;
  pause?(): Promise<void>;
  resume?(): Promise<void>;
  interrupt?(): Promise<void>;
}

export function messageText(message: Message): string {
  return message.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
}

export function allText(messages: Message[]): string {
  return messages.map((message) => `${message.role}: ${messageText(message)}`).join("\n\n");
}

export function zeroUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0 };
}
