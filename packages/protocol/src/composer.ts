export type ComposerCommandGroup = "Profile" | "Capabilities" | "Access" | "Execution";

export interface ComposerCommandDefinition {
  id: string;
  label: string;
  description: string;
  group: ComposerCommandGroup;
  aliases?: readonly string[];
}

export const COMPOSER_COMMANDS: readonly ComposerCommandDefinition[] = [
  { id: "auto", label: "Auto profile", description: "Infer the best profile from the task.", group: "Profile" },
  { id: "general", label: "General profile", description: "Use the balanced general-purpose profile.", group: "Profile" },
  { id: "code", label: "Code profile", description: "Use implementation and repository capabilities.", group: "Profile" },
  { id: "research", label: "Research profile", description: "Use investigation, search, and source capabilities.", group: "Profile" },
  { id: "plan", label: "Plan only", description: "Keep the task read-only and require approval before execution.", group: "Profile" },
  { id: "default", label: "Default capabilities", description: "Use a bounded task-relevant capability catalog.", group: "Capabilities" },
  { id: "all", label: "All capabilities", description: "Allow every enabled capability with lazy disclosure.", group: "Capabilities" },
  { id: "tools", label: "Choose tools", description: "Open a searchable tool multi-select picker.", group: "Capabilities" },
  { id: "skills", label: "Choose skills", description: "Open a searchable skill multi-select picker.", group: "Capabilities", aliases: ["use-skills"] },
  { id: "safe", label: "Safe access", description: "Allow contained work and ask for higher-risk actions.", group: "Access", aliases: ["contained"] },
  { id: "ask", label: "Ask every time", description: "Ask before ordinary mutations and external effects.", group: "Access", aliases: ["strict"] },
  { id: "dangerous", label: "Dangerous access", description: "Skip ordinary approvals while retaining mandatory gates.", group: "Access", aliases: ["yolo", "unrestricted"] },
  { id: "model", label: "Choose model", description: "Choose a contextual root model override.", group: "Execution" },
  { id: "routing", label: "Choose routing", description: "Choose a routing profile override.", group: "Execution" },
  { id: "workstyle", label: "Choose work style", description: "Override automatic planning, review, or delegation.", group: "Execution" },
  { id: "limits", label: "Set agent limits", description: "Override delegation depth and agent limits.", group: "Execution" },
  { id: "env", label: "Grant environment", description: "Grant named environment variables to the task.", group: "Execution", aliases: ["secrets"] },
  { id: "workflow", label: "Choose workflow", description: "Invoke a workflow with validated JSON arguments.", group: "Execution" },
  { id: "attach", label: "Attach images", description: "Attach one or more images to the task.", group: "Execution" },
  { id: "reset", label: "Reset overrides", description: "Reset every override while keeping the workspace.", group: "Execution" },
] as const;

export interface ComposerCommandFragment {
  query: string;
  start: number;
  end: number;
}

export type ComposerContext = "task" | "followup";

const FOLLOWUP_COMMANDS = new Set([
  "default",
  "all",
  "tools",
  "skills",
  "safe",
  "ask",
  "dangerous",
  "model",
  "attach",
  "reset",
]);

/** Returns a slash-command fragment only when the cursor is on an otherwise empty line. */
export function composerCommandFragment(text: string, cursor = text.length): ComposerCommandFragment | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const start = text.lastIndexOf("\n", safeCursor - 1) + 1;
  const nextBreak = text.indexOf("\n", safeCursor);
  const end = nextBreak === -1 ? text.length : nextBreak;
  const before = text.slice(start, safeCursor);
  const after = text.slice(safeCursor, end);
  const match = before.match(/^\s*\/([A-Za-z-]*)$/);
  if (!match || after.trim()) return null;
  return { query: (match[1] ?? "").toLowerCase(), start, end };
}

export function removeComposerCommandFragment(text: string, fragment: ComposerCommandFragment): string {
  const removeEnd = fragment.end < text.length && text[fragment.end] === "\n" ? fragment.end + 1 : fragment.end;
  const removeStart = fragment.start > 0 && removeEnd === text.length ? fragment.start - 1 : fragment.start;
  return `${text.slice(0, removeStart)}${text.slice(removeEnd)}`;
}

export function composerCommandMatches(query: string, context: ComposerContext = "task"): ComposerCommandDefinition[] {
  const needle = query.trim().replace(/^\//, "").toLowerCase();
  return COMPOSER_COMMANDS.filter((command) => (context === "task" || FOLLOWUP_COMMANDS.has(command.id))
    && (!needle
      || command.id.startsWith(needle)
      || command.aliases?.some((alias) => alias.startsWith(needle))
      || `${command.label} ${command.description} ${command.group}`.toLowerCase().includes(needle)));
}

export interface ComposerSkillMentionFragment {
  query: string;
  start: number;
  end: number;
}

/** Returns an @skill token at the cursor, excluding email addresses and prose. */
export function composerSkillMentionFragment(text: string, cursor = text.length): ComposerSkillMentionFragment | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const match = before.match(/(?:^|\s)@([A-Za-z0-9_-]*)$/);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = safeCursor - query.length - 1;
  const suffix = text.slice(safeCursor).match(/^[A-Za-z0-9_-]*/)?.[0] ?? "";
  return { query: query.toLowerCase(), start, end: safeCursor + suffix.length };
}

export function replaceComposerSkillMention(
  text: string,
  fragment: ComposerSkillMentionFragment,
  skillName: string,
): { text: string; cursor: number } {
  const insertion = `@${skillName}${fragment.end >= text.length || !/\s/.test(text[fragment.end] ?? "") ? " " : ""}`;
  return {
    text: `${text.slice(0, fragment.start)}${insertion}${text.slice(fragment.end)}`,
    cursor: fragment.start + insertion.length,
  };
}

export function canonicalComposerCommand(value: string): string | undefined {
  const name = value.trim().replace(/^\//, "").toLowerCase();
  return COMPOSER_COMMANDS.find((command) => command.id === name || command.aliases?.includes(name))?.id;
}

export interface ParsedComposerPrompt {
  prompt: string;
  commands: string[];
}

/**
 * Removes recognized state-only commands that occupy their own line. Interactive
 * picker commands are intentionally retained unless a client applies them first.
 */
export function parseComposerPrompt(text: string): ParsedComposerPrompt {
  const commands: string[] = [];
  const stateCommands = new Set(["auto", "general", "code", "research", "plan", "default", "all", "safe", "ask", "dangerous", "reset"]);
  const lines = text.split("\n");
  const prompt = lines.filter((line) => {
    const match = line.match(/^\s*\/([A-Za-z-]+)\s*$/);
    const command = match ? canonicalComposerCommand(match[1] ?? "") : undefined;
    if (!command || !stateCommands.has(command)) return true;
    commands.push(command);
    return false;
  }).join("\n").trim();
  return { prompt, commands };
}

export type ResolvedTaskProfile = "plan" | "code" | "research" | "general";
export type RequestedTaskProfile = "auto" | ResolvedTaskProfile;

export interface TaskProfileResolution {
  profile: ResolvedTaskProfile;
  source: "inferred" | "explicit";
}

/** Pure deterministic resolver shared by previews and authoritative submission. */
export function resolveTaskProfile(prompt: string, requested: RequestedTaskProfile = "auto"): TaskProfileResolution {
  if (requested !== "auto") return { profile: requested, source: "explicit" };
  const normalized = prompt.toLowerCase().replace(/\s+/g, " ").trim();
  const planOnly = /\b(plan only|planning only|read[- ]only(?: plan| task| mode)?|just (?:make|write|create|produce|give me )?(?:a )?plan|do not (?:implement|change|modify|edit|write)|without (?:implementing|changing|modifying|editing|writing)|no (?:implementation|changes|modifications|edits))\b/.test(normalized);
  if (planOnly) return { profile: "plan", source: "inferred" };
  const code = /\b(implement|implementation|mutate|mutation|modify|edit|write|create|add|remove|delete|fix|debug|test|testing|build|building|compile|refactor|migrate|repository|repo|codebase|application|app|api|database|schema|frontend|backend|deploy|package)\b/.test(normalized);
  if (code) return { profile: "code", source: "inferred" };
  const research = /\b(investigate|investigation|compare|comparison|current|latest|up[- ]to[- ]date|source|sources|citation|citations|search|research|browse|browsing|look up|find out|news|market)\b/.test(normalized);
  if (research) return { profile: "research", source: "inferred" };
  return { profile: "general", source: "inferred" };
}
