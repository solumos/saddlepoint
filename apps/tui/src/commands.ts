import { composerCommandMatches, type ComposerContext } from "@saddlepoint/protocol";
import type { AgentCommand, ApprovalMode, CapabilityMode, ImageAttachmentInput } from "@saddlepoint/protocol";
import { SETTINGS_COMMANDS } from "./settings.js";

export type OverlayKind = "resume" | "agents" | "help" | "library";
export type ViewAction =
  | { type: "back" }
  | { type: "find"; query: string }
  | { type: "active" }
  | { type: "expand" }
  | { type: "collapse" }
  | { type: "follow" }
  | { type: "history" }
  | { type: "clear" };

export interface TuiCommandSuggestion {
  id: string;
  description: string;
  group: string;
  shared: boolean;
}

const OPERATIONAL_COMMANDS: readonly Omit<TuiCommandSuggestion, "shared">[] = [
  { id: "resume", description: "Resume a past session, or unpause a paused agent.", group: "Tasks" },
  { id: "tasks", description: "Browse and search durable tasks.", group: "Tasks" },
  { id: "agents", description: "Inspect running agents and switch conversations.", group: "Agents" },
  { id: "root", description: "Return to this task’s Root conversation.", group: "Agents" },
  { id: "clear", description: "Start a fresh conversation.", group: "Tasks" },
  { id: "new", description: "Start a new task with the current draft overrides.", group: "Tasks" },
  { id: "library", description: "Browse, filter, mute, duplicate, and read skills by source.", group: "Discovery" },
  { id: "usage", description: "Inspect session and per-agent token and cost usage.", group: "Agents" },
  { id: "diff", description: "Inspect workspace git status and diff.", group: "Tasks" },
  { id: "help", description: "Show keyboard shortcuts and common commands.", group: "System" },
  { id: "expand", description: "Expand or cycle action lists and step details.", group: "Agents" },
  { id: "collapse", description: "Collapse action lists to a compact summary.", group: "Agents" },
  { id: "history", description: "Load earlier messages in this conversation.", group: "Agents" },
  { id: "back", description: "Return to the previous view.", group: "Tasks" },
  { id: "find", description: "Search sessions in the resume picker.", group: "Tasks" },
  { id: "active", description: "Filter sessions to active tasks.", group: "Tasks" },
  { id: "follow", description: "Jump to the latest output.", group: "Agents" },
  { id: "decisions", description: "Review pending approvals and questions.", group: "Access" },
  { id: "output", description: "Read the full last command result.", group: "System" },
  { id: "settings", description: "Open model, access, workspace and capability settings.", group: "System" },
  { id: "sessions", description: "List durable tasks.", group: "Tasks" },
  { id: "session", description: "Select a task by id prefix.", group: "Tasks" },
  { id: "cwd", description: "Show or change the workspace.", group: "Tasks" },
  { id: "models", description: "Search the available model catalog.", group: "Discovery" },
  { id: "route", description: "Inspect this agent’s model, thinking and routing decision.", group: "Agents" },
  { id: "providers", description: "Show provider authentication status.", group: "Discovery" },
  { id: "mcp", description: "Show MCP connection status.", group: "Discovery" },
  { id: "workflows", description: "List discovered workflows.", group: "Discovery" },
  { id: "detach", description: "Clear queued image attachments.", group: "Execution" },
  { id: "approvals", description: "Show or set the approval policy alias.", group: "Access" },
  { id: "approve", description: "Approve a pending request.", group: "Agents" },
  { id: "deny", description: "Deny a pending request.", group: "Agents" },
  { id: "answer", description: "Answer a pending structured-input request.", group: "Agents" },
  { id: "pause", description: "Pause the selected agent or an agent id.", group: "Agents" },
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
  { id: "login", description: "Connect ChatGPT, Claude, Gemini or OpenRouter.", group: "Accounts" },
  { id: "logout", description: "Sign out of a provider or remove a stored API key.", group: "Accounts" },
  { id: "delete-session", description: "Permanently delete a confirmed task.", group: "Tasks" },
  { id: "exit", description: "Exit the terminal UI.", group: "System" },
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
