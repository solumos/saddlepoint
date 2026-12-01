import type { Agent, HarnessEvent, Session } from "@saddlepoint/protocol";

export interface ActivityStep {
  id: string;
  kind: "tool" | "commentary";
  title: string;
  detail?: string;
  status: "running" | "done" | "failed";
}

export interface AgentActivity {
  sequence: number;
  startedAt?: string;
  updatedAt: string;
  finishedAt?: string;
  label: string;
  text: string;
  phase?: string;
  messageId?: string;
  tools: Record<string, string>;
  toolSummaries?: Record<string, string>;
  steps?: ActivityStep[];
}
export type ActivityMap = Record<string, AgentActivity>;
const tail = (text: string) => text.slice(-4_000);
const compact = (value: string, max = 72) => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export function summarizeToolInput(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const data = input as Record<string, unknown>;
  const pick = (...keys: string[]) => keys.map((key) => data[key]).find((value) => typeof value === "string" && value.trim()) as string | undefined;
  if (Array.isArray(data.command)) return compact(data.command.map(String).join(" "));
  const command = pick("command", "cmd", "script");
  if (command) return compact(command);
  const filePath = pick("file_path", "path", "targetPath", "file", "directory", "cwd");
  if (filePath) return compact(filePath);
  const query = pick("query", "pattern", "regex", "url", "role", "task", "prompt", "name");
  if (query) return compact(query);
  if (name === "spawn_agent") {
    const role = pick("role");
    const task = pick("task");
    if (role || task) return compact([role, task].filter(Boolean).join(": "));
  }
  return undefined;
}

// A bounded projection of durable events, rebuilt on connection; never orchestration state.
export function applyActivity(current: ActivityMap, event: HarnessEvent): ActivityMap {
  if (!event.agentId) return current;
  const previous = current[event.agentId];
  if (previous && previous.sequence >= event.sequence) return current;
  const next: AgentActivity = {
    ...previous,
    sequence: event.sequence,
    updatedAt: event.createdAt,
    label: previous?.label ?? "Working",
    text: previous?.text ?? "",
    tools: { ...previous?.tools },
    toolSummaries: { ...previous?.toolSummaries },
    steps: previous?.steps ? [...previous.steps] : [],
  };
  const pushStep = (step: ActivityStep) => {
    const steps = next.steps ?? [];
    const existing = steps.findIndex((item) => item.id === step.id);
    if (existing >= 0) steps[existing] = step;
    else steps.push(step);
    next.steps = steps.slice(-24);
  };
  const payload = event.payload;
  switch (event.kind) {
    case "model.started":
      next.startedAt = event.createdAt; next.finishedAt = undefined;
      next.label = "Working"; next.text = ""; next.phase = undefined; next.messageId = undefined;
      next.tools = {}; next.toolSummaries = {}; next.steps = [];
      break;
    case "agent.delta": {
      const phase = typeof payload.phase === "string" ? payload.phase : undefined;
      const messageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
      const same = messageId ? messageId === next.messageId : phase === next.phase;
      next.text = tail((same ? next.text : "") + String(payload.delta ?? ""));
      next.phase = phase; next.messageId = messageId;
      next.label = phase === "commentary" ? "Working" : "Responding";
      if (phase === "commentary" && next.text.trim()) {
        const id = `commentary-${messageId ?? next.startedAt ?? event.sequence}`;
        pushStep({ id, kind: "commentary", title: compact(next.text, 96), status: "running" });
      }
      break;
    }
    case "tool.started": {
      const callId = String(payload.callId ?? event.id);
      const name = String(payload.name ?? "tool");
      const detail = summarizeToolInput(name, payload.input);
      next.tools[callId] = name;
      if (detail) next.toolSummaries![callId] = detail;
      // Mark any in-flight commentary step as done once a tool begins.
      next.steps = (next.steps ?? []).map((step) => step.kind === "commentary" && step.status === "running" ? { ...step, status: "done" } : step);
      pushStep({ id: `tool-${callId}`, kind: "tool", title: name, detail, status: "running" });
      break;
    }
    case "tool.completed": case "tool.failed": {
      const callId = String(payload.callId ?? event.id);
      const name = next.tools[callId] ?? String(payload.name ?? "tool");
      const detail = event.kind === "tool.failed" && payload.error ? compact(String(payload.error), 96) : next.toolSummaries?.[callId];
      delete next.tools[callId];
      delete next.toolSummaries?.[callId];
      next.label = "Working";
      pushStep({ id: `tool-${callId}`, kind: "tool", title: name, detail, status: event.kind === "tool.failed" ? "failed" : "done" });
      break;
    }
    case "model.completed": {
      const message = payload.message as { content?: Array<{ type: string; text?: string }> } | undefined;
      const text = message?.content?.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
      if (text) next.text = tail(text);
      next.phase = "final_answer"; next.finishedAt = event.createdAt; next.label = "Finishing"; next.tools = {}; next.toolSummaries = {};
      next.steps = (next.steps ?? []).map((step) => step.status === "running" ? { ...step, status: "done" } : step);
      break;
    }
    case "agent.completed":
      if (payload.output) next.text = tail(String(payload.output));
      next.finishedAt = event.createdAt; next.phase = "final_answer"; next.tools = {}; next.toolSummaries = {}; next.label = "Completed";
      next.steps = (next.steps ?? []).map((step) => step.status === "running" ? { ...step, status: "done" } : step);
      break;
    case "agent.failed": case "model.failed":
      next.finishedAt = event.createdAt; next.tools = {}; next.toolSummaries = {}; next.label = "Failed";
      next.steps = (next.steps ?? []).map((step) => step.status === "running" ? { ...step, status: "failed" } : step);
      break;
    case "agent.status":
      if (payload.status === "cancelled") { next.finishedAt = event.createdAt; next.tools = {}; next.toolSummaries = {}; }
      break;
    case "agent.route": next.label = "Starting model"; break;
    // Queued guidance and checkpoints are not provider progress.
    default: return current;
  }
  return { ...current, [event.agentId]: next };
}

export function elapsed(start: string, end: number): string {
  const seconds = Math.max(0, Math.floor((end - Date.parse(start)) / 1000)) || 0;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function activityLabel(agent: Agent, activity?: AgentActivity): string {
  if (agent.status === "waiting_approval") return "Needs your decision";
  if (agent.status === "paused") return "Paused";
  if (agent.status === "queued") return "Queued";
  if (agent.status === "failed") return "Failed";
  if (agent.status === "cancelled") return "Stopped";
  if (agent.status === "completed") return "Completed";
  if (agent.routingPending) return "Choosing a model";
  const tools = Object.values(activity?.tools ?? {});
  if (tools.length) return `Running ${tools.join(", ")}`;
  return activity?.label ?? "Working";
}

export function currentActionSummary(agent: Agent, activity?: AgentActivity): string {
  const activeTask = agent.taskList?.find((item) => item.status === "in_progress")?.step;
  const toolEntries = Object.entries(activity?.tools ?? {});
  if (toolEntries.length) {
    const [callId, name] = toolEntries.at(-1)!;
    const summary = activity?.toolSummaries?.[callId];
    return summary ? `${name}: ${summary}` : `Running ${name}`;
  }
  if (activity?.phase === "commentary" && activity.text.trim()) return compact(activity.text, 80);
  if (activeTask) return compact(activeTask, 80);
  return activityLabel(agent, activity);
}

export function turnStatus(session: Session, agents: Agent[], activities: ActivityMap, now: number) {
  const active = agents.filter((agent) => ["running", "queued", "waiting_tool"].includes(agent.status));
  const waiting = agents.filter((agent) => agent.status === "waiting_approval");
  const paused = agents.filter((agent) => agent.status === "paused");
  const root = agents.find((agent) => agent.id === session.rootAgentId);
  const current = [...active].sort((a, b) => (activities[b.id]?.sequence ?? 0) - (activities[a.id]?.sequence ?? 0))[0];
  const latest = current ?? waiting[0] ?? paused[0] ?? root;
  const activity = latest ? activities[latest.id] : undefined;
  const busy = active.length > 0;
  const label = current ? activityLabel(current, activity)
    : waiting.length || session.status === "waiting_approval" ? "Needs your decision"
    : paused.length ? "Paused"
    : session.status === "completed" ? "Turn complete"
    : session.status === "failed" ? "Turn failed"
    : session.status === "cancelled" ? "Stopped"
    : "Starting";
  const detail = current ? currentActionSummary(current, activity) : undefined;
  const started = activity?.startedAt ?? latest?.createdAt;
  const end = busy ? now : Date.parse(activity?.finishedAt ?? latest?.updatedAt ?? session.updatedAt);
  const duration = started ? elapsed(started, end) : undefined;
  const quiet = busy && activity && now - Date.parse(activity.updatedAt) >= 15_000
    ? `No new activity for ${elapsed(activity.updatedAt, now)}` : undefined;
  return {
    busy,
    label,
    detail: detail && detail !== label ? detail : undefined,
    duration,
    quiet,
    role: current?.role,
    active: active.length,
    waiting: waiting.length,
    queued: agents.reduce((sum, agent) => sum + (agent.pendingInputs?.length ?? 0), 0),
    steps: activity?.steps ?? [],
    taskList: (current ?? latest)?.taskList ?? [],
  };
}
