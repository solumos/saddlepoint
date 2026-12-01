import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { Agent, Approval, Session } from "@saddlepoint/protocol";
import { currentActionSummary, elapsed, turnStatus, type ActivityMap } from "./activity.js";
import type { ConnectionState } from "./live.js";
import { clean, hierarchyRows } from "./navigation.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ACTIVE_STATUSES = new Set(["running", "queued", "waiting_tool"]);

export function TurnActivity({ session, agents, activities, connection, submitting, expanded = false }: {
  session?: Session;
  agents: Agent[];
  activities: ActivityMap;
  connection: ConnectionState;
  submitting: boolean;
  expanded?: boolean;
}) {
  const [clock, setClock] = useState(Date.now());
  const status = session ? turnStatus(session, agents, activities, clock) : undefined;
  const animate = connection === "open" && (submitting || Boolean(status?.busy));
  useEffect(() => {
    if (!animate) return;
    const timer = setInterval(() => setClock(Date.now()), 250);
    return () => clearInterval(timer);
  }, [animate]);
  const disconnected = connection !== "open";
  if (!disconnected && !submitting && !status) return null;

  const spinner = FRAMES[Math.floor(clock / 250) % FRAMES.length]!;
  const label = disconnected
    ? connection === "connecting" ? "Connecting…" : "Connection lost · reconnecting…"
    : submitting ? "Sending…" : status?.label ?? "Ready";
  const color = disconnected || status?.label === "Needs your decision" || status?.label === "Paused" ? "yellow"
    : status?.label === "Turn failed" ? "red"
    : animate ? "cyan" : "green";
  const icon = animate ? spinner
    : disconnected ? "!"
    : status?.label === "Turn complete" ? "✓"
    : status?.label === "Turn failed" ? "✗"
    : status?.label === "Paused" ? "⏸"
    : "●";

  const steps = status?.steps ?? [];
  const taskList = status?.taskList ?? [];
  const activeTask = taskList.find((item) => item.status === "in_progress");
  const doneTasks = taskList.filter((item) => item.status === "completed").length;
  const visibleSteps = expanded ? steps.slice(-8) : [];

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={color} bold wrap="truncate-end">
        {icon} {label}
        {!disconnected && !submitting && status && (
          <Text dimColor>
            {status.role ? ` · ${status.role}` : ""}
            {status.duration ? ` · ${status.duration}` : ""}
            {status.active > 1 ? ` · ${status.active} agents working` : ""}
            {status.waiting ? ` · ${status.waiting} waiting for you` : ""}
            {status.queued ? ` · ${status.queued} messages queued` : ""}
            {status.busy ? ` · Ctrl+O ${expanded ? "collapse" : "expand"}` : ""}
          </Text>
        )}
      </Text>
      {!disconnected && status?.busy && !expanded && status.detail && (
        <Text dimColor wrap="truncate-end">  ⎿ {clean(status.detail)}</Text>
      )}
      {!disconnected && status?.busy && !expanded && activeTask && (
        <Text dimColor wrap="truncate-end">  ▸ [{doneTasks}/{taskList.length}] {clean(activeTask.step)}</Text>
      )}
      {!disconnected && status?.busy && !expanded && steps.length > 1 && (
        <Text dimColor wrap="truncate-end">  ▸ {steps.length} actions in this turn · Ctrl+O to expand</Text>
      )}
      {!disconnected && expanded && visibleSteps.length > 0 && (
        <Box flexDirection="column">
          {visibleSteps.map((step) => (
            <Text key={step.id} color={step.status === "failed" ? "red" : step.status === "running" ? "cyan" : "gray"} wrap="truncate-end">
              {"  "}{step.status === "running" ? spinner : step.status === "failed" ? "✗" : "✓"} {clean(step.title)}{step.detail ? ` · ${clean(step.detail)}` : ""}
            </Text>
          ))}
        </Box>
      )}
      {!disconnected && expanded && taskList.length > 0 && (
        <Box flexDirection="column">
          {taskList.map((item) => (
            <Text key={item.id} color={item.status === "in_progress" ? "cyan" : item.status === "completed" ? "green" : "gray"} wrap="truncate-end">
              {"  "}{item.status === "completed" ? "✓" : item.status === "in_progress" ? "▸" : item.status === "skipped" ? "–" : "○"} {clean(item.step)}
            </Text>
          ))}
        </Box>
      )}
      {disconnected
        ? <Text dimColor>Live state unavailable. Work may still be running in the daemon.</Text>
        : status?.quiet ? <Text dimColor>{status.quiet}. Still awaiting the provider.</Text> : null}
      {status?.busy && !disconnected && <Text dimColor>/pause · /cancel · send another message to queue guidance</Text>}
      {status?.label === "Paused" && !disconnected && <Text dimColor>/resume to continue · /cancel to stop</Text>}
    </Box>
  );
}

/**
 * Highly visible, Antigravity-style running-agents strip shown right above
 * the composer whenever a session has subagents or active background agents.
 */
export function ActiveAgentsBar({ hierarchy, selectedLogicalId, activities, pendingApprovals, expanded, connection }: {
  hierarchy: Agent[];
  selectedLogicalId?: string;
  activities: ActivityMap;
  pendingApprovals: Approval[];
  expanded: boolean;
  connection: ConnectionState;
}) {
  const [clock, setClock] = useState(Date.now());
  const rows = hierarchyRows(hierarchy, new Set());
  const runningCount = hierarchy.filter((agent) => ACTIVE_STATUSES.has(agent.status)).length;
  const waitingCount = hierarchy.filter((agent) => agent.status === "waiting_approval").length;
  const animate = connection === "open" && runningCount > 0;
  useEffect(() => {
    if (!animate) return;
    const timer = setInterval(() => setClock(Date.now()), 250);
    return () => clearInterval(timer);
  }, [animate]);

  // Show whenever there are subagents in the session (hierarchy > 1)
  if (hierarchy.length <= 1) return null;

  const spinner = FRAMES[Math.floor(clock / 250) % FRAMES.length]!;
  const maxRows = expanded ? rows.length : Math.min(rows.length, 4);
  const shown = rows.slice(0, maxRows);
  const hidden = rows.length - shown.length;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={waitingCount > 0 ? "yellow" : runningCount > 0 ? "cyan" : "gray"} paddingX={1} marginTop={1}>
      <Box justifyContent="space-between">
        <Text bold color={waitingCount > 0 ? "yellow" : runningCount > 0 ? "cyan" : "gray"} wrap="truncate-end">
          AGENTS · {hierarchy.length}
          {runningCount > 0 ? ` · ${runningCount} running` : ""}
          {waitingCount > 0 ? ` · ${waitingCount} needs decision` : ""}
        </Text>
        <Text dimColor>/agents switch</Text>
      </Box>
      {shown.map(({ agent, depth }) => {
        const isSelected = agent.logicalId === selectedLogicalId;
        const isActive = ACTIVE_STATUSES.has(agent.status);
        const pending = pendingApprovals.filter((approval) => approval.agentId === agent.id).length;
        const activity = activities[agent.id];
        const glyph = agent.status === "waiting_approval" ? "!"
          : isActive ? (animate ? spinner : "●")
          : agent.status === "paused" ? "⏸"
          : agent.status === "completed" ? "✓"
          : agent.status === "failed" ? "✗"
          : "○";
        const color = agent.status === "waiting_approval" || agent.status === "paused" ? "yellow"
          : agent.status === "failed" ? "red"
          : isActive ? "cyan"
          : agent.status === "completed" ? "green"
          : "gray";
        const action = currentActionSummary(agent, activity);
        const started = activity?.startedAt ?? agent.createdAt;
        const duration = isActive && started ? ` · ${elapsed(started, clock)}` : "";
        return (
          <Text key={agent.logicalId} wrap="truncate-end">
            <Text color={isSelected ? "magenta" : undefined}>{isSelected ? "› " : "  "}</Text>
            {"  ".repeat(depth)}
            <Text color={color}>{glyph} </Text>
            <Text bold={isSelected} color={isSelected ? "cyan" : undefined}>{clean(agent.role)}</Text>
            <Text dimColor> · {clean(action)}{duration}{pending ? ` · ${pending} pending` : ""}</Text>
          </Text>
        );
      })}
      {hidden > 0 && <Text dimColor>  +{hidden} more · /agents to view all · Ctrl+O to expand</Text>}
    </Box>
  );
}
