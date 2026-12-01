import React from "react";
import { Box, Text } from "ink";
import type { ConversationEntry } from "@saddlepoint/client";
import type { HarnessEvent } from "@saddlepoint/protocol";
import { summarizeToolInput, type ActivityStep } from "./activity.js";
import { clean } from "./navigation.js";

export type ActionMode = "compact" | "expanded" | "collapsed";

export function nextActionMode(current: ActionMode): ActionMode {
  if (current === "compact") return "expanded";
  if (current === "expanded") return "collapsed";
  return "compact";
}

export interface ActionItem {
  id: string;
  kind: "tool" | "commentary";
  title: string;
  detail?: string;
  status: "running" | "done" | "failed";
}

export interface ToolEventMeta {
  callId: string;
  name: string;
  detail?: string;
  error?: string;
  status: "running" | "done" | "failed";
}

export type ActionLookup = Map<string, ToolEventMeta>;

const compactLine = (value: string, max = 96) => {
  const single = clean(value).replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
};

/**
 * Index tool lifecycle events by event id so transcript step blocks can pair
 * started/completed/failed events into one rich action line per tool call.
 */
export function buildActionLookup(events: HarnessEvent[]): ActionLookup {
  const byEventId: ActionLookup = new Map();
  const detailByCallId = new Map<string, { name: string; detail?: string }>();
  for (const event of events) {
    if (event.kind === "tool.started") {
      const callId = String(event.payload.callId ?? event.id);
      const name = String(event.payload.name ?? "tool");
      const detail = summarizeToolInput(name, event.payload.input);
      detailByCallId.set(callId, { name, detail });
      byEventId.set(event.id, { callId, name, detail, status: "running" });
    } else if (event.kind === "tool.completed" || event.kind === "tool.failed") {
      const callId = String(event.payload.callId ?? event.id);
      const prior = detailByCallId.get(callId);
      const name = String(event.payload.name ?? prior?.name ?? "tool");
      const error = event.kind === "tool.failed" && event.payload.error ? compactLine(String(event.payload.error), 120) : undefined;
      byEventId.set(event.id, {
        callId,
        name,
        detail: prior?.detail,
        error,
        status: event.kind === "tool.failed" ? "failed" : "done",
      });
    }
  }
  return byEventId;
}

/**
 * Coalesce raw tool.started + tool.completed/failed conversation entries into
 * one ActionItem per tool call, preserving commentary notes alongside them.
 */
export function coalesceStepActions(entries: ConversationEntry[], lookup?: ActionLookup): ActionItem[] {
  const items: ActionItem[] = [];
  const toolIndexByCall = new Map<string, number>();

  for (const entry of entries) {
    if (entry.phase === "commentary") {
      const text = clean(entry.text).trim();
      if (text) items.push({ id: entry.id, kind: "commentary", title: text, status: "done" });
      continue;
    }

    const meta = lookup?.get(entry.id);
    if (meta) {
      const detail = meta.error
        ? (meta.detail ? `${meta.detail} — ${meta.error}` : meta.error)
        : meta.detail;
      const existing = toolIndexByCall.get(meta.callId);
      if (existing !== undefined) {
        items[existing] = { id: items[existing]!.id, kind: "tool", title: meta.name, detail, status: meta.status };
      } else {
        toolIndexByCall.set(meta.callId, items.length);
        items.push({ id: `action-${meta.callId}`, kind: "tool", title: meta.name, detail, status: meta.status });
      }
      continue;
    }

    // Fallback parsing when raw events lookup is unavailable (e.g. unit tests with synthetic entries)
    const cleaned = clean(entry.text).trim();
    const match = cleaned.match(/^(.+?)\s*·\s*(started|completed|failed)(?::\s*(.*))?$/);
    if (match) {
      const [, name, state, err] = match;
      const status: ActionItem["status"] = state === "failed" ? "failed" : state === "completed" ? "done" : "running";
      const key = `fallback:${name}`;
      const existing = status !== "running" ? toolIndexByCall.get(key) : undefined;
      if (existing !== undefined && items[existing]?.status === "running") {
        items[existing] = { id: items[existing]!.id, kind: "tool", title: name!, detail: err || items[existing]!.detail, status };
      } else {
        toolIndexByCall.set(key, items.length);
        items.push({ id: entry.id, kind: "tool", title: name!, detail: err || undefined, status });
      }
    } else {
      items.push({
        id: entry.id,
        kind: "tool",
        title: cleaned,
        status: entry.phase === "error" ? "failed" : "done",
      });
    }
  }
  return items;
}

export function activityStepsToActions(steps: ActivityStep[]): ActionItem[] {
  return steps.map((step) => ({
    id: step.id,
    kind: step.kind,
    title: step.title,
    detail: step.detail,
    status: step.status,
  }));
}

export function ActionList({ actions, mode, spinner = "●", showHeader = true, maxCompact = 6 }: {
  actions: ActionItem[];
  mode: ActionMode;
  spinner?: string;
  showHeader?: boolean;
  maxCompact?: number;
}) {
  const toolActions = actions.filter((item) => item.kind === "tool");
  const commentary = actions.filter((item) => item.kind === "commentary");
  if (!toolActions.length && !commentary.length) return null;

  const doneCount = toolActions.filter((item) => item.status === "done").length;
  const failedCount = toolActions.filter((item) => item.status === "failed").length;
  const runningCount = toolActions.filter((item) => item.status === "running").length;
  const totalCount = toolActions.length || commentary.length;
  const unit = toolActions.length ? (totalCount === 1 ? "action" : "actions") : (totalCount === 1 ? "note" : "notes");

  const renderRow = (item: ActionItem, wrapText: boolean) => {
    if (item.kind === "commentary") {
      return (
        <Text key={item.id} dimColor wrap={wrapText ? "wrap" : "truncate-end"}>
          {"  "}⋯ {wrapText ? clean(item.title) : compactLine(item.title)}
        </Text>
      );
    }
    const glyph = item.status === "failed" ? "✗" : item.status === "done" ? "✓" : spinner;
    const glyphColor = item.status === "failed" ? "red" : item.status === "done" ? "green" : "cyan";
    const textColor = item.status === "failed" ? "red" : item.status === "running" ? "cyan" : undefined;
    return (
      <Text key={item.id} wrap={wrapText ? "wrap" : "truncate-end"}>
        {"  "}
        <Text color={glyphColor} bold>{glyph} </Text>
        <Text color={textColor}>{clean(item.title)}</Text>
        {item.detail && (
          <Text color={item.status === "failed" ? "red" : "gray"} dimColor={item.status !== "failed"}>
            {" · "}{wrapText ? clean(item.detail) : compactLine(item.detail, 84)}
          </Text>
        )}
      </Text>
    );
  };

  if (mode === "collapsed") {
    const failedItems = toolActions.filter((item) => item.status === "failed");
    return (
      <Box flexDirection="column">
        <Text dimColor wrap="truncate-end">
          ▸ {totalCount} {unit}
          {doneCount > 0 ? <Text color="green"> · {doneCount} ✓</Text> : null}
          {failedCount > 0 ? <Text color="red"> · {failedCount} ✗</Text> : null}
          {runningCount > 0 ? <Text color="cyan"> · {runningCount} running</Text> : null}
          {" · Ctrl+O to expand"}
        </Text>
        {failedItems.map((item) => renderRow(item, false))}
      </Box>
    );
  }

  if (mode === "expanded") {
    return (
      <Box flexDirection="column">
        {showHeader && (
          <Text dimColor wrap="truncate-end">
            ▾ {totalCount} {unit}
            {doneCount > 0 ? <Text color="green"> · {doneCount} ✓</Text> : null}
            {failedCount > 0 ? <Text color="red"> · {failedCount} ✗</Text> : null}
            {runningCount > 0 ? <Text color="cyan"> · {runningCount} running</Text> : null}
            {" · Ctrl+O to collapse"}
          </Text>
        )}
        {actions.map((item) => renderRow(item, true))}
      </Box>
    );
  }

  // Compact mode (default): crisp one-action-per-line green/red/cyan list
  const visible = toolActions.length ? toolActions.slice(-maxCompact) : commentary.slice(-2);
  const hiddenCount = (toolActions.length ? toolActions.length : commentary.length) - visible.length;
  return (
    <Box flexDirection="column">
      {showHeader && (
        <Text dimColor wrap="truncate-end">
          ▾ {totalCount} {unit}
          {doneCount > 0 ? <Text color="green"> · {doneCount} ✓</Text> : null}
          {failedCount > 0 ? <Text color="red"> · {failedCount} ✗</Text> : null}
          {runningCount > 0 ? <Text color="cyan"> · {runningCount} running</Text> : null}
          {" · Ctrl+O details"}
        </Text>
      )}
      {hiddenCount > 0 && (
        <Text dimColor wrap="truncate-end">  ▸ +{hiddenCount} earlier · Ctrl+O to expand all</Text>
      )}
      {visible.map((item) => renderRow(item, false))}
    </Box>
  );
}
