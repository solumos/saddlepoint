import { composerCommandMatches, type ComposerContext } from "@saddlepoint/protocol";
import type { AgentCommand, ApprovalMode, CapabilityMode, ImageAttachmentInput } from "@saddlepoint/protocol";
import { SETTINGS_COMMANDS } from "./settings.js";

export type ViewAction = { type: "back" } | { type: "find"; query: string } | { type: "active" } | { type: "expand" } | { type: "follow" };

export interface TuiCommandSuggestion {
  id: string;
  description: string;
  group: string;
  shared: boolean;
}

const OPERATIONAL_COMMANDS: readonly Omit<TuiCommandSuggestion, "shared">[] = [
  { id: "tasks", description: "Browse tasks and start a new session.", group: "Tasks" },
  { id: "root", description: "Open this task’s Root conversation.", group: "Agents" },
  { id: "back", description: "Return to the previous view.", group: "Tasks" },
  { id: "find", description: "Search tasks; no text clears the search.", group: "Tasks" },
  { id: "active", description: "Toggle showing only active tasks.", group: "Tasks" },
  { id: "expand", description: "Expand or fold progress and tool updates.", group: "Agents" },
  { id: "follow", description: "Jump to and follow the latest output.", group: "Agents" },
  { id: "decisions", description: "Review pending approvals and questions.", group: "Access" },
  { id: "output", description: "Read the full last command result.", group: "System" },
  { id: "settings", description: "Open model, access, workspace and capability settings.", group: "System" },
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
  { id: "agents", description: "Navigate the agent hierarchy and open a conversation.", group: "Agents" },
  { id: "pause", description: "Pause the selected agent or an agent id.", group: "Agents" },
  { id: "resume", description: "Resume the selected agent or an agent id.", group: "Agents" },
  { id: "cancel", description: "Cancel the selected agent or an agent id.", group: "Agents" },
  { id: "retry", description: "Retry the selected agent or an agent id.", group: "Agents" },
  { id: "message", description: "Send a message to the selected agent.", group: "Agents" },
  { id: "steer", description: "Steer a specific agent.", group: "Agents" },
  { id: "fork", description: "Fork an agent onto an optional route.", group: "Agents" },
  { id: "reassign", description: "Reassign an agent to another route.", group: "Agents" },
  { id: "merge", description: "Merge an agent worktree.", group: "Agents" },
  { id: "cleanup", description: "Clean up an agent worktree.", group: "Agents" },
  { id: "evals", description: "List evaluation suites.", group: "Evaluations" },
  { id: "eval", description: "Start an evaluation suite.", group: "Evaluations" },
  { id: "eval-runs", description: "List recent evaluation runs.", group: "Evaluations" },
  { id: "eval-run", description: "Inspect an evaluation run.", group: "Evaluations" },
  { id: "login", description: "Connect ChatGPT, Claude or OpenRouter.", group: "Accounts" },
  { id: "delete-session", description: "Permanently delete a confirmed task.", group: "Tasks" },
  { id: "quit", description: "Exit the terminal UI.", group: "System" },
  ...SETTINGS_COMMANDS,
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
  // Exact and prefix name matches outrank description matches so typing a full command selects it.
  const rank = (item: TuiCommandSuggestion) => !needle ? 2 : item.id === needle ? 0 : item.id.startsWith(needle) ? 1 : 2;
  return [...shared, ...operational].map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(({ item }) => item);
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
