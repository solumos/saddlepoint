import path from "node:path";
import type { ApprovalMode, PermissionEnvelope, TaskProfile } from "@saddlepoint/protocol";

export function effectiveApprovalMode(permission: Pick<PermissionEnvelope, "approvalMode" | "yolo">): ApprovalMode {
  return permission.yolo ? "unrestricted" : permission.approvalMode;
}

export function defaultPermissions(profile: TaskProfile, workspace: string, mode: ApprovalMode | boolean = "strict"): PermissionEnvelope {
  const root = path.resolve(workspace);
  const approvalMode: ApprovalMode = typeof mode === "boolean" ? (mode ? "unrestricted" : "strict") : mode;
  const common = {
    readPaths: [root],
    writePaths: [] as string[],
    networkHosts: [] as string[],
    allowSecrets: [] as string[],
    approvalMode,
    yolo: approvalMode === "unrestricted",
  };
  switch (profile) {
    case "plan":
      return { ...common, tools: ["filesystem.read", "filesystem.list", "filesystem.glob", "repository.search", "git.status", "git.diff", "web.search", "web.fetch"] };
    case "research":
      return { ...common, tools: ["filesystem.read", "filesystem.list", "filesystem.glob", "repository.search", "web.search", "web.fetch", "browser.open", "mcp.*"], networkHosts: ["*"] };
    case "code":
      return { ...common, tools: ["filesystem.*", "repository.search", "shell.exec", "git.*", "web.search", "web.fetch", "mcp.*"], writePaths: [root], networkHosts: ["*"] };
    case "general":
      return { ...common, tools: ["filesystem.read", "filesystem.list", "filesystem.glob", "repository.search", "web.search", "web.fetch", "mcp.*"], networkHosts: ["*"] };
  }
}

function subset(child: string[], parent: string[]): boolean {
  if (parent.includes("*")) return true;
  return child.every((entry) => parent.some((allowed) => {
    if (allowed.endsWith(".*")) return entry.startsWith(allowed.slice(0, -1));
    return entry === allowed;
  }));
}

function permits(pattern: string, candidate: string): boolean {
  return pattern === "*" || pattern === candidate || (pattern.endsWith(".*") && candidate.startsWith(pattern.slice(0, -1)));
}

export function intersectToolPermissions(base: string[], requested: string[]): string[] {
  const intersection = new Set<string>();
  for (const request of requested) {
    for (const allowed of base) {
      if (permits(allowed, request)) intersection.add(request);
      else if (permits(request, allowed)) intersection.add(allowed);
    }
  }
  return [...intersection];
}

export function isNarrowerPermission(child: PermissionEnvelope, parent: PermissionEnvelope): boolean {
  const approvalRank: Record<ApprovalMode, number> = { strict: 0, contained: 1, unrestricted: 2 };
  return subset(child.tools, parent.tools)
    && subset(child.networkHosts, parent.networkHosts)
    && subset(child.allowSecrets, parent.allowSecrets)
    && child.readPaths.every((candidate) => parent.readPaths.some((root) => isWithin(root, candidate)))
    && child.writePaths.every((candidate) => parent.writePaths.some((root) => isWithin(root, candidate)))
    && approvalRank[effectiveApprovalMode(child)] <= approvalRank[effectiveApprovalMode(parent)];
}

export function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function assertToolAllowed(permission: PermissionEnvelope, tool: string): void {
  if (!subset([tool], permission.tools)) throw new Error(`Tool '${tool}' is not permitted`);
}
