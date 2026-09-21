import { composerCommandMatches, type ComposerContext } from "@saddlepoint/protocol";
import type { AgentCommand, ApprovalMode, CapabilityMode, ImageAttachmentInput } from "@saddlepoint/protocol";

export interface TuiCommandSuggestion {
  id: string;
  description: string;
  group: string;
  shared: boolean;
}

const OPERATIONAL_COMMANDS: readonly Omit<TuiCommandSuggestion, "shared">[] = [
  { id: "new", description: "Start a new task with the current draft overrides.", group: "Tasks" },
  { id: "sessions", description: "List durable tasks.", group: "Tasks" },
  { id: "session", description: "Select a task by id prefix.", group: "Tasks" },
  { id: "cwd", description: "Show or change the workspace.", group: "Tasks" },
  { id: "models", description: "Search the available model catalog.", group: "Discovery" },
  { id: "providers", description: "Show provider authentication status.", group: "Discovery" },
  { id: "mcp", description: "Show MCP connection status.", group: "Discovery" },
  { id: "workflows", description: "List discovered workflows.", group: "Discovery" },
  { id: "detach", description: "Clear queued image attachments.", group: "Execution" },
  { id: "approvals", description: "Show or set the approval policy alias.", group: "Access" },
  { id: "approve", description: "Approve a pending request.", group: "Agents" },
  { id: "deny", description: "Deny a pending request.", group: "Agents" },
  { id: "answer", description: "Answer a pending structured-input request.", group: "Agents" },
  { id: "pause", description: "Pause the selected Root or an agent id.", group: "Agents" },
  { id: "resume", description: "Resume the selected Root or an agent id.", group: "Agents" },
  { id: "cancel", description: "Cancel the selected Root or an agent id.", group: "Agents" },
  { id: "retry", description: "Retry the selected Root or an agent id.", group: "Agents" },
  { id: "message", description: "Send a message to the selected Root.", group: "Agents" },
  { id: "steer", description: "Steer a specific agent.", group: "Agents" },
  { id: "fork", description: "Fork an agent onto an optional route.", group: "Agents" },
  { id: "reassign", description: "Reassign an agent to another route.", group: "Agents" },
  { id: "merge", description: "Merge an agent worktree.", group: "Agents" },
  { id: "cleanup", description: "Clean up an agent worktree.", group: "Agents" },
  { id: "evals", description: "List evaluation suites.", group: "Evaluations" },
  { id: "eval", description: "Start an evaluation suite.", group: "Evaluations" },
  { id: "eval-runs", description: "List recent evaluation runs.", group: "Evaluations" },
  { id: "eval-run", description: "Inspect an evaluation run.", group: "Evaluations" },
  { id: "login", description: "Connect Codex, Claude, or OpenRouter.", group: "Accounts" },
  { id: "delete-session", description: "Permanently delete a confirmed task.", group: "Tasks" },
  { id: "quit", description: "Exit the terminal UI.", group: "System" },
] as const;

export function tuiCommandMatches(query: string, context: ComposerContext): TuiCommandSuggestion[] {
  const needle = query.trim().replace(/^\//, "").toLowerCase();
  const shared = composerCommandMatches(needle, context).map((command) => ({
    id: command.id,
    description: command.description,
    group: command.group,
    shared: true,
  }));
  const operational = OPERATIONAL_COMMANDS
    .filter((command) => !needle || command.id.startsWith(needle) || `${command.description} ${command.group}`.toLowerCase().includes(needle))
    .map((command) => ({ ...command, shared: false }));
  return [...shared, ...operational];
}

export function suggestionWindow<T>(items: T[], selected: number, size = 8): { items: T[]; start: number } {
  if (items.length <= size) return { items, start: 0 };
  const bounded = Math.max(0, Math.min(selected, items.length - 1));
  const start = Math.max(0, Math.min(bounded - Math.floor(size / 2), items.length - size));
  return { items: items.slice(start, start + size), start };
}

export interface TuiFollowupDraft {
  images: ImageAttachmentInput[];
  route?: string | null;
  capabilityMode?: CapabilityMode;
  tools: string[];
  skills: string[];
  approvalMode?: ApprovalMode;
}

export function buildTuiFollowupCommand(message: string, draft: TuiFollowupDraft): Extract<AgentCommand, { type: "steer" }> {
  return {
    type: "steer",
    message,
    images: draft.images,
    ...(draft.route !== undefined ? { route: draft.route } : {}),
    ...(draft.capabilityMode ? { capabilityMode: draft.capabilityMode } : {}),
    ...(draft.capabilityMode === "custom" || draft.capabilityMode === "default"
      ? { tools: draft.tools, skills: draft.skills }
      : draft.skills.length > 0 ? { skills: draft.skills } : {}),
    ...(draft.approvalMode ? { approvalMode: draft.approvalMode } : {}),
  };
}
