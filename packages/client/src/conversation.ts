import type { Agent, HarnessEvent, Session } from "@saddlepoint/protocol";

export interface ConversationEntry {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  messageId?: string;
  phase?: string;
  createdAt: string;
}

// Fold only explicitly marked progress; answers and unknown provider phases stay visible.
export function conversationGroups(entries: ConversationEntry[]): ConversationEntry[][] {
  const groups: ConversationEntry[][] = [];
  for (const entry of entries) {
    const previous = groups.at(-1);
    if (entry.role === "assistant" && entry.phase === "commentary"
      && previous?.[0]?.role === "assistant" && previous[0].phase === "commentary") previous.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

export function agentConversation(session: Session, agent: Agent, agents: Agent[], events: HarnessEvent[], options: { includeTools?: boolean; includePrompt?: boolean } = {}): ConversationEntry[] {
  const family = agents.filter((item) => item.logicalId === agent.logicalId).sort((a, b) => a.attempt - b.attempt);
  const familyIds = new Set(family.map((item) => item.id));
  const first = family[0] ?? agent;
  const isRoot = agents.find((item) => item.id === session.rootAgentId)?.logicalId === agent.logicalId;
  const entries: ConversationEntry[] = options.includePrompt === false ? [] : [{ id: `prompt-${agent.logicalId}`, role: "user", text: isRoot ? session.prompt : first.task, createdAt: first.createdAt }];
  const conversationEvents = events.filter((item) => item.sessionId === session.id && item.agentId && familyIds.has(item.agentId));
  const turns = new Map<string, { answer: boolean; completed: boolean; streamEntry?: string }>();
  for (const event of conversationEvents) {
    const agentId = event.agentId!;
    if (event.kind === "model.started" || !turns.has(agentId)) turns.set(agentId, { answer: false, completed: false });
    const turn = turns.get(agentId)!;
    if (event.kind === "agent.delta") {
      const delta = String(event.payload.delta ?? "");
      const messageId = typeof event.payload.messageId === "string" ? event.payload.messageId : undefined;
      const phase = typeof event.payload.phase === "string" ? event.payload.phase : undefined;
      if (delta && phase !== "commentary") turn.answer = true;
      const previous = entries.at(-1);
      const legacyGap = previous ? new Date(event.createdAt).getTime() - new Date(previous.createdAt).getTime() > 1_500 : false;
      const sameMessage = previous?.role === "assistant"
        && previous.id === turn.streamEntry
        && previous.phase === phase
        && (messageId
          ? (previous.messageId === messageId || (phase === undefined && !previous.text.endsWith("\n\n") && !delta.startsWith("\n\n")))
          : !previous.messageId && !legacyGap);
      if (sameMessage) {
        previous.text += delta;
        previous.createdAt = event.createdAt;
      } else if (delta) {
        turn.streamEntry = `live-${event.agentId}-${event.id}`;
        entries.push({ id: turn.streamEntry, role: "assistant", text: delta, messageId, phase, createdAt: event.createdAt });
      }
    }
    if (event.kind === "agent.steered" && event.payload.message) {
      const attached = Array.isArray(event.payload.images)
        ? (event.payload.images as Array<{ title?: string }>).map((image) => image.title).filter(Boolean)
        : [];
      entries.push({ id: event.id, role: "user", text: `${String(event.payload.message)}${attached.length ? `\nAttached: ${attached.join(", ")}` : ""}`, createdAt: event.createdAt });
    }
    if (event.kind === "model.completed") {
      const message = event.payload.message as { content?: Array<{ type: string; text?: string }> } | undefined;
      const output = message?.content?.filter((item) => item.type === "text").map((item) => item.text ?? "").join("\n");
      if (output && !turn.answer) entries.push({ id: event.id, role: "assistant", text: output, phase: "final_answer", createdAt: event.createdAt });
      turn.completed = Boolean(output) || turn.answer;
    }
    if (event.kind === "agent.completed" && event.payload.output && !turn.answer && !turn.completed) {
      entries.push({ id: event.id, role: "assistant", text: String(event.payload.output), phase: "final_answer", createdAt: event.createdAt });
      turn.completed = true;
    }
    if (options.includeTools && ["tool.started", "tool.completed", "tool.failed"].includes(event.kind)) {
      const state = event.kind.split(".")[1];
      entries.push({ id: event.id, role: "system", phase: event.kind === "tool.failed" ? "error" : "tool", text: `${String(event.payload.name ?? "Tool")} · ${state}${event.payload.error ? `: ${String(event.payload.error)}` : ""}`, createdAt: event.createdAt });
    }
    if (event.kind === "agent.failed" && event.payload.error) entries.push({ id: event.id, role: "system", text: `Agent failed: ${String(event.payload.error)}`, createdAt: event.createdAt });
  }
  return entries;
}

export function agentHierarchy(agents: Agent[]): Agent[] {
  const latest = new Map<string, Agent>();
  for (const agent of agents) {
    const previous = latest.get(agent.logicalId);
    if (!previous || agent.attempt > previous.attempt || (agent.attempt === previous.attempt && agent.createdAt > previous.createdAt)) latest.set(agent.logicalId, agent);
  }
  // Parent references can point to an earlier attempt. Resolve them in the view only.
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return [...latest.values()].map((agent) => {
    const parent = agent.parentId ? byId.get(agent.parentId) : undefined;
    return { ...agent, parentId: parent ? latest.get(parent.logicalId)?.id ?? agent.parentId : agent.parentId };
  });
}
