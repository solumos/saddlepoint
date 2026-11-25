import wrapAnsi from "wrap-ansi";
import { clean, renderMarkdown } from "./markdown.js";
import type { Agent } from "@saddlepoint/protocol";
import type { ConversationEntry } from "@saddlepoint/client";

export { clean } from "./markdown.js";

export type View = "tasks" | "conversation" | "agents" | "new";
export interface TranscriptLine { id: string; offset: number; text: string; color?: "cyan" | "magenta" | "yellow" | "gray"; }
export interface ScrollAnchor { id: string; offset: number; }

export function transcriptLines(entries: ConversationEntry[], width: number, expanded: boolean): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  let folded: ConversationEntry[] = [];
  const add = (id: string, text: string, color?: TranscriptLine["color"], markdown = false) => {
    let offset = 0;
    for (const line of wrapAnsi(markdown ? renderMarkdown(text, width) : clean(text), Math.max(1, width), { hard: true, trim: false }).split("\n")) {
      lines.push({ id, offset, text: line, color }); offset += clean(line).length + 1;
    }
  };
  const flush = () => {
    if (!folded.length) return;
    add(folded[0]!.id, `  ▸ ${folded.length} progress / tool updates · Ctrl+O to expand`, "gray"); folded = [];
  };
  for (const entry of entries) {
    if (!expanded && (entry.phase === "commentary" || entry.phase === "tool")) { folded.push(entry); continue; }
    flush();
    add(`${entry.id}-heading`, entry.role === "user" ? "YOU" : entry.role === "assistant" ? entry.phase === "commentary" ? "PROGRESS" : "RESPONSE" : "ACTIVITY", entry.role === "user" ? "magenta" : entry.role === "system" ? "yellow" : "cyan");
    add(entry.id, entry.text, undefined, entry.role === "assistant" && entry.phase !== "tool");
    add(`${entry.id}-space`, "");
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
