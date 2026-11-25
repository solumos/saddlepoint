import type { Agent, HarnessEvent, Session } from "@saddlepoint/protocol";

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
}
export type ActivityMap = Record<string, AgentActivity>;
const tail = (text: string) => text.slice(-4_000);

// A bounded projection of durable events, rebuilt on connection; never orchestration state.
export function applyActivity(current: ActivityMap, event: HarnessEvent): ActivityMap {
  if (!event.agentId) return current;
  const previous = current[event.agentId];
  if (previous && previous.sequence >= event.sequence) return current;
  const next: AgentActivity = { ...previous, sequence: event.sequence, updatedAt: event.createdAt,
    label: previous?.label ?? "Working", text: previous?.text ?? "", tools: { ...previous?.tools } };
  const payload = event.payload;
  switch (event.kind) {
    case "model.started":
      next.startedAt = event.createdAt; next.finishedAt = undefined;
      next.label = "Working"; next.text = ""; next.phase = undefined; next.messageId = undefined; next.tools = {};
      break;
    case "agent.delta": {
      const phase = typeof payload.phase === "string" ? payload.phase : undefined;
      const messageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
      const same = messageId ? messageId === next.messageId : phase === next.phase;
      next.text = tail((same ? next.text : "") + String(payload.delta ?? ""));
      next.phase = phase; next.messageId = messageId;
      next.label = phase === "commentary" ? "Working" : "Responding";
      break;
    }
    case "tool.started":
      next.tools[String(payload.callId)] = String(payload.name ?? "tool");
      break;
    case "tool.completed": case "tool.failed":
      delete next.tools[String(payload.callId)]; next.label = "Working";
      break;
    case "model.completed": {
      const message = payload.message as { content?: Array<{ type: string; text?: string }> } | undefined;
      const text = message?.content?.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
      if (text) next.text = tail(text);
      next.phase = "final_answer"; next.finishedAt = event.createdAt; next.label = "Finishing"; next.tools = {};
      break;
    }
    case "agent.completed":
      if (payload.output) next.text = tail(String(payload.output));
      next.finishedAt = event.createdAt; next.phase = "final_answer"; next.tools = {}; next.label = "Completed";
      break;
    case "agent.failed": case "model.failed":
      next.finishedAt = event.createdAt; next.tools = {}; next.label = "Failed";
      break;
    case "agent.status":
      if (payload.status === "cancelled") { next.finishedAt = event.createdAt; next.tools = {}; }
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
  const started = activity?.startedAt ?? latest?.createdAt;
  const end = busy ? now : Date.parse(activity?.finishedAt ?? latest?.updatedAt ?? session.updatedAt);
  const duration = started ? elapsed(started, end) : undefined;
  const quiet = busy && activity && now - Date.parse(activity.updatedAt) >= 15_000
    ? `No new activity for ${elapsed(activity.updatedAt, now)}` : undefined;
  return { busy, label, duration, quiet, role: current?.role, active: active.length,
    waiting: waiting.length, queued: agents.reduce((sum, agent) => sum + (agent.pendingInputs?.length ?? 0), 0) };
}
