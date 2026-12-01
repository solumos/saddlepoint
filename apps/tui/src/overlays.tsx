import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { Agent, Approval, Session } from "@saddlepoint/protocol";
import { managerGroups } from "@saddlepoint/client/manager";
import { activityLabel, currentActionSummary, type ActivityMap } from "./activity.js";
import { suggestionWindow } from "./commands.js";
import { clean, hierarchyRows } from "./navigation.js";
import { shortenHome } from "./welcome.js";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

function statusGlyph(status: string): { icon: string; color: "cyan" | "yellow" | "green" | "red" | "gray" } {
  if (status === "running" || status === "waiting_tool") return { icon: "●", color: "cyan" };
  if (status === "waiting_approval" || status === "paused") return { icon: "!", color: "yellow" };
  if (status === "completed") return { icon: "✓", color: "green" };
  if (status === "failed") return { icon: "✗", color: "red" };
  return { icon: "○", color: "gray" };
}

export function ResumeOverlay({ sessions, agents, approvals, activities, initialQuery = "", initialActiveOnly = false, height, onSelect, onNew, onClose }: {
  sessions: Session[];
  agents: Agent[];
  approvals: Approval[];
  activities: ActivityMap;
  initialQuery?: string;
  initialActiveOnly?: boolean;
  height: number;
  onSelect(sessionId: string): void;
  onNew(): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [activeOnly, setActiveOnly] = useState(initialActiveOnly);
  const [index, setIndex] = useState(0);

  // Group sessions by attention needed: decisions first, then work in flight, then history.
  const { tasks, groupOf } = useMemo(() => {
    const matching = sessions
      .filter((item) => item.origin.kind !== "evaluation"
        && (!activeOnly || !TERMINAL.has(item.status))
        && (!query.trim() || `${item.title} ${item.workspace} ${item.id}`.toLowerCase().includes(query.trim().toLowerCase())))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    const groups = managerGroups({ sessions: matching, approvals });
    const labels = new Map<string, string>();
    for (const group of groups) for (const item of group.sessions) labels.set(item.id, group.label);
    return { tasks: groups.flatMap((group) => group.sessions), groupOf: (id: string) => labels.get(id) ?? "" };
  }, [sessions, approvals, activeOnly, query]);

  const clamped = Math.max(0, Math.min(index, Math.max(0, tasks.length - 1)));
  const rowsVisible = Math.max(2, Math.floor((height - 6) / 2));
  const win = suggestionWindow(tasks, clamped, rowsVisible);

  useInput((input, key) => {
    if (key.escape) { onClose(); return; }
    if (key.tab) { setActiveOnly((value) => !value); setIndex(0); return; }
    if (key.upArrow || key.downArrow) {
      if (!tasks.length) return;
      setIndex((current) => (current + (key.downArrow ? 1 : -1) + tasks.length) % tasks.length);
      return;
    }
    if (key.return) {
      const selected = tasks[clamped];
      if (selected) onSelect(selected.id);
      else onNew();
      return;
    }
    if (key.backspace || key.delete) { setQuery((value) => value.slice(0, -1)); setIndex(0); return; }
    const printable = input.replace(/[\u0000-\u001f\u007f]/g, "");
    if (!key.ctrl && !key.meta && printable) { setQuery((value) => value + printable); setIndex(0); }
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} overflow="hidden">
      <Box justifyContent="space-between">
        <Text bold color="cyan">{activeOnly ? "ACTIVE SESSIONS" : "RESUME SESSION"} · {tasks.length}</Text>
        <Text dimColor>Tab {activeOnly ? "all" : "active only"}</Text>
      </Box>
      <Text dimColor wrap="truncate-end">Search: {query || "type to filter sessions…"}</Text>
      {win.items.map((task, offset) => {
        const position = win.start + offset;
        const current = position === clamped;
        const group = groupOf(task.id);
        const heading = offset === 0 || group !== groupOf(tasks[position - 1]!.id) ? group : "";
        const rootAgent = agents.find((item) => item.id === task.rootAgentId);
        const pending = approvals.filter((item) => item.status === "pending" && item.sessionId === task.id).length;
        const glyph = statusGlyph(task.status);
        const detail = rootAgent?.taskList.find((item) => item.status === "in_progress")?.step
          ?? (rootAgent ? activityLabel(rootAgent, activities[rootAgent.id]) : task.status);
        return (
          <Box key={task.id} flexDirection="column">
            {heading ? <Text bold dimColor wrap="truncate-end">{heading.toUpperCase()}</Text> : null}
            <Text color={current ? "cyan" : undefined} wrap="truncate-end">
              {current ? "› " : "  "}
              <Text color={glyph.color}>{glyph.icon} </Text>
              <Text bold={current}>{clean(task.title)}</Text>
            </Text>
            <Text dimColor wrap="truncate-end">
              {"    "}{task.status}{pending ? ` · ${pending} decisions` : ""} · {clean(detail)} · {clean(shortenHome(task.workspace))}
            </Text>
          </Box>
        );
      })}
      {!tasks.length && <Text dimColor>No matching sessions. Press Esc to return or Enter for a new chat.</Text>}
      <Text dimColor wrap="truncate-end">↑↓ select · Enter open · Tab filter active · Esc close</Text>
    </Box>
  );
}

export function AgentsOverlay({ sessionTitle, hierarchy, selectedLogicalId, activities, approvals, height, onSelect, onClose }: {
  sessionTitle: string;
  hierarchy: Agent[];
  selectedLogicalId?: string;
  activities: ActivityMap;
  approvals: Approval[];
  height: number;
  onSelect(logicalId: string): void;
  onClose(): void;
}) {
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const rows = hierarchyRows(hierarchy, collapsed);
  const initialIndex = Math.max(0, rows.findIndex((item) => item.agent.logicalId === selectedLogicalId));
  const [index, setIndex] = useState(initialIndex);
  const clamped = Math.max(0, Math.min(index, Math.max(0, rows.length - 1)));
  const highlighted = rows[clamped]?.agent;
  const win = suggestionWindow(rows, clamped, Math.max(2, height - 8));

  useInput((_input, key) => {
    if (key.escape) { onClose(); return; }
    if (key.upArrow || key.downArrow) {
      if (!rows.length) return;
      setIndex((current) => Math.max(0, Math.min(rows.length - 1, current + (key.downArrow ? 1 : -1))));
      return;
    }
    const item = rows[clamped];
    if (item && key.rightArrow) {
      setCollapsed((current) => { const next = new Set(current); next.delete(item.agent.logicalId); return next; });
      return;
    }
    if (item && key.leftArrow) {
      if (!collapsed.has(item.agent.logicalId) && hierarchy.some((agent) => agent.parentId === item.agent.id)) {
        setCollapsed((current) => new Set([...current, item.agent.logicalId]));
      } else {
        setIndex(Math.max(0, rows.findIndex((row) => row.agent.id === item.agent.parentId)));
      }
      return;
    }
    if (key.return && item) onSelect(item.agent.logicalId);
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} overflow="hidden">
      <Text bold color="cyan" wrap="truncate-end">AGENTS · {hierarchy.length} · {clean(sessionTitle)}</Text>
      {win.items.map(({ agent, depth }, offset) => {
        const current = win.start + offset === clamped;
        const hasChildren = hierarchy.some((item) => item.parentId === agent.id);
        const pending = approvals.filter((item) => item.status === "pending" && item.agentId === agent.id).length;
        const glyph = statusGlyph(agent.status);
        return (
          <Text key={agent.logicalId} color={current ? "cyan" : undefined} wrap="truncate-end">
            {current ? "›" : " "}{"  ".repeat(depth)}
            {hasChildren ? (collapsed.has(agent.logicalId) ? "▸" : "▾") : "·"}{" "}
            <Text color={glyph.color}>{glyph.icon}</Text> {clean(agent.role)} · {agent.id.slice(0, 6)} · {clean(currentActionSummary(agent, activities[agent.id]))}
            {pending ? ` · ${pending} pending` : ""}
          </Text>
        );
      })}
      {highlighted && (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor wrap="truncate-end">Task: {clean(highlighted.task)}</Text>
          <Text dimColor wrap="truncate-end">Model: {highlighted.routeSnapshot?.model ?? highlighted.route} · {highlighted.routeSnapshot?.reasoning ?? "default thinking"}</Text>
        </Box>
      )}
      <Text dimColor wrap="truncate-end">↑↓ move · ←→ fold · Enter open conversation · Esc close</Text>
    </Box>
  );
}

export function HelpOverlay({ onClose }: { onClose(): void }) {
  useInput((_input, key) => {
    if (key.escape || key.return) onClose();
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1}>
      <Text bold color="magenta">SADDLEPOINT SHORTCUTS & COMMANDS</Text>
      <Text><Text color="cyan">Shift+Tab</Text>   Cycle approval mode (contained → ask all → always approve)</Text>
      <Text><Text color="cyan">Ctrl+O</Text>      Cycle actions: compact → expanded details → collapsed</Text>
      <Text><Text color="cyan">↑ / ↓</Text>       Recall previous prompts from composer history</Text>
      <Text><Text color="cyan">Ctrl+C / D</Text>  Ask to exit (press twice to exit immediately; daemon keeps running)</Text>
      <Text><Text color="cyan">Esc</Text>         Close overlays/menus, or return to Root from a subagent</Text>
      <Text><Text color="cyan">!cmd / @</Text>    Run shell command directly (!git status) · @skill or @file mention</Text>
      <Text dimColor>────────────────────────────────────────────────────────────────</Text>
      <Text><Text color="cyan">/resume</Text>     Search & resume a past session (or unpause paused agent)</Text>
      <Text><Text color="cyan">/agents</Text>     Inspect agent tree & switch to a subagent conversation</Text>
      <Text><Text color="cyan">/library</Text>    Browse, filter, mute/unmute sources, read & duplicate skills</Text>
      <Text><Text color="cyan">/model</Text>      Pick model & thinking effort (/route explains · /usage tokens)</Text>
      <Text><Text color="cyan">/diff</Text>       Inspect workspace git status & diff (/decisions approvals)</Text>
      <Text><Text color="cyan">/clear</Text>      Start a fresh conversation (/history loads older turns)</Text>
      <Text><Text color="cyan">/settings</Text>   Accounts, default model, routing pool, skills, MCP, config</Text>
      <Text dimColor>Press Esc or Enter to close</Text>
    </Box>
  );
}
