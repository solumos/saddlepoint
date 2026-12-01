import wrapAnsi from "wrap-ansi";
import { clean, renderMarkdown } from "./markdown.js";
import type { Agent } from "@saddlepoint/protocol";
import type { ConversationEntry } from "@saddlepoint/client";

export { clean } from "./markdown.js";

export type View = "tasks" | "conversation" | "agents" | "new";
export interface TranscriptLine { id: string; offset: number; text: string; prefix?: string; color?: "cyan" | "magenta" | "yellow" | "gray" | "red"; dim?: boolean; }
export interface ScrollAnchor { id: string; offset: number; }

// Default view is a chat: your prompts and the agent's answers. Steps (progress, tools) fold into one line;
// errors and failures always show. The full audit trail stays in the durable event log.
export function transcriptLines(entries: ConversationEntry[], width: number, expanded: boolean): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  let folded: ConversationEntry[] = [];
  const add = (id: string, text: string, style: Omit<TranscriptLine, "id" | "offset" | "text"> & { markdown?: boolean; marker?: string } = {}) => {
    const { markdown, marker = "", ...rest } = style;
    let offset = 0;
    const body = wrapAnsi(markdown ? renderMarkdown(text, width - 2) : clean(text), Math.max(1, width - 2), { hard: true, trim: false }).split("\n");
    body.forEach((line, index) => {
      lines.push({ id, offset, text: line, ...rest, prefix: index === 0 ? marker.padEnd(2) : "  " }); offset += clean(line).length + 1;
    });
  };
  const flush = () => {
    if (!folded.length) return;
    add(folded[0]!.id, `${folded.length} ${folded.length === 1 ? "step" : "steps"} · Ctrl+O to expand`, { marker: "▸", color: "gray" }); folded = [];
  };
  const step = (entry: ConversationEntry) => entry.phase === "commentary" || entry.phase === "tool";
  for (const entry of entries) {
    if (!expanded && step(entry)) { folded.push(entry); continue; }
    flush();
    if (entry.role === "user") add(entry.id, entry.text, { marker: "›", color: "magenta" });
    else if (entry.phase === "tool") add(entry.id, entry.text, { marker: "⎿", color: "gray" });
    else if (entry.role === "system") add(entry.id, entry.text, { marker: "!", color: entry.phase === "error" || entry.text.startsWith("Agent failed") ? "red" : "yellow" });
    else if (entry.phase === "commentary") add(entry.id, entry.text, { marker: "⋯", dim: true, markdown: true });
    else add(entry.id, entry.text, { marker: "●", markdown: true });
    if (!(expanded && step(entry))) add(`${entry.id}-space`, "");
  }
  flush();
  return lines;
}

export function viewport(lines: TranscriptLine[], height: number, anchor: ScrollAnchor | null) {
  const bottom = Math.max(0, lines.length - height);
  let index = anchor ? lines.findIndex((line) => line.id === anchor.id && line.offset >= anchor.offset) : bottom;
  if (index < 0 && anchor) { const reverse = [...lines].reverse().findIndex((line) => line.id === anchor.id); index = reverse < 0 ? -1 : lines.length - 1 - reverse; }
  const start = Math.max(0, Math.min(bottom, index < 0 ? 0 : index));
  return { start, lines: lines.slice(start, start + height), below: Math.max(0, lines.length - start - height) };
}

export function hierarchyRows(agents: Agent[], collapsed: Set<string>): Array<{ agent: Agent; depth: number }> {
  const rows: Array<{ agent: Agent; depth: number }> = [];
  const seen = new Set<string>();
  const visit = (agent: Agent, depth: number) => {
    if (seen.has(agent.id)) return;
    seen.add(agent.id); rows.push({ agent, depth });
    if (!collapsed.has(agent.logicalId)) for (const child of agents.filter((item) => item.parentId === agent.id)) visit(child, depth + 1);
  };
  for (const agent of agents.filter((item) => !item.parentId || !agents.some((parent) => parent.id === item.parentId))) visit(agent, 0);
  return rows;
}

export function agentPath(agent: Agent | undefined, agents: Agent[]): Agent[] {
  const path: Agent[] = [];
  while (agent && !path.some((item) => item.id === agent!.id)) {
    path.unshift(agent); agent = agents.find((item) => item.id === agent!.parentId);
  }
  return path;
}

export type TranscriptBlock =
  | { kind: "user"; id: string; text: string }
  | { kind: "answer"; id: string; text: string }
  | { kind: "steps"; id: string; entries: ConversationEntry[] }
  | { kind: "system"; id: string; text: string; error: boolean };

const isStepEntry = (entry: ConversationEntry) =>
  entry.phase === "commentary"
  || entry.phase === "tool"
  || (entry.role === "system" && entry.phase === "error" && /\s·\sfailed\b/.test(entry.text));

/**
 * Group durable conversation entries into semantic blocks for native scrollback
 * rendering. Progress commentary and tool lifecycle events (including failed
 * tool calls) cluster together into an Antigravity-style collapsible ActionList.
 */
export function buildTranscriptBlocks(entries: ConversationEntry[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  let steps: ConversationEntry[] = [];
  const flushSteps = () => {
    if (!steps.length) return;
    blocks.push({ kind: "steps", id: `steps-${steps[0]!.id}-${steps.length}`, entries: steps });
    steps = [];
  };
  for (const entry of entries) {
    if (isStepEntry(entry)) { steps.push(entry); continue; }
    flushSteps();
    if (entry.role === "user") blocks.push({ kind: "user", id: entry.id, text: entry.text });
    else if (entry.role === "system") blocks.push({ kind: "system", id: entry.id, text: entry.text, error: entry.phase === "error" || entry.text.startsWith("Agent failed") });
    else blocks.push({ kind: "answer", id: entry.id, text: entry.text });
  }
  flushSteps();
  return blocks;
}

/**
 * Split entries into immutable committed turns (for Ink <Static> native
 * scrollback) and the latest turn (rendered dynamically above the composer so
 * streaming output AND Ctrl+O action collapse/expand update instantly in-place
 * without duplicating scrollback).
 */
export function partitionConversation(entries: ConversationEntry[], _busy = false): { committed: ConversationEntry[]; live: ConversationEntry[] } {
  if (entries.length === 0) return { committed: [], live: [] };
  let lastUser = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index]!.role === "user") { lastUser = index; break; }
  }
  if (lastUser < 0) return { committed: [], live: entries };
  return { committed: entries.slice(0, lastUser + 1), live: entries.slice(lastUser + 1) };
}
