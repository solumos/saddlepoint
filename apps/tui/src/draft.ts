import path from "node:path";
import type { ApprovalMode, CapabilityMode, OrchestrationPolicy, TaskProfileRequest } from "@saddlepoint/protocol";

export const DEFAULT_ORCHESTRATION: OrchestrationPolicy = {
  planning: "auto",
  evaluation: "auto",
  delegation: "auto",
  maxDepth: 3,
  maxChildrenPerAgent: 4,
  maxAgentsPerSession: 32,
};

export interface ComposerDraft {
  taskProfile: TaskProfileRequest;
  routingProfile: string;
  rootRoute: string;
  automaticRoute: boolean;
  sessionSkills: string[];
  sessionTools: string[];
  capabilityMode: CapabilityMode;
  capabilityOverrideActive: boolean;
  approvalMode: ApprovalMode;
  approvalOverrideActive: boolean;
  allowSecrets: string[];
  pendingImages: string[];
  orchestration: OrchestrationPolicy;
}

export function createInitialDraft(initialRoute = ""): ComposerDraft {
  return {
    taskProfile: "auto",
    routingProfile: "default",
    rootRoute: initialRoute,
    automaticRoute: false,
    sessionSkills: [],
    sessionTools: [],
    capabilityMode: "default",
    capabilityOverrideActive: false,
    approvalMode: "contained",
    approvalOverrideActive: false,
    allowSecrets: [],
    pendingImages: [],
    orchestration: DEFAULT_ORCHESTRATION,
  };
}

export function imageMediaType(filePath: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".webp") return "image/webp";
  throw new Error("Images must be PNG, JPEG, GIF, or WebP files");
}

const APPROVAL_CYCLE: readonly ApprovalMode[] = ["contained", "strict", "unrestricted"];

export function nextApprovalMode(current: ApprovalMode): ApprovalMode {
  const index = APPROVAL_CYCLE.indexOf(current);
  return APPROVAL_CYCLE[(index + 1) % APPROVAL_CYCLE.length]!;
}

export function approvalModeBadge(mode: ApprovalMode): { label: string; color: "gray" | "cyan" | "yellow" } {
  if (mode === "unrestricted") return { label: "always approve", color: "yellow" };
  if (mode === "strict") return { label: "ask all", color: "cyan" };
  return { label: "contained", color: "gray" };
}

export function workStyleOrchestration(requested: string): OrchestrationPolicy {
  if (requested === "automatic") return DEFAULT_ORCHESTRATION;
  if (requested === "solo") return { ...DEFAULT_ORCHESTRATION, delegation: "disabled", maxDepth: 0, maxChildrenPerAgent: 0, maxAgentsPerSession: 1 };
  if (requested === "thorough") return { ...DEFAULT_ORCHESTRATION, planning: "always", evaluation: "always", delegation: "allowed" };
  throw new Error("Usage: /workstyle automatic|solo|thorough");
}
